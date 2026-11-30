// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk fmt-check` (ADR 0154 § 5). Absorbs the legacy
// `cli_fmt_check_clean` and `cli_fmt_check_detects` scenarios.

import { expect, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const MESSY = 'Object subclass: Messy\n  class greet =>   "hi"\n';

test('fmt-check on formatted sources is silent and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk fmt-check', async () => {
    const r = await uat.bt(['fmt-check'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });
});

test('fmt-check reports a needed reformat as a diff on stdout, a summary on stderr, exit 1', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/messy.bt', MESSY);
  await uat.step('beamtalk fmt-check', async () => {
    const r = await uat.bt(['fmt-check'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^--- a\/.*messy\.bt$/m);
    expect(r.stdout).toMatch(/^\+\+\+ b\/.*messy\.bt$/m);
    expect(r.stdout).toContain('-  class greet =>   "hi"');
    expect(r.stdout).toContain('+  class greet => "hi"');
    expect(r.stderr).toContain('would be reformatted');
  });
});

test('fmt-check never modifies a file (that is fmt)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/messy.bt', MESSY);
  const before = await snapshot(dir);
  await uat.step('beamtalk fmt-check', async () => {
    expect((await uat.bt(['fmt-check'], { cwd: dir })).code).toBe(1);
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('fmt-check with a path checks only that path', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/messy.bt', MESSY);
  await uat.step('the clean file passes', async () => {
    const r = await uat.bt(['fmt-check', 'src/p.bt'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
  await uat.step('the messy file fails', async () => {
    const r = await uat.bt(['fmt-check', 'src/messy.bt'], { cwd: dir });
    expect(r.code).toBe(1);
  });
});

test('fmt-check on a missing path or an empty directory exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('missing path', async () => {
    const r = await uat.bt(['fmt-check', 'nope.bt']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'nope.bt' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('no sources', async () => {
    const r = await uat.bt(['fmt-check']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No .bt');
    expect(r.stdout).toBe('');
  });
});
