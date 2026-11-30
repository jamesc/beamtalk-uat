// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk release` (ADR 0154 § 5, BT-5316): assembles an OTP release. The
// summary is program output on stdout, progress on stderr. J4 (journeys) boots one;
// this checks the command's own contract. There is no `--format json`.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, plain, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const SLOW = { timeoutMs: 180_000 };

test('release builds an OTP release and a tarball, summary on stdout, progress on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  const sources = await snapshot(dir);
  await uat.step('beamtalk release', async () => {
    const r = await uat.bt(['release'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Built release app-0\.1\.0 \(with ERTS \S+, \S+\)/);
    expect(r.stderr).toContain('Building...');
    expect(r.stderr).toContain('Building tarball...');
  }, { timeoutMs: 200_000 });
  await uat.step('the effects are under _build/release and nothing else', async () => {
    const root = join(dir, '_build', 'release', 'app-0.1.0');
    for (const d of ['bin', 'lib', 'releases']) expect(existsSync(join(root, d)), d).toBe(true);
    const top = await listFiles(join(dir, '_build', 'release'));
    expect(top.some((f) => /^app-0\.1\.0\.tar\.gz$/.test(f)), top.slice(0, 20).join(',')).toBe(true);
    const after = await snapshot(dir, ['_build']);
    for (const [f, h] of Object.entries(sources)) expect(after[f], `${f} must be left alone`).toBe(h);
  });
});

test('release --no-include-erts leaves the ERTS out and says what the host needs', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await uat.step('beamtalk release --no-include-erts --output slim', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--output', 'slim'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/no ERTS bundled/);
    expect(r.stdout).toContain('requires a host Erlang/OTP');
  }, { timeoutMs: 200_000 });
  const top = await listFiles(join(dir, 'slim'));
  expect(top.some((f) => /^erts-/.test(f)), top.slice(0, 20).join(',')).toBe(false);
  expect(existsSync(join(dir, 'slim', 'bin'))).toBe(true);
});

test('release --output refuses a non-empty directory it did not write: exit 1, nothing deleted', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await writeSource(dir, 'busy/keep.txt', 'mine\n');
  await uat.step('beamtalk release --output busy', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--output', 'busy'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(plain(r.stderr)).toMatch(/already exists and was not[\s│]+written by `beamtalk release`/);
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
  expect(existsSync(join(dir, 'busy', 'keep.txt'))).toBe(true);
});

test('release --upgrade-from a missing path exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await uat.step('beamtalk release --upgrade-from nonexist', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--upgrade-from', 'nonexist'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--upgrade-from 'nonexist' does not exist");
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});

test('release of a library (no [application] supervisor) exits 1 saying a root supervisor is needed', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'lib');
  await uat.step('beamtalk release', async () => {
    const r = await uat.bt(['release', '--no-include-erts'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('requires a root supervisor');
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});

test('release outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk release in an empty directory', async () => {
    const r = await uat.bt(['release']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No 'beamtalk.toml' found");
    expect(r.stdout).toBe('');
  });
});

test('release accepts -v, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk release -v -vv outside a project still fails cleanly', async () => {
    for (const flag of ['-v', '-vv']) {
      const r = await uat.bt(['release', flag]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("No 'beamtalk.toml' found");
    }
  });
  await uat.step('beamtalk release --help', async () => {
    const r = await uat.bt(['release', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? release/);
    expect(r.stdout).toContain('--no-include-erts');
    expect(r.stderr).toBe('');
  });
});
