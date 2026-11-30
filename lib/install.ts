// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * What J1 needs to drive the documented installer against the candidate: the channel
 * flag for the tag under test, and the resolve artifact (manifest + the verified archive).
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { Manifest, type TargetName } from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import type { Uat } from './index.ts';
import { uatDir } from './toolchain.ts';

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
