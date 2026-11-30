// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk deps list` (ADR 0154 § 5, BT-5316): resolved dependencies with their
// source and pinned version, as text on stdout. There is no `--format json` yet
// (BT-5388); exit codes, streams and effects are asserted now.

import { join } from 'node:path';
import { expect, scaffold, snapshot, test, type Uat } from '../../../lib/index.ts';
import { btWithRegistry, git, ok, packageWithRemote, registryDir, IDENT } from '../git-support.ts';

/** `uat.bt` with BEAMTALK_REGISTRY always pointing at the test's own sandbox registry (see registryDir), never the real index. */
const bt = (uat: Uat, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
  uat.bt(args, { ...opts, env: { BEAMTALK_REGISTRY: join(uat.env.work, 'registry'), ...IDENT } });

test('deps list with no dependencies says so on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await uat.step('beamtalk deps list', async () => {
    const r = await bt(uat, ['deps', 'list'], { cwd: lib });
    ok(r);
    expect(r.stdout).toContain('No dependencies declared in beamtalk.toml');
    expect(r.stderr).toBe('');
  });
});

test('deps list shows a path, a git and a registry dependency with their sources and pins, and changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const gitDep = await packageWithRemote(uat, 'gitdep', { tag: 'v1.0.0' });
  const regDep = await packageWithRemote(uat, 'regdep', { tag: 'v0.1.0' });
  const reg = await registryDir(uat, [{ name: 'regdep', version: '0.1.0', git: regDep.url, tag: 'v0.1.0' }]);
  const gitSha = (await git(uat, gitDep.dir, 'rev-parse', '--short=7', 'HEAD')).stdout.trim();
  const app = await scaffold(uat, 'app');
  await scaffold(uat, 'pathdep');
  await uat.step('setup: add the three dependencies', async () => {
    ok(await bt(uat, ['deps', 'add', 'pathdep', '--path', '../pathdep'], { cwd: app }));
    ok(await bt(uat, ['deps', 'add', 'gitdep', '--git', gitDep.url, '--tag', 'v1.0.0'], { cwd: app }));
    ok(await btWithRegistry(uat, reg, ['deps', 'add', 'regdep'], app));
  });
  const before = await snapshot(app, ['_build']);
  await uat.step('beamtalk deps list', async () => {
    const r = await btWithRegistry(uat, reg, ['deps', 'list'], app);
    ok(r);
    expect(r.stdout).toMatch(/^\s*pathdep\s+0\.1\.0\s+\(path: \.\.\/pathdep\)$/m);
    expect(r.stdout).toMatch(new RegExp(`^\\s*gitdep\\s+0\\.1\\.0\\s+\\(git: .*tag: v1\\.0\\.0 @ ${gitSha}\\)$`, 'm'));
    expect(r.stdout).toMatch(/^\s*regdep\s+0\.1\.0\s+\(registry: .*tag: v0\.1\.0 @ [0-9a-f]{7}\)$/m);
    expect(r.stderr).toBe('');
  });
  expect(await snapshot(app, ['_build']), 'deps list is read-only').toEqual(before);
});

test('deps list outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk deps list in an empty directory', async () => {
    const r = await bt(uat, ['deps', 'list']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('deps list accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk deps list ${flag}`, async () => {
      const r = await bt(uat, ['deps', 'list', flag], { cwd: lib });
      ok(r);
      expect(r.stdout).toContain('No dependencies declared');
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk deps list --help', async () => {
    const r = await bt(uat, ['deps', 'list', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? deps list/);
    expect(r.stderr).toBe('');
  });
});
