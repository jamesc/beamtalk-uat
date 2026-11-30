// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk generate stubs` (ADR 0154 § 5, BT-5316): `.bt` stub files with
// `declare native:` forms from the `-spec`s in `.beam` abstract code (ADR 0075). The
// report goes to stderr; the stubs are the file-system effect.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, scaffold, snapshot, test, writeSource } from '../../../lib/index.ts';
import { text } from '../git-support.ts';

const FOO = '-module(foo).\n-export([bar/1]).\n-spec bar(integer()) -> integer().\nbar(X) -> X + 1.\n';

test('generate stubs for OTP modules writes one .bt per module under stubs/ and reports on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('beamtalk generate stubs lists maps', async () => {
    const r = await uat.bt(['generate', 'stubs', 'lists', 'maps'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/lists\.beam \.\.\. \d+ specs found/);
    expect(r.stderr).toMatch(/Generated 2 stub file\(s\) in stubs[\\/]/);
    expect(r.stdout).toBe('');
  });
  await uat.step('stubs/lists.bt and stubs/maps.bt are the only new files', async () => {
    const after = await snapshot(dir);
    expect(Object.keys(after).filter((f) => !(f in before)).sort()).toEqual(['stubs/lists.bt', 'stubs/maps.bt']);
    for (const [f, h] of Object.entries(before)) expect(after[f], `${f} must be left alone`).toBe(h);
    const lists = await text(join(dir, 'stubs', 'lists.bt'));
    expect(lists).toContain('declare native: lists');
    expect(lists).toMatch(/all: pred :: Block list: list :: List -> Boolean/);
  });
});

test('generate stubs -o writes to that directory instead', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk generate stubs lists -o my_stubs', async () => {
    const r = await uat.bt(['generate', 'stubs', 'lists', '-o', 'my_stubs'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/Generated 1 stub file\(s\) in my_stubs[\\/]/);
  });
  expect(await listFiles(join(dir, 'my_stubs'))).toEqual(['lists.bt']);
  expect(existsSync(join(dir, 'stubs'))).toBe(false);
});

test('generate stubs --native-dir reads a project\'s own compiled .beam files', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'native/foo.erl', FOO);
  await uat.step('setup: erlc +debug_info', async () => {
    const r = await uat.run('erlc', ['+debug_info', '-o', 'native', 'native/foo.erl'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
  await uat.step('beamtalk generate stubs --native-dir native', async () => {
    const r = await uat.bt(['generate', 'stubs', '--native-dir', 'native'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/foo\.beam \.\.\. 1 specs? found/);
    expect(r.stdout).toBe('');
  });
  const stub = await text(join(dir, 'stubs', 'foo.bt'));
  expect(stub).toContain('declare native: foo');
  expect(stub).toMatch(/bar: /);
});

test('generate stubs with no modules, an unknown module or a missing --native-dir exits 1 and writes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('no modules', async () => {
    const r = await uat.bt(['generate', 'stubs'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No modules specified');
    expect(r.stdout).toBe('');
  });
  await uat.step('an unknown module', async () => {
    const r = await uat.bt(['generate', 'stubs', 'no_such_module_zz'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no_such_module_zz.beam not found on code path');
    expect(r.stderr).toContain('No .beam files found for the requested modules');
    expect(r.stdout).toBe('');
  });
  await uat.step('a --native-dir that does not exist', async () => {
    const r = await uat.bt(['generate', 'stubs', '--native-dir', 'nodir'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Native directory 'nodir' does not exist");
    expect(r.stdout).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('generate stubs accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk generate stubs lists -o out${flag} ${flag}`, async () => {
      const r = await uat.bt(['generate', 'stubs', 'lists', '-o', `out${flag}`, flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toMatch(/Generated 1 stub file/);
    });
  }
  await uat.step('beamtalk generate stubs --help', async () => {
    const r = await uat.bt(['generate', 'stubs', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? generate stubs/);
    expect(r.stderr).toBe('');
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout. Incubating in targets.toml.
test('generate stubs -v keeps stdout empty, logging to stderr (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk generate stubs lists -v', async () => {
    const r = await uat.bt(['generate', 'stubs', 'lists', '-v'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });
});
