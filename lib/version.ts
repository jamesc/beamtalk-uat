// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Versions: semver precedence, the version in `beamtalk --version`, and from which release on a
 * contract holds. Pure functions, apart from lib/registry.ts, which only isolated tests may import.
 */

// ── semver (just enough: precedence per semver.org § 11, build metadata ignored) ──

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

export function parseSemver(v: string): Semver {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) throw new Error(`not a semantic version: ${JSON.stringify(v)}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

export function compareSemver(a: string | Semver, b: string | Semver): number {
  const x = typeof a === 'string' ? parseSemver(a) : a;
  const y = typeof b === 'string' ? parseSemver(b) : b;
  for (const k of ['major', 'minor', 'patch'] as const) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  // A pre-release sorts before its release.
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * The candidate's version from `beamtalk --version` (`beamtalk 0.6.0-edge+afff161 (2026-11-27)`).
 * This, not the release tag, is what `min-beamtalk` is compared with: an `edge` or
 * `nightly` selector has no version in its tag.
 */
export function candidateVersion(versionLine: string): string {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(versionLine);
  if (!m) throw new Error(`cannot read a version from ${JSON.stringify(versionLine)}`);
  return m[1]!;
}

/**
 * Is the toolchain of `versionLine` (`beamtalk --version`) of release `since` or newer? For a
 * contract that a release introduced: an older one is held to what it promised then. Only the
 * release number counts, as for a perf baseline's floor (lib/perf.ts `baselineUnavailable`): a
 * `0.12.0-edge` is built from the same line as 0.12.0. A line with no version throws.
 */
export function releasedSince(versionLine: string, since: string): boolean {
  return compareSemver(candidateVersion(versionLine).replace(/[-+].*$/, ''), since) >= 0;
}
