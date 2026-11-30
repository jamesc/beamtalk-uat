// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk type-coverage` (ADR 0154 § 5). Absorbs the legacy
// `cli_type_coverage` scenario. `--format json` is Zod-validated.

import { expect, scaffold, snapshot, test } from '../../lib/index.ts';
import { TypeCoverageReport } from '../../schemas/index.ts';

test('type-coverage prints the report on stdout, nothing on stderr, and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk type-coverage', async () => {
    const r = await uat.bt(['type-coverage'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Type Coverage Report');
    expect(r.stdout).toMatch(/src[\\/]p\.bt\s+P\s+\d+(\.\d+)?%/);
    expect(r.stdout).toMatch(/^Total\s+\d+(\.\d+)?%/m);
    expect(r.stderr).toBe('');
  });
});

test('type-coverage --format json is one Zod-valid document that agrees with the text report', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk type-coverage --format json', async () => {
    const r = await uat.bt(['type-coverage', '--format', 'json'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    const report = TypeCoverageReport.parse(JSON.parse(r.stdout));
    expect(report.classes.map((c) => c.name)).toContain('P');
    expect(report.total_expressions).toBe(report.classes.reduce((n, c) => n + c.total, 0));
    expect(report.typed_expressions).toBe(report.classes.reduce((n, c) => n + c.typed, 0));
    const text = await uat.bt(['type-coverage'], { cwd: dir });
    expect(text.stdout).toContain(`(${report.typed_expressions}/${report.total_expressions} expressions`);
    expect(r.stderr).toBe('');
  });
});

test('type-coverage --class narrows the report to one class; an unknown class exits 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('--class P', async () => {
    const r = await uat.bt(['type-coverage', '--class', 'P', '--format', 'json'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    const report = TypeCoverageReport.parse(JSON.parse(r.stdout));
    expect(report.classes.map((c) => c.name)).toEqual(['P']);
  });
  await uat.step('--class Nope', async () => {
    const r = await uat.bt(['type-coverage', '--class', 'Nope'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("no class named 'Nope'");
    expect(r.stdout).toBe('');
  });
});

test('type-coverage --at-least is a CI ratchet: exit 1 below the threshold, 0 at or above', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('--at-least 0 passes', async () => {
    const r = await uat.bt(['type-coverage', '--at-least', '0'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
  });
  await uat.step('--at-least 101 fails with the reason on stderr and the report still on stdout', async () => {
    const r = await uat.bt(['type-coverage', '--at-least', '101'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/below threshold 101/);
    expect(r.stdout).toContain('Type Coverage Report');
  });
});

test('type-coverage never modifies files', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  // `_build/type_cache` is a cache the toolchain may write; sources must not change.
  const before = await snapshot(dir, ['_build']);
  await uat.step('beamtalk type-coverage --detail', async () => {
    const r = await uat.bt(['type-coverage', '--detail'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
  });
  expect(await snapshot(dir, ['_build'])).toEqual(before);
});

test('type-coverage rejects bad input with a clear error on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('unknown --format: exit 2', async () => {
    const r = await uat.bt(['type-coverage', '--format', 'bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown format 'bogus'");
    expect(r.stdout).toBe('');
  });
  await uat.step('missing path: exit 1', async () => {
    const r = await uat.bt(['type-coverage', 'nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("'nope' is not a file or directory");
    expect(r.stdout).toBe('');
  });
  await uat.step('no sources: exit 1', async () => {
    const r = await uat.bt(['type-coverage']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no .bt source files found');
    expect(r.stdout).toBe('');
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout and corrupts the JSON document.
// Incubating in targets.toml, linked to the issue.
test('type-coverage --format json -v keeps stdout machine-readable (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk type-coverage --format json -v', async () => {
    const r = await uat.bt(['type-coverage', '--format', 'json', '-v'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(() => TypeCoverageReport.parse(JSON.parse(r.stdout)), r.stdout.slice(0, 300)).not.toThrow();
  });
});
