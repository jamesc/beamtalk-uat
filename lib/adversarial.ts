// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Helpers for the adversarial layer (BT-5319, ADR 0154 § 7): hostile input, built locally.
 *
 * Nothing here talks to a real service. A malicious registry is a local-directory index
 * ({@link localRegistry}, read in place by the toolchain) whose entries point at local git
 * repositories ({@link bareRemote}, `file://` URLs). Every command a test runs against one
 * carries {@link registryEnv}: the index, a private registry cache and every proxy variable
 * at a dead port, so a fetch the toolchain makes anywhere else fails instead of reaching
 * the network.
 *
 * Injection payloads are a tiny Node script ({@link payload}) that writes a marker file when
 * run: `node` is on PATH wherever the harness runs, on every target, so a payload that the
 * toolchain is tricked into executing leaves evidence on Windows as well as on POSIX. The
 * test then asserts the marker does not exist.
 *
 * A test that uses {@link localRegistry} or {@link bareRemote} feeds the toolchain a malicious
 * registry: it must be an isolated member (`isolated = "adv"` in targets.toml, tagged
 * `@thirdparty` `@adv`), run only in j9.yml's no-secret jobs (tests/harness/j3.test.ts).
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Uat } from './index.ts';
import { scaffold } from './project.ts';
import { deadProxyEnv } from './registry.ts';
import type { RunResult } from './proc.ts';

/** `exit N`, stdout and stderr: the message for an assertion on a command. */
export const out = (r: RunResult): string => `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

/** A git command with a fixed identity, so commits work under the test's empty HOME. */
async function git(uat: Uat, cwd: string, args: string[]): Promise<RunResult> {
  const r = await uat.run('git', ['-c', 'user.name=beamtalk-uat', '-c', 'user.email=uat@invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}\n${out(r)}`);
  return r;
}

/**
 * A Beamtalk package as a local git repository (the "remote" a registry entry points at):
 * `beamtalk new <name>` in `dir`, `edit` applied to it, committed and tagged `tag`.
 * Returns the checkout and its `file://` URL.
 */
export async function bareRemote(
  uat: Uat,
  name: string,
  opts: { tag?: string; edit?: (dir: string) => Promise<void> } = {},
): Promise<{ dir: string; url: string; tag: string }> {
  const tag = opts.tag ?? 'v0.1.0';
  const dir = await scaffold(uat, name);
  await opts.edit?.(dir);
  await git(uat, dir, ['init', '-q']);
  await git(uat, dir, ['add', '-A']);
  await git(uat, dir, ['commit', '-q', '-m', `${name} ${tag}`]);
  await git(uat, dir, ['tag', tag]);
  return { dir, url: pathToFileURL(dir).href, tag };
}

/** One `packages/<file>.toml` of a local index, written verbatim (it may be malformed on purpose). */
export interface IndexFile {
  file: string;
  toml: string;
}

/** A registry index entry in the index's own format, with values TOML-quoted. */
export function indexEntry(name: string, version: { version?: string; git: string; tag: string }): string {
  return `name = ${JSON.stringify(name)}\n\n[[versions]]\nversion = ${JSON.stringify(version.version ?? '0.1.0')}\ngit = ${JSON.stringify(version.git)}\ntag = ${JSON.stringify(version.tag)}\n`;
}

/** A local-directory registry index (`BEAMTALK_REGISTRY` reads a local directory in place). */
export async function localRegistry(uat: Uat, files: IndexFile[], dir = join(uat.env.root, 'registry')): Promise<string> {
  await mkdir(join(dir, 'packages'), { recursive: true });
  for (const f of files) await writeFile(join(dir, 'packages', f.file), f.toml);
  return dir;
}

/**
 * The environment of a command that uses the local index `index`: the index, a private
 * registry cache, and no route to the network (every proxy variable at a dead port).
 */
export function registryEnv(uat: Uat, index: string, deadPort = 9): Record<string, string> {
  return {
    ...deadProxyEnv(deadPort),
    BEAMTALK_REGISTRY: index,
    BEAMTALK_REGISTRY_CACHE_DIR: join(uat.env.root, 'registry-cache'),
  };
}

/**
 * A payload: a Node script that, when run, writes `marker`. `command` is how to run it
 * (`node <script>`); `ext` is the same command in git's `ext::` syntax (`% ` is a space).
 * The marker's directory is created up front, so a payload that runs always leaves it.
 */
export async function payload(uat: Uat, label: string): Promise<{ marker: string; command: string; ext: string }> {
  const dir = join(uat.env.root, 'marks');
  await mkdir(dir, { recursive: true });
  const marker = join(dir, `${label}.pwned`);
  const script = join(dir, `${label}.js`);
  await writeFile(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'payload ran\\n');\n`);
  const fwd = script.replace(/\\/g, '/');
  if (/\s/.test(fwd)) throw new Error(`payload path has whitespace, which the payload syntax cannot carry: ${fwd}`);
  return { marker, command: `node ${fwd}`, ext: `ext::node% ${fwd}` };
}

/** Every payload marker that exists under the test's `marks/` directory (empty: nothing ran). */
export async function payloadsThatRan(uat: Uat): Promise<string[]> {
  const dir = join(uat.env.root, 'marks');
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((f) => f.endsWith('.pwned')).sort();
}

/**
 * May this machine run `release --output /` (`C:\\` on Windows)? Only a disposable GitHub-hosted
 * runner (`CI` set AND `RUNNER_ENVIRONMENT=github-hosted`): never a self-hosted runner or a
 * developer's machine, where a toolchain that stopped refusing it could do real damage
 * (owner decision, BT-5319).
 */
export function mayTargetFilesystemRoot(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.CI && env.CI !== 'false' && env.RUNNER_ENVIRONMENT === 'github-hosted';
}
