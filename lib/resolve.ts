// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The `resolve` step (ADR 0154 § 3, "Download once per run").
 *
 * Takes a dispatch payload (either type) or a version selector, downloads every
 * asset ONCE, checks each against its sha256 and writes them plus a manifest
 * into one directory that the workflow uploads as a single artifact. Every shard
 * then installs from that artifact and never touches the network.
 *
 * A hash that no longer matches means a rolling release (edge/nightly) was
 * replaced under us: that is `superseded` (cancelled, no failure posted), never
 * a test failure.
 */
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  ArtifactPayload,
  Manifest,
  OtpWindow,
  TargetName,
  type Channel,
} from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import { compareSemver } from './registry.ts';
import { parseSelector, type Selector } from './selector.ts';
import { archiveExt, Cadence as CadenceSchema, isolatedGrep, isolatedProject, loadTargets, PERF_PARTS, PERF_SOLO_BENCHMARKS, type PerfPart, type Cadence, type IsolatedSuite, type TargetsFile } from './targets.ts';

/** A release asset as the release API reports it. */
export interface ReleaseAsset {
  name: string;
  /** `sha256:<hex>` as reported by GitHub, when it reports one. */
  digest?: string | null;
}

/** The (network) side of resolve, injectable so the logic is testable offline. */
export interface ReleaseSource {
  /** Tag of the newest non-prerelease release. Throws ReleaseNotFoundError if there is none. */
  latestTag(): Promise<string>;
  /** Assets currently attached to `tag`. Throws ReleaseNotFoundError if the release is absent. */
  listAssets(tag: string): Promise<ReleaseAsset[]>;
  /** Download one asset into `dir`; returns its path. Throws AssetNotFoundError on 404. */
  download(tag: string, name: string, dir: string): Promise<string>;
  /** The otp-support.toml window for a ref (tag or commit). */
  otpWindow(ref: string): Promise<OtpWindow>;
  /** Tags of the published, non-prerelease releases (the newest page). Optional: perf's baseline. */
  stableTags?(): Promise<string[]>;
}

export class AssetNotFoundError extends Error {
  constructor(
    public readonly tag: string,
    public readonly asset: string,
  ) {
    super(`asset ${asset} not found on release ${tag}`);
    this.name = 'AssetNotFoundError';
  }
}

/**
 * The release itself (not just one asset) does not exist. For a rolling selector that
 * means "not published yet" (skip); for a dispatched run it is a real error.
 */
export class ReleaseNotFoundError extends Error {
  constructor(public readonly tag: string) {
    super(`release ${tag} not found`);
    this.name = 'ReleaseNotFoundError';
  }
}

export interface HashMismatch {
  asset: string;
  expected: string;
  actual: string;
}

/**
 * The rolling release moved on during the run. The run ends cancelled; nothing is
 * filed (ADR § 11, class `superseded`).
 */
export class SupersededError extends Error {
  constructor(
    public readonly mismatches: HashMismatch[],
    public readonly missing: string[] = [],
  ) {
    super(
      'superseded: the release changed while resolving (' +
        [
          ...mismatches.map((m) => `${m.asset}: expected ${m.expected}, got ${m.actual}`),
          ...missing.map((m) => `${m}: no longer on the release`),
        ].join('; ') +
        ')',
    );
    this.name = 'SupersededError';
  }
}

/**
 * A rolling pre-release (`edge`/`nightly`) requested by selector is not published yet.
 * A precondition, not a regression: the leg skips instead of failing (BT-2497).
 */
export class NotPublishedError extends Error {
  constructor(public readonly tag: string) {
    super(`rolling release ${tag} is not published yet`);
    this.name = 'NotPublishedError';
  }
}

/** The release tag is final and its bytes are wrong: a real failure, not superseded. */
export class ReleaseIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseIntegrityError';
  }
}

export type ResolveInput =
  | { kind: 'payload'; payload: ArtifactPayload }
  | { kind: 'selector'; selector: Selector };

