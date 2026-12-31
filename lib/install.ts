// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * What J1 needs to drive the documented installer against the candidate: the channel
 * flag for the tag under test, and the resolve artifact (manifest + the verified archive).
 */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Manifest, type TargetName } from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import type { Uat } from './index.ts';
import { annotateFailureClass, type Annotation } from './classify.ts';
import { sidecarHash } from './resolve.ts';
import { extractArchive, uatDir } from './toolchain.ts';

// ── Running install.sh the way a user does, on every target (J1, J8) ──────────

export const IS_WIN = process.platform === 'win32';

/** An executable's file name on this platform (`beamtalk.exe` on Windows). */
export const exe = (n: string): string => (IS_WIN ? `${n}.exe` : n);

/** Git Bash on Windows (WSL's System32\\bash.exe would be the wrong one), plain `bash` elsewhere. */
export function bashExe(): string {
  const git = 'C:\\Program Files\\Git\\bin\\bash.exe';
  return IS_WIN && existsSync(git) ? git : 'bash';
}

/** A path as bash sees it: Git Bash wants /c/Users/... for C:\\Users\\... */
export function bashPath(p: string): string {
  return IS_WIN ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p;
}

/** `{PATH: dir;...}` using the key this platform's environment already has (`Path` on Windows). */
export function pathWith(uat: Uat, dir: string): Record<string, string> {
  const env = uat.env.childEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { [key]: [dir, env[key] ?? ''].join(delimiter) };
}

/** Download `url` (following redirects) to `dest`; a non-2xx is an error. */
export async function fetchAsset(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

export const RELEASES = 'https://github.com/jamesc/beamtalk/releases';

/** A release-asset fetch that failed: its HTTP status, or none for a network error or abort. */
export class AssetFetchError extends Error {
  constructor(
    public readonly url: string,
    public readonly status?: number,
    cause?: unknown,
  ) {
    super(status === undefined ? `GET ${url}: ${(cause as Error | undefined)?.message ?? 'network error'}` : `GET ${url}: ${status}`, { cause });
    this.name = 'AssetFetchError';
  }
}

/**
 * Bounds for {@link fetchReleaseAsset}. J1 makes two in one step (install.sh, then its
 * .sha256) under the step's 60 s hang guard: a slow success (12 s) then a failure that is
 * probed (12 + 2 + 6 s) ends by 32 s, so the class is always set before the guard fires.
 */
export const RELEASE_FETCH = {
  fetchMs: 12_000,
  probeDelayMs: 2_000,
  probeMs: 6_000,
  /**
   * Waits before the 2nd and 3rd GET of a rolling-tag asset that answered 403/404/429/5xx
   * (BT-6562).
   */
  retryDelaysMs: [4_000, 8_000],
  /**
   * One retry budget per TEST (J1 fetches install.sh and its .sha256 in one step): no retry's
   * wait may end later than this after the test's first retried fetch began. The last retry
   * GET therefore ends by `retryBudgetMs + fetchMs` = 32 s; then the step adds at most one
   * more 12 s GET and supersededInstaller's 12 s GET (56 s), or a failed GET and its 8 s
   * probe (52 s): inside the 60 s hang guard, which nothing here widens.
   */
  retryBudgetMs: 20_000,
} as const;

/** The instant after which a test makes no more retries, set by its first fetchReleaseAsset call. */
const retryDeadlines = new WeakMap<object, number>();

type FetchLimits = { fetchMs: number; probeDelayMs: number; probeMs: number; retryDelaysMs?: readonly number[]; retryBudgetMs?: number };

/** A status worth another GET on a rolling tag: a republish, a rate limit or a server error. */
export function retryableStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 429 || status >= 500;
}

/** What a failed GET said about itself: status, retry-after, x-ratelimit-* and the first 200 bytes of the body. */
async function describeFailure(res: Response): Promise<string> {
  const h: string[] = [];
  try {
    res.headers?.forEach((v, k) => {
      if (k === 'retry-after' || k.startsWith('x-ratelimit-')) h.push(`${k}=${v}`);
    });
  } catch {
    /* a response without readable headers */
  }
  let body = '';
  try {
    body = (await res.text()).slice(0, 200).replace(/\s+/g, ' ');
  } catch {
    /* the body is unreadable: say nothing about it */
  }
  return `status=${res.status} ${h.join(' ')} body=${JSON.stringify(body)}`;
}

/**
 * Whether a failed fetch of a rolling release's asset was transient (BT-5586). A network
 * error or abort, a 5xx, a 429 or a non-standard status (>= 600, e.g. the 618 seen while
 * `edge` was republished) is transient. Any other status (a 404 in particular) is transient
 * only if the asset can be fetched when probed again a moment later: a republish leaves
 * an asset missing for seconds (install.sh retries for the same reason, BT-5337), while an
 * asset the release stopped publishing stays missing and must stay a red.
 */
