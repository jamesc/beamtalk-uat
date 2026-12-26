// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The `resolve` job's entry point (gate.yml). Reads the trigger from the
 * environment, downloads every asset once, verifies the sha256s and writes the
 * workflow artifact directory plus the GITHUB_OUTPUT values the fan-out needs.
 *
 *   EVENT_NAME      github.event_name
 *   EVENT_ACTION    github.event.action          (repository_dispatch type)
 *   PAYLOAD_JSON    toJSON(github.event.client_payload)
 *   SELECTOR        workflow_dispatch version input (default: latest)
 *   OUT_DIR         where to write assets/ + manifest.json (default: resolved)
 *   J9_CADENCE      edge-hourly|nightly|release|weekly: force the J9 cadence (else derived)
 *
 * Perf (BT-5321): `perf_matrix` is targets.toml's [[perf.leg]] at the J9 cadence (none on an
 * edge run), and `perf_baseline` the previous stable release resolved into BASELINE_DIR.
 *   PERF_CADENCE    nightly|release|weekly: force the perf cadence (ci.yml's check on edge)
 *   PERF_TARGETS    comma list: keep only these targets' perf legs
 *   BASELINE_DIR    where to write the baseline's assets/ + manifest.json (default: baseline)
 *
 * Fast set (fast-set.yml): with FAST_TARGET set, the matrix is the `@fast` tests on
 * that one target instead of targets.toml's legs, and `toolchain_sha256` (the
 * target archive's hash, which names the build) is output for once-per-build runs.
 *   FAST_TARGET     linux-x86_64 | macos-arm64 | ...
 *   FAST_OTP_ROLE   min | max
 *   FAST_SHARDS     shard count
 *
 * Local artifact (pr-gate.yml, BT-5327): with LOCAL_ARTIFACT_DIR set (the caller's bundle,
 * already downloaded there), nothing is fetched from a release: the FAST_TARGET archive in that
 * directory is verified against LOCAL_SHA256 (or its `.sha256` sidecar) and the fast matrix is
 * built from it. LAYERS, when set, must be `edge-fast`: the only set a PR build runs.
 *   LOCAL_ARTIFACT_DIR  directory holding beamtalk-<version>-<target>.<ext> [+ .sha256, otp-support.toml]
 *   LOCAL_SHA256        the archive's sha256 (wins over a sidecar)
 *   LAYERS              edge-fast
 *
 * Post-promotion (post-promotion.yml, BT-5314): with POST_PROMOTION=true, the matrix is
 * one leg per target (J1 unflagged), and there are no J9 legs.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeOutput } from '../lib/gh-output.ts';
import { sha256, withSlots } from '../lib/provenance.ts';
import { GIT_SAFE } from '../lib/canary.ts';
import { lsRemoteHead, registrySource } from '../lib/registry.ts';
import { githubSource } from '../lib/github.ts';
import { TargetName } from '../schemas/index.ts';
import { Channel, PlainToken } from '../schemas/dispatch.ts';
import { Cadence as CadenceSchema } from '../lib/targets.ts';
import {
  NotPublishedError,
  SupersededError,
  buildFastMatrix,
  buildJ9Matrix,
  buildMatrix,
  buildPostPromotionMatrix,
  inputFromEvent,
  j9Cadence,
  buildPerfMatrix,
  previousStable,
  resolve,
  resolveLocalArtifact,
  type FastSet,
} from '../lib/resolve.ts';

function output(k: string, v: string): void {
  writeOutput(k, v);
}

/** The sha256 of `dir`/manifest.json, or '' when there is none (no baseline was resolved). */
function manifestDigest(dir: string): string {
  const f = join(dir, 'manifest.json');
  return existsSync(f) ? sha256(readFileSync(f)) : '';
}

