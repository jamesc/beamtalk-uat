// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk clean` (ADR 0154 § 5, BT-5316): removes generated build output and
// never source. There is no `--format json`.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test, writeSource, type Uat } from '../../lib/index.ts';

const SLOW = { timeoutMs: 180_000 };

/** A scaffolded, built project. The build is a named setup step, so a build red is not blamed on `clean`. */
async function builtProject(uat: Uat): Promise<string> {
  const dir = await scaffold(uat, 'p');
  await uat.step('setup: beamtalk build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, { timeoutMs: 200_000 });
  return dir;
}

test('clean removes the build output, reports it on stdout, and leaves every source alone', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await builtProject(uat);
  await writeSource(dir, 'native/helper.erl', '-module(helper).\n');
  await writeSource(dir, '_build/deps/fake/ebin/fake.beam', 'x');
  const sources = await snapshot(dir, ['_build']);
  expect(existsSync(join(dir, '_build', 'dev'))).toBe(true);
  await uat.step('beamtalk clean', async () => {
    const r = await uat.bt(['clean'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^Removed .*dev$/m);
    expect(r.stderr).toBe('');
  });
  await uat.step('the build output is gone and nothing else changed', async () => {
    expect(existsSync(join(dir, '_build', 'dev'))).toBe(false);
    expect(await snapshot(dir, ['_build'])).toEqual(sources);
    expect(existsSync(join(dir, 'beamtalk.toml'))).toBe(true);
    expect(existsSync(join(dir, 'native', 'helper.erl'))).toBe(true);
    // Fetched dependencies are only removed by --deps / --all.
    expect(existsSync(join(dir, '_build', 'deps', 'fake', 'ebin', 'fake.beam'))).toBe(true);
  });
});

test('clean --dry-run lists what it would remove and deletes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await builtProject(uat);
  const before = await snapshot(dir);
  await uat.step('beamtalk clean --dry-run', async () => {
    const r = await uat.bt(['clean', '--dry-run'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Would remove');
    expect(r.stdout).toContain('dry run');
    expect(r.stderr).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('clean --all removes the whole _build directory, never source', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await builtProject(uat);
  const sources = await snapshot(dir, ['_build']);
  await uat.step('beamtalk clean --all', async () => {
    const r = await uat.bt(['clean', '--all'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });
  expect(existsSync(join(dir, '_build'))).toBe(false);
  expect(await snapshot(dir)).toEqual(sources);
});

test('clean --deps also removes fetched dependency artifacts', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await builtProject(uat);
  await writeSource(dir, '_build/deps/fake/ebin/fake.beam', 'x');
  await uat.step('beamtalk clean --deps', async () => {
    const r = await uat.bt(['clean', '--deps'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });
  expect(existsSync(join(dir, '_build', 'deps'))).toBe(false);
  expect(existsSync(join(dir, '_build', 'dev'))).toBe(false);
});

test('clean on a project with nothing built says so and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk clean', async () => {
    const r = await uat.bt(['clean'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Nothing to clean');
    expect(r.stderr).toBe('');
  });
});

test('clean outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk clean in an empty directory', async () => {
    const r = await uat.bt(['clean']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('clean accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk clean --dry-run ${flag}`, async () => {
      const r = await uat.bt(['clean', '--dry-run', flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
    });
  }
  await uat.step('beamtalk clean --help', async () => {
    const r = await uat.bt(['clean', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? clean/);
    expect(r.stderr).toBe('');
  });
});