export function transientStatus(status: number | undefined): boolean | 'probe' {
  if (status === undefined || status >= 500 || status === 429) return true;
  return 'probe';
}

/**
 * {@link fetchAsset} for an asset of release `tag`, from inside a test (BT-5586). On a
 * rolling tag (`edge`, `nightly`), a failure that {@link transientStatus} shows to be
 * transient is classed `infra`: triage re-runs it once and files nothing. A failure that
 * persists (the asset is still missing when probed) and any failure on a version tag keep
 * the default class. The fetch is bounded so a stall ends here, not in the step's hang
 * guard. A 403/404/429/5xx is retried (RELEASE_FETCH.retryDelaysMs, BT-6562); the probe only
 * decides the class, and the error is rethrown unchanged.
 */
export async function fetchReleaseAsset(
  info: { annotations: Annotation[] },
  tag: string,
  url: string,
  dest: string,
  limits: FetchLimits = RELEASE_FETCH,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(limits.fetchMs) });
    // A rolling tag's 403/404/429/5xx is retried a bounded number of times (BT-6562); each
    // retry is logged. The checksum comparison is not here and is not touched.
    if (isRollingTag(tag)) {
      if (!retryDeadlines.has(info)) retryDeadlines.set(info, Date.now() + (limits.retryBudgetMs ?? 0));
      const deadline = retryDeadlines.get(info)!;
      for (const delay of limits.retryDelaysMs ?? []) {
        if (res.ok || !retryableStatus(res.status)) break;
        if (Date.now() + delay > deadline) break;
        console.error(`fetchReleaseAsset: GET ${url} answered ${res.status}; retrying in ${delay} ms`);
        await new Promise((r) => setTimeout(r, delay));
        res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(limits.fetchMs) });
      }
    }
  } catch (e) {
    const err = new AssetFetchError(url, undefined, e);
    if (isRollingTag(tag)) annotateFailureClass(info, 'infra');
    throw err;
  }
  if (res.ok) {
    try {
      // The body can still fail after the headers (a reset mid-download): a network error.
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    } catch (e) {
      if (isRollingTag(tag)) annotateFailureClass(info, 'infra');
      throw new AssetFetchError(url, undefined, e);
    }
    return;
  }
  const err = new AssetFetchError(url, res.status);
  console.error(`fetchReleaseAsset: GET ${url} failed: ${await describeFailure(res)}`);
  if (isRollingTag(tag)) {
    let transient = transientStatus(res.status);
    if (transient === 'probe') {
      await new Promise((r) => setTimeout(r, limits.probeDelayMs));
      transient = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(limits.probeMs) })
        .then((p) => p.ok)
        .catch(() => false);
    }
    if (transient) annotateFailureClass(info, 'infra');
  }
  throw err;
}

/** install.sh's documented channel flag for a release tag. */
export function installerFlags(tag: string): string[] {
  if (tag === 'edge') return ['--edge'];
  if (tag === 'nightly') return ['--nightly'];
  if (/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) return ['--version', tag];
  throw new Error(`no documented install.sh channel flag for tag ${JSON.stringify(tag)}`);
}

export interface Candidate {
  manifest: Manifest;
  tag: string;
  /** The archive the resolve job downloaded and verified against the payload's sha256. */
  archive: string;
  archiveSha256: string;
  /** install.sh as a published release asset: URL, and the local copy if resolve kept it. */
  installerUrl: string;
  installerLocal?: string;
}

/** The artifact directory of this run: CI shards set it; local runs resolved into .uat. */
export function artifactDir(): string {
  return process.env.BEAMTALK_UAT_ARTIFACT_DIR || join(uatDir(), 'resolved');
}

export async function loadCandidate(target: TargetName): Promise<Candidate> {
  const dir = artifactDir();
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) {
    throw new Error(
      `J1 tests the installer against a published release, but there is no resolve artifact at ${dir}.\n` +
        'Run it with BEAMTALK_UAT_VERSION=latest|edge|nightly|vX.Y.Z (not local:<path>), or leave it out with --grep-invert @install.',
    );
  }
  const manifest = Manifest.parse(JSON.parse(await readFile(file, 'utf8')));
  const name = manifest.toolchains[target];
  if (!name) throw new Error(`manifest has no toolchain archive for ${target}`);
  const asset = manifest.assets[name];
  if (!asset) throw new Error(`manifest lists ${name} as the ${target} toolchain but has no sha256 for it`);
  const archive = join(dir, 'assets', name);
  const local = join(dir, 'assets', 'install.sh');
  return {
    manifest,
    tag: manifest.tag,
    archive,
    archiveSha256: asset.sha256,
    installerUrl: `${RELEASES}/download/${manifest.tag}/install.sh`,
    installerLocal: existsSync(local) ? local : undefined,
  };
}

