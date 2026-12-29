// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk agents refresh|check` (BT-5316). Newer than ADR 0154 § 5's list of 30
// leaf commands; covered the same way. The generated region of AGENTS.md and
// .github/copilot-instructions.md sits between `beamtalk:template` markers; text outside
// them is the project's own.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test } from '../../lib/index.ts';

/** `text` with the first heading inside its generated region edited; unchanged if there is none. */
function editGeneratedRegion(text: string): string {
  return text.replace(
    /<!-- beamtalk:template begin -->[\s\S]*?<!-- beamtalk:template end -->/,
    (region) => region.replace(/^## /m, '## EDITED: '),
  );
}

test('agents check on a fresh project says both files are current and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('beamtalk agents check', async () => {
    const r = await uat.bt(['agents', 'check'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('AGENTS.md: current');
    expect(r.stdout).toContain('copilot-instructions.md: current');
    expect(r.stderr).toBe('');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('agents check exits 1 on a drifted region, naming the file on stdout and the fix on stderr, and changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const file = join(dir, 'AGENTS.md');
  const pristine = readFileSync(file, 'utf8');
  const drifted = editGeneratedRegion(pristine);
  expect(drifted, 'the drift fixture no longer matches the scaffolded AGENTS.md').not.toBe(pristine);
  writeFileSync(file, drifted);
  const before = await snapshot(dir);
  await uat.step('beamtalk agents check', async () => {
    const r = await uat.bt(['agents', 'check'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('AGENTS.md: stale');
    expect(r.stderr).toContain('agents refresh');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('agents refresh restores the generated region and keeps the project notes outside the markers', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const file = join(dir, 'AGENTS.md');
  const pristine = readFileSync(file, 'utf8');
  const drifted = editGeneratedRegion(pristine);
  expect(drifted, 'the drift fixture no longer matches the scaffolded AGENTS.md').not.toBe(pristine);
  writeFileSync(file, drifted + '\n# my notes\n');
  await uat.step('beamtalk agents refresh', async () => {
    const r = await uat.bt(['agents', 'refresh'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('AGENTS.md: refreshed');
    expect(r.stderr).toBe('');
  });
  expect(readFileSync(file, 'utf8')).toBe(pristine + '\n# my notes\n');
  await uat.step('beamtalk agents check agrees', async () => {
    expect((await uat.bt(['agents', 'check'], { cwd: dir })).code).toBe(0);
  });
});

test('agents refresh on a current project changes nothing; a missing file is skipped, not created', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  rmSync(join(dir, 'AGENTS.md'));
  const before = await snapshot(dir);
  await uat.step('beamtalk agents refresh', async () => {
    const r = await uat.bt(['agents', 'refresh'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('AGENTS.md: missing (skipped)');
    expect(r.stdout).toContain('copilot-instructions.md: current');
  });
  expect(await snapshot(dir)).toEqual(before);
});

test('agents outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const sub of ['check', 'refresh']) {
    await uat.step(`beamtalk agents ${sub} in an empty directory`, async () => {
      const r = await uat.bt(['agents', sub]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('No beamtalk.toml found');
      expect(r.stdout).toBe('');
    });
  }
});

test('agents accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk agents check ${flag}`, async () => {
      const r = await uat.bt(['agents', 'check', flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
    });
  }
  for (const args of [['agents', '--help'], ['agents', 'check', '--help'], ['agents', 'refresh', '--help']]) {
    await uat.step(`beamtalk ${args.join(' ')}`, async () => {
      const r = await uat.bt(args);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`Usage: beamtalk(\\.exe)? ${args.slice(0, -1).join(' ')}`));
      expect(r.stderr).toBe('');
    });
  }
});