const TOOLCHAIN_RE = /^beamtalk-(?!ide-)([^/]+)-(linux-x86_64|macos-arm64|macos-x86_64|windows-x86_64)\.(tar\.gz|zip)$/;

/** What the version in a caller-built archive name may contain (BT-5427): semver plus edge/nightly build identifiers; starts alphanumeric, so never a flag. */
export const LOCAL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

/** A VS Code extension package (BT-5323); resolve carries it with the toolchain archives. */
export const isVsix = (name: string): boolean => /\.vsix$/i.test(name);

const IDE_ARCHIVE_RE = /^beamtalk-ide-(.+)-(linux-x86_64|macos-arm64|macos-x86_64|windows-x86_64)\.tar\.gz$/;

/**
 * A LiveView IDE archive (BT-5326): `beamtalk-ide-<version>-<target>.tar.gz` on a tagged release,
 * `beamtalk-ide-nightly-<target>.tar.gz` on nightly. `label` is the middle part, the name of the
 * archive's top-level `beamtalk-ide-<label>/` directory. Null for anything else.
 */
export function parseIdeArchiveName(name: string): { label: string; target: TargetName } | null {
  const m = IDE_ARCHIVE_RE.exec(name);
  return m ? { label: m[1]!, target: TargetName.parse(m[2]) } : null;
}

/** Resolve carries the IDE archives with the toolchain archives (J7). */
export const isIdeArchive = (name: string): boolean => parseIdeArchiveName(name) !== null;

/** Which target a toolchain archive is for, or null (IDE archives, .vsix, ...). */
export function toolchainTarget(name: string): TargetName | null {
  const m = TOOLCHAIN_RE.exec(name);
  return m ? TargetName.parse(m[2]) : null;
}

function rollingChannel(sel: Selector): Channel {
  return sel.kind === 'edge' ? 'edge' : sel.kind === 'nightly' ? 'nightly' : 'release';
}

function isRolling(channel: Channel): boolean {
  return channel !== 'release';
}

/** Map a repository_dispatch (or manual/selector) invocation to a ResolveInput. */
export function inputFromEvent(ev: {
  eventName: string;
  eventAction?: string;
  payload?: unknown;
  selector?: string;
}): ResolveInput {
  if (ev.eventName === 'repository_dispatch') {
    if (ev.eventAction === 'beamtalk-artifact') {
      return { kind: 'payload', payload: ArtifactPayload.parse(ev.payload) };
    }
    throw new Error(`unsupported repository_dispatch type: ${ev.eventAction ?? '(none)'}`);
  }
  return { kind: 'selector', selector: parseSelector(ev.selector || 'latest') };
}

interface Plan {
  source: Manifest['source'];
  channel: Channel;
  version: string;
  tag: string;
  sha?: string;
  otp: OtpWindow;
  /** asset -> expected sha256 (null = nothing independent to check against) */
  expected: Map<string, string | null>;
  /** The payload's candidate IDE image (digest-pinned), carried into the manifest for J7. */
  ideImage?: string;
}

/** Hash from a `.sha256` sidecar: first whitespace-separated token. */
export function sidecarHash(text: string): string {
  const tok = text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(tok)) throw new Error(`malformed .sha256 sidecar: ${JSON.stringify(text.slice(0, 80))}`);
  return tok;
}

async function readSidecar(src: ReleaseSource, tag: string, name: string, dir: string): Promise<string | null> {
  try {
    const p = await src.download(tag, `${name}.sha256`, dir);
    return sidecarHash(await readFile(p, 'utf8'));
  } catch (e) {
    if (e instanceof AssetNotFoundError) return null;
    throw e;
  }
}

/**
 * The OTP window at `ref`. A release cut before otp-support.toml existed has none at
 * its tag: fall back to main's current window rather than being unrunnable.
 */
