// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Editors: the language server's multi-file features (BT-5722, area LSP). The interim and J6 tests
// cover hover, completion, definition, outline and workspace-mode diagnostics; these cover the
// rest an editor uses on a project of several files:
//
//  - changes on disk (`workspace/didChangeWatchedFiles`): a changed file updates the diagnostics
//    of a dependent open file, a deleted file's classes disappear from other files' resolution
//    (BT-5078, BT-5188);
//  - `rename` of a class used in three files, of a selector with an inherited override, and of a
//    protocol named in a `uses:` clause (BT-5079, BT-5132): every reference is edited, the project
//    still builds, and nothing outside the project is touched;
//  - `references`: each use once, at its exact range;
//  - `formatting` and `rangeFormatting`: a range edits only its range, a syntax error no edits
//    (BT-5080);
//  - a file that makes the analyser fail leaves the server serving the other files (BT-5131).
//
// Every expectation is a position computed from the fixture text (lib/lsp-check.ts), never a
// substring of the raw JSON. The server runs with no workspace (AST mode, no BEAM), over the
// hand-rolled framing of lib/rpc.ts like j6-interim: the real client library stays in J6.

import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyTextEdits, sameFile, workspaceEditFiles, type LspTextEdit } from '../../lib/lsp-check.ts';
import { expect, scaffold, StdioRpc, test, writeSource, type Uat } from '../../lib/index.ts';
import { sleep } from '../../lib/proc.ts';
import type { LspLocation, LspRange } from '../../schemas/lsp.ts';

const TAGS = ['@max-otp'];
const SLOW = { timeoutMs: 120_000 };

interface Diagnostic {
  range: LspRange;
  severity?: number;
  message: string;
}
/** LSP DiagnosticSeverity: Error 1, Warning 2. */
const isProblem = (d: Diagnostic): boolean => d.severity === undefined || d.severity <= 2;

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/**
 * `beamtalk-lsp` over the HAND-ROLLED stdio framing (lib/rpc.ts), as j6-interim does: no JSON-RPC
 * library, so a framing bug in the server cannot be hidden (CLAUDE.md: the real client library is
 * J6's, nowhere else). Just enough of an editor for these tests: open, change, request, and the
 * diagnostics the server published.
 */
class Lsp {
  private readonly versions = new Map<string, number>();
  constructor(private readonly rpc: StdioRpc) {}

  static async start(uat: Uat, root: string): Promise<Lsp> {
    const rpc = new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-lsp')), [], 'content-length', { cwd: root, env: uat.env.childEnv(), transcript: uat.transcript });
    const lsp = new Lsp(rpc);
    try {
      // The client declares the forms the tests read: plain Locations, no LocationLink.
      const init = await rpc.request('initialize', { processId: null, rootUri: pathToFileURL(root).href, capabilities: { textDocument: { definition: { linkSupport: false }, publishDiagnostics: {} } } }, 60_000);
      expect(init.json.error, init.raw).toBeUndefined();
      rpc.notify('initialized', {});
    } catch (e) {
      await rpc.stop();
      throw e;
    }
    return lsp;
  }

  get exited(): boolean {
    return this.rpc.exited;
  }

  /** How many publishDiagnostics have arrived: the `since` of {@link waitForDiagnostics}. */
  get published(): { length: number } {
    return { length: this.rpc.notifications('textDocument/publishDiagnostics').length };
  }

  notify(method: string, params: unknown): void {
    this.rpc.notify(method, params);
  }

