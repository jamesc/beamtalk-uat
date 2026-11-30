// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk test` (ADR 0154 § 5, BT-5316): BUnit. The per-class report and the
// summary are program output on stdout; build progress, warnings and failure details go to
// stderr. There is no `--format json` yet (BT-5386); exit codes, streams and effects are
// asserted now.

import { expect, plain, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const SLOW = { timeoutMs: 180_000 };
const STEP = { timeoutMs: 200_000 };
const FAILING = 'TestCase subclass: FailTest\n\n  testBad => self assert: 1 equals: 2\n';
const WARNS = 'Object subclass: Warn\n\n  class f =>\n    unused := 1.\n    ^2\n';

test('test runs the BUnit classes: per-class report and summary on stdout, exit 0, sources untouched', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const sources = await snapshot(dir);
  await uat.step('beamtalk test', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("Building package 'p'");
    expect(plain(r.stdout)).toMatch(/PTest: 1 tests, 1 passed/);
    expect(plain(r.stdout)).toMatch(/1 file\(s\), 1 tests, 1 passed, 0 failed/);
    expect(r.stderr).toMatch(/Compiling \d+ files/);
  }, STEP);
  const after = await snapshot(dir, ['_build']);
  for (const [f, h] of Object.entries(sources)) expect(after[f], `${f} must be left alone`).toBe(h);
});

test('test with a failing test exits 1: the class counts on stdout, the failure, its message and the summary on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'test/fail_test.bt', FAILING);
  await uat.step('beamtalk test', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(plain(r.stdout)).toMatch(/FailTest: 1 tests, 0 passed, 1 failed/);
    // With a failure the summary line moves to stderr, next to the failure details.
    expect(plain(r.stderr)).toMatch(/2 file\(s\), 2 tests, 1 passed, 1 failed/);
    expect(r.stderr).toContain('FAIL FailTest testBad');
    expect(r.stderr).toContain('Expected 2, got 1');
    expect(r.stderr).toContain('1 test(s) failed');
  }, STEP);
});

test('test -q hides the per-class lines of passing tests but keeps the summary', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk test -q', async () => {
    const r = await uat.bt(['test', '-q'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('PTest:');
    expect(plain(r.stdout)).toMatch(/1 file\(s\), 1 tests, 1 passed, 0 failed/);
  }, STEP);
});

test('test -j 1 runs sequentially and gives the same result', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'test/fail_test.bt', FAILING);
  await uat.step('beamtalk test -j 1', async () => {
    const r = await uat.bt(['test', '-j', '1'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(plain(r.stderr)).toMatch(/2 file\(s\), 2 tests, 1 passed, 1 failed/);
  }, STEP);
});

test('test takes a single test file or a directory; an empty directory finds no tests; a missing path exits 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'test/fail_test.bt', FAILING);
  await writeSource(dir, 'empty/.keep', '');
  await uat.step('beamtalk test test/ptest.bt (the failing file is not run)', async () => {
    const r = await uat.bt(['test', 'test/ptest.bt'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(plain(r.stdout)).toMatch(/1 file\(s\), 1 tests, 1 passed, 0 failed/);
  }, STEP);
  await uat.step('beamtalk test empty', async () => {
    const r = await uat.bt(['test', 'empty'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('No tests found');
  }, STEP);
  await uat.step('beamtalk test nope', async () => {
    const r = await uat.bt(['test', 'nope'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Test path 'nope' not found");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk test in an empty directory (no default test/ directory)', async () => {
    const r = await uat.bt(['test']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Test path 'test' not found");
    expect(r.stdout).toBe('');
  });
});

test('test builds first: a compile error exits 1 with the diagnostic on stderr and runs nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class greet => )\n');
  await uat.step('beamtalk test', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unexpected token');
    expect(r.stderr).toContain('Failed to build package');
    expect(r.stdout).not.toContain('Running tests');
  }, STEP);
});

test('test --warnings-as-errors fails the build on a warning; --no-warnings hides it', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/warn.bt', WARNS);
  await uat.step('beamtalk test (a warning is shown, tests pass)', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain('Unused variable `unused`');
  }, STEP);
  await uat.step('beamtalk test --no-warnings', async () => {
    const r = await uat.bt(['test', '--no-warnings'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).not.toContain('Unused variable');
  }, STEP);
  await uat.step('beamtalk test --warnings-as-errors', async () => {
    const r = await uat.bt(['test', '--warnings-as-errors'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unused variable `unused`');
    expect(r.stdout).not.toContain('Running tests');
  }, STEP);
});

test('test --no-warnings with --warnings-as-errors is a usage error (exit 2)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk test --no-warnings --warnings-as-errors', async () => {
    const r = await uat.bt(['test', '--no-warnings', '--warnings-as-errors']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('cannot be used with');
    expect(r.stdout).toBe('');
  });
});

test('test accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk test ${flag}`, async () => {
      const r = await uat.bt(['test', flag], { cwd: dir, ...SLOW });
      expect(r.code, r.stderr).toBe(0);
      expect(plain(r.stdout)).toMatch(/1 passed, 0 failed/);
    }, STEP);
  }
  await uat.step('beamtalk test --help', async () => {
    const r = await uat.bt(['test', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? test/);
    expect(r.stderr).toBe('');
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout and is mixed into the report.
test('test -v keeps tracing off stdout, which carries only the report (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk test -v', async () => {
    const r = await uat.bt(['test', '-v'], { cwd: dir, ...SLOW });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/\b(DEBUG|TRACE)\b/);
  }, STEP);
});
