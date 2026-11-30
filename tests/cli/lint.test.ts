// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk lint` (ADR 0154 § 5). Absorbs the legacy `cli_lint_clean`,
// `cli_lint_detects` and `cli_lint_json` scenarios. `--format json` is Zod-validated.

import { expect, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';
import { parseLintOutput } from '../../schemas/index.ts';

// A trailing `^` and a `.` before a newline: both are lint findings.
const FINDINGS = `Object subclass: Findings

  class bad =>
    x := 1.
    ^x
`;

test('lint on clean sources is silent and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk lint', async () => {
    const r = await uat.bt(['lint'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });
});

test('lint reports findings on stderr, nothing on stdout, and exits 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/findings.bt', FINDINGS);
  await uat.step('beamtalk lint', async () => {
    const r = await uat.bt(['lint'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('is redundant');
    expect(r.stderr).toContain('unnecessary `.`');
    expect(r.stderr).toMatch(/2 lint diagnostics found/);
    expect(r.stdout).toBe('');
  });
});

test('lint never modifies files', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/findings.bt', FINDINGS);
  // `_build/type_cache` is a cache the toolchain may write; sources must not change.
  const before = await snapshot(dir, ['_build']);
  await uat.step('beamtalk lint', async () => {
    expect((await uat.bt(['lint'], { cwd: dir })).code).toBe(1);
  });
  expect(await snapshot(dir, ['_build'])).toEqual(before);
});

test('lint --format json emits Zod-valid records on stdout and exits 1 on findings', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const file = await writeSource(dir, 'src/findings.bt', FINDINGS);
  await uat.step('beamtalk lint --format json', async () => {
    const r = await uat.bt(['lint', '--format', 'json'], { cwd: dir });
    expect(r.code).toBe(1);
    const { diagnostics, summary } = parseLintOutput(r.stdout);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.every((d) => d.severity === 'lint')).toBe(true);
    expect(diagnostics.every((d) => d.file.endsWith('findings.bt'))).toBe(true);
    expect(diagnostics.map((d) => d.message).join('\n')).toContain('is redundant');
    expect(summary.total).toBe(2);
    expect(summary.totals_by_severity.lint).toBe(2);
    expect(summary.files_checked).toBeGreaterThanOrEqual(1);
    expect(file).toBeTruthy();
  });
});

test('lint --format json on clean sources emits just a zero summary and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk lint --format json', async () => {
    const r = await uat.bt(['lint', '--format', 'json'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    const { diagnostics, summary } = parseLintOutput(r.stdout);
    expect(diagnostics).toEqual([]);
    expect(summary.total).toBe(0);
    expect(r.stderr).toBe('');
  });
});

test('lint reports a syntax error as an error diagnostic and exits 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class greet => )\n');
  await uat.step('beamtalk lint --format json', async () => {
    const r = await uat.bt(['lint', '--format', 'json'], { cwd: dir });
    expect(r.code).toBe(1);
    const { diagnostics, summary } = parseLintOutput(r.stdout);
    expect(diagnostics.some((d) => d.severity === 'error')).toBe(true);
    expect(summary.totals_by_severity.error).toBeGreaterThanOrEqual(1);
  });
});

test('lint rejects an unknown --format with exit 2 and a usage error on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk lint --format bogus', async () => {
    const r = await uat.bt(['lint', '--format', 'bogus'], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown format 'bogus'");
    expect(r.stdout).toBe('');
  });
});

test('lint with no sources exits 1 and says why', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk lint in an empty directory', async () => {
    const r = await uat.bt(['lint']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No .bt');
    expect(r.stdout).toBe('');
  });
});

test('lint --warnings-as-errors is accepted and still exits 0 on clean sources', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk lint --warnings-as-errors', async () => {
    const r = await uat.bt(['lint', '--warnings-as-errors'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout and corrupts the JSON stream.
// Incubating in targets.toml, linked to the issue.
test('lint --format json -v keeps stdout machine-readable (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/findings.bt', FINDINGS);
  await uat.step('beamtalk lint --format json -v', async () => {
    const r = await uat.bt(['lint', '--format', 'json', '-v'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(() => parseLintOutput(r.stdout), r.stdout.slice(0, 300)).not.toThrow();
  });
});