  async request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    const res = await this.rpc.request(method, params, timeoutMs);
    expect(res.json.error, `${method}: ${res.raw.slice(0, 500)}`).toBeUndefined();
    return res.json.result as T;
  }

  async open(path: string): Promise<{ uri: string; text: string }> {
    const uri = pathToFileURL(path).href;
    const text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    this.versions.set(uri, 1);
    this.rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text } });
    return { uri, text };
  }

  change(uri: string, text: string): void {
    const version = (this.versions.get(uri) ?? 1) + 1;
    this.versions.set(uri, version);
    this.rpc.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
  }

  /** Diagnostics of `uri` published after the `since`-th publication that satisfy `ok`. */
  async waitForDiagnostics(uri: string, since: { length: number } | number, ok: (d: Diagnostic[]) => boolean, timeoutMs = 30_000): Promise<Diagnostic[]> {
    const from = typeof since === 'number' ? since : since.length;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const mine = this.rpc
        .notifications('textDocument/publishDiagnostics')
        .slice(from)
        .map((n) => n.params as { uri: string; diagnostics: Diagnostic[] })
        .filter((p) => p.uri === uri);
      const hit = mine.find((p) => ok(p.diagnostics));
      if (hit) return hit.diagnostics;
      if (this.rpc.exited) throw new Error(`beamtalk-lsp exited while waiting for diagnostics\n${this.rpc.stderr.slice(-500)}`);
      if (Date.now() > deadline) throw new Error(`no matching diagnostics for ${uri} within ${timeoutMs}ms; last published: ${JSON.stringify(mine.at(-1)?.diagnostics ?? null)}`);
      await sleep(50);
    }
  }

  async stop(): Promise<void> {
    await this.rpc.stop();
  }
}