async function otpFor(src: ReleaseSource, ref: string): Promise<OtpWindow> {
  try {
    return await src.otpWindow(ref);
  } catch (e) {
    if (ref === 'main') throw e;
    console.warn(`otp-support.toml unreadable at ${ref} (${(e as Error).message}); using main's window`);
    return src.otpWindow('main');
  }
}

async function plan(input: ResolveInput, src: ReleaseSource, scratch: string): Promise<Plan> {
  if (input.kind === 'payload') {
    const p = input.payload;
    return {
      source: 'payload',
      channel: p.channel,
      version: p.version,
      tag: p.tag,
      sha: p.sha,
      otp: p.otp,
      expected: new Map(Object.entries(p.assets)),
      ideImage: p.ide_image,
    };
  }

  const sel = input.selector;
  if (sel.kind === 'local') throw new Error('a local: selector has nothing to resolve');
  const tag = sel.kind === 'latest' ? await src.latestTag() : sel.tag;
  const channel: Channel = sel.kind === 'edge' ? 'edge' : sel.kind === 'nightly' ? 'nightly' : 'release';
  const version = tag.replace(/^v/, '');

  // A selector has no payload `assets` map: take the toolchain archives from the release listing
  // and verify them against GitHub's digest, else the published `.sha256` sidecar.
  const listed = await src.listAssets(tag);
  const expected = new Map<string, string | null>();
  for (const a of listed) {
    // The toolchain archives, plus the extension package (BT-5323) and the LiveView IDE archives
    // (BT-5326) when the release carries them.
    if (toolchainTarget(a.name) === null && !isVsix(a.name) && !isIdeArchive(a.name)) continue;
    const digest = a.digest?.startsWith('sha256:') ? a.digest.slice(7).toLowerCase() : null;
    if (digest && /^[0-9a-f]{64}$/.test(digest)) {
      expected.set(a.name, digest);
    } else {
      expected.set(a.name, await readSidecar(src, tag, a.name, scratch));
    }
  }
  if (expected.size === 0) {
    throw new Error(`release ${tag} has no toolchain archives; its assets are: ${listed.map((a) => a.name).join(', ') || '(none)'}`);
  }

  return { source: 'selector', channel, version, tag, otp: await otpFor(src, channel === 'release' ? tag : 'main'), expected };
}

/**
 * Resolve `input` into `outDir` (assets/ + manifest.json). Throws
 * {@link SupersededError} when any hash no longer matches or an asset vanished
 * from a rolling release.
 */
