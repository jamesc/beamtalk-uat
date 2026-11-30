// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk new` (ADR 0154 § 5). Absorbs the legacy `cli_new`, `cli_new_app`,
// `cli_new_fmt_clean` and `cli_new_app_fmt_clean` scenarios (BT-2476).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, snapshot, scaffold, test, writeSource } from '../../lib/index.ts';

test('new scaffolds a library package and says so on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk new hello', async () => {
    const r = await uat.bt(['new', 'hello']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Created library package 'hello'");
    expect(r.stderr).toBe('');
  });
  await uat.step('the file-system effects are confined to ./hello', async () => {
    expect(await listFiles(uat.env.work, ['hello'])).toEqual([]);
    const files = await listFiles(join(uat.env.work, 'hello'));
    for (const f of ['beamtalk.toml', 'src/hello.bt', 'test/hello_test.bt', 'README.md', '.gitignore']) expect(files, f).toContain(f);
    const toml = readFileSync(join(uat.env.work, 'hello', 'beamtalk.toml'), 'utf8');
    expect(toml).toMatch(/^name = "hello"$/m);
    expect(toml).toMatch(/^version = "\d+\.\d+\.\d+"$/m);
    expect(toml).not.toContain('[application]');
  });
});

test('new --app scaffolds an application package with a supervisor and Main', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk new --app', async () => {
    const r = await uat.bt(['new', 'svc', '--app']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Created application package 'svc'");
    expect(r.stderr).toBe('');
  });
  await uat.step('the application template is selected', async () => {
    const dir = join(uat.env.work, 'svc');
    const files = await listFiles(dir);
    for (const f of ['beamtalk.toml', 'src/main.bt', 'src/svc_app_sup.bt', 'test/main_test.bt']) expect(files, f).toContain(f);
    expect(readFileSync(join(dir, 'beamtalk.toml'), 'utf8')).toMatch(/^supervisor = "SvcAppSup"$/m);
  });
});

test('a freshly scaffolded library is fmt-clean (BT-2476)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'scaffold_fmt_clean');
  await uat.step('beamtalk fmt-check', async () => {
    const r = await uat.bt(['fmt-check'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
});

test('a freshly scaffolded application is fmt-clean (BT-2476)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'scaffold_app_fmt_clean', { app: true });
  await uat.step('beamtalk fmt-check', async () => {
    const r = await uat.bt(['fmt-check'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
});

test('a scaffolded library passes its own build and tests', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'lib_ok');
  await uat.step('beamtalk test', async () => {
    const r = await uat.bt(['test'], { cwd: dir, timeoutMs: 180_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/1 tests?, 1 passed, 0 failed/);
  }, { timeoutMs: 200_000 });
});

// Red until BT-5370 ships: the application template's own test does not compile
// (`Main new` is rejected). Incubating in targets.toml, linked to the issue.
test('a scaffolded application passes its own build and tests (BT-5370)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app_ok', { app: true });
  await uat.step('beamtalk build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, timeoutMs: 180_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, { timeoutMs: 200_000 });
  await uat.step('beamtalk test', async () => {
    const r = await uat.bt(['test'], { cwd: dir, timeoutMs: 180_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\b0 failed\b/);
  }, { timeoutMs: 200_000 });
});

test('new refuses an existing directory and leaves it alone', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = join(uat.env.work, 'taken');
  await writeSource(dir, 'keep.txt', 'mine\n');
  const before = await snapshot(dir);
  await uat.step('beamtalk new taken', async () => {
    const r = await uat.bt(['new', 'taken']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Directory 'taken' already exists");
    expect(r.stdout).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('new rejects invalid package names with exit 1 and creates nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const [name, why] of [
    ['bad name', 'lowercase'],
    ['1abc', 'start with a lowercase'],
    ['Upper', 'lowercase'],
  ] as const) {
    await uat.step(`beamtalk new ${JSON.stringify(name)}`, async () => {
      const r = await uat.bt(['new', name]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`Invalid package name '${name}'`);
      expect(r.stderr).toContain(why);
      expect(r.stdout).toBe('');
    });
  }
  expect(await listFiles(uat.env.work)).toEqual([]);
});

test('new without a name is a usage error: exit 2, stderr only', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk new', async () => {
    const r = await uat.bt(['new']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('<NAME>');
    expect(r.stdout).toBe('');
  });
  expect(existsSync(join(uat.env.work, 'beamtalk.toml'))).toBe(false);
});

test('new accepts the global -v flag', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk new -v v1', async () => {
    const r = await uat.bt(['new', '-v', 'v1']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Created library package 'v1'");
    expect(existsSync(join(uat.env.work, 'v1', 'beamtalk.toml'))).toBe(true);
  });
});