/** A project of `files` (path under `src/` -> text), the server started on it and initialized. */
async function project(uat: Uat, name: string, files: Record<string, string>): Promise<{ dir: string; lsp: Lsp }> {
  const dir = await scaffold(uat, name);
  // The scaffold's own class is not part of what these tests are about.
  await rm(join(dir, 'src', `${name}.bt`), { force: true });
  await rm(join(dir, 'test'), { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) await writeSource(dir, `src/${rel}`, text);
  return { dir, lsp: await Lsp.start(uat, dir) };
}

const at = (dir: string, rel: string): string => join(dir, 'src', rel);

/** Every (line, character) range at which `needle` occurs in `text` as a whole word. */
function wordRanges(text: string, needle: string): LspRange[] {
  const out: LspRange[] = [];
  text.split('\n').forEach((l, line) => {
    for (const m of l.matchAll(new RegExp(`(?<![\\w:])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'g'))) {
      out.push({ start: { line, character: m.index! }, end: { line, character: m.index! + needle.length } });
    }
  });
  return out;
}

const sortRanges = (rs: LspRange[]): LspRange[] =>
  [...rs].sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character);

/** The locations of a `references` answer, as `file -> ranges`, files named relative to `dir`. */
function byFile(dir: string, locs: LspLocation[]): Record<string, LspRange[]> {
  const out: Record<string, LspRange[]> = {};
  for (const l of locs) {
    const rel = relative(join(dir, 'src'), fileURLToPath(l.uri)).split(sep).join('/');
    (out[rel] ??= []).push(l.range);
  }
  for (const k of Object.keys(out)) out[k] = sortRanges(out[k]!);
  return out;
}

/**
 * Apply a `WorkspaceEdit` to the files on disk, as an editor does; returns the files it edited.
 * Every file must be inside `dir`: an edit outside the project fails the test.
 */
async function applyWorkspaceEdit(dir: string, edit: unknown): Promise<string[]> {
  const files = workspaceEditFiles(edit);
  const touched: string[] = [];
  for (const [uri, edits] of files) {
    const path = fileURLToPath(uri);
    const rel = relative(dir, path);
    expect(rel.startsWith('..') || isAbsolute(rel) || rel === '', `the edit reaches outside the project: ${uri}`).toBe(false);
    const text = await readFile(path, 'utf8');
    await writeFile(path, applyTextEdits(text, edits as LspTextEdit[]));
    touched.push(rel.split(sep).join('/'));
  }
  return touched.sort();
}

/**
 * After a class or protocol rename, the file that carried the old name follows it, as the toolchain's
 * own error asks ("Rename this file to 'beast.bt'"): Erlang module names come from file names. The
 * server owes the text edits; that the file is renamed is the user's (the editor's) step.
 */
async function renameFile(dir: string, from: string, to: string): Promise<void> {
  await rename(join(dir, 'src', from), join(dir, 'src', to));
}

/** `beamtalk build` on `dir` succeeds. */
async function expectBuilds(uat: Uat, dir: string): Promise<void> {
  const r = await uat.bt(['build'], { cwd: dir, timeoutMs: 180_000 });
  expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(0);
}

/** The start position of the `n`-th occurrence of `needle` (0-based) in `text`. */
function pos(text: string, needle: string, n = 0): { line: number; character: number } {
  const all: { line: number; character: number }[] = [];
  text.split('\n').forEach((l, line) => {
    let from = 0;
    for (;;) {
      const i = l.indexOf(needle, from);
      if (i < 0) break;
      all.push({ line, character: i });
      from = i + 1;
    }
  });
  const p = all[n];
  if (!p) throw new Error(`no occurrence #${n} of ${JSON.stringify(needle)}`);
  return p;
}

// ── fixtures ──────────────────────────────────────────────────────────────────────

const ANIMAL = 'Actor subclass: Animal\n\n  speak -> String => "..."\n\n  describe -> String => self speak\n';
const DOG = 'Animal subclass: Dog\n\n  speak -> String => "woof"\n';
const KEEPER = 'Actor subclass: Keeper\n\n  class run -> String => Dog spawn describe\n\n  class other -> Animal => Animal spawn\n';

// ── changes on disk ───────────────────────────────────────────────────────────────

test('LSP: a file changed on disk (didChangeWatchedFiles) updates the diagnostics of a dependent open file', { tag: TAGS }, async ({ uat }) => {
  const USER = 'Actor subclass: Keeper\n\n  class other -> Animal => Animal spawn\n';
  const { dir, lsp } = await uat.step('start the server on a project of two files', () => project(uat, 'lsp_watch', { 'animal.bt': ANIMAL, 'keeper.bt': USER }), SLOW);
  try {
    const since = lsp.published.length;
    const { uri } = await lsp.open(at(dir, 'keeper.bt'));
    await uat.step('the dependent file is clean while the class it uses exists', async () => {
      await lsp.waitForDiagnostics(uri, since, (d) => !d.some(isProblem));
    });
    const animalUri = pathToFileURL(at(dir, 'animal.bt')).href;
    await uat.step('rename the class on disk: the open file gets a problem on the line that uses it', async () => {
      const mark = lsp.published.length;
      await writeFile(at(dir, 'animal.bt'), ANIMAL.replaceAll('Animal', 'Beast'));
      lsp.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: animalUri, type: 2 }] });
      const diags = await lsp.waitForDiagnostics(uri, mark, (d) => d.some(isProblem), 30_000);
      expect(diags.filter(isProblem).map((d) => d.range.start.line), 'on the line that names it').toContain(2);
    });
    await uat.step('restore it on disk: the problem clears', async () => {
      const mark = lsp.published.length;
      await writeFile(at(dir, 'animal.bt'), ANIMAL);
      lsp.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: animalUri, type: 2 }] });
      await lsp.waitForDiagnostics(uri, mark, (d) => !d.some(isProblem), 30_000);
    });
  } finally {
    await lsp.stop();
  }
});

