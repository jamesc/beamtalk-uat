// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk deps add` (ADR 0154 § 5, BT-5316): path, git (tag, branch, rev) and
// registry dependencies, all local: bare repositories and a directory registry in the
// sandbox. The manifest is what changes; sources are left alone.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test, type Uat } from '../../../lib/index.ts';
import { btWithRegistry, fileUrl, git, ok, packageWithRemote, registryDir, text, IDENT } from '../git-support.ts';

/** `uat.bt` with BEAMTALK_REGISTRY always pointing at the test's own sandbox registry (see registryDir), never the real index. */
const bt = (uat: Uat, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
  uat.bt(args, { ...opts, env: { BEAMTALK_REGISTRY: join(uat.env.work, 'registry'), ...IDENT } });

const manifest = (dir: string) => text(join(dir, 'beamtalk.toml'));

test('deps add --path writes a path dependency to beamtalk.toml and nothing else', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  const dep = await scaffold(uat, 'dep1');
  const before = await manifest(lib);
  const sources = await snapshot(lib, ['_build']);
  const depBefore = await snapshot(dep);
  await uat.step('beamtalk deps add dep1 --path ../dep1', async () => {
    const r = await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1'], { cwd: lib });
    ok(r);
    expect(r.stdout).toContain("Added dependency 'dep1' (path: ../dep1)");
    expect(r.stderr).toBe('');
  });
  await uat.step('only the [dependencies] table changed', async () => {
    expect(await manifest(lib)).toBe(before.replace('[dependencies]\n', '[dependencies]\ndep1 = { path = "../dep1" }\n'));
    const after = await snapshot(lib, ['_build']);
    for (const [f, h] of Object.entries(sources)) if (f !== 'beamtalk.toml') expect(after[f], `${f} must be left alone`).toBe(h);
    expect(await snapshot(dep), 'the dependency itself is not touched').toEqual(depBefore);
  });
});

