// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The registry index as J9 (downstream canaries, ADR 0154 § 6) reads it: every
 * `packages/*.toml` in github.com/jamesc/beamtalk-registry, so a newly published package
 * is covered with no uat edit.
 *
 * Pure functions here (parse, pick the latest tag, `min-beamtalk`, sharding) are what
 * the harness self-tests cover; the clone itself is in {@link cloneIndex}.
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse } from 'smol-toml';
import { candidateVersion, compareSemver } from './version.ts';
import { IndexPackage, Lockfile, type IndexVersion } from '../schemas/index.ts';

export { candidateVersion, compareSemver, parseSemver, type Semver } from './version.ts';

export const DEFAULT_REGISTRY = 'https://github.com/jamesc/beamtalk-registry.git';

/** `BEAMTALK_UAT_REGISTRY`: another index (a git URL, or a local directory for development). */
export const registrySource = (): string => process.env.BEAMTALK_UAT_REGISTRY || DEFAULT_REGISTRY;

// ── the index ─────────────────────────────────────────────────────────────

/** Parse one `packages/<file>.toml`. The file name must match the package name. */
export function parsePackage(file: string, text: string): IndexPackage {
  let pkg: IndexPackage;
  try {
    pkg = IndexPackage.parse(parse(text));
  } catch (e) {
    throw new Error(`registry index ${file}: ${(e as Error).message}`);
  }
  const stem = basename(file).replace(/\.toml$/, '');
  if (stem !== pkg.name) throw new Error(`registry index ${file}: file name does not match package name ${JSON.stringify(pkg.name)}`);
  return pkg;
}

export interface Index {
  /** Every valid package, sorted by name. */
  packages: IndexPackage[];
  /** Entries J9 cannot read (`packages/<file>`: why). One bad entry must not stop the rest. */
  invalid: { file: string; error: string }[];
}

/** Every package in an index checkout. */
export async function loadIndex(dir: string): Promise<Index> {
  const pkgDir = join(dir, 'packages');
  const files = (await readdir(pkgDir)).filter((f) => f.endsWith('.toml')).sort();
  if (files.length === 0) throw new Error(`registry index at ${dir} has no packages/*.toml`);
  const out: Index = { packages: [], invalid: [] };
  for (const f of files) {
    try {
      out.packages.push(parsePackage(f, await readFile(join(pkgDir, f), 'utf8')));
    } catch (e) {
      out.invalid.push({ file: f, error: (e as Error).message.slice(0, 1000) });
    }
  }
  return out;
}

/** The highest version in the index entry: that is the package's latest tag. */
export function latestVersion(pkg: IndexPackage): IndexVersion {
  return [...pkg.versions].sort((a, b) => compareSemver(b.version, a.version))[0]!;
}

/**
 * Why J9 skips this tag on `candidate`, or undefined to test it: a tag whose index entry
 * declares a `min-beamtalk` newer than the candidate is skipped, with a note (ADR § 10).
 * A pre-release candidate (`0.7.0-edge+abc`) precedes `0.7.0`, per semver.
 */
export function minBeamtalkSkip(v: IndexVersion, candidate: string): string | undefined {
  const min = v['min-beamtalk'];
  if (!min) return undefined;
  if (compareSemver(min, candidate) <= 0) return undefined;
  return `index entry for ${v.tag} declares min-beamtalk = "${min}", newer than the candidate ${candidate}`;
}

/** `"2/4"` -> `{ index: 2, total: 4 }`. Empty means the whole index. */
export function parseShard(spec: string | undefined): { index: number; total: number } {
  if (!spec) return { index: 1, total: 1 };
  const m = /^(\d+)\/(\d+)$/.exec(spec.trim());
  const index = Number(m?.[1]);
  const total = Number(m?.[2]);
  if (!m || total < 1 || index < 1 || index > total) throw new Error(`bad J9 shard ${JSON.stringify(spec)}: expected i/n with 1 <= i <= n`);
  return { index, total };
}

/** This shard's packages: round-robin over the name-sorted index, so every package lands in exactly one shard. */
export function shardPackages<T extends { name: string }>(pkgs: T[], spec: string | undefined): T[] {
  const { index, total } = parseShard(spec);
  return [...pkgs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).filter((_, i) => i % total === index - 1);
}

/**
 * What edge-hourly keys on: the candidate's version (`0.6.0-edge+afff161`), the commit it
 * names (`afff161`, which the `uat/edge/<version>` status goes on) and the name of the
 * marker artifact that says "this edge was tested" (artifact names allow no `+`/`/`).
 */
export function edgeIdentity(versionLine: string): { version: string; commit: string; marker: string } {
  const version = candidateVersion(versionLine);
  const commit = /\+(?:.*\.)?([0-9a-f]{7,40})$/.exec(version)?.[1];
  if (!commit) throw new Error(`edge version ${JSON.stringify(version)} names no commit (+<sha>)`);
  return { version, commit, marker: `edge-hourly-tested-${version.replace(/[^A-Za-z0-9._-]/g, '_')}` };
}

/**
 * `BEAMTALK_UAT_REGISTRY_REF`: the index commit every J9 shard of a run tests. The resolve
 * job reads it once (`git ls-remote`), so shards that clone at different moments still
 * split the same package list.
 */
export const registryRef = (): string | undefined => {
  const ref = process.env.BEAMTALK_UAT_REGISTRY_REF?.trim();
  if (!ref) return undefined;
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error(`BEAMTALK_UAT_REGISTRY_REF must be a 40-hex commit, got ${JSON.stringify(ref)}`);
  return ref;
};

/** The commit `git ls-remote <url> HEAD` names. */
export function lsRemoteHead(out: string): string {
  const m = /^([0-9a-f]{40})\tHEAD$/m.exec(out);
  if (!m) throw new Error(`git ls-remote printed no HEAD: ${JSON.stringify(out.slice(0, 200))}`);
  return m[1]!;
}

// ── J3: a consumer project's lockfile, and the network cut off ──────────────

/** Parse a `beamtalk.lock` (TOML) with the {@link Lockfile} schema. */
export function parseLockfile(text: string): Lockfile {
  return Lockfile.parse(parse(text));
}

/**
 * The environment of a machine with no route out: every proxy variable a git or HTTP
 * client reads points at `deadPort` (where nothing listens), and nothing is exempt from
 * it. J3's offline step runs with this, so a fetch the toolchain makes fails fast and
 * visibly instead of quietly succeeding.
 */
export function deadProxyEnv(deadPort: number): Record<string, string> {
  const proxy = `http://127.0.0.1:${deadPort}`;
  const env: Record<string, string> = { NO_PROXY: '', no_proxy: '' };
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    env[k] = proxy;
    env[k.toLowerCase()] = proxy;
  }
  return env;
}
