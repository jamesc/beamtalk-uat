// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * J8's upgrade path (ADR 0154 § 6, BT-5324): which published release is "the previous
 * release" of a candidate, and what that release published for this host.
 *
 * The previous release is a stable (non-draft, non-prerelease) `vX.Y.Z` release:
 * - for a rolling candidate (`edge`, `nightly`), the newest stable release: the one a user
 *   upgrades from when they move to the rolling build;
 * - for a tagged candidate, the newest stable release older than it by semver. A candidate
 *   that is a pre-release is not yet `latest`, so this is the release users have; the weekly
 *   run on `latest` gets the one before it.
 *
 * Looking it up avoids the REST API (60 anonymous requests an hour per IP, and the gate legs
 * have no token) where it can: `releases/latest` on github.com is a redirect to the newest stable
 * tag, and that is the answer whenever it is not the candidate itself (every edge, nightly and
 * release-candidate run). Only the weekly run on `latest` lists the releases through the API.
 * `BEAMTALK_UAT_PREVIOUS_TAG` pins it (a local run, or to reproduce a red), skipping the lookup.
 */
import type { Channel, TargetName } from '../schemas/index.ts';
import { RELEASES, RELEASES_API, UNFLAGGED_INSTALLER } from './install.ts';

export interface PublishedRelease {
  tag: string;
  draft: boolean;
  prerelease: boolean;
}

interface Semver {
  major: number;
  minor: number;
  patch: number;
  /** The pre-release part (`edge` in `0.6.0-edge`), without the build metadata. */
  pre?: string;
}

/** `X.Y.Z[-pre][+build]` (a leading `v` allowed), or undefined. */
export function parseSemver(v: string): Semver | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] };
}

/** Semver precedence: negative when a < b. A pre-release sorts before its release. */
export function compareSemver(a: Semver, b: Semver): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] - b[k];
  if (a.pre === b.pre) return 0;
  if (a.pre === undefined) return 1;
  if (b.pre === undefined) return -1;
  const pa = a.pre.split('.');
  const pb = b.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The candidate J8 upgrades to: its channel, tag and version (the resolve manifest's). */
export interface UpgradeCandidate {
  channel: Channel;
  tag: string;
  version: string;
}

/**
 * The previous release of `cand` among `releases` (see the module comment), or undefined
 * when there is none: a first release has nothing to upgrade from.
 */
export function previousRelease(cand: UpgradeCandidate, releases: PublishedRelease[]): string | undefined {
  const stable = releases
    .filter((r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag) && r.tag !== cand.tag)
    .map((r) => ({ tag: r.tag, v: parseSemver(r.tag)! }))
    .sort((x, y) => compareSemver(y.v, x.v));
  if (cand.channel !== 'release') return stable[0]?.tag;
  const cv = parseSemver(cand.version) ?? parseSemver(cand.tag);
  if (!cv) throw new Error(`candidate ${cand.tag} has no semver version (${JSON.stringify(cand.version)})`);
  return stable.find((r) => compareSemver(r.v, cv) < 0)?.tag;
}

/**
 * Every release of jamesc/beamtalk, from the REST API: anonymous, or with `token` for the
 * rate limit. Pages through the listing (100 a page) until a short page.
 */
export async function listReleases(token?: string, fetchImpl: typeof fetch = fetch): Promise<PublishedRelease[]> {
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'beamtalk-uat' };
  if (token) headers.authorization = `Bearer ${token}`;
  const out: PublishedRelease[] = [];
  for (let page = 1; page <= 20; page++) {
    const url = `${RELEASES_API}?per_page=100&page=${page}`;
    const res = await fetchImpl(url, { headers });
    if (!res.ok) throw new Error(`GET ${url}: ${res.status} ${await res.text().catch(() => '')}`.trim());
    const body = (await res.json()) as Array<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown }>;
    if (!Array.isArray(body)) throw new Error(`GET ${url}: not a list of releases`);
    for (const r of body) {
      if (typeof r.tag_name !== 'string') continue;
      out.push({ tag: r.tag_name, draft: r.draft === true, prerelease: r.prerelease === true });
    }
    if (body.length < 100) break;
  }
  return out;
}

