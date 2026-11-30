// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Local-only git and registry fixtures for the deps, publish and registry contracts
// (BT-5316). Nothing here reaches the network, the real registry index or any real
// repository: remotes are bare repositories under the test's sandbox, the registry is a
// directory of `packages/<name>.toml`, and every `beamtalk` call that could consult a
// registry sets BEAMTALK_REGISTRY to such a directory. Not a test file.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, scaffold, type RunResult, type Uat } from '../../lib/index.ts';

/** `file://` URL of a local path, in the form git and beamtalk both accept. */
export const fileUrl = (path: string): string => pathToFileURL(path).href;

/** A git identity for the sandbox (its HOME has no gitconfig): `publish` makes an annotated tag. */
export const IDENT = {
  GIT_AUTHOR_NAME: 'uat',
  GIT_AUTHOR_EMAIL: 'uat@example.invalid',
  GIT_COMMITTER_NAME: 'uat',
  GIT_COMMITTER_EMAIL: 'uat@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
};

/** `git <args>` in `cwd` inside the sandbox; fails the test on a non-zero exit. */
export async function git(uat: Uat, cwd: string, ...args: string[]): Promise<RunResult> {
  const r = await uat.run('git', ['-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, env: IDENT });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}) in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  return r;
}

/**
 * A scaffolded library `name`, committed on `main` (and tagged `tag` when given), pushed to a
 * bare repository next to it. Returns the working copy, the bare repository and its URL.
 */
export async function packageWithRemote(uat: Uat, name: string, opts: { tag?: string } = {}): Promise<{ dir: string; bare: string; url: string }> {
  const dir = await scaffold(uat, name);
  const bare = join(uat.env.work, `${name}.git`);
  await git(uat, uat.env.work, 'init', '--bare', '-q', bare);
  await git(uat, dir, 'init', '-q');
  await git(uat, dir, 'add', '-A');
  await git(uat, dir, 'commit', '-q', '-m', 'init');
  await git(uat, dir, 'remote', 'add', 'origin', fileUrl(bare));
  await git(uat, dir, 'push', '-q', 'origin', 'main');
  if (opts.tag) {
    await git(uat, dir, 'tag', opts.tag);
    await git(uat, dir, 'push', '-q', 'origin', opts.tag);
  }
  return { dir, bare, url: fileUrl(bare) };
}

/** Commit a change to `dir` and push it to `origin main`; returns the new commit's full SHA. */
export async function pushChange(uat: Uat, dir: string): Promise<string> {
  await writeFile(join(dir, 'CHANGES.md'), `change ${Date.now()}\n`);
  await git(uat, dir, 'add', '-A');
  await git(uat, dir, 'commit', '-q', '-m', 'change');
  await git(uat, dir, 'push', '-q', 'origin', 'main');
  return (await git(uat, dir, 'rev-parse', 'HEAD')).stdout.trim();
}

export interface IndexEntry {
  name: string;
  version: string;
  git: string;
  tag: string;
}

/** A local-directory registry index with the given packages (`packages/<name>.toml`). */
export async function registryDir(uat: Uat, entries: IndexEntry[], name = 'registry'): Promise<string> {
  const dir = join(uat.env.work, name);
  await mkdir(join(dir, 'packages'), { recursive: true });
  await writeFile(join(dir, 'packages', '.keep'), '');
  for (const e of entries) {
    await writeFile(
      join(dir, 'packages', `${e.name}.toml`),
      `name = "${e.name}"\n\n[[versions]]\nversion = "${e.version}"\ngit = "${e.git}"\ntag = "${e.tag}"\n`,
    );
  }
  return dir;
}

/** The text of a file, for before/after comparisons of manifests and lock files. */
export const text = (path: string): Promise<string> => readFile(path, 'utf8');

/** Run `beamtalk` against the local registry `reg`, never the default index. */
export function btWithRegistry(uat: Uat, reg: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<RunResult> {
  return uat.bt(args, { cwd, env: { BEAMTALK_REGISTRY: reg, ...IDENT }, timeoutMs });
}

/** Assert a `beamtalk` result is a success, with the output in the message. */
export function ok(r: RunResult): void {
  expect(r.code, r.stdout + r.stderr).toBe(0);
}