export async function verifiedArchive(c: Candidate): Promise<string> {
  const got = (await sha256File(c.archive)).sha256;
  if (got !== c.archiveSha256) throw new Error(`archive ${c.archive} sha256 ${got} != payload ${c.archiveSha256}`);
  return c.archive;
}

/**
 * The candidate as a release directory of its own under `dir`, for install.sh's documented
 * `BEAMTALK_RELEASES_URL` (docs/beamtalk-installation.md § Installing from a mirror or a
 * directory): `download/<tag>/<archive>` and `<archive>.sha256`. An install from it is this run's
 * build, also when a rolling tag is published again meanwhile (BT-7553). The checksum in it is
 * the payload's, which resolve verified the archive against, so install.sh checks against that.
 * Returns the variable to run install.sh with.
 */
export async function candidateReleases(c: Candidate, dir: string): Promise<{ BEAMTALK_RELEASES_URL: string }> {
  const name = basename(c.archive);
  const release = join(dir, 'download', c.tag);
  await mkdir(release, { recursive: true });
  await copyFile(await verifiedArchive(c), join(release, name));
  await writeFile(join(release, `${name}.sha256`), `${c.archiveSha256}  ${name}\n`);
  return { BEAMTALK_RELEASES_URL: pathToFileURL(dir).href };
}

// ── J1 on a rolling tag: install.sh fetches the release itself (BT-5499) ──────────────

/** `edge` and `nightly` are republished under the same tag; a version tag is final. */
export function isRollingTag(tag: string): boolean {
  return tag === 'edge' || tag === 'nightly';
}

/** What is known when J1's installed bytes differ from the verified candidate archive. */
export interface InstallMismatch {
  tag: string;
  /** sha256 of the candidate archive resolve verified (the payload's). */
  candidateSha256: string;
  /** The asset's published `.sha256` now, or undefined if it could not be fetched. */
  publishedSha256?: string;
  /** sha256 of the asset downloaded now, or undefined if it could not be downloaded. */
  downloadedSha256?: string;
  /** Whether every installed binary equals the one in the asset downloaded now. */
  installedMatchesPublished?: boolean;
}

/**
 * Why a J1 byte mismatch is `superseded`, or undefined when it is not (BT-5499). install.sh
 * takes no URL or pin and `--edge` takes no version, so on a rolling tag it downloads
 * whatever the release holds when it runs, which can be newer than the candidate. That is
 * `superseded` only when all of these hold; otherwise the red keeps its default class:
 *  - the tag is rolling (a version tag is final: a mismatch there is always a real red);
 *  - the release has moved: its published sha256 now differs from the candidate's;
 *  - the asset downloaded now matches that published sha256;
 *  - the installed binaries are exactly that asset's, so install.sh fetched the right
 *    asset for this target, only a newer build of it (a wrong asset stays a red).
 */
export function supersededReason(m: InstallMismatch): string | undefined {
  if (!isRollingTag(m.tag)) return undefined;
  if (!m.publishedSha256 || m.publishedSha256 === m.candidateSha256) return undefined;
  if (m.downloadedSha256 !== m.publishedSha256) return undefined;
  if (m.installedMatchesPublished !== true) return undefined;
  return `the ${m.tag} release moved on: install.sh installed ${m.publishedSha256}, the candidate is ${m.candidateSha256}`;
}

const INSTALLED_BINS = ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp'] as const;

/** Whether the binaries under `prefix/bin` are byte for byte those in `archive`. */
async function binsMatch(archive: string, prefix: string, out: string): Promise<boolean> {
  await extractArchive(archive, out);
  // The archive's one top directory with a bin/ (not a stray entry such as macOS `._x`).
  const top = (await readdir(out)).sort().find((e) => existsSync(join(out, e, 'bin', exe('beamtalk'))));
  if (!top) return false;
  for (const bin of INSTALLED_BINS) {
    const installed = join(prefix, 'bin', exe(bin));
    const shipped = join(out, top, 'bin', exe(bin));
    if (!existsSync(installed) || !existsSync(shipped)) return false;
    if ((await sha256File(installed)).sha256 !== (await sha256File(shipped)).sha256) return false;
  }
  return true;
}

