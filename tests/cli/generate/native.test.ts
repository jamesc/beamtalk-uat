// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk generate native` (ADR 0154 § 5, BT-5316): a skeleton `gen_server` for a
// `native:` Actor class, written next to where it is run. Nothing else changes.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test, writeSource } from '../../../lib/index.ts';
import { text } from '../git-support.ts';

const COUNTER = 'Actor subclass: Counter native: counter_impl\n\n  increment => self delegate\n  get => self delegate\n';

test('generate native writes a gen_server skeleton with a clause per delegate method, and reports it on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/Counter.bt', COUNTER);
  const before = await snapshot(dir);
  await uat.step('beamtalk generate native Counter', async () => {
    const r = await uat.bt(['generate', 'native', 'Counter'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Generated counter_impl.erl from');
    expect(r.stdout).toContain('2 handle_call/3 clause(s) for delegate methods');
    expect(r.stderr).toBe('');
  });
  await uat.step('counter_impl.erl is the only new file', async () => {
    const after = await snapshot(dir);
    expect(Object.keys(after).filter((f) => !(f in before))).toEqual(['counter_impl.erl']);
    for (const [f, h] of Object.entries(before)) expect(after[f], `${f} must be left alone`).toBe(h);
    const erl = await text(join(dir, 'counter_impl.erl'));
    expect(erl).toContain('-module(counter_impl).');
    expect(erl).toContain('-behaviour(gen_server).');
    expect(erl).toContain("handle_call({'increment', []}, _From, State)");
    expect(erl).toContain("handle_call({'get', []}, _From, State)");
  });
});

test('generate native refuses to overwrite an existing file unless --force', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/Counter.bt', COUNTER);
  await writeSource(dir, 'counter_impl.erl', '%% mine\n');
  await uat.step('beamtalk generate native Counter (file exists)', async () => {
    const r = await uat.bt(['generate', 'native', 'Counter'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("File 'counter_impl.erl' already exists. Use --force to overwrite.");
    expect(r.stdout).toBe('');
    expect(await text(join(dir, 'counter_impl.erl'))).toBe('%% mine\n');
  });
  await uat.step('beamtalk generate native Counter --force', async () => {
    const r = await uat.bt(['generate', 'native', 'Counter', '--force'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(await text(join(dir, 'counter_impl.erl'))).toContain('-module(counter_impl).');
  });
});

test('generate native on a class without native:, or a class with no source file, exits 1 and writes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/Plain.bt', 'Object subclass: Plain\n\n  class one => 1\n');
  const before = await snapshot(dir);
  await uat.step('a class with no native: declaration', async () => {
    const r = await uat.bt(['generate', 'native', 'Plain'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Class 'Plain' has no `native:` declaration");
    expect(r.stdout).toBe('');
  });
  await uat.step('a class with no source file', async () => {
    const r = await uat.bt(['generate', 'native', 'Nope'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Cannot find the source file for 'Nope'");
    expect(r.stdout).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
  expect(existsSync(join(dir, 'plain.erl'))).toBe(false);
});

test('generate native with no class name is a usage error (exit 2); -v, -vv and --help work', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk generate native', async () => {
    const r = await uat.bt(['generate', 'native']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('<CLASS_NAME>');
    expect(r.stdout).toBe('');
  });
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/Counter.bt', COUNTER);
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk generate native Counter --force ${flag}`, async () => {
      const r = await uat.bt(['generate', 'native', 'Counter', '--force', flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk generate native --help', async () => {
    const r = await uat.bt(['generate', 'native', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? generate native/);
    expect(r.stderr).toBe('');
  });
});