/**
 * A failure to read what GitHub published (the network, an outage, the API rate limit): not
 * a toolchain red. J8 classes it `infra`; every other error keeps its default class.
 */
export class ReleaseLookupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ReleaseLookupError';
  }
}

/**
 * The newest stable release's tag, from github.com's `releases/latest` redirect (a web page,
 * not the rate-limited REST API).
 */
export async function latestStableTag(fetchImpl: typeof fetch = fetch): Promise<string> {
  const url = `${RELEASES}/latest`;
  const res = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': 'beamtalk-uat' } });
  const location = res.headers.get('location') ?? '';
  const m = /\/releases\/tag\/([^/?#]+)$/.exec(location);
  if (res.status < 300 || res.status >= 400 || !m) {
    throw new Error(`GET ${url}: expected a redirect to /releases/tag/<tag>, got ${res.status} ${location}`.trim());
  }
  return decodeURIComponent(m[1]!);
}

/** The previous release's tag: `BEAMTALK_UAT_PREVIOUS_TAG`, else the lookup in the module comment. */
export async function findPreviousRelease(
  cand: UpgradeCandidate,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const pinned = env.BEAMTALK_UAT_PREVIOUS_TAG?.trim();
  if (pinned) {
    if (!/^v\d+\.\d+\.\d+$/.test(pinned)) throw new Error(`BEAMTALK_UAT_PREVIOUS_TAG must be vX.Y.Z, got ${JSON.stringify(pinned)}`);
    return pinned;
  }
  const lookup = async <T>(what: () => Promise<T>): Promise<T> => {
    try {
      return await what();
    } catch (e) {
      throw new ReleaseLookupError(`looking up the previous release of ${cand.tag}: ${(e as Error).message}`, { cause: e });
    }
  };
  const latest = await lookup(() => latestStableTag(fetchImpl));
  // `latest` is the answer when it is a stable vX.Y.Z other than the candidate, and (for a
  // tagged candidate) older than it. Otherwise list them all (the weekly run on `latest`).
  if (previousRelease(cand, [{ tag: latest, draft: false, prerelease: false }]) === latest) return latest;
  const all = await lookup(() => listReleases(env.GH_TOKEN || env.GITHUB_TOKEN || undefined, fetchImpl));
  return previousRelease(cand, all);
}

/** The toolchain archive a tagged release publishes for `target`: `beamtalk-<ver>-<platform>.<ext>`. */
export function archiveName(tag: string, target: TargetName): string {
  const v = parseSemver(tag);
  if (!v || !/^v\d/.test(tag)) throw new Error(`not a release tag: ${JSON.stringify(tag)}`);
  return `beamtalk-${tag.slice(1)}-${target}.${target.startsWith('windows') ? 'zip' : 'tar.gz'}`;
}

/** Where a tagged release's asset (and, with `.sha256`, its published checksum) is downloaded from. */
export function assetUrl(tag: string, name: string): string {
  return `${RELEASES}/download/${tag}/${name}`;
}

/**
 * The documented installer (docs/installation: `curl -fsSL https://beamtalk.dev/install.sh |
 * sh -s -- --version vX.Y.Z`, or `--nightly` / `--edge`): the Pages copy, which tracks main.
 * J8 uses it for both installs because it is how a user pins a version and upgrades; the
 * installer attached to the candidate is J1's (and v0.6.0 attaches none, BT-5375).
 */
export const DOCUMENTED_INSTALLER = UNFLAGGED_INSTALLER;

/** The `+<sha>` build suffix of a version string (`0.6.0-edge+4ca00b3` -> `4ca00b3`). */
export const buildSha = (v: string): string | undefined => /\+([0-9a-f]{7,40})\b/.exec(v)?.[1];
