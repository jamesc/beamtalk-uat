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
import { appendFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { GIT_SAFE } from '../lib/canary.ts';
import { lsRemoteHead, registrySource } from '../lib/registry.ts';
import { githubSource } from '../lib/github.ts';
import { TargetName } from '../schemas/index.ts';
import {
  NotPublishedError,
  SupersededError,
  buildFastMatrix,
  buildJ9Matrix,
  buildMatrix,
  buildPostPromotionMatrix,
  inputFromEvent,
  j9Cadence,
  resolve,
  resolveLocalArtifact,
  type FastSet,
} from '../lib/resolve.ts';

function output(k: string, v: string): void {
  console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
}

async function main(): Promise<void> {
  const outDir = process.env.OUT_DIR || 'resolved';
  const layers = process.env.LAYERS;
  if (layers !== undefined && layers !== '' && layers !== 'edge-fast') {
    throw new Error(`unsupported layers ${JSON.stringify(layers)}: a PR build runs only the edge-fast set`);
  }
  const input = inputFromEvent({
    eventName: process.env.EVENT_NAME || 'workflow_dispatch',
    eventAction: process.env.EVENT_ACTION,
    payload: process.env.PAYLOAD_JSON ? JSON.parse(process.env.PAYLOAD_JSON) : undefined,
    selector: process.env.SELECTOR,
  });
  const fast = fastSet();
  try {
    const localDir = process.env.LOCAL_ARTIFACT_DIR;
    if (localDir && !fast) throw new Error('LOCAL_ARTIFACT_DIR needs FAST_TARGET: a caller-built bundle runs the fast set only');
    const manifest = localDir
      ? await resolveLocalArtifact({ dir: localDir, target: fast!.target, sha256: process.env.LOCAL_SHA256, otpSource: githubSource }, outDir)
      : await resolve(input, githubSource, outDir);
    const postPromotion = process.env.POST_PROMOTION === 'true';
    if (fast && postPromotion) throw new Error('FAST_TARGET and POST_PROMOTION are exclusive');
    const matrix = fast ? buildFastMatrix(manifest, fast) : postPromotion ? buildPostPromotionMatrix(manifest) : buildMatrix(manifest);
    output('superseded', 'false');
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
    output('matrix', JSON.stringify({ include: matrix }));
    const cadence = j9Cadence({ eventName: process.env.EVENT_NAME || 'workflow_dispatch', channel: manifest.channel, explicit: process.env.J9_CADENCE || undefined });
    const j9 = postPromotion ? [] : buildJ9Matrix(manifest, cadence);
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
      return;
    }
    if (e instanceof SupersededError) {
      console.log(`::notice title=superseded::${e.message}`);
      output('superseded', 'true');
      output('skipped', 'false');
      output('matrix', JSON.stringify({ include: [] }));
      output('j9', 'false');
      return; // exit 0: the workflow cancels the run; nothing is filed
    }
    throw e;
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
