// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Position arithmetic for the interim LSP tests (j6-interim, BT-5723): where a token of the
 * fixture is, and whether the ranges a server returns are where they must be. Expected ranges
 * are computed from the fixture text, never typed in as numbers.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LspDocumentSymbol, LspPosition, LspRange } from '../schemas/lsp.ts';

/** The range of the first `token` on 0-based `line` of `text` (LSP characters: UTF-16 units). */
export function tokenRange(text: string, line: number, token: string): LspRange {
  const l = text.split('\n')[line];
  if (l === undefined) throw new Error(`the fixture has no line ${line}`);
  const at = l.indexOf(token);
  if (at < 0) throw new Error(`line ${line} of the fixture has no ${JSON.stringify(token)}: ${JSON.stringify(l)}`);
  return { start: { line, character: at }, end: { line, character: at + token.length } };
}

const before = (a: LspPosition, b: LspPosition): boolean => a.line < b.line || (a.line === b.line && a.character <= b.character);

/** Is `pos` inside `r` (start inclusive, end inclusive, as an editor hit-tests a token)? */
export function rangeContains(r: LspRange, pos: LspPosition): boolean {
  return before(r.start, pos) && before(pos, r.end);
}

/** Is `inner` entirely inside `outer`? */
export function rangeWithin(inner: LspRange, outer: LspRange): boolean {
  return before(outer.start, inner.start) && before(inner.end, outer.end);
}

/**
 * Does `uri` name the file at `path`? Compared as real paths (macOS's /var is /private/var) and,
 * on Windows, without regard to case (`file:///C:/` and `file:///c%3A/` are one file).
 */
export function sameFile(uri: string, path: string): boolean {
  if (!uri.startsWith('file:')) return false;
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  let file: string;
  try {
    file = fileURLToPath(uri);
  } catch {
    return false; // a file: URI with a host, or an encoded separator: not a local path at all
  }
  const a = real(file);
  const b = real(path);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * What is wrong with a DocumentSymbol tree, by the spec: each `selectionRange` lies inside its
 * `range`, and each child's `range` inside its parent's. Empty when the tree is sound.
 */
export function symbolTreeProblems(symbols: LspDocumentSymbol[], parent?: LspDocumentSymbol): string[] {
  const out: string[] = [];
  for (const s of symbols) {
    if (!rangeWithin(s.selectionRange, s.range)) out.push(`${s.name}: selectionRange ${JSON.stringify(s.selectionRange)} is outside its range ${JSON.stringify(s.range)}`);
    if (parent && !rangeWithin(s.range, parent.range)) out.push(`${s.name}: range ${JSON.stringify(s.range)} is outside its parent ${parent.name}'s ${JSON.stringify(parent.range)}`);
    out.push(...symbolTreeProblems(s.children ?? [], s));
  }
  return out;
}
