// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk doc` (ADR 0154 § 5, BT-5316): HTML API docs from source. Progress is
// program output on stdout; errors go to stderr. There is no `--format json`.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, plain, scaffold, snapshot, test, writeSource } from '../../lib/index.ts';

test('doc generates HTML under docs/api, reports on stdout, and leaves sources alone', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before = await snapshot(dir);
  await uat.step('beamtalk doc', async () => {
    const r = await uat.bt(['doc'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Generated documentation for \d+ class/);
    expect(r.stdout).toMatch(/Output: docs[\\/]api/);
    expect(r.stderr).toBe('');
  });
  await uat.step('the effects are docs/api and nothing else', async () => {
    const files = await listFiles(join(dir, 'docs', 'api'));
    expect(files).toContain('index.html');
    expect(files.some((f) => /^P\.html$/.test(f)), files.join(',')).toBe(true);
    expect(readFileSync(join(dir, 'docs', 'api', 'P.html'), 'utf8')).toContain('P');
    const after = await snapshot(dir, ['docs']);
    for (const [f, h] of Object.entries(before)) if (!f.startsWith('docs/')) expect(after[f], `${f} must be left alone`).toBe(h);
  });
});

test('doc --output writes to that directory instead', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk doc --output site', async () => {
    const r = await uat.bt(['doc', '--output', 'site'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Output: site/);
  });
  expect(existsSync(join(dir, 'site', 'index.html'))).toBe(true);
  expect(existsSync(join(dir, 'docs', 'api'))).toBe(false);
});

test('doc takes a single source file', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await writeSource(dir, 'src/extra.bt', 'Object subclass: Extra\n\n  class one => 1\n');
  await uat.step('beamtalk doc src/extra.bt', async () => {
    const r = await uat.bt(['doc', 'src/extra.bt'], { cwd: dir });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Generating docs for 1 file(s)');
  });
  const files = await listFiles(join(dir, 'docs', 'api'));
  expect(files).toContain('Extra.html');
  expect(files).not.toContain('P.html');
});

test('doc --site builds the landing page and prose pages when the prose docs exist', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  // The toolchain names the prose pages it requires; write exactly those (stubs).
  await uat.step('beamtalk doc --site names the prose docs it needs', async () => {
    const r = await uat.bt(['doc', '--site'], { cwd: dir });
    expect(r.code).toBe(1);
    const missing = plain(r.stderr).replace(/-[│\s]+/g, '-').split('Missing prose docs')[1] ?? '';
    const needed = missing.match(/[\w.-]+\.md/g) ?? [];
    expect(needed.length, r.stderr).toBeGreaterThan(0);
    for (const name of needed) await writeSource(dir, `docs/${name}`, `# ${name}\n\nProse.\n`);
  });
  await uat.step('beamtalk doc --site', async () => {
    const r = await uat.bt(['doc', '--site'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Generated \d+ prose documentation page/);
    expect(r.stdout).toMatch(/Site root: docs[\\/]api/);
    expect(r.stderr).toBe('');
  });
  expect(existsSync(join(dir, 'docs', 'api', 'index.html'))).toBe(true);
});

test('doc --site without the prose docs exits 1 naming what is missing, on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk doc --site', async () => {
    const r = await uat.bt(['doc', '--site'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Missing prose docs');
    expect(r.stderr).toContain('beamtalk-installation.md');
  });
});

test('doc on a missing path exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk doc (no src directory)', async () => {
    const r = await uat.bt(['doc']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'src' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk doc nope', async () => {
    const r = await uat.bt(['doc', 'nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Path 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
});

test('doc accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk doc ${flag}`, async () => {
      const r = await uat.bt(['doc', flag], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('Generated documentation');
    });
  }
  await uat.step('beamtalk doc --help', async () => {
    const r = await uat.bt(['doc', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? doc/);
    expect(r.stderr).toBe('');
  });
});
