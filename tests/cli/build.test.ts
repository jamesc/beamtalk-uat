// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk build` (ADR 0154 § 5). Absorbs the legacy `cli_build` scenario.
// There is no `--format json` for build yet (BT-5387); exit codes, streams and effects are asserted.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const SLOW = { timeoutMs: 180_000 };

test('build compiles to BEAM bytecode under _build and reports progress on stderr only', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const sources = await snapshot(dir);
  await uat.step('beamtalk build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/Compiling \d+ files/);
  }, { timeoutMs: 200_000 });
  await uat.step('the effects are the build output and nothing else', async () => {
    const built = await listFiles(join(dir, '_build', 'dev', 'ebin'));
    expect(built.some((f) => f.endsWith('.beam')), built.join(',')).toBe(true);
    expect(built).toContain('p.app');
    const after = await snapshot(dir, ['_build']);
    for (const [f, h] of Object.entries(sources)) expect(after[f], `${f} must be left alone`).toBe(h);
  });
});

test('a second build compiles nothing; --force recompiles everything', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  expect((await uat.bt(['build'], { cwd: dir, ...SLOW })).code).toBe(0);
  await uat.step('beamtalk build (unchanged)', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/unchanged — nothing to compile/);
  }, { timeoutMs: 200_000 });
  await uat.step('beamtalk build --force', async () => {
    const r = await uat.bt(['build', '--force'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Compiling \d+ files/);
  }, { timeoutMs: 200_000 });
});

test('build picks up an edit', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  expect((await uat.bt(['build'], { cwd: dir, ...SLOW })).code).toBe(0);
  await writeSource(dir, 'src/extra.bt', 'Object subclass: Extra\n\n  class one => 1\n');
  await uat.step('beamtalk build after adding a class', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Compiling 1 of 2 files \(1 unchanged\)/);
    const built = await listFiles(join(dir, '_build', 'dev', 'ebin'));
    expect(built.some((f) => /extra\.beam$/.test(f)), built.join(',')).toBe(true);
  }, { timeoutMs: 200_000 });
});

test('build fails on a syntax error: exit 1, the diagnostic on stderr, stdout empty', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class greet => )\n');
  await uat.step('beamtalk build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unexpected token');
    expect(r.stderr).toContain('broken.bt');
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});

test('build on a missing path or an empty directory exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('missing path', async () => {
    const r = await uat.bt(['build', 'nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('no sources', async () => {
    const r = await uat.bt(['build']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No .bt source files found');
    expect(r.stdout).toBe('');
    expect(existsSync(join(uat.env.work, '_build'))).toBe(false);
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout. Incubating in targets.toml,
// linked to the issue.
test('build -v keeps stdout empty, logging to stderr (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk build -v', async () => {
    const r = await uat.bt(['build', '-v'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});