test('LSP: a file deleted on disk (didChangeWatchedFiles) takes its classes out of the resolution of other files', { tag: TAGS }, async ({ uat }) => {
  const { dir, lsp } = await uat.step('start the server on a project of three files', () => project(uat, 'lsp_delete', { 'animal.bt': ANIMAL, 'dog.bt': DOG, 'keeper.bt': KEEPER }), SLOW);
  try {
    const keeperPath = at(dir, 'keeper.bt');
    const dogUri = pathToFileURL(at(dir, 'dog.bt')).href;
    const since = lsp.published.length;
    const { uri, text } = await lsp.open(keeperPath);
    await uat.step('the user of Dog and Animal is clean, and Dog is in the workspace symbols', async () => {
      await lsp.waitForDiagnostics(uri, since, (d) => !d.some(isProblem));
      const syms = await lsp.request<{ name: string; location: { uri: string } }[] | null>('workspace/symbol', { query: 'Dog' });
      expect((syms ?? []).filter((s) => s.name === 'Dog' && sameFile(s.location.uri, at(dir, 'dog.bt')))).toHaveLength(1);
    });
    await uat.step('delete dog.bt on disk: its class is gone from the symbols and from the user\'s resolution', async () => {
      const mark = lsp.published.length;
      await rm(at(dir, 'dog.bt'));
      lsp.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: dogUri, type: 3 }] });
      const diags = await lsp.waitForDiagnostics(uri, mark, (d) => d.some(isProblem), 30_000);
      const dogUse = pos(text, 'Dog spawn').line;
      expect(diags.filter(isProblem).map((d) => d.range.start.line), 'the problem is on the line that used Dog').toContain(dogUse);
      const syms = await lsp.request<{ name: string }[] | null>('workspace/symbol', { query: 'Dog' });
      expect((syms ?? []).filter((s) => s.name === 'Dog'), 'a deleted file\'s class is still a workspace symbol').toEqual([]);
    });
  } finally {
    await lsp.stop();
  }
});

// ── rename ────────────────────────────────────────────────────────────────────────

test('LSP: rename of a class used in three files edits every reference, the project still builds, nothing outside it is edited', { tag: TAGS }, async ({ uat }) => {
  const { dir, lsp } = await uat.step('start the server on a project of three files', () => project(uat, 'lsp_rename_class', { 'animal.bt': ANIMAL, 'dog.bt': DOG, 'keeper.bt': KEEPER }), SLOW);
  try {
    const animal = await lsp.open(at(dir, 'animal.bt'));
    await lsp.open(at(dir, 'dog.bt'));
    await lsp.open(at(dir, 'keeper.bt'));
    const p = pos(ANIMAL, 'Animal');
    await uat.step('prepareRename answers the class name\'s own range', async () => {
      const r = await lsp.request<{ range: LspRange; placeholder: string } | LspRange | null>('textDocument/prepareRename', { textDocument: { uri: animal.uri }, position: p });
      const range = r && 'range' in r ? r.range : r;
      expect(range, JSON.stringify(r)).toEqual({ start: p, end: { line: p.line, character: p.character + 'Animal'.length } });
    });
    const edit = await uat.step('rename Animal to Beast', () => lsp.request<unknown>('textDocument/rename', { textDocument: { uri: animal.uri }, position: p, newName: 'Beast' }));
    await uat.step('the edit covers every use, in all three files, and only those', async () => {
      const files = workspaceEditFiles(edit);
      const got: Record<string, LspRange[]> = {};
      for (const [uri, edits] of files) {
        for (const e of edits) expect(e.newText).toBe('Beast');
        got[relative(join(dir, 'src'), fileURLToPath(uri)).split(sep).join('/')] = sortRanges(edits.map((e) => e.range));
      }
      expect(got).toEqual({
        'animal.bt': wordRanges(ANIMAL, 'Animal'),
        'dog.bt': wordRanges(DOG, 'Animal'),
        'keeper.bt': wordRanges(KEEPER, 'Animal'),
      });
    });
    await uat.step('applied, no old name is left and the project builds', async () => {
      const edited = await applyWorkspaceEdit(dir, edit);
      expect(edited).toEqual(['src/animal.bt', 'src/dog.bt', 'src/keeper.bt']);
      for (const f of edited) expect(await readFile(join(dir, f), 'utf8'), f).not.toMatch(/\bAnimal\b/);
      await renameFile(dir, 'animal.bt', 'beast.bt');
      await expectBuilds(uat, dir);
    });
  } finally {
    await lsp.stop();
  }
});

