// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5427: $GITHUB_OUTPUT is line-oriented, so a value with a line break would be read as extra
// outputs. Every write in scripts/ goes through lib/gh-output.ts, which refuses such a value.

import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatOutput, writeOutput } from '../../lib/gh-output.ts';

/** What the Actions runner would read back: the names of the `k=v` lines. */
const outputNames = (file: string): string[] => file.split('\n').filter((l) => l !== '').map((l) => l.slice(0, l.indexOf('=')));

test('a single-line value is written as one name=value line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-ghout-'));
  const f = join(dir, 'out');
  writeOutput('version', '0.9.0-pr.7', f);
  writeOutput('matrix', '{"a":[1,2]}', f);
  expect(await readFile(f, 'utf8')).toBe('version=0.9.0-pr.7\nmatrix={"a":[1,2]}\n');
});

test('a multiline value does not produce a second output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-ghout-'));
  const f = join(dir, 'out');
  for (const v of ['1.0\nevil=1', '1.0\r\nevil=1', '1.0\revil=1', '\n']) {
    expect(() => writeOutput('version', v, f), JSON.stringify(v)).toThrow(/line break/);
  }
  // nothing was written, so nothing the runner could read as `evil`
  await expect(readFile(f, 'utf8')).rejects.toThrow();
  writeOutput('version', 'ok', f);
  expect(outputNames(await readFile(f, 'utf8'))).toEqual(['version']);
});

test('a refused value is not echoed to stdout either (the runner reads `::` commands there)', () => {
  const real = process.stdout.write;
  const seen: string[] = [];
  process.stdout.write = ((c: string | Uint8Array) => (seen.push(String(c)), true)) as typeof process.stdout.write;
  try {
    expect(() => writeOutput('description', 'x\n::stop-commands::tok', undefined)).toThrow(/line break/);
    writeOutput('description', 'fine', undefined);
  } finally {
    process.stdout.write = real;
  }
  expect(seen).toEqual(['description=fine\n']);
});

test('an output name that is not an identifier is refused', () => {
  for (const n of ['', 'a=b', 'a\nb', '1a', 'a b']) expect(() => formatOutput(n, 'v'), JSON.stringify(n)).toThrow(/bad output name/);
});

test('nothing in scripts/ or lib/ names GITHUB_OUTPUT except lib/gh-output.ts', async () => {
  const { readFileSync } = await import('node:fs');
  const files: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(d, e.name));
      else if (e.name.endsWith('.ts')) files.push(join(d, e.name));
    }
  };
  await walk(join(import.meta.dirname, '..', '..', 'scripts'));
  await walk(join(import.meta.dirname, '..', '..', 'lib'));
  expect(files.length).toBeGreaterThan(5);
  // GITHUB_OUTPUT is named only by the writer itself, however a script might open the file
  for (const f of files.filter((f) => !f.endsWith(join('lib', 'gh-output.ts')))) expect(readFileSync(f, 'utf8'), f).not.toMatch(/env(\.|\[\s*['"])GITHUB_OUTPUT/);
});