async function main(): Promise<void> {
  const outDir = process.env.OUT_DIR || 'resolved';
  const layers = process.env.LAYERS;
  if (layers !== undefined && layers !== '' && layers !== 'edge-fast') {
    throw new Error(`unsupported layers ${JSON.stringify(layers)}: a PR build runs only the edge-fast set`);
  }
  const fast = fastSet();
  try {
    const localDir = process.env.LOCAL_ARTIFACT_DIR;
    if (localDir && !fast) throw new Error('LOCAL_ARTIFACT_DIR needs FAST_TARGET: a caller-built bundle runs the fast set only');
    const manifest = localDir
      ? await resolveLocalArtifact({ dir: localDir, target: fast!.target, sha256: process.env.LOCAL_SHA256, otpSource: githubSource }, outDir)
      : await resolve(
          // Only a release/selector run reads the trigger: a local bundle has none.
          inputFromEvent({
            eventName: process.env.EVENT_NAME || 'workflow_dispatch',
            eventAction: process.env.EVENT_ACTION,
            payload: process.env.PAYLOAD_JSON ? JSON.parse(process.env.PAYLOAD_JSON) : undefined,
            selector: process.env.SELECTOR,
          }),
          githubSource,
          outDir,
        );
    // BT-5716: whatever selected it (a payload, a selector, a local bundle), what the run reports
    // as its channel, version and tag must be plain: they reach titles, summaries and statuses.
    // (A payload's are semver and a release tag already: schemas/dispatch.ts ArtifactPayload. A
    // selector's version is its tag, `edge` included; a local bundle's comes from its file name.)
    Channel.parse(manifest.channel);
    PlainToken.parse(manifest.version);
    PlainToken.parse(manifest.tag);
    const postPromotion = process.env.POST_PROMOTION === 'true';
    if (fast && postPromotion) throw new Error('FAST_TARGET and POST_PROMOTION are exclusive');
    // BT-5650: each leg's slot names the job output its provenance step writes (lib/provenance.ts).
    const matrix = withSlots(fast ? buildFastMatrix(manifest, fast) : postPromotion ? buildPostPromotionMatrix(manifest) : buildMatrix(manifest), 'gate');
    output('superseded', 'false');
    // BT-5766: the sha256 of the bundle's manifest.json. A job output, which no other job can set:
    // every leg checks the bundle it downloads against it (lib/provenance.ts verifyBundle).
    output('manifest_sha256', manifestDigest(outDir));
    if (fast) {
      const archive = manifest.toolchains[fast.target];
      output('toolchain_sha256', archive ? manifest.assets[archive]!.sha256 : '');
      if (!archive) {
        console.log(`::notice title=skipped::${manifest.tag} has no ${fast.target} toolchain archive; nothing to run`);
        output('skipped', 'true');
        output('matrix', JSON.stringify({ include: [] }));
        return;
      }
    }
    output('skipped', 'false');
    output('channel', manifest.channel);
    output('version', manifest.version);
    output('tag', manifest.tag);
    // BT-5630: the candidate commit, so triage can tell whether a linked issue's fix is in it.
    output('sha', manifest.sha ?? '');
    output('matrix', JSON.stringify({ include: matrix }));
    const cadence = j9Cadence({ eventName: process.env.EVENT_NAME || 'workflow_dispatch', channel: manifest.channel, explicit: process.env.J9_CADENCE || undefined });
    const j9 = withSlots(postPromotion ? [] : buildJ9Matrix(manifest, cadence), 'j9');
    output('j9_cadence', cadence ?? '');
    output('j9_matrix', JSON.stringify({ include: j9 }));
    output('j9', j9.length ? 'true' : 'false');
    // Every J9 shard tests the same index commit (read once, here). The registry being
    // unreachable must not stop the toolchain legs: shards then resolve it themselves.
    if (j9.length) {
      const ref = await registryHead().catch((e) => {
        console.log(`::warning title=J9 registry unreachable::${(e as Error).message.split('\n')[0]}; shards resolve the index independently this run`);
        return '';
      });
      output('j9_registry_ref', ref);
    }
    // User-level perf (BT-5321): one dedicated isolated job per target, on the J9 cadences
    // (never edge). PERF_CADENCE forces one (ci.yml's perf check on edge), PERF_TARGETS keeps
    // only the named targets. The previous stable release is resolved here, by this trusted
    // job, as the paired ratio's baseline: a separate artifact the perf jobs install from.
    const perfCadence = process.env.PERF_CADENCE ? CadenceSchema.parse(process.env.PERF_CADENCE) : cadence;
    const keep = process.env.PERF_TARGETS?.split(',').map((t) => t.trim()).filter(Boolean);
    const perf = withSlots(postPromotion || fast ? [] : buildPerfMatrix(manifest, perfCadence).filter((l) => !keep || keep.includes(l.target)), 'perf');
    output('perf_matrix', JSON.stringify({ include: perf }));
    output('perf', perf.length ? 'true' : 'false');
    output('perf_baseline', perf.length ? await resolveBaseline(manifest.version) : '');
    // BT-5766: the perf baseline's manifest digest, as for the candidate's (above).
    output('baseline_manifest_sha256', manifestDigest(process.env.BASELINE_DIR || 'baseline'));
    if (manifest.unverified.length) {
      console.log(`::warning::no independent sha256 for: ${manifest.unverified.join(', ')}`);
    }
  } catch (e) {
    if (e instanceof NotPublishedError) {
      console.log(`::notice title=skipped::${e.message}`);
      output('superseded', 'false');
      output('skipped', 'true');
      output('matrix', JSON.stringify({ include: [] }));
      output('j9', 'false');
      output('perf', 'false');
      return;
    }
    if (e instanceof SupersededError) {
      console.log(`::notice title=superseded::${e.message}`);
      output('superseded', 'true');
      output('skipped', 'false');
      output('matrix', JSON.stringify({ include: [] }));
      output('j9', 'false');
      output('perf', 'false');
      return; // exit 0: the workflow cancels the run; nothing is filed
    }
    throw e;
  }
}

/**
 * Resolve the previous stable release into BASELINE_DIR (assets + manifest, every hash
 * checked as for the candidate). Any failure is a warning: the perf jobs run without a
 * baseline, and are then report-only (inconclusive for a blocking perf test). Returns the baseline's tag, or ''.
 */
async function resolveBaseline(version: string): Promise<string> {
  try {
    const prev = previousStable(version, (await githubSource.stableTags?.()) ?? []);
    if (!prev) {
      console.log(`::notice title=perf baseline::no stable release older than ${version}; perf runs without a paired ratio`);
      return '';
    }
    await resolve({ kind: 'selector', selector: { kind: 'version', tag: prev } }, githubSource, process.env.BASELINE_DIR || 'baseline');
    return prev;
  } catch (e) {
    console.log(`::warning title=perf baseline::${(e as Error).message.split('\n')[0]}; perf runs without a paired ratio`);
    return '';
  }
}

async function registryHead(): Promise<string> {
  const { stdout } = await promisify(execFile)('git', [...GIT_SAFE, 'ls-remote', '--', registrySource(), 'HEAD'], { timeout: 120_000 });
  return lsRemoteHead(stdout);
}

function fastSet(): FastSet | undefined {
  if (!process.env.FAST_TARGET) return undefined;
  const otp = process.env.FAST_OTP_ROLE;
  if (otp !== 'min' && otp !== 'max') throw new Error('FAST_OTP_ROLE must be min or max');
  return { target: TargetName.parse(process.env.FAST_TARGET), otp, shards: Number(process.env.FAST_SHARDS ?? '1') };
}

main().catch((e) => {
  console.error(`::error::resolve failed: ${(e as Error).message}`);
  process.exit(1);
});
