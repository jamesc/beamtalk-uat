// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk deps update` (ADR 0154 § 5, BT-5316): moves git (and re-resolves
// registry) pins in beamtalk.lock; the manifest is never edited. Local bare repositories
// only.

import { join } from 'node:path';
import { expect, scaffold, test, type Uat } from '../../../lib/index.ts';
import { ok, packageWithRemote, pushChange, text, IDENT } from '../git-support.ts';

/** `uat.bt` with BEAMTALK_REGISTRY always pointing at the test's own sandbox registry (see registryDir), never the real index. */
const bt = (uat: Uat, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
  uat.bt(args, { ...opts, env: { BEAMTALK_REGISTRY: join(uat.env.work, 'registry'), ...IDENT } });

test('deps update with nothing to update says so on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await scaffold(uat, 'dep1');
  expect((await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1'], { cwd: lib })).code).toBe(0);
  await uat.step('beamtalk deps update (a path dependency only)', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: lib });
    ok(r);
    expect(r.stdout).toContain('No git, registry, or native dependencies to update');
    expect(r.stderr).toBe('');
  });
});

test('deps update advances a branch dependency to its new head, rewrites only the lock, and then reports up to date', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep');
  const app = await scaffold(uat, 'app');
  await uat.step('setup: deps add libdep --branch main', async () => {
    ok(await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--branch', 'main'], { cwd: app }));
  });
  const manifestBefore = await text(join(app, 'beamtalk.toml'));
  const oldSha = /sha = "([0-9a-f]{40})"/.exec(await text(join(app, 'beamtalk.lock')))![1]!;
  await uat.step('beamtalk deps update (already current)', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: already up-to-date (${oldSha.slice(0, 7)})`);
  });
  const newSha = await pushChange(uat, dep.dir);
  await uat.step('beamtalk deps update after the dependency moved', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: ${oldSha.slice(0, 7)} -> ${newSha.slice(0, 7)}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('the lock has the new commit; the manifest is untouched', async () => {
    expect(await text(join(app, 'beamtalk.lock'))).toContain(`sha = "${newSha}"`);
    expect(await text(join(app, 'beamtalk.toml'))).toBe(manifestBefore);
  });
  await uat.step('a second update is a no-op', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: already up-to-date (${newSha.slice(0, 7)})`);
  });
});

test('deps update NAME re-pins only that dependency in the lock', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const aa = await packageWithRemote(uat, 'aa');
  const bb = await packageWithRemote(uat, 'bb');
  const app = await scaffold(uat, 'app');
  await uat.step('setup: two branch dependencies', async () => {
    ok(await bt(uat, ['deps', 'add', 'aa', '--git', aa.url, '--branch', 'main'], { cwd: app }));
    ok(await bt(uat, ['deps', 'add', 'bb', '--git', bb.url, '--branch', 'main'], { cwd: app }));
  });
  const bbPin = /name = "bb"[\s\S]*?sha = "([0-9a-f]{40})"/.exec(await text(join(app, 'beamtalk.lock')))![1]!;
  const aaNew = await pushChange(uat, aa.dir);
  const bbNew = await pushChange(uat, bb.dir);
  await uat.step('beamtalk deps update aa', async () => {
    const r = await bt(uat, ['deps', 'update', 'aa'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`-> ${aaNew.slice(0, 7)}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('aa moved in the lock, bb did not', async () => {
    const lock = await text(join(app, 'beamtalk.lock'));
    expect(lock).toContain(`sha = "${aaNew}"`);
    expect(lock).toContain(`sha = "${bbPin}"`);
    expect(lock).not.toContain(bbNew);
  });
  await uat.step('a plain deps update then moves bb too', async () => {
    ok(await bt(uat, ['deps', 'update'], { cwd: app }));
    expect(await text(join(app, 'beamtalk.lock'))).toContain(`sha = "${bbNew}"`);
  });
});

test('deps update of an unknown dependency exits 1; outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await uat.step('beamtalk deps update nope', async () => {
    const r = await bt(uat, ['deps', 'update', 'nope'], { cwd: lib });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Dependency 'nope' not found in beamtalk.toml");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk deps update in an empty directory', async () => {
    const r = await bt(uat, ['deps', 'update']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('deps update accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk deps update ${flag}`, async () => {
      const r = await bt(uat, ['deps', 'update', flag], { cwd: lib });
      ok(r);
      expect(r.stdout).toContain('No git, registry, or native dependencies to update');
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk deps update --help', async () => {
    const r = await bt(uat, ['deps', 'update', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? deps update/);
    expect(r.stderr).toBe('');
  });
});
