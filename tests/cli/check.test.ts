// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk check` (ADR 0154 § 5, BT-5316): diagnostics without compiling.
// There is no `--format json` yet (BT-5387, filed with `build`); exit codes, streams and effects are asserted.

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const WARNS = 'Object subclass: Warn\n\n  class f =>\n    unused := 1.\n    ^2\n';

test('check on a clean project reports on stderr only, exits 0 and emits no bytecode', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('beamtalk check', async () => {
    const r = await uat.bt(['check'], { cwd: dir, timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/Checked \d+ file\(s\) — no errors/);
  });
  await uat.step('no .beam or .core was written and sources are untouched', async () => {
    const files = existsSync(join(dir, '_build')) ? await listFiles(join(dir, '_build')) : [];
    expect(files.filter((f) => /\.(beam|core)$/.test(f)), files.join(',')).toEqual([]);
    const after = await snapshot(dir, ['_build']);
    for (const [f, h] of Object.entries(before)) expect(after[f], `${f} must be left alone`).toBe(h);
  });
});

test('check fails on a syntax error: exit 1, the diagnostic on stderr, stdout empty', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class greet => )\n');
  await uat.step('beamtalk check', async () => {
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unexpected token');
    expect(r.stderr).toContain('broken.bt');
    expect(r.stderr).toMatch(/check failed: 1 of \d+ file\(s\) contain errors/);
    expect(r.stdout).toBe('');
  });
});

test('check reports a warning without failing; --no-warnings hides it; --warnings-as-errors fails on it', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/warn.bt', WARNS);
  await uat.step('beamtalk check', async () => {
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('Unused variable `unused`');
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk check --no-warnings', async () => {
    const r = await uat.bt(['check', '--no-warnings'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('Unused variable');
  });
  await uat.step('beamtalk check --warnings-as-errors', async () => {
    const r = await uat.bt(['check', '--warnings-as-errors'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unused variable `unused`');
    expect(r.stdout).toBe('');
  });
});

test('check --no-warnings together with --warnings-as-errors is a usage error (exit 2)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk check --no-warnings --warnings-as-errors', async () => {
    const r = await uat.bt(['check', '--no-warnings', '--warnings-as-errors']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('cannot be used with');
    expect(r.stdout).toBe('');
  });
});

test('check takes a single file; a missing path or an empty directory exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class greet => )\n');
  await uat.step('beamtalk check src/p.bt (the broken file is not looked at)', async () => {
    const r = await uat.bt(['check', 'src/p.bt'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Checked 1 file\(s\) — no errors/);
  });
  await uat.step('missing path', async () => {
    const r = await uat.bt(['check', 'nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('no sources', async () => {
    const empty = join(uat.env.work, 'empty');
    mkdirSync(empty);
    const r = await uat.bt(['check'], { cwd: empty });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No .bt source files found');
    expect(r.stdout).toBe('');
  });
});

test('check accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk check ${flag}`, async () => {
      const r = await uat.bt(['check', flag], { cwd: dir, timeoutMs: 120_000 });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toMatch(/no errors/);
    });
  }
  await uat.step('beamtalk check --help', async () => {
    const r = await uat.bt(['check', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? check/);
    expect(r.stderr).toBe('');
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout. Incubating in targets.toml.
test('check -v keeps stdout empty, logging to stderr (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk check -v', async () => {
    const r = await uat.bt(['check', '-v'], { cwd: dir, timeoutMs: 120_000 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });
});
