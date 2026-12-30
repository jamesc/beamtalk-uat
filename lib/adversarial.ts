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
import { existsSync, readdirSync, statSync } from 'node:fs';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Uat } from './index.ts';
import { scaffold, snapshot } from './project.ts';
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

/**
 * A local registry index. By default a local directory (`BEAMTALK_REGISTRY` reads it in place,
 * no cache). With `git: true`, the index is committed and served as a local bare repository:
 * the result is its `file://` URL, which the toolchain clones into its registry cache
 * (`BEAMTALK_REGISTRY_CACHE_DIR`) and refreshes, as it does the real index.
 */
export async function localRegistry(uat: Uat, files: IndexFile[], opts: { dir?: string; git?: boolean } = {}): Promise<string> {
  const dir = opts.dir ?? join(uat.env.root, 'registry');
  await mkdir(join(dir, 'packages'), { recursive: true });
  for (const f of files) await writeFile(join(dir, 'packages', f.file), f.toml);
  if (!opts.git) return dir;
  await git(uat, dir, ['init', '-q']);
  await git(uat, dir, ['add', '-A']);
  await git(uat, dir, ['commit', '-q', '-m', 'index']);
  const bare = `${dir}.git`;
  await git(uat, uat.env.root, ['clone', '-q', '--bare', dir, bare]);
  return pathToFileURL(bare).href;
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
 * `n` generated classes in `<dir>/src/gen<i>.bt`, so a build takes long enough to interrupt
 * mid-compile. `variant` changes every method body: building variant 1, then writing
 * variant 2, gives an incremental build that recompiles every file.
 */
export async function generateClasses(dir: string, n: number, variant: number): Promise<void> {
  await mkdir(join(dir, 'src'), { recursive: true });
  await Promise.all(
    Array.from({ length: n }, (_, i) =>
      writeFile(
        join(dir, 'src', `gen${i}.bt`),
        `// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// Generated (BT-5319).\nObject subclass: Gen${i}\n\n  /// A value.\n  value => ${i * 1000 + variant}\n\n  /// Twice x, shifted.\n  double: x => x * 2 + ${variant}\n`,
      ),
    ),
  );
}

/**
 * path -> sha256 of a project's compiled output in `_build/dev/ebin`: the `.beam`, `.core` and
 * `.app` files. The toolchain's own `.beamtalk-*` caches there are left out: they record where
 * the project is, so two copies of one project never agree on them.
 */
export async function compiledOutput(project: string): Promise<Record<string, string>> {
  const all = await snapshot(join(project, '_build', 'dev', 'ebin'));
  return Object.fromEntries(Object.entries(all).filter(([f]) => !f.startsWith('.beamtalk-')));
}

/** The step timeout for a build of a CLASSES-class project. */
export const BUILD = { timeoutMs: 180_000 };
/** Enough generated classes that a build is still compiling well after it says so, on every runner. */
export const CLASSES = 150;

/**
 * A clean build of `project`'s sources in a sibling copy (`<work>/clean`): what any finished,
 * interrupted or recovered build of the same sources must equal. A failed build throws.
 */
export async function cleanBuildOf(uat: Uat, project: string): Promise<Record<string, string>> {
  const clean = join(uat.env.work, 'clean');
  await cp(join(project, 'src'), join(clean, 'src'), { recursive: true });
  await cp(join(project, 'beamtalk.toml'), join(clean, 'beamtalk.toml'));
  // The build puts the README beside the compiled files (BT-7474), so it's an input like the sources.
  const readme = join(project, 'README.md');
  if (existsSync(readme)) await cp(readme, join(clean, 'README.md'));
  const r = await uat.bt(['build'], { cwd: clean, timeoutMs: 150_000 });
  if (r.code !== 0) throw new Error(`the clean build of ${project}'s sources failed\n${out(r)}`);
  return compiledOutput(clean);
}

/**
 * A condition for lib/signals.ts `interruptWhen` (BT-5723): the build has written a generated
 * class's `.beam` (`gen<n>.beam`) since this was called, so it is mid-way through writing its
 * output. An event, not a fixed delay after `Compiling`: it holds on a slow runner and a fast one
 * alike. On 0.7.0-edge (linux, 150 classes) the `.core` files are written before `Compiling` is
 * printed, then the `.beam` files land steadily over ~0.7 s; this fires at the first of them.
 * Each file is compared with its own identity when this was called (mtime, size and inode: the
 * toolchain writes by rename, so a rewrite is a new inode even within one coarse mtime tick),
 * never with the wall clock.
 */
export function beamRewritten(project: string): (s?: unknown) => boolean {
  const ebin = join(project, '_build', 'dev', 'ebin');
  const ids = (): Map<string, string> => {
    const out = new Map<string, string>();
    let names: string[];
    try {
      names = readdirSync(ebin);
    } catch {
      return out; // no ebin yet
    }
    for (const f of names) {
      if (!/(^|@)gen\d+\.beam$/.test(f)) continue;
      try {
        const st = statSync(join(ebin, f));
        out.set(f, `${st.mtimeMs}:${st.size}:${st.ino}`);
      } catch {
        // replaced between the listing and the stat: the next poll sees it
      }
    }
    return out;
  };
  const before = ids();
  return () => [...ids()].some(([f, id]) => before.get(f) !== id);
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