export async function resolve(input: ResolveInput, src: ReleaseSource, outDir: string): Promise<Manifest> {
  const assetsDir = join(outDir, 'assets');
  const scratch = join(outDir, '.scratch');
  await rm(outDir, { recursive: true, force: true });
  await mkdir(assetsDir, { recursive: true });
  await mkdir(scratch, { recursive: true });

  let pl: Plan;
  try {
    pl = await plan(input, src, scratch);
  } catch (e) {
    if (e instanceof ReleaseNotFoundError && input.kind === 'selector' && isRolling(rollingChannel(input.selector))) {
      throw new NotPublishedError(e.tag);
    }
    throw e;
  }

  const mismatches: HashMismatch[] = [];
  const missing: string[] = [];
  const assets: Manifest['assets'] = {};
  const unverified: string[] = [];

  for (const [name, expected] of pl.expected) {
    let path: string;
    try {
      path = await src.download(pl.tag, name, assetsDir);
    } catch (e) {
      if (e instanceof AssetNotFoundError) {
        if (isRolling(pl.channel)) {
          missing.push(name);
          continue;
        }
        throw new ReleaseIntegrityError(`release ${pl.tag} lists asset ${name} but it is missing`);
      }
      throw e;
    }
    const { sha256, size } = await sha256File(path);
    if (expected === null) {
      unverified.push(name);
    } else if (sha256 !== expected) {
      mismatches.push({ asset: name, expected, actual: sha256 });
      continue;
    }
    assets[name] = { sha256, size };
  }

  if (missing.length && isRolling(pl.channel)) {
    // "Gone" only means superseded if the release itself is still there with a new
    // asset set. A release that no longer exists at all is a real error, not a
    // silently cancelled run that files nothing.
    try {
      await src.listAssets(pl.tag);
    } catch (e) {
      if (e instanceof ReleaseNotFoundError) {
        throw new ReleaseIntegrityError(`release ${pl.tag} no longer exists; cannot resolve ${missing.join(', ')}`);
      }
      throw e;
    }
  }

  if (mismatches.length || missing.length) {
    // Rolling releases are replaced in place: that is a moved target, not a bug.
    // A tagged release is immutable: a mismatch there is a real integrity failure.
    if (isRolling(pl.channel)) throw new SupersededError(mismatches, missing);
    throw new ReleaseIntegrityError(
      'published release does not match its recorded sha256: ' +
        mismatches.map((m) => `${m.asset} expected ${m.expected} got ${m.actual}`).join('; '),
    );
  }

  const toolchains: Manifest['toolchains'] = {};
  for (const name of Object.keys(assets)) {
    const t = toolchainTarget(name);
    if (t) toolchains[t] = name;
  }

  await rm(scratch, { recursive: true, force: true });
  const manifest = Manifest.parse({
    schemaVersion: 1,
    source: pl.source,
    channel: pl.channel,
    version: pl.version,
    tag: pl.tag,
    sha: pl.sha,
    otp: pl.otp,
    assets,
    toolchains,
    unverified,
    ide_image: pl.ideImage,
  });
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

/**
 * `local:<artifact>` (pr-gate.yml, BT-5327): a candidate bundle the CALLER built in its own run
 * and uploaded as an Actions artifact, already downloaded into `dir`. Resolve takes the one
 * `beamtalk-<version>-<target>` archive for `target`, verifies it against the sha256 the caller
 * passed (`sha256`) or uploaded beside it (`<archive>.sha256`), and writes the usual manifest.
 *
 * There is no unverified path, and a mismatch is a real {@link ReleaseIntegrityError}: nothing
 * rolling is being replaced, so it is never `superseded`. The result looks like an edge publish
 * (`channel: edge`, `tag: local`) so the fast matrix and the report plumbing take it unchanged.
 * The OTP window is the artifact's own `otp-support.toml` when it carries one, else main's.
 */
export async function resolveLocalArtifact(
  opts: { dir: string; target: TargetName; sha256?: string; otpSource: Pick<ReleaseSource, 'otpWindow'> },
  outDir: string,
): Promise<Manifest> {
  const files = (await readdir(opts.dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  const archives = files.filter((n) => toolchainTarget(n) === opts.target);
  if (archives.length === 0) {
    throw new Error(`local artifact has no ${opts.target} toolchain archive (beamtalk-<version>-${opts.target}.${archiveExt(opts.target)}); it holds: ${files.map((f) => JSON.stringify(f)).join(', ') || '(nothing)'}`);
  }
  if (archives.length > 1) throw new Error(`local artifact has more than one ${opts.target} toolchain archive: ${archives.map((f) => JSON.stringify(f)).join(', ')}`);
  const name = archives[0]!;
  const version = TOOLCHAIN_RE.exec(name)![1]!;
  // The caller's filename is attacker-influenced (a fork's PR) and `version` goes on to GITHUB_OUTPUT
  // and the manifest, so a version outside the build identifiers a real one uses is refused here.
  if (!LOCAL_VERSION_RE.test(version)) {
    throw new Error(`local artifact ${JSON.stringify(name)} has an invalid version ${JSON.stringify(version)}: it must match ${LOCAL_VERSION_RE} (letters, digits and . + _ - only; no whitespace or control characters)`);
  }

  let want: string;
  const given = opts.sha256?.trim().toLowerCase() ?? '';
  if (given !== '') {
    want = given;
    if (!/^[0-9a-f]{64}$/.test(want)) throw new Error(`the sha256 input is not 64 hex characters: ${JSON.stringify(given.slice(0, 80))}`);
  } else if (files.includes(`${name}.sha256`)) {
    want = sidecarHash(await readFile(join(opts.dir, `${name}.sha256`), 'utf8'));
  } else {
    throw new Error(`no sha256 for ${name}: pass the sha256 input or upload ${name}.sha256 in the same artifact`);
  }

  const src = join(opts.dir, basename(name));
  const { sha256, size } = await sha256File(src);
  if (sha256 !== want) {
    throw new ReleaseIntegrityError(`local artifact ${name} does not match its checksum: expected ${want} got ${sha256}`);
  }

  const otp = files.includes('otp-support.toml')
    ? OtpWindow.parse(pickOtp(parseToml(await readFile(join(opts.dir, 'otp-support.toml'), 'utf8'))))
    : await opts.otpSource.otpWindow('main');

  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, 'assets'), { recursive: true });
  await copyFile(src, join(outDir, 'assets', name));
  const manifest = Manifest.parse({
    schemaVersion: 1,
    source: 'selector',
    channel: 'edge',
    version,
    tag: 'local',
    otp,
    assets: { [name]: { sha256, size } },
    toolchains: { [opts.target]: name },
    unverified: [],
  });
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

const pickOtp = (t: Record<string, unknown>) => ({ 'min-major': t['min-major'], 'max-major': t['max-major'] });

export interface MatrixLeg {
  target: TargetName;
  runner: string;
  otp: number;
  otp_role: 'min' | 'max';
  grep: string;
  shard: number;
  shards: number;
  name: string;
  /** Isolated legs only (j9.yml): which third-party suite the job runs. */
  suite?: IsolatedSuite;
  /** Isolated legs only: the Playwright project the suite is in (j9.yml `--project`). */
  project?: string;
  /** BT-5650: the leg's provenance output (`p<slot>`), set by scripts/resolve.ts (lib/provenance.ts withSlots). */
  slot?: number;
  /** Perf legs only (BT-5891): which benchmarks the job measures (lib/targets.ts PERF_PARTS). */
  part?: PerfPart;
}

/**
 * The (target × OTP × shard) legs to run for `manifest`, per targets.toml. A
 * target whose archive is absent is skipped where it is optional for the channel
 * and an error where it is required.
 */
export function buildMatrix(manifest: Manifest, targets: TargetsFile = loadTargets()): MatrixLeg[] {
  assertRequiredToolchains(manifest, targets);
  const legs: MatrixLeg[] = [];
  for (const leg of targets.leg) {
    if (!leg.channels.includes(manifest.channel)) continue;
    if (!manifest.toolchains[leg.target]) continue;
    const def = targets.targets[leg.target];
    if (!def) throw new Error(`targets.toml: leg for undeclared target ${leg.target}`);
    const otp = leg.otp === 'min' ? manifest.otp['min-major'] : manifest.otp['max-major'];
    for (let shard = 1; shard <= leg.shards; shard++) {
      legs.push({
        target: leg.target,
        runner: def.runner,
        otp,
        otp_role: leg.otp,
        grep: leg.grep ?? '',
        shard,
        shards: leg.shards,
        name: `${leg.target} · OTP ${otp}` + (leg.shards > 1 ? ` · ${shard}/${leg.shards}` : ''),
      });
    }
  }
  return legs;
}

/** A target required for the manifest's channel (targets.toml `required`) must have its archive. */
function assertRequiredToolchains(manifest: Manifest, targets: TargetsFile): void {
  for (const [name, def] of Object.entries(targets.targets)) {
    const t = TargetName.parse(name);
    if (def && def.required.includes(manifest.channel) && !manifest.toolchains[t]) {
      throw new Error(
        `channel ${manifest.channel} requires a ${t} toolchain archive (beamtalk-*-${t}.${archiveExt(t)}) but ${manifest.tag} has none`,
      );
    }
  }
}

/** The tag that selects the fast set: contracts, J1, J2 and J4 (ADR 0154 § 10). */
export const FAST_GREP = '@fast';

/** One fast-set run: a single target and OTP role, fanned out over `shards`. */
export interface FastSet {
  target: TargetName;
  otp: 'min' | 'max';
  shards: number;
}

/**
 * The legs of a fast set (edge-fast.yml, edge-hourly-macos.yml via fast-set.yml): the
 * `@fast`-tagged tests on one target and OTP role, on `shards` shards. Not per
 * targets.toml's [[leg]] list (that is the full gate), but its runner and OTP window.
 * Returns [] when the release has no archive for the target and the channel does
 * not require one (e.g. no macOS edge build yet): there is nothing to run.
 */
export function buildFastMatrix(manifest: Manifest, set: FastSet, targets: TargetsFile = loadTargets()): MatrixLeg[] {
  assertRequiredToolchains(manifest, targets);
  if (!Number.isInteger(set.shards) || set.shards < 1) throw new Error(`fast set: shards must be a positive integer, got ${set.shards}`);
  const def = targets.targets[set.target];
  if (!def) throw new Error(`fast set: ${set.target} is not a target in targets.toml`);
  if (!manifest.toolchains[set.target]) return [];
  const otp = set.otp === 'min' ? manifest.otp['min-major'] : manifest.otp['max-major'];
  return Array.from({ length: set.shards }, (_, i) => ({
    target: set.target,
    runner: def.runner,
    otp,
    otp_role: set.otp,
    grep: FAST_GREP,
    shard: i + 1,
    shards: set.shards,
    name: `${set.target} · OTP ${otp} · ${i + 1}/${set.shards}`,
  }));
}

/**
 * Which J9 cadence (ADR § 10) a gate run is: the weekly schedule on `latest`, a nightly,
 * or a release candidate. An `edge` publish is not one (edge-hourly runs J9 on edge, and
 * says so with an explicit cadence). Undefined means the run has no J9 legs.
 */
export function j9Cadence(ev: { eventName: string; channel: Channel; explicit?: string }): Cadence | undefined {
  if (ev.explicit) return CadenceSchema.parse(ev.explicit);
  if (ev.eventName === 'schedule') return 'weekly';
  if (ev.channel === 'nightly') return 'nightly';
  if (ev.channel === 'release') return 'release';
  return undefined;
}

/**
 * The isolated legs for `manifest` at `cadence`: targets.toml's `[[j9.leg]]` (J9, sharded),
 * `[[j3.leg]]` (J3, BT-5317) and `[[adv.leg]]` (the adversarial tests that point the toolchain
 * at a malicious registry, BT-5319). Each runs third-party (or hostile) input, so it runs in
 * the isolated j9.yml jobs, never in a gate leg; each leg greps its suite's tag in its suite's
 * project. A target with no archive is skipped, as in {@link buildMatrix}.
 */
export function buildJ9Matrix(manifest: Manifest, cadence: Cadence | undefined, targets: TargetsFile = loadTargets()): MatrixLeg[] {
  if (!cadence) return [];
  const legs: MatrixLeg[] = [];
  for (const suite of ['j9', 'j3', 'adv'] as const) {
    for (const leg of targets[suite].leg) {
      if (!leg.cadences.includes(cadence) || !manifest.toolchains[leg.target]) continue;
      const def = targets.targets[leg.target];
      if (!def) throw new Error(`targets.toml: ${suite} leg for undeclared target ${leg.target}`);
      const otp = leg.otp === 'min' ? manifest.otp['min-major'] : manifest.otp['max-major'];
      for (let shard = 1; shard <= leg.shards; shard++) {
        legs.push({
          target: leg.target,
          runner: def.runner,
          otp,
          otp_role: leg.otp,
          grep: isolatedGrep(suite),
          shard,
          shards: leg.shards,
          name: `${suite.toUpperCase()} · ${leg.target} · OTP ${otp}` + (leg.shards > 1 ? ` · ${shard}/${leg.shards}` : ''),
          suite,
          project: isolatedProject(suite),
        });
      }
    }
  }
  return legs;
}

/**
 * The perf legs (BT-5321) for `manifest` at `cadence`: targets.toml's `[[perf.leg]]`, one
 * dedicated job per target in perf.yml. The same cadences as J9 (a nightly, a release
 * candidate, the weekly run); an edge run has none, and targets.toml forbids a perf leg the
 * `edge-hourly` cadence, so edge runs skip perf.
 */
export function buildPerfMatrix(manifest: Manifest, cadence: Cadence | undefined, targets: TargetsFile = loadTargets()): MatrixLeg[] {
  if (!cadence || cadence === 'edge-hourly') return [];
  const legs: MatrixLeg[] = [];
  for (const leg of targets.perf.leg) {
    if (!leg.cadences.includes(cadence) || !manifest.toolchains[leg.target]) continue;
    const def = targets.targets[leg.target];
    if (!def) throw new Error(`targets.toml: perf leg for undeclared target ${leg.target}`);
    const otp = leg.otp === 'min' ? manifest.otp['min-major'] : manifest.otp['max-major'];
    // BT-5891: one job per (target, part): the twelve quick benchmarks, then each slow one alone.
    for (const part of PERF_PARTS) {
      const base = `Perf · ${leg.target} · OTP ${otp}`;
      const name = part === 'rest' ? base : `${base} · ${PERF_SOLO_BENCHMARKS[part]}`;
      legs.push({ target: leg.target, runner: def.runner, otp, otp_role: leg.otp, grep: isolatedGrep('perf'), shard: 1, shards: 1, name, suite: 'perf', part });
    }
  }
  return legs;
}

/**
 * The previous stable release of `version` (the paired ratio's baseline, BT-5321): the
 * highest stable `vX.Y.Z` tag strictly older than it. For a release candidate `v0.7.0` or a
 * nightly `0.7.0-nightly...` that is the newest 0.6.x or older; for the weekly run on
 * `latest` (v0.6.0) it is the release before. Undefined when there is none.
 */
export function previousStable(version: string, stableTags: readonly string[]): string | undefined {
  const v = version.replace(/^v/, '');
  // A rolling selector (`edge`, `nightly`) has no version in its tag, and a rolling build is
  // newer than every stable release: its baseline is the newest one.
  const rolling = !/^\d+\.\d+\.\d+/.test(v);
  let best: string | undefined;
  for (const tag of stableTags) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) continue;
    if (!rolling && compareSemver(tag.slice(1), v) >= 0) continue;
    if (!best || compareSemver(tag.slice(1), best.slice(1)) > 0) best = tag;
  }
  return best;
}

/**
 * The legs of a post-promotion run (post-promotion.yml, BT-5314): ONE leg per target in
 * targets.toml, so J1 unflagged runs on every target once. Each target uses its first
 * release [[leg]]'s OTP role (the order in targets.toml), unsharded and ungrepped. A
 * promoted release must have every target's archive (`required` covers `release`).
 */
export function buildPostPromotionMatrix(manifest: Manifest, targets: TargetsFile = loadTargets()): MatrixLeg[] {
  assertRequiredToolchains(manifest, targets);
  const legs: MatrixLeg[] = [];
  for (const [name, def] of Object.entries(targets.targets)) {
    const target = TargetName.parse(name);
    if (!def || !manifest.toolchains[target]) continue;
    const first = targets.leg.find((l) => l.target === target && l.channels.includes('release'));
    if (!first) throw new Error(`targets.toml: target ${target} has no release [[leg]] to take its OTP role from`);
    const otp = first.otp === 'min' ? manifest.otp['min-major'] : manifest.otp['max-major'];
    legs.push({ target, runner: def.runner, otp, otp_role: first.otp, grep: '', shard: 1, shards: 1, name: `${target} · OTP ${otp}` });
  }
  return legs;
}
