// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk registry site` (ADR 0154 § 5, BT-5316): renders a registry index as a
// static HTML site. Read-only on the index; the output directory is the only effect. The
// index is a local directory built in the sandbox, never the real one.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, listFiles, plain, snapshot, test } from '../../../lib/index.ts';
import { fileUrl, registryDir, text } from '../git-support.ts';

/** Index entries pointing at (never-created) repositories inside the test's own sandbox. */
const entries = (base: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `pkg${i}`, version: `0.${i}.0`, git: fileUrl(join(base, `pkg${i}.git`)), tag: `v0.${i}.0` }));

test('registry site renders an index page and a page per package, reporting on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const reg = await registryDir(uat, entries(uat.env.work, 2));
  const before = await snapshot(reg);
  await uat.step('beamtalk registry site --index <dir> --output site', async () => {
    const r = await uat.bt(['registry', 'site', '--index', reg, '--output', 'site']);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Generated registry site for 2 package(s)');
    expect(r.stdout).toMatch(/Output: site[\\/]/);
    expect(r.stderr).toBe('');
  });
  await uat.step('the site holds index.html, style.css and one page per package', async () => {
    const files = await listFiles(join(uat.env.work, 'site'));
    expect(files).toEqual(['index.html', 'pkg0.html', 'pkg1.html', 'style.css']);
    const index = await text(join(uat.env.work, 'site', 'index.html'));
    expect(index).toContain('<title>Beamtalk Package Registry</title>');
    expect(index).toContain('pkg0');
    expect(index).toContain('pkg1');
    expect(await text(join(uat.env.work, 'site', 'pkg1.html'))).toContain('0.1.0');
  });
  expect(await snapshot(reg), 'the index is read-only').toEqual(before);
});

test('registry site on an empty index renders a site for 0 packages; rendering twice gives the same files', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const reg = await registryDir(uat, []);
  for (const run of ['first', 'second']) {
    await uat.step(`beamtalk registry site (${run})`, async () => {
      const r = await uat.bt(['registry', 'site', '--index', reg, '--output', 'site']);
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('Generated registry site for 0 package(s)');
    });
  }
  expect(await listFiles(join(uat.env.work, 'site'))).toEqual(['index.html', 'style.css']);
});

test('registry site on a directory that is not an index exits 1 with the reason on stderr and writes nothing (BT-5400)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk registry site --index <empty dir>', async () => {
    const r = await uat.bt(['registry', 'site', '--index', uat.env.tmp, '--output', 'site']);
    expect(r.code).toBe(1);
    // The error is hard-wrapped, so compare it with the line breaks and box drawing removed.
    const flat = plain(r.stderr).replace(/[│\s]+/g, ' ');
    expect(flat).toContain('is not a valid registry index');
    expect(flat).toContain("expected a 'packages' directory");
    expect(r.stdout).toBe('');
  });
  expect(existsSync(join(uat.env.work, 'site'))).toBe(false);
});

test('registry site needs --index and --output: a missing one is a usage error (exit 2)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const [args, missing] of [
    [['registry', 'site', '--index', 'x'], '--output'],
    [['registry', 'site', '--output', 'out'], '--index'],
  ] as const) {
    await uat.step(`beamtalk ${args.join(' ')}`, async () => {
      const r = await uat.bt([...args]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(missing);
      expect(r.stdout).toBe('');
    });
  }
});

test('registry site accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const reg = await registryDir(uat, entries(uat.env.work, 1));
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk registry site ${flag}`, async () => {
      const r = await uat.bt(['registry', 'site', '--index', reg, '--output', `site${flag}`, flag]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('Generated registry site for 1 package(s)');
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk registry site --help', async () => {
    const r = await uat.bt(['registry', 'site', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? registry site/);
    expect(r.stderr).toBe('');
  });
});
