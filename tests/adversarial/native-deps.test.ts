// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: native git dependencies follow beamtalk.lock (BT-6129, uat gap G16; the in-repo
// source is crates/beamtalk-cli/tests/cli/cli_native_deps.rs). `[native.dependencies]` git
// sources are OTP apps that rebar3 fetches; beamtalk.lock, not the branch tip, decides the commit:
//
//   - a pin holds while the manifest is unchanged, a changed branch re-resolves only that
//     dependency, and `deps update` moves it to the tip;
//   - a transitive git dependency recorded in the lock is pinned on a fresh `_build`.
//
// NOT covered: native Hex dependencies. A released binary has no way to use a local Hex
// repository (the toolchain's test hook is a debug-build-only variable), so the Hex half of the
// issue needs a user-facing way to do that first.
//
// Both tests fetch from local git remotes (`file://`), so they are isolated members
// (`isolated = "adv"`, @thirdparty @adv), run only in j9.yml's no-secret jobs. Every command
// carries registryEnv: no route to the network.

import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { localRegistry, out, registryEnv } from '../../lib/adversarial.ts';
import { expect, scaffold, test, writeSource, type Uat } from '../../lib/index.ts';

const ISOLATED = { tag: ['@thirdparty', '@adv'] };

/** A git command with a fixed identity, so commits work under the test's empty HOME. */
async function git(uat: Uat, cwd: string, args: string[]): Promise<string> {
  const r = await uat.run('git', ['-c', 'user.name=beamtalk-uat', '-c', 'user.email=uat@invalid', '-c', 'commit.gpgsign=false', ...args], { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}\n${out(r)}`);
  return r.stdout.trim();
}

/** Commit a new `version/0` for the OTP app `name` on the current branch; its commit. */
async function commitVersion(uat: Uat, repo: string, name: string, version: string): Promise<string> {
  await writeSource(repo, `src/${name}.erl`, `-module(${name}).\n-export([version/0]).\nversion() -> "${version}".\n`);
  await git(uat, repo, ['add', '-A']);
  await git(uat, repo, ['commit', '-q', '-m', version]);
  return git(uat, repo, ['rev-parse', 'HEAD']);
}

/** A git repository holding a minimal OTP app `name` (on `main`), whose `version/0` returns `version`. */
async function appRepo(uat: Uat, name: string, version: string, deps = ''): Promise<{ dir: string; url: string; sha: string }> {
  const dir = join(uat.env.root, 'repos', name);
  await writeSource(dir, `src/${name}.app.src`, `{application, ${name}, [{vsn, "0.1.0"}, {applications, [kernel, stdlib]}]}.\n`);
  await writeSource(dir, 'rebar.config', `{deps, [${deps}]}.\n`);
  await git(uat, dir, ['init', '-q', '-b', 'main']);
  const sha = await commitVersion(uat, dir, name, version);
  return { dir, url: pathToFileURL(dir).href, sha };
}

/** A native git dependency line of `[native.dependencies]`. */
const nativeDep = (name: string, url: string, branch: string): string => `${name} = { git = ${JSON.stringify(url)}, branch = ${JSON.stringify(branch)} }`;

/** Replace the project's `[native.dependencies]` with `deps`. */
async function setNativeDeps(project: string, deps: string[]): Promise<void> {
  const text = await readFile(join(project, 'beamtalk.toml'), 'utf8');
  const base = text.replace(/\n*\[native\.dependencies\][\s\S]*$/, '\n');
  await writeSource(project, 'beamtalk.toml', `${base}\n[native.dependencies]\n${deps.join('\n')}\n`);
}

/** The version string compiled into the checked-out dependency in `_build`. */
async function checkedOut(project: string, name: string): Promise<string> {
  const src = await readFile(join(project, '_build', 'dev', 'native', 'default', 'lib', name, 'src', `${name}.erl`), 'utf8');
  return src.split('"')[1]!;
}

/** name -> locked commit, from `[[native_package]]` in beamtalk.lock. */
async function lockedShas(project: string): Promise<Record<string, string>> {
  const lock = parseToml(await readFile(join(project, 'beamtalk.lock'), 'utf8')) as { native_package?: { name: string; sha: string }[] };
  return Object.fromEntries((lock.native_package ?? []).map((p) => [p.name, p.sha]));
}

test('native git dependencies follow beamtalk.lock: a pin holds, a changed branch re-resolves only that dependency, deps update moves it (BT-6129)', ISOLATED, async ({ uat }) => {
  const env = registryEnv(uat, await localRegistry(uat, []));
  const build = async (project: string, what: string) => {
    const r = await uat.bt(['build'], { cwd: project, env, timeoutMs: 240_000 });
    expect(r.code, `${what}\n${out(r)}`).toBe(0);
  };
  const foo = await uat.step('two OTP apps as local git remotes; foo also has a branch "next"', async () => {
    const f = await appRepo(uat, 'foo', 'v1');
    await git(uat, f.dir, ['checkout', '-q', '-b', 'next']);
    const next = await commitVersion(uat, f.dir, 'foo', 'next');
    await git(uat, f.dir, ['checkout', '-q', 'main']);
    return { ...f, next };
  });
  const baz = await appRepo(uat, 'baz', 'baz1');
  const project = await scaffold(uat, 'app');
  const deps = (fooBranch: string) => [nativeDep('foo', foo.url, fooBranch), nativeDep('baz', baz.url, 'main')];

  await uat.step('the first build resolves the branches and records their commits', async () => {
    await setNativeDeps(project, deps('main'));
    await build(project, 'first build');
    expect(await checkedOut(project, 'foo')).toBe('v1');
    expect(await checkedOut(project, 'baz')).toBe('baz1');
    expect(await lockedShas(project)).toEqual({ foo: foo.sha, baz: baz.sha });
    expect(await readFile(join(project, 'beamtalk.lock'), 'utf8')).toContain('reference = "branch:main"');
  });
  const v2 = await uat.step('main moves on, the manifest does not: the lock pin holds', async () => {
    const sha = await commitVersion(uat, foo.dir, 'foo', 'v2');
    await build(project, 'build after main moved');
    expect(await checkedOut(project, 'foo')).toBe('v1');
    expect((await lockedShas(project)).foo).toBe(foo.sha);
    return sha;
  });
  await uat.step('switching foo to branch next re-resolves foo; baz stays on its locked commit though its main moved', async () => {
    await commitVersion(uat, baz.dir, 'baz', 'baz2');
    await setNativeDeps(project, deps('next'));
    await build(project, 'build on branch next');
    expect(await checkedOut(project, 'foo')).toBe('next');
    expect(await checkedOut(project, 'baz')).toBe('baz1');
    expect(await lockedShas(project)).toEqual({ foo: foo.next, baz: baz.sha });
  });
  await uat.step('back to main: foo re-resolves to the current tip', async () => {
    await setNativeDeps(project, deps('main'));
    await build(project, 'build back on main');
    expect(await checkedOut(project, 'foo')).toBe('v2');
    expect((await lockedShas(project)).foo).toBe(v2);
  });
  await uat.step('main moves again: still pinned until deps update, which moves the lock to the tip', async () => {
    const v3 = await commitVersion(uat, foo.dir, 'foo', 'v3');
    await build(project, 'build after main moved again');
    expect(await checkedOut(project, 'foo')).toBe('v2');
    const r = await uat.bt(['deps', 'update'], { cwd: project, env, timeoutMs: 240_000 });
    expect(r.code, out(r)).toBe(0);
    await build(project, 'build after deps update');
    expect(await checkedOut(project, 'foo')).toBe('v3');
    expect((await lockedShas(project)).foo, 'the lock holds the new tip').toBe(v3);
    expect(v3).not.toBe(v2);
  });
});

test('a transitive native git dependency recorded in beamtalk.lock is pinned on a fresh _build (BT-6129)', ISOLATED, async ({ uat }) => {
  const env = registryEnv(uat, await localRegistry(uat, []));
  const build = async (project: string, what: string) => {
    const r = await uat.bt(['build'], { cwd: project, env, timeoutMs: 240_000 });
    expect(r.code, `${what}\n${out(r)}`).toBe(0);
  };
  const bar = await uat.step('bar, and foo which depends on bar (main), as local git remotes', () => appRepo(uat, 'bar', 'bar1'));
  const foo = await appRepo(uat, 'foo', 'foo1', `{bar, {git, ${JSON.stringify(bar.url)}, {branch, "main"}}}`);
  const project = await scaffold(uat, 'app');
  await setNativeDeps(project, [nativeDep('foo', foo.url, 'main')]);
  await uat.step('the first build locks the transitive dependency bar', async () => {
    await build(project, 'first build');
    expect(await checkedOut(project, 'bar')).toBe('bar1');
    expect((await lockedShas(project)).bar).toBe(bar.sha);
  });
  await uat.step('bar moves on and _build is removed: the rebuild still gets the locked commit', async () => {
    await commitVersion(uat, bar.dir, 'bar', 'bar2');
    await rm(join(project, '_build'), { recursive: true, force: true });
    await build(project, 'build on a fresh _build');
    expect(await checkedOut(project, 'bar')).toBe('bar1');
    expect((await lockedShas(project)).bar).toBe(bar.sha);
  });
});