test('LSP: rename of a selector edits its definition, the override in a subclass and every send, the project still builds', { tag: TAGS }, async ({ uat }) => {
  // BT-5079: rename and references skip the inherited override and the sends.
  const { dir, lsp } = await uat.step('start the server on a project of three files', () => project(uat, 'lsp_rename_selector', { 'animal.bt': ANIMAL, 'dog.bt': DOG, 'keeper.bt': KEEPER }), SLOW);
  try {
    const animal = await lsp.open(at(dir, 'animal.bt'));
    await lsp.open(at(dir, 'dog.bt'));
    await lsp.open(at(dir, 'keeper.bt'));
    const edit = await uat.step('rename speak to talk, from its definition in Animal', () => lsp.request<unknown>('textDocument/rename', { textDocument: { uri: animal.uri }, position: pos(ANIMAL, 'speak'), newName: 'talk' }));
    await uat.step('the edit covers the definition, the override in Dog and the send in Animal', async () => {
      const got: Record<string, LspRange[]> = {};
      for (const [uri, edits] of workspaceEditFiles(edit)) {
        for (const e of edits) expect(e.newText).toBe('talk');
        got[relative(join(dir, 'src'), fileURLToPath(uri)).split(sep).join('/')] = sortRanges(edits.map((e) => e.range));
      }
      expect(got).toEqual({ 'animal.bt': wordRanges(ANIMAL, 'speak'), 'dog.bt': wordRanges(DOG, 'speak') });
    });
    await uat.step('applied, no old selector is left and the project builds', async () => {
      await applyWorkspaceEdit(dir, edit);
      for (const f of ['animal.bt', 'dog.bt']) expect(await readFile(at(dir, f), 'utf8'), f).not.toMatch(/\bspeak\b/);
      await expectBuilds(uat, dir);
    });
  } finally {
    await lsp.stop();
  }
});

const GREETER = 'Protocol define: Greeter\n  greet -> String\n';
const GREETING_ANIMAL = 'Object subclass: Animal\n  uses: Greeter\n\n  greet -> String => "..."\n';
const GREETING_PERSON = 'Object subclass: Person\n  uses: Greeter\n\n  greet -> String => "hello"\n';

test('LSP: rename of a protocol named in uses: clauses edits the definition and every clause, the project still builds', { tag: TAGS }, async ({ uat }) => {
  // BT-5132: rename and references do not visit `uses:` clauses.
  const { dir, lsp } = await uat.step('start the server on a project of three files', () => project(uat, 'lsp_rename_protocol', { 'greeter.bt': GREETER, 'animal.bt': GREETING_ANIMAL, 'person.bt': GREETING_PERSON }), SLOW);
  try {
    const greeter = await lsp.open(at(dir, 'greeter.bt'));
    await lsp.open(at(dir, 'animal.bt'));
    await lsp.open(at(dir, 'person.bt'));
    const edit = await uat.step('rename Greeter to Salute', () => lsp.request<unknown>('textDocument/rename', { textDocument: { uri: greeter.uri }, position: pos(GREETER, 'Greeter'), newName: 'Salute' }));
    await uat.step('the edit covers the definition and both uses: clauses', async () => {
      const got: Record<string, LspRange[]> = {};
      for (const [uri, edits] of workspaceEditFiles(edit)) {
        for (const e of edits) expect(e.newText).toBe('Salute');
        got[relative(join(dir, 'src'), fileURLToPath(uri)).split(sep).join('/')] = sortRanges(edits.map((e) => e.range));
      }
      expect(got).toEqual({
        'greeter.bt': wordRanges(GREETER, 'Greeter'),
        'animal.bt': wordRanges(GREETING_ANIMAL, 'Greeter'),
        'person.bt': wordRanges(GREETING_PERSON, 'Greeter'),
      });
    });
    await uat.step('applied, no old name is left and the project builds', async () => {
      await applyWorkspaceEdit(dir, edit);
      for (const f of ['greeter.bt', 'animal.bt', 'person.bt']) expect(await readFile(at(dir, f), 'utf8'), f).not.toMatch(/\bGreeter\b/);
      await renameFile(dir, 'greeter.bt', 'salute.bt');
      await expectBuilds(uat, dir);
    });
  } finally {
    await lsp.stop();
  }
});