/** The candidate's install.sh as resolve recorded it (BT-5589). */
export interface CandidateInstaller {
  /** Its sha256, only if resolve verified it (listed, and not in `unverified`). */
  sha256?: string;
  /** The hash its `.sha256` sidecar states, only if resolve kept and verified the sidecar. */
  sidecarSha256?: string;
}

/** {@link CandidateInstaller} from the resolve artifact. Missing proof stays undefined. */
export async function candidateInstaller(c: Candidate): Promise<CandidateInstaller> {
  const verified = (name: string) => c.manifest.assets[name] !== undefined && !c.manifest.unverified.includes(name);
  const out: CandidateInstaller = {};
  if (verified('install.sh')) out.sha256 = c.manifest.assets['install.sh']!.sha256;
  if (verified('install.sh.sha256')) {
    try {
      out.sidecarSha256 = sidecarHash(await readFile(join(artifactDir(), 'assets', 'install.sh.sha256'), 'utf8'));
    } catch {
      // unreadable or malformed: no proof
    }
  }
  return out;
}

/** What is known when J1's install.sh does not match the `.sha256` it just fetched (BT-5589). */
export interface InstallerMismatch {
  tag: string;
  /** sha256 of the install.sh J1 checked (the candidate's local copy, or the one it fetched). */
  installerSha256: string;
  /** The candidate's install.sh sha256 as resolve verified it, if the payload listed it. */
  candidateSha256?: string;
  /** The hash the candidate's own `.sha256` sidecar states, if resolve kept it. */
  candidateSidecarSha256?: string;
  /** The `.sha256` J1 fetched. */
  publishedSha256: string;
  /** sha256 of install.sh as published now, or undefined if it could not be downloaded. */
  nowSha256?: string;
}

/**
 * Why J1's install.sh/.sha256 mismatch is `superseded`, or undefined (BT-5589). The same
 * rolling-tag race as {@link supersededReason}, on install.sh: resolve's copy (or the one
 * fetched first) is the candidate's, the `.sha256` was fetched later from a republished
 * release. `superseded` only when all of these hold; otherwise the red keeps its class:
 *  - the tag is rolling;
 *  - the install.sh J1 checked is exactly the candidate's (resolve verified its sha256);
 *  - the candidate's own pair agreed: its `.sha256`, as resolve kept it, states that hash
 *    (else a candidate whose install.sh never matched its sidecar would hide behind a
 *    later, fixed publish);
 *  - the published `.sha256` is not the candidate's (the release moved);
 *  - install.sh as published now matches that `.sha256` (a consistent newer publish, not
 *    a broken one).
 */
export function supersededInstallerReason(m: InstallerMismatch): string | undefined {
  if (!isRollingTag(m.tag)) return undefined;
  if (!m.candidateSha256 || m.installerSha256 !== m.candidateSha256) return undefined;
  if (m.candidateSidecarSha256 !== m.candidateSha256) return undefined;
  if (m.publishedSha256 === m.candidateSha256) return undefined;
  if (m.nowSha256 !== m.publishedSha256) return undefined;
  return `the ${m.tag} release moved on: install.sh is now ${m.publishedSha256}, the candidate's is ${m.candidateSha256}`;
}

/**
 * If install.sh at `installer` does not match `publishedSha256` (the `.sha256` J1 fetched),
 * download install.sh as published now (bounded) and return {@link supersededInstallerReason}'s
 * verdict. Undefined when they match, or on any doubt. Never throws.
 */
export async function supersededInstaller(
  tag: string,
  installer: string,
  candidate: CandidateInstaller,
  publishedSha256: string,
  url: string,
  tmp: string,
  // install.sh is small, and this runs in the same step as getInstaller's two fetches: the
  // same bound as one of them keeps the step's worst case (12 + 12 + 12 s) inside its guard.
  limits: { archive: number } = { archive: RELEASE_FETCH.fetchMs },
): Promise<string | undefined> {
  try {
    if (!isRollingTag(tag)) return undefined;
    const m: InstallerMismatch = {
      tag,
      installerSha256: (await sha256File(installer)).sha256,
      candidateSha256: candidate.sha256,
      candidateSidecarSha256: candidate.sidecarSha256,
      publishedSha256: publishedSha256.toLowerCase(),
    };
    if (m.installerSha256 === m.publishedSha256) return undefined;
    const now = join(tmp, 'superseded-install.sh');
    await fetchWithin(url, now, limits.archive);
    m.nowSha256 = (await sha256File(now)).sha256;
    return supersededInstallerReason(m);
  } catch {
    return undefined;
  }
}

/** Bounds for the downloads below: they run inside a step's hang guard (60 s by default). */
export const SUPERSEDED_FETCH_MS = { sidecar: 10_000, archive: 30_000 } as const;

