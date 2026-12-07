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

/** A TextEdit, as the server sends it. */
export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

/** The byte-for-UTF-16-unit offset of `pos` in `text` (LSP characters are UTF-16 code units). */
function offsetAt(text: string, pos: LspPosition): number {
  const lines = text.split('\n');
  if (pos.line >= lines.length) return text.length;
  let off = 0;
  for (let i = 0; i < pos.line; i++) off += lines[i]!.length + 1;
  return off + Math.min(pos.character, lines[pos.line]!.length);
}

/** Apply `edits` (non-overlapping, any order) to `text`, as an editor applies one response. */
export function applyTextEdits(text: string, edits: LspTextEdit[]): string {
  const sorted = edits
    .map((e) => ({ s: offsetAt(text, e.range.start), e: offsetAt(text, e.range.end), t: e.newText }))
    .sort((a, b) => b.s - a.s || b.e - a.e);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.e > sorted[i - 1]!.s) throw new Error(`overlapping edits: ${JSON.stringify(edits)}`);
  }
  let out = text;
  for (const { s, e, t } of sorted) out = out.slice(0, s) + t + out.slice(e);
  return out;
}

/** The per-file edits of a `WorkspaceEdit` (`changes` or `documentChanges`), keyed by file uri. */
export function workspaceEditFiles(edit: unknown): Map<string, LspTextEdit[]> {
  const e = (edit ?? {}) as { changes?: Record<string, LspTextEdit[]>; documentChanges?: unknown[] };
  const out = new Map<string, LspTextEdit[]>();
  for (const [uri, edits] of Object.entries(e.changes ?? {})) out.set(uri, [...(out.get(uri) ?? []), ...edits]);
  for (const dc of e.documentChanges ?? []) {
    const d = dc as { textDocument?: { uri: string }; edits?: LspTextEdit[]; kind?: string };
    if (d.kind) throw new Error(`a ${d.kind} resource operation: the test applies text edits only`);
    if (d.textDocument) out.set(d.textDocument.uri, [...(out.get(d.textDocument.uri) ?? []), ...(d.edits ?? [])]);
  }
  return out;
}