// ── references ────────────────────────────────────────────────────────────────────

test('LSP: references returns each use of a class once, at its exact range', { tag: TAGS }, async ({ uat }) => {
  const { dir, lsp } = await uat.step('start the server on a project of three files', () => project(uat, 'lsp_references', { 'animal.bt': ANIMAL, 'dog.bt': DOG, 'keeper.bt': KEEPER }), SLOW);
  try {
    const animal = await lsp.open(at(dir, 'animal.bt'));
    await lsp.open(at(dir, 'dog.bt'));
    await lsp.open(at(dir, 'keeper.bt'));
    await uat.step('with the declaration: the definition and every use, once each', async () => {
      const locs = (await lsp.request<LspLocation[] | null>('textDocument/references', { textDocument: { uri: animal.uri }, position: pos(ANIMAL, 'Animal'), context: { includeDeclaration: true } })) ?? [];
      expect(byFile(dir, locs)).toEqual({
        'animal.bt': wordRanges(ANIMAL, 'Animal'),
        'dog.bt': wordRanges(DOG, 'Animal'),
        'keeper.bt': wordRanges(KEEPER, 'Animal'),
      });
    });
    await uat.step('without the declaration: the definition is not listed', async () => {
      const locs = (await lsp.request<LspLocation[] | null>('textDocument/references', { textDocument: { uri: animal.uri }, position: pos(ANIMAL, 'Animal'), context: { includeDeclaration: false } })) ?? [];
      expect(byFile(dir, locs)).toEqual({
        'dog.bt': wordRanges(DOG, 'Animal'),
        'keeper.bt': wordRanges(KEEPER, 'Animal'),
      });
    });
  } finally {
    await lsp.stop();
  }
});

// ── formatting ────────────────────────────────────────────────────────────────────

const MESSY = 'Object subclass: Messy\n\n  a   ->  Integer   =>   1\n\n  b   ->  Integer   =>   2\n\n  c   ->  Integer   =>   3\n';

test('LSP: rangeFormatting over one method leaves every line outside the range byte-identical', { tag: TAGS }, async ({ uat }) => {
  // BT-5080: a range selection reformats the whole file.
  const { dir, lsp } = await uat.step('start the server on a project with an unformatted file', () => project(uat, 'lsp_range_format', { 'messy.bt': MESSY }), SLOW);
  try {
    const { uri, text } = await lsp.open(at(dir, 'messy.bt'));
    const lines = text.split('\n');
    const bLine = lines.findIndex((l) => l.includes('b   ->'));
    const range: LspRange = { start: { line: bLine, character: 0 }, end: { line: bLine, character: lines[bLine]!.length } };
    const edits = await uat.step('rangeFormatting over the line of b', async () =>
      (await lsp.request<LspTextEdit[] | null>('textDocument/rangeFormatting', { textDocument: { uri }, range, options: { tabSize: 2, insertSpaces: true } })) ?? []);
    await uat.step('the edits reformat b and nothing else', async () => {
      expect(edits.length, 'a method that needs formatting gets an edit').toBeGreaterThan(0);
      const out = applyTextEdits(text, edits).split('\n');
      const before = lines.slice(0, bLine);
      const after = lines.slice(bLine + 1);
      expect(out.slice(0, before.length), 'lines before the range').toEqual(before);
      expect(out.slice(out.length - after.length), 'lines after the range').toEqual(after);
      expect(out.join('\n')).toContain('  b -> Integer => 2');
    });
  } finally {
    await lsp.stop();
  }
});

