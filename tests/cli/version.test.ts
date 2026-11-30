// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk version` (ADR 0154 § 5, BT-5316): the show, set and bump modes are
// cases of one command, distinct from the global `--version`.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test } from '../../lib/index.ts';

const manifest = (dir: string) => readFileSync(join(dir, 'beamtalk.toml'), 'utf8');

test('version with no arguments prints the current version on stdout and changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('beamtalk version', async () => {
    const r = await uat.bt(['version'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('0.1.0\n');
    expect(r.stderr).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('version X.Y.Z sets the version in beamtalk.toml and nothing else', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  const manifestBefore = manifest(dir);
  await uat.step('beamtalk version 2.3.4', async () => {
    const r = await uat.bt(['version', '2.3.4'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('0.1.0 -> 2.3.4');
    expect(r.stderr).toBe('');
  });
  await uat.step('only the version line changed', async () => {
    expect(manifest(dir)).toBe(manifestBefore.replace('version = "0.1.0"', 'version = "2.3.4"'));
    const after = await snapshot(dir);
    for (const [f, h] of Object.entries(before)) if (f !== 'beamtalk.toml') expect(after[f], `${f} must be left alone`).toBe(h);
    expect((await uat.bt(['version'], { cwd: dir })).stdout).toBe('2.3.4\n');
  });
});

test('version refuses a version that is not greater, or not X.Y.Z: exit 1, reason on stderr, file unchanged', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = manifest(dir);
  for (const [arg, reason] of [
    ['0.1.0', 'must be greater than the current version'],
    ['0.0.1', 'must be greater than the current version'],
    ['abc', 'Invalid version'],
    ['1.2', 'Invalid version'],
  ] as const) {
    await uat.step(`beamtalk version ${arg}`, async () => {
      const r = await uat.bt(['version', arg], { cwd: dir });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(reason);
      expect(r.stdout).toBe('');
    });
  }
  expect(manifest(dir)).toBe(before);
});

test('version bump patch, minor and major increment the right segment and reset the lower ones', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const [part, line, now] of [
    ['patch', '0.1.0 -> 0.1.1', '0.1.1'],
    ['minor', '0.1.1 -> 0.2.0', '0.2.0'],
    ['major', '0.2.0 -> 1.0.0', '1.0.0'],
  ] as const) {
    await uat.step(`beamtalk version bump ${part}`, async () => {
      const r = await uat.bt(['version', 'bump', part], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(line);
      expect(r.stderr).toBe('');
      expect(manifest(dir)).toContain(`version = "${now}"`);
    });
  }
});

test('version bump with an unknown or missing part exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = manifest(dir);
  await uat.step('beamtalk version bump foo', async () => {
    const r = await uat.bt(['version', 'bump', 'foo'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Unknown 'bump' part 'foo'");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk version bump', async () => {
    const r = await uat.bt(['version', 'bump'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Invalid version');
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk version 1.0.0 extra', async () => {
    const r = await uat.bt(['version', '1.0.0', 'extra'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Usage: beamtalk version');
    expect(r.stdout).toBe('');
  });
  expect(manifest(dir)).toBe(before);
});

test('version outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk version in an empty directory', async () => {
    const r = await uat.bt(['version']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('version accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk version ${flag}`, async () => {
      const r = await uat.bt(['version', flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe('0.1.0\n');
    });
  }
  await uat.step('beamtalk version --help', async () => {
    const r = await uat.bt(['version', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? version/);
    expect(r.stderr).toBe('');
  });
});
