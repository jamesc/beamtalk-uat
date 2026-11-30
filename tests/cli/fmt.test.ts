// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk fmt` (ADR 0154 § 5): formats in place, silently.

import { readFileSync } from 'node:fs';
import { expect, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

const MESSY = 'Object subclass: Messy\n  class greet =>   "hi"\n';
const CANONICAL = 'Object subclass: Messy\n\n  class greet => "hi"\n';

test('fmt rewrites a mis-formatted file in place, silently, and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const file = await writeSource(dir, 'src/messy.bt', MESSY);
  await uat.step('beamtalk fmt', async () => {
    const r = await uat.bt(['fmt'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });
  await uat.step('the file is now canonical and fmt-check agrees', async () => {
    expect(readFileSync(file, 'utf8')).toBe(CANONICAL);
    expect((await uat.bt(['fmt-check'], { cwd: dir })).code).toBe(0);
  });
});

test('fmt is idempotent: a second run changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/messy.bt', MESSY);
  await uat.bt(['fmt'], { cwd: dir });
  const once = await snapshot(dir);
  await uat.step('beamtalk fmt again', async () => {
    const r = await uat.bt(['fmt'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(await snapshot(dir)).toEqual(once);
  });
});

test('fmt with a path formats only that path', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const a = await writeSource(dir, 'src/a.bt', MESSY);
  const b = await writeSource(dir, 'src/b.bt', MESSY.replace('Messy', 'Other'));
  await uat.step('beamtalk fmt src/a.bt', async () => {
    const r = await uat.bt(['fmt', 'src/a.bt'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(a, 'utf8')).toBe(CANONICAL);
    expect(readFileSync(b, 'utf8')).toBe(MESSY.replace('Messy', 'Other'));
  });
});

test('fmt on a path that does not exist exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk fmt nope.bt', async () => {
    const r = await uat.bt(['fmt', 'nope.bt']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'nope.bt' does not exist");
    expect(r.stdout).toBe('');
  });
});

test('fmt with nothing to format exits 1 and says why', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk fmt in an empty directory', async () => {
    const r = await uat.bt(['fmt']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No .bt');
    expect(r.stdout).toBe('');
  });
});

test('fmt accepts the global -v flag', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk fmt -v', async () => {
    const r = await uat.bt(['fmt', '-v'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout, 'fmt prints nothing on stdout, with or without -v').toBe('');


  });
});
