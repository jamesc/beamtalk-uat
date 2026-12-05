// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk fmt` on a realistic corpus (BT-5719). A file of its own, beside fmt.test.ts:
// the tests there are the BT-5305 contracts (the blocking set, tests/harness/blocking-set.test.ts),
// and every new test lands incubating.

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, scaffold, snapshot, test, writeSource, type RunResult } from '../../lib/index.ts';

const MESSY = 'Object subclass: Messy\n  class greet =>   "hi"\n';
const CANONICAL = 'Object subclass: Messy\n\n  class greet => "hi"\n';

// ── a realistic corpus (BT-5719, BT-5183) ────────────────────────────────────
// The contracts in fmt.test.ts format two lines with no comments, symbols or unusual numbers. This corpus
// has comments in the awkward places (trailing, between keyword parts, after a cascade `;`,
// before a block's `]`, inside list and dictionary literals), symbols (`#foo:bar:`, `#+`,
// `#'a b'`, `#'it''s'`, a non-ASCII one) and numbers (`16rFF`, `-16rFF`, `1e3`, `2.5e-3`, a
// 30-digit integer, `$a`), plus a CRLF file and a file with a byte-order mark (both documented
// as accepted, docs/beamtalk-language-features.md, BT-5182). docs/beamtalk-tooling.md (BT-5183):
// fmt never loses source; every comment stays, every number keeps its spelling, CRLF stays CRLF.

const CORPUS = join(import.meta.dirname, '..', '..', 'fixtures', 'fmt_corpus', 'src', 'corpus.bt');

/** Literals whose spelling fmt must keep byte for byte (counted, so a rewrite of any one shows). */
const LITERALS = ['16rFF', '-16rFF', '1e3', '2.5e-3', '123456789012345678901234567890', '$a', '#foo:bar:', "#'a b'", "#'it''s'", "#'café'", '#+'];

/** Generated (not committed: .gitattributes forces LF on every checkout), mis-formatted on purpose. */
const CRLF = ['// A CRLF file (BT-5182).', 'Object subclass: Crlf', '', '  /// One.', '  class one =>   16rFF // trailing on a CRLF line', ''].join('\r\n');
const BOM = `\uFEFF${['// A file with a byte-order mark (BT-5182).', 'Object subclass: Bommed', '', '  /// Two.', '  class two =>   2.5e-3 // trailing after a BOM', ''].join('\n')}`;

/** Every `//` comment's text, sorted (a multiset): what fmt may move but never drop or change. */
const comments = (text: string): string[] => [...text.matchAll(/\/\/[^\r\n]*/g)].map((m) => m[0].trimEnd()).sort();
/** How many times `lit` occurs in `text`. */
const occurrences = (text: string, lit: string): number => text.split(lit).length - 1;
const show = (r: RunResult): string => `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

test('fmt on a realistic corpus keeps every comment and literal spelling, its output checks, and a second run changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const before: Record<string, string> = {
    'src/corpus.bt': readFileSync(CORPUS, 'utf8'),
    'src/crlf.bt': CRLF,
    'src/bommed.bt': BOM,
  };
  for (const [rel, text] of Object.entries(before)) await writeFile(join(dir, rel), text);
  const after: Record<string, string> = {};
  await uat.step('the corpus is valid Beamtalk before fmt: check passes', async () => {
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, show(r)).toBe(0);
  });
  await uat.step('beamtalk fmt', async () => {
    const r = await uat.bt(['fmt'], { cwd: dir });
    expect(r.code, show(r)).toBe(0);
    for (const rel of Object.keys(before)) after[rel] = await readFile(join(dir, rel), 'utf8');
  });
  await uat.step('every comment is still there, with the same text', async () => {
    for (const [rel, text] of Object.entries(before)) expect(comments(after[rel]!), `${rel}\n--- after fmt\n${after[rel]}`).toEqual(comments(text));
  });
  await uat.step('the CRLF file keeps CRLF line endings', async () => {
    const text = after['src/crlf.bt']!;
    expect(text, text).toContain('\r\n');
    expect(text.match(/(?<!\r)\n/g), `a bare LF in a CRLF file\n${JSON.stringify(text)}`).toBeNull();
  });
  await uat.step('the formatted corpus is valid Beamtalk: check passes', async () => {
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, show(r)).toBe(0);
  });
  await uat.step('beamtalk fmt again changes nothing, and fmt-check agrees', async () => {
    const once = await snapshot(dir);
    const r = await uat.bt(['fmt'], { cwd: dir });
    expect(r.code, show(r)).toBe(0);
    expect(await snapshot(dir), 'the second fmt changed a file').toEqual(once);
    const c = await uat.bt(['fmt-check'], { cwd: dir });
    expect(c.code, show(c)).toBe(0);
  });
  await uat.step('every literal keeps its spelling, byte for byte', async () => {
    const text = Object.values(before).join('\n');
    const formatted = Object.values(after).join('\n');
    for (const lit of LITERALS) {
      expect(occurrences(text, lit), `${lit} is in the corpus`).toBeGreaterThan(0);
      expect(occurrences(formatted, lit), `${lit}: its spelling changed\n--- after fmt\n${after['src/corpus.bt']}`).toBe(occurrences(text, lit));
    }
  });
});

test('fmt skips a file with parse errors with a warning naming it, leaves it byte-identical, and formats the rest', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  // docs/beamtalk-tooling.md (BT-5183): "A file with parse errors is skipped with a warning".
  const dir = await scaffold(uat, 'p');
  const messy = await writeSource(dir, 'src/messy.bt', MESSY);
  const BROKEN = 'Object subclass: Broken\n  class bad =>   "never closed\n\n  class alpha =>   1\n';
  const broken = await writeSource(dir, 'src/broken.bt', BROKEN);
  await uat.step('beamtalk fmt', async () => {
    const r = await uat.bt(['fmt'], { cwd: dir });
    expect(r.code, show(r)).toBe(0);
    expect(r.stderr, `a warning naming the file it skipped\n${show(r)}`).toMatch(/broken\.bt/);
    expect(r.stderr, show(r)).toMatch(/warning/i);
    expect(r.stdout, show(r)).not.toMatch(/broken\.bt/);
  });
  await uat.step('the broken file is untouched and the valid one is formatted', async () => {
    expect(readFileSync(broken, 'utf8')).toBe(BROKEN);
    expect(readFileSync(messy, 'utf8')).toBe(CANONICAL);
  });
});
