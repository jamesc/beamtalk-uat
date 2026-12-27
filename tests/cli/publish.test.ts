// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk publish` (ADR 0154 § 5, BT-5316). It only ever runs against a local
// bare-git `origin` and a local-directory registry (BEAMTALK_REGISTRY), never the real
// index or a real repository: every call below sets BEAMTALK_REGISTRY, and no test builds
// or runs any fetched package.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';
import { btWithRegistry, git, ok, packageWithRemote, registryDir, text } from './git-support.ts';

const tags = async (uat: Parameters<typeof git>[0], cwd: string) => (await git(uat, cwd, 'tag', '--list')).stdout.trim().split('\n').filter(Boolean);

test('publish tags the version, pushes the tag to origin and writes the registry index entry', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  await uat.step('beamtalk publish', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], pkg.dir);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Published mypkg v0.1.0');
    expect(r.stderr).toBe('');
  });
  await uat.step('the tag exists locally and on origin', async () => {
    expect(await tags(uat, pkg.dir)).toEqual(['v0.1.0']);
    expect(await tags(uat, pkg.bare)).toEqual(['v0.1.0']);
  });
  await uat.step('the registry index has the entry; the package is not modified', async () => {
    const entry = await text(join(reg, 'packages', 'mypkg.toml'));
    expect(entry).toContain('name = "mypkg"');
    expect(entry).toContain('version = "0.1.0"');
    expect(entry).toContain('tag = "v0.1.0"');
    expect(entry).toContain(`git = "${pkg.url}"`);
    expect((await git(uat, pkg.dir, 'status', '--porcelain')).stdout).toBe('');
  });
});

test('publish --dry-run prints the tag and the index entry and changes nothing anywhere', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  const regBefore = await snapshot(reg);
  // .git is excluded: git itself may refresh its index on a read-only status. The refs are asserted below.
  const pkgBefore = await snapshot(pkg.dir, ['.git']);
  await uat.step('beamtalk publish --dry-run', async () => {
    const r = await btWithRegistry(uat, reg, ['publish', '--dry-run'], pkg.dir);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Would create tag: v0.1.0');
    expect(r.stdout).toContain("Would push tag 'v0.1.0' to origin");
    expect(r.stdout).toContain('Would create registry index entry');
    expect(r.stdout).toContain('name = "mypkg"');
    expect(r.stderr).toBe('');
  });
  expect(await tags(uat, pkg.dir)).toEqual([]);
  expect(await tags(uat, pkg.bare)).toEqual([]);
  expect(await snapshot(reg)).toEqual(regBefore);
  expect(await snapshot(pkg.dir, ['.git'])).toEqual(pkgBefore);
  expect((await git(uat, pkg.dir, 'status', '--porcelain')).stdout).toBe('');
});

test('publish warns on stderr about a package without min-beamtalk, and publishes it anyway', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  await uat.step('beamtalk new declares min-beamtalk; take it out and commit', async () => {
    const manifest = await text(join(pkg.dir, 'beamtalk.toml'));
    expect(manifest).toMatch(/^min-beamtalk\s*=/m);
    await writeSource(pkg.dir, 'beamtalk.toml', manifest.replace(/^min-beamtalk\s*=.*\n/m, ''));
    await git(uat, pkg.dir, 'commit', '-q', '-am', 'no min-beamtalk');
  });
  await uat.step('beamtalk publish', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], pkg.dir);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/^warning: .*min-beamtalk/m);
    expect(r.stdout).toContain('Published mypkg v0.1.0');
    expect(r.stdout, 'a warning belongs on stderr').not.toContain('min-beamtalk');
  });
  expect(await tags(uat, pkg.bare)).toEqual(['v0.1.0']);
});

test('publish of an already published version exits 1 saying to bump it, and changes nothing more', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  ok(await btWithRegistry(uat, reg, ['publish'], pkg.dir));
  const regAfterFirst = await snapshot(reg);
  await uat.step('beamtalk publish (again)', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], pkg.dir);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Tag 'v0.1.0' already exists on 'origin'");
    expect(r.stderr).toContain('bump the version first');
    expect(r.stdout).toBe('');
  });
  expect(await snapshot(reg)).toEqual(regAfterFirst);
  await uat.step('after a version bump (committed) it publishes the new version', async () => {
    ok(await uat.bt(['version', 'bump', 'patch'], { cwd: pkg.dir }));
    await git(uat, pkg.dir, 'commit', '-q', '-am', 'bump');
    const r = await btWithRegistry(uat, reg, ['publish'], pkg.dir);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Published mypkg v0.1.1');
    expect(await tags(uat, pkg.bare)).toEqual(['v0.1.0', 'v0.1.1']);
    expect(await text(join(reg, 'packages', 'mypkg.toml'))).toContain('version = "0.1.1"');
  });
});

test('publish with uncommitted changes exits 1 naming them, and creates no tag and no entry', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  await writeSource(pkg.dir, 'README.md', 'edited\n');
  const regBefore = await snapshot(reg);
  await uat.step('beamtalk publish (dirty tree)', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], pkg.dir);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('uncommitted changes');
    expect(r.stderr).toContain('README.md');
    expect(r.stdout).toBe('');
  });
  expect(await tags(uat, pkg.dir)).toEqual([]);
  expect(await tags(uat, pkg.bare)).toEqual([]);
  expect(await snapshot(reg)).toEqual(regBefore);
});

test('publish without an origin remote, or outside a project, exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const reg = await registryDir(uat, []);
  const noRemote = await scaffold(uat, 'noremote');
  await git(uat, noRemote, 'init', '-q');
  await git(uat, noRemote, 'add', '-A');
  await git(uat, noRemote, 'commit', '-q', '-m', 'init');
  await uat.step('no origin remote', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], noRemote);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No 'origin' remote is configured");
    expect(r.stdout).toBe('');
    expect(await tags(uat, noRemote)).toEqual([]);
  });
  await uat.step('outside a project', async () => {
    const r = await btWithRegistry(uat, reg, ['publish'], uat.env.tmp);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
  expect(await listFiles(join(reg, 'packages'))).toEqual(['.keep']);
  expect(existsSync(join(reg, 'packages', 'noremote.toml'))).toBe(false);
});

test('publish accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const pkg = await packageWithRemote(uat, 'mypkg');
  const reg = await registryDir(uat, []);
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk publish --dry-run ${flag}`, async () => {
      const r = await btWithRegistry(uat, reg, ['publish', '--dry-run', flag], pkg.dir);
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('Would create tag: v0.1.0');
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk publish --help', async () => {
    const r = await uat.bt(['publish', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? publish/);
    expect(r.stdout).toContain('--dry-run');
    expect(r.stderr).toBe('');
  });
});
