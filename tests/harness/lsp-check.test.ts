// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the j6-framing LSP test's structural checks (BT-5723): the schemas
// (schemas/lsp.ts) and the position helpers (lib/lsp-check.ts) reject the wrong answers that
// the old substring assertions accepted. Hermetic.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { rangeContains, rangeWithin, sameFile, symbolTreeProblems, tokenRange } from '../../lib/lsp-check.ts';
import { LspCompletion, LspDefinition, LspDocumentSymbols, LspHover, LspRange } from '../../schemas/lsp.ts';

const FIXTURE = '// header\n\n\n/// doc\nObject subclass: LspHover\n\n  /// doc\n  class start => 0\n\n  /// doc\n  increment: n => n + 1\n';
const r = (l1: number, c1: number, l2: number, c2: number) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } });

test('tokenRange finds a token of the fixture, and fails loudly on one that is not there', () => {
  expect(tokenRange(FIXTURE, 4, 'LspHover')).toEqual(r(4, 17, 4, 25));
  expect(tokenRange(FIXTURE, 10, 'increment:')).toEqual(r(10, 2, 10, 12));
  expect(() => tokenRange(FIXTURE, 4, 'Nope')).toThrow(/has no "Nope"/);
  expect(() => tokenRange(FIXTURE, 99, 'x')).toThrow(/no line 99/);
});

test('a range that ends before it starts is not a range', () => {
  expect(LspRange.safeParse(r(4, 17, 4, 25)).success).toBe(true);
  expect(LspRange.safeParse(r(4, 25, 4, 17)).success).toBe(false);
  expect(LspRange.safeParse(r(5, 0, 4, 30)).success).toBe(false);
  expect(LspRange.safeParse({ start: { line: -1, character: 0 }, end: { line: 0, character: 0 } }).success).toBe(false);
});

test('hover: the old substring check passed these; the schema and the range check do not', () => {
  // A bare string with the right words (not a Hover at all).
  expect(LspHover.safeParse('Extends: Object').success).toBe(false);
  // The deprecated MarkedString form, or contents missing.
  expect(LspHover.safeParse({ contents: ['Extends: Object'] }).success).toBe(false);
  expect(LspHover.safeParse({ range: r(4, 17, 4, 25) }).success).toBe(false);
  // Right words, wrong place: the range does not cover the hovered position.
  const wrong = LspHover.parse({ contents: { kind: 'markdown', value: 'Extends: `Object`' }, range: r(0, 0, 0, 9) });
  expect(rangeContains(wrong.range!, { line: 4, character: 18 })).toBe(false);
  expect(wrong.range).not.toEqual(tokenRange(FIXTURE, 4, 'LspHover'));
});

test('completion: an item list or a CompletionList; anything else is refused', () => {
  expect(LspCompletion.safeParse([{ label: 'self', kind: 14 }]).success).toBe(true);
  expect(LspCompletion.safeParse({ isIncomplete: false, items: [{ label: 'self' }] }).success).toBe(true);
  expect(LspCompletion.safeParse('"self"').success).toBe(false);
  expect(LspCompletion.safeParse([{ label: '' }]).success).toBe(false);
  expect(LspCompletion.safeParse([{ label: 'self', kind: 99 }]).success).toBe(false);
});

test('definition: a location in another file named like the fixture is not the fixture', () => {
  const a = mkdtempSync(join(tmpdir(), 'btuat-lsp-'));
  const b = mkdtempSync(join(tmpdir(), 'btuat-lsp-'));
  try {
    const here = join(a, 'LspDefinition.bt');
    writeFileSync(here, FIXTURE);
    const elsewhere = join(b, 'LspDefinition.bt');
    writeFileSync(elsewhere, FIXTURE);
    expect(sameFile(pathToFileURL(here).href, here)).toBe(true);
    // The old check (`raw` contains 'LspDefinition.bt') passed this one.
    expect(sameFile(pathToFileURL(elsewhere).href, here)).toBe(false);
    expect(sameFile('untitled:LspDefinition.bt', here)).toBe(false);
    // A URI that is not a local path is "not this file", never an exception.
    expect(sameFile('file://otherhost/tmp/LspDefinition.bt', here)).toBe(false);
    expect(LspDefinition.safeParse({ uri: pathToFileURL(here).href }).success).toBe(false);
    expect(LspDefinition.safeParse([{ uri: pathToFileURL(here).href, range: r(4, 17, 4, 30) }]).success).toBe(true);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('documentSymbol: a tree that breaks the spec is reported, a sound one is not', () => {
  const sound = LspDocumentSymbols.parse([
    {
      name: 'C',
      kind: 5,
      range: r(4, 0, 10, 23),
      selectionRange: r(4, 17, 4, 18),
      children: [{ name: 'increment:', kind: 6, range: r(10, 2, 10, 23), selectionRange: r(10, 2, 10, 12), children: [] }],
    },
  ]);
  expect(symbolTreeProblems(sound)).toEqual([]);
  const childOutside = structuredClone(sound);
  childOutside[0]!.children![0]!.range = r(11, 0, 12, 0);
  childOutside[0]!.children![0]!.selectionRange = r(11, 0, 11, 1);
  expect(symbolTreeProblems(childOutside).join('\n')).toMatch(/outside its parent C/);
  const selectionOutside = structuredClone(sound);
  selectionOutside[0]!.selectionRange = r(2, 0, 2, 1);
  expect(symbolTreeProblems(selectionOutside).join('\n')).toMatch(/C: selectionRange .* is outside its range/);
  // A flat SymbolInformation list (no selectionRange) is not the hierarchical form the test reads.
  expect(LspDocumentSymbols.safeParse([{ name: 'increment:', kind: 6, location: { uri: 'file:///x', range: r(10, 2, 10, 12) } }]).success).toBe(false);
});

test('rangeWithin and rangeContains treat both ends as inclusive', () => {
  expect(rangeWithin(r(4, 17, 4, 25), r(4, 0, 10, 23))).toBe(true);
  expect(rangeWithin(r(4, 0, 10, 23), r(4, 17, 4, 25))).toBe(false);
  expect(rangeContains(r(4, 17, 4, 25), { line: 4, character: 25 })).toBe(true);
  expect(rangeContains(r(4, 17, 4, 25), { line: 4, character: 26 })).toBe(false);
});