/** GET `url` to `dest`, aborted after `ms`. */
async function fetchWithin(url: string, dest: string, ms: number): Promise<void> {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

/**
 * If J1's install under `prefix` differs from the verified candidate, gather what
 * {@link supersededReason} needs (the published sha256 and asset, now) and return its
 * verdict. Undefined when the install matches the candidate, or on any doubt (a download
 * that fails or is slower than {@link SUPERSEDED_FETCH_MS}). Never throws. It reads the
 * release as published after install.sh ran: if the release moved twice in between, the
 * install matches neither build and the red keeps its default class (the safe direction).
 * The published sha256 is the asset's `.sha256` sidecar, which install.sh itself requires.
 */
export async function supersededInstall(
  c: Candidate,
  prefix: string,
  tmp: string,
  limits: { sidecar: number; archive: number } = SUPERSEDED_FETCH_MS,
): Promise<string | undefined> {
  try {
    if (!isRollingTag(c.tag)) return undefined;
    if (await binsMatch(c.archive, prefix, join(tmp, 'superseded-candidate'))) return undefined;
    const m: InstallMismatch = { tag: c.tag, candidateSha256: c.archiveSha256 };
    const url = `${RELEASES}/download/${c.tag}/${basename(c.archive)}`;
    const sums = join(tmp, 'superseded-published.sha256');
    await fetchWithin(`${url}.sha256`, sums, limits.sidecar);
    m.publishedSha256 = sidecarHash(await readFile(sums, 'utf8'));
    if (!m.publishedSha256 || m.publishedSha256 === c.archiveSha256) return supersededReason(m);
    const now = join(tmp, `superseded-${basename(c.archive)}`);
    await fetchWithin(url, now, limits.archive);
    m.downloadedSha256 = (await sha256File(now)).sha256;
    if (m.downloadedSha256 === m.publishedSha256) m.installedMatchesPublished = await binsMatch(now, prefix, join(tmp, 'superseded-published'));
    return supersededReason(m);
  } catch {
    return undefined;
  }
}

/**
 * The UNFLAGGED install (post-promotion, BT-5314), as docs/beamtalk-installation.md gives
 * it: `curl -fsSL https://beamtalk.dev/install.sh | sh` on Linux and macOS. The URL
 * redirects (to www.beamtalk.dev) and the script installs `releases/latest`. Windows has no
 * install.sh: the documented route is the latest release's zip, extracted, `bin\` on PATH.
 */
export const UNFLAGGED_INSTALLER = 'https://beamtalk.dev/install.sh';

export const RELEASES_API = 'https://api.github.com/repos/jamesc/beamtalk/releases';

export interface LatestRelease {
  tag: string;
  assets: Array<{ name: string; url: string }>;
}

/**
 * What `releases/latest` is now, from the API (anonymous, or with `token` for the rate
 * limit). After a promotion it must be the promoted tag.
 */
export async function latestRelease(token?: string, fetchImpl: typeof fetch = fetch): Promise<LatestRelease> {
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'beamtalk-uat' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${RELEASES_API}/latest`, { headers });
  if (!res.ok) throw new Error(`GET ${RELEASES_API}/latest: ${res.status}`);
  const body = (await res.json()) as { tag_name?: unknown; assets?: Array<{ name?: unknown; browser_download_url?: unknown }> };
  if (typeof body.tag_name !== 'string' || !body.tag_name) throw new Error(`GET ${RELEASES_API}/latest: no tag_name`);
  const assets = (body.assets ?? []).flatMap((a) =>
    typeof a.name === 'string' && typeof a.browser_download_url === 'string' ? [{ name: a.name, url: a.browser_download_url }] : [],
  );
  return { tag: body.tag_name, assets };
}

/** The promoted release this post-promotion run checks (post-promotion.yml sets these from the dispatch). */
export function promoted(): { tag: string; version: string } {
  const tag = process.env.BEAMTALK_UAT_PROMOTED_TAG;
  const version = process.env.BEAMTALK_UAT_PROMOTED_VERSION;
  if (!tag || !version) {
    throw new Error('J1 unflagged checks a promotion: set BEAMTALK_UAT_PROMOTED_TAG and BEAMTALK_UAT_PROMOTED_VERSION (post-promotion.yml does)');
  }
  return { tag, version };
}

/** Executables named `name` directly under a `bin/` directory below `root` (relative paths). */
export function binariesNamed(files: string[], name: string): string[] {
  return files.filter((f) => {
    const parts = f.split('/');
    return parts.at(-1) === name && parts.at(-2) === 'bin';
  });
}