test('LSP: formatting a file with a syntax error answers no edits, and a clean file formats like fmt', { tag: TAGS }, async ({ uat }) => {
  const BROKEN = 'Object subclass: Broken\n\n  foo   =>   ((\n';
  const { dir, lsp } = await uat.step('start the server on a clean unformatted file and a broken one', () => project(uat, 'lsp_format', { 'messy.bt': MESSY, 'broken.bt': BROKEN }), SLOW);
  try {
    const broken = await lsp.open(at(dir, 'broken.bt'));
    const messy = await lsp.open(at(dir, 'messy.bt'));
    const options = { tabSize: 2, insertSpaces: true };
    await uat.step('the broken file: no edits (it is not rewritten)', async () => {
      const edits = await lsp.request<LspTextEdit[] | null>('textDocument/formatting', { textDocument: { uri: broken.uri }, options });
      expect(edits ?? [], 'a file that does not parse is left alone').toEqual([]);
    });
    await uat.step('the clean file: the edits give what `beamtalk fmt` writes', async () => {
      const edits = (await lsp.request<LspTextEdit[] | null>('textDocument/formatting', { textDocument: { uri: messy.uri }, options })) ?? [];
      const viaLsp = applyTextEdits(messy.text, edits);
      expect(viaLsp, 'formatting changed the file').not.toBe(messy.text);
      const r = await uat.bt(['fmt', at(dir, 'messy.bt')], { cwd: dir, timeoutMs: 60_000 });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(viaLsp).toBe(await readFile(at(dir, 'messy.bt'), 'utf8'));
    });
  } finally {
    await lsp.stop();
  }
});

// ── a file the analyser cannot take ───────────────────────────────────────────────

test('LSP: a file that makes the analyser fail leaves the server serving the other files', { tag: TAGS }, async ({ uat }) => {
  // BT-5078 / BT-5131: one failed file must not poison the server. The hostile input is the one
  // of adversarial/hostile-source: 20,000 nested parentheses.
  const hostile = `Object subclass: Hostile\n\n  boom => ${'('.repeat(20_000)}1${')'.repeat(20_000)}\n`;
  const { dir, lsp } = await uat.step('start the server on a project of a good file and a hostile one', () => project(uat, 'lsp_hostile', { 'animal.bt': ANIMAL, 'dog.bt': DOG, 'hostile.bt': hostile }), SLOW);
  try {
    const animal = await lsp.open(at(dir, 'animal.bt'));
    const dog = await lsp.open(at(dir, 'dog.bt'));
    await lsp.open(at(dir, 'hostile.bt'));
    await uat.step('the server still answers: definition of Animal from Dog goes to animal.bt', async () => {
      const r = await lsp.request<LspLocation | LspLocation[] | null>('textDocument/definition', { textDocument: { uri: dog.uri }, position: pos(DOG, 'Animal') }, 60_000);
      const locs = r === null ? [] : Array.isArray(r) ? r : [r];
      expect(locs, JSON.stringify(r)).toHaveLength(1);
      expect(sameFile(locs[0]!.uri, at(dir, 'animal.bt'))).toBe(true);
      expect(locs[0]!.range).toEqual(wordRanges(ANIMAL, 'Animal')[0]);
    });
    await uat.step('references still find the uses in the other files', async () => {
      const locs = (await lsp.request<LspLocation[] | null>('textDocument/references', { textDocument: { uri: animal.uri }, position: pos(ANIMAL, 'Animal'), context: { includeDeclaration: true } }, 60_000)) ?? [];
      expect(byFile(dir, locs)).toEqual({ 'animal.bt': wordRanges(ANIMAL, 'Animal'), 'dog.bt': wordRanges(DOG, 'Animal') });
    });
    await uat.step('a later edit of a good file is still diagnosed', async () => {
      const mark = lsp.published.length;
      lsp.change(dog.uri, DOG.replace('"woof"', '"woof" )'));
      const diags = await lsp.waitForDiagnostics(dog.uri, mark, (d) => d.some(isProblem), 60_000);
      expect(diags.find(isProblem)!.range.start.line).toBe(2);
    });
    expect(lsp.exited, 'the server is still running').toBe(false);
  } finally {
    await lsp.stop();
  }
});