test('deps add --git --tag clones the repository, writes the dependency and pins it in beamtalk.lock', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep', { tag: 'v1.0.0' });
  const sha = (await git(uat, dep.dir, 'rev-parse', 'HEAD')).stdout.trim();
  const app = await scaffold(uat, 'app');
  await uat.step('beamtalk deps add libdep --git <url> --tag v1.0.0', async () => {
    const r = await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--tag', 'v1.0.0'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain("Added dependency 'libdep'");
    expect(r.stdout).toContain(`tag: v1.0.0 @ ${sha.slice(0, 7)}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('beamtalk.toml names the git source; beamtalk.lock pins the exact commit', async () => {
    expect(await manifest(app)).toContain(`libdep = { git = "${dep.url}", tag = "v1.0.0" }`);
    const lock = await text(join(app, 'beamtalk.lock'));
    expect(lock).toContain('name = "libdep"');
    expect(lock).toContain('reference = "tag:v1.0.0"');
    expect(lock).toContain(`sha = "${sha}"`);
  });
});

test('deps add --git with --branch or --rev pins the branch head or that exact commit', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep');
  const sha = (await git(uat, dep.dir, 'rev-parse', 'HEAD')).stdout.trim();
  const byBranch = await scaffold(uat, 'bybranch');
  const byRev = await scaffold(uat, 'byrev');
  await uat.step('--branch main', async () => {
    ok(await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--branch', 'main'], { cwd: byBranch }));
    expect(await manifest(byBranch)).toContain(`libdep = { git = "${dep.url}", branch = "main" }`);
    expect(await text(join(byBranch, 'beamtalk.lock'))).toContain(`sha = "${sha}"`);
  });
  await uat.step('--rev <sha>', async () => {
    ok(await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--rev', sha], { cwd: byRev }));
    expect(await manifest(byRev)).toContain(`rev = "${sha}"`);
    expect(await text(join(byRev, 'beamtalk.lock'))).toContain(`reference = "rev:${sha}"`);
  });
});

test('deps add NAME resolves a registry dependency through the local registry, latest or --version', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep', { tag: 'v0.1.0' });
  const reg = await registryDir(uat, [{ name: 'libdep', version: '0.1.0', git: dep.url, tag: 'v0.1.0' }]);
  const latest = await scaffold(uat, 'latest');
  const pinned = await scaffold(uat, 'pinned');
  await uat.step('beamtalk deps add libdep (latest)', async () => {
    const r = await btWithRegistry(uat, reg, ['deps', 'add', 'libdep'], latest);
    ok(r);
    expect(r.stdout).toContain("Added dependency 'libdep' (registry:");
    expect(await manifest(latest)).toContain('libdep = "0.1.0"');
    const lock = await text(join(latest, 'beamtalk.lock'));
    expect(lock).toContain('name = "libdep"');
    expect(lock).toContain('version = "0.1.0"');
    expect(lock).toContain('reference = "tag:v0.1.0"');
  });
  await uat.step('beamtalk deps add libdep --version 0.1.0', async () => {
    ok(await btWithRegistry(uat, reg, ['deps', 'add', 'libdep', '--version', '0.1.0'], pinned));
    expect(await manifest(pinned)).toContain('libdep = "0.1.0"');
  });
  await uat.step('an unknown package, or a version not in the index, exits 1 and lists what is there', async () => {
    const none = await btWithRegistry(uat, reg, ['deps', 'add', 'nopkg'], latest);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("Package 'nopkg' was not found in the registry");
    expect(none.stderr).toContain('libdep');
    expect(none.stdout).toBe('');
    const other = await scaffold(uat, 'other');
    const ver = await btWithRegistry(uat, reg, ['deps', 'add', 'libdep', '--version', '9.9.9'], other);
    expect(ver.code).toBe(1);
    expect(ver.stdout).toBe('');
  });
});

test('deps add refuses a duplicate, a missing path and a bad tag with exit 1, leaving beamtalk.toml unchanged', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep', { tag: 'v1.0.0' });
  const lib = await scaffold(uat, 'lib');
  await scaffold(uat, 'dep1');
  expect((await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1'], { cwd: lib })).code).toBe(0);
  const before = await manifest(lib);
  await uat.step('the same dependency twice', async () => {
    const r = await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1'], { cwd: lib });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Dependency 'dep1' already exists in beamtalk.toml");
    expect(r.stdout).toBe('');
  });
  await uat.step('a path that does not exist', async () => {
    const r = await bt(uat, ['deps', 'add', 'bad', '--path', '../nonexistent'], { cwd: lib });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path dependency 'bad' directory does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('a tag the repository does not have', async () => {
    const r = await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--tag', 'nonexist'], { cwd: lib });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Failed to check out tag 'nonexist'");
    expect(r.stdout).toBe('');
  });
  expect(await manifest(lib)).toBe(before);
});

// Red until BT-5399 ships: the add succeeds, then every later command rejects the manifest.
test('deps add refuses a name that differs from the package\'s own name and writes nothing (BT-5399)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep', { tag: 'v1.0.0' });
  const app = await scaffold(uat, 'app');
  const before = await manifest(app);
  await uat.step('beamtalk deps add wrongname --git <url> --tag v1.0.0', async () => {
    const r = await bt(uat, ['deps', 'add', 'wrongname', '--git', dep.url, '--tag', 'v1.0.0'], { cwd: app });
    expect(r.code, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain('mismatched package name');
    expect(r.stdout).toBe('');
  });
  expect(await manifest(app)).toBe(before);
  expect(existsSync(join(app, 'beamtalk.lock'))).toBe(false);
});

test('deps add rejects flag combinations that make no sense with exit 2, and a missing manifest with exit 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  const url = fileUrl(join(uat.env.work, 'nowhere.git'));
  for (const args of [
    ['x', '--path', '../x', '--git', url],
    ['x', '--path', '../x', '--version', '1.0.0'],
    ['x', '--git', url, '--tag', 'v1', '--branch', 'main'],
  ]) {
    await uat.step(`beamtalk deps add ${args.join(' ')}`, async () => {
      const r = await bt(uat, ['deps', 'add', ...args], { cwd: lib });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('cannot be used with');
      expect(r.stdout).toBe('');
    });
  }
  await uat.step('beamtalk deps add outside a project', async () => {
    const r = await bt(uat, ['deps', 'add', 'x', '--path', '../x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('deps add accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await scaffold(uat, 'dep1');
  await scaffold(uat, 'dep2');
  await uat.step('beamtalk deps add dep1 --path ../dep1 -v', async () => {
    const r = await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1', '-v'], { cwd: lib });
    ok(r);
    expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
  });
  await uat.step('beamtalk deps add dep2 --path ../dep2 -vv', async () => {
    const r = await bt(uat, ['deps', 'add', 'dep2', '--path', '../dep2', '-vv'], { cwd: lib });
    ok(r);
    expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
  });
  await uat.step('beamtalk deps add --help', async () => {
    const r = await bt(uat, ['deps', 'add', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? deps add/);
    expect(r.stderr).toBe('');
  });
});
