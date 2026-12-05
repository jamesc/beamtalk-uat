// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: hostile source input (ADR 0154 § 7, BT-5719).
//
// Compile-time input a user (or a generator, or an agent) can hand the toolchain: 20,000 levels
// of each bracket and a 20,000-term `**` chain, an unterminated string, a `/*`. exhaustion.test.ts
// covers runtime recursion and output size; this file covers the source text itself.
//
// - Deep nesting (BT-5181, BT-5237): `build`, `check` and `lint` end by exit code 1, not by a
//   signal or a stack overflow, with a diagnostic located in the file, in bounded time. `fmt`
//   skips a file with parse errors with a warning, as documented (docs/beamtalk-tooling.md, BT-5183),
//   and leaves it byte-identical. The LSP answers the next request and stays up; MCP gives a tool
//   error that explains the limit, and the workspace still answers `1 + 1`.
// - An unterminated string and a `/*` (BT-5182, BT-5229, docs/beamtalk-language-features.md
//   "Source text and literal limits"): the error points at the line, parsing resumes on the next
//   line, so `build` reports ONE error (not a cascade) and the LSP outline still lists the
//   methods after it.
//
// The LSP and MCP clients are the hand-rolled ones (lib/rpc.ts), as in the rest of the
// adversarial layer: a framing bug in the server cannot be hidden.

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, scaffold, StdioRpc, test, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { McpSession, type ToolResult } from '../../lib/mcp-session.ts';
import { runningWorkspaces } from '../../lib/signals.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** How deep each construct goes: far past any sane parser recursion limit. */
const DEPTH = 20_000;
/** A command on one hostile file must finish inside this (it takes well under a second on a healthy build). */
const BOUND_MS = 30_000;
/** How long a command is given before it is killed: past the bound, so a slow finish is still told apart from a hang. */
const KILL_MS = 60_000;

/** A crash, not a diagnostic: what the output of a command on hostile input must never contain. */
const CRASH = /overflowed its stack|stack overflow|panicked at|stack backtrace|RUST_BACKTRACE|internal error: entered unreachable|\bSIGSEGV\b|core dumped/i;

/** The head and tail of a command's output, for an assertion message (the output of a cascade is huge). */
function outline(r: RunResult): string {
  const cut = (s: string) => (s.length <= 3000 ? s : `${s.slice(0, 1500)}\n[... ${s.length - 3000} characters ...]\n${s.slice(-1500)}`);
  return `exit ${r.code}, signal ${r.signal}, ${r.durationMs} ms${r.timedOut ? ' (killed: timed out)' : ''}\n--- stdout\n${cut(r.stdout)}\n--- stderr\n${cut(r.stderr)}`;
}

/** The error diagnostics in a command's stderr (miette's `×` lines), without the per-file "Failed to compile" summary. */
function errorDiagnostics(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .filter((l) => /^\s*×/.test(l))
    .filter((l) => !/Failed to compile/.test(l))
    .map((l) => l.trim());
}

// ── deep nesting ──────────────────────────────────────────────────────────

/** Each deeply nested construct: its name and the method body that nests it DEPTH deep. */
const DEEP: { what: string; body: () => string }[] = [
  { what: '20,000 nested ( )', body: () => `${'('.repeat(DEPTH)}1${')'.repeat(DEPTH)}` },
  { what: '20,000 nested [ ] blocks', body: () => `${'['.repeat(DEPTH)}1${']'.repeat(DEPTH)}` },
  { what: '20,000 nested { } tuples', body: () => `${'{'.repeat(DEPTH)}1${'}'.repeat(DEPTH)}` },
  { what: '20,000 nested #( ) list literals', body: () => `${'#('.repeat(DEPTH)}1${')'.repeat(DEPTH)}` },
  { what: '20,000 nested #[ ] literals', body: () => `${'#['.repeat(DEPTH)}1${']'.repeat(DEPTH)}` },
  { what: 'a 20,000-term ** chain', body: () => Array(DEPTH).fill('2').join(' ** ') },
];

/** A source file of one class (`cls`, distinct per file in a shared project) whose only method (on line 3) is `body`. */
const deepSource = (body: string, cls = 'Deep') => `Object subclass: ${cls}\n\n  class v => ${body}\n`;

/** `beamtalk <cmd>` on a project whose src/deep.bt is hostile: ended by exit code, located, no crash, bounded. */
async function expectLocatedError(uat: Uat, project: string, cmd: string): Promise<void> {
  const r = await uat.bt([cmd], { cwd: project, timeoutMs: KILL_MS });
  expect(r.timedOut, `beamtalk ${cmd} did not finish in ${KILL_MS} ms\n${outline(r)}`).toBe(false);
  expect(r.signal, `beamtalk ${cmd} was ended by a signal\n${outline(r)}`).toBeNull();
  expect(r.code, outline(r)).toBe(1);
  expect(r.stdout + r.stderr, `a crash, not a diagnostic\n${outline(r)}`).not.toMatch(CRASH);
  expect(r.stderr, `a diagnostic located in deep.bt, on line 3\n${outline(r)}`).toMatch(/deep\.bt:3:\d+/);
  expect(r.durationMs, `beamtalk ${cmd} took ${r.durationMs} ms on one file\n${outline(r)}`).toBeLessThan(BOUND_MS);
}

for (const { what, body } of DEEP) {
  test(`${what}: build, check and lint fail with a located diagnostic, fmt skips it, all by exit code and in bounded time`, async ({ uat }) => {
    const project = await scaffold(uat, 'hostile');
    const source = deepSource(body());
    const file = await writeSource(project, 'src/deep.bt', source);
    for (const cmd of ['build', 'check', 'lint']) {
      await uat.step(`beamtalk ${cmd}: exit 1, a located diagnostic, no stack overflow, under ${BOUND_MS / 1000} s`, () => expectLocatedError(uat, project, cmd), {
        timeoutMs: KILL_MS + 30_000,
      });
    }
    await uat.step('beamtalk fmt: skips the file with a warning naming it (documented), leaves it untouched, by exit code', async () => {
      const r = await uat.bt(['fmt'], { cwd: project, timeoutMs: KILL_MS });
      expect(r.timedOut, outline(r)).toBe(false);
      expect(r.signal, outline(r)).toBeNull();
      expect(r.code, `a skip is a warning, not an error (as for any parse error, cli/fmt-corpus.test.ts)\n${outline(r)}`).toBe(0);
      expect(r.stdout + r.stderr, `a crash\n${outline(r)}`).not.toMatch(CRASH);
      expect(r.stderr, `the warning names the file\n${outline(r)}`).toMatch(/deep\.bt/);
      expect(r.durationMs, outline(r)).toBeLessThan(BOUND_MS);
      expect(await readFile(file, 'utf8'), 'fmt changed a file it could not parse').toBe(source);
    }, { timeoutMs: KILL_MS + 30_000 });
  });
}

/** Spawn beamtalk-lsp in `root` and handshake. The caller owns the server and must stop it. */
async function startLsp(uat: Uat, root: string): Promise<StdioRpc> {
  const lsp = new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-lsp')), [], 'content-length', {
    cwd: root,
    env: uat.env.childEnv(),
    transcript: uat.transcript,
  });
  try {
    const init = await lsp.request('initialize', { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} }, 60_000);
    expect(init.json.error, init.raw).toBeUndefined();
    lsp.notify('initialized', {});
  } catch (e) {
    await lsp.stop();
    throw e;
  }
  return lsp;
}

/** The names in a documentSymbol answer, at any depth (classes and their methods). */
function symbolNames(result: unknown): string[] {
  const names: string[] = [];
  const walk = (xs: unknown) => {
    if (!Array.isArray(xs)) return;
    for (const x of xs as { name?: unknown; children?: unknown }[]) {
      if (typeof x?.name === 'string') names.push(x.name);
      walk(x?.children);
    }
  };
  walk(result);
  return names;
}

test('the LSP on each deeply nested file: hover is answered, the next request too, and the server stays up', async ({ uat }) => {
  const project = await scaffold(uat, 'hostile_lsp');
  const lsp = await uat.step('start beamtalk-lsp', () => startLsp(uat, project));
  try {
    for (const [i, { what, body }] of DEEP.entries()) {
      await uat.step(`${what}: didOpen, hover, then documentSymbol, and the server is still running`, async () => {
        const path = await writeSource(project, `src/deep${i}.bt`, deepSource(body(), `Deep${i}`));
        const uri = pathToFileURL(path).href;
        lsp.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text: await readFile(path, 'utf8') } });
        const hover = await lsp.request('textDocument/hover', { textDocument: { uri }, position: { line: 2, character: 20 } }, BOUND_MS);
        expect(hover.json.error, `hover on ${what}: ${hover.raw.slice(0, 500)}`).toBeUndefined();
        const symbols = await lsp.request('textDocument/documentSymbol', { textDocument: { uri } }, BOUND_MS);
        expect(symbols.json.error, symbols.raw.slice(0, 500)).toBeUndefined();
        expect(lsp.exited, `beamtalk-lsp exited\n${lsp.stderr.slice(-2000)}`).toBe(false);
        expect(lsp.stderr, 'beamtalk-lsp reported a crash').not.toMatch(CRASH);
      }, { timeoutMs: 2 * BOUND_MS + 10_000 });
    }
  } finally {
    await lsp.stop();
  }
});

/** An MCP error that explains the limit it hit (nesting, or the size of the input), quickly: never a dropped connection. */
function expectExplainedError(r: ToolResult & { ms: number }, what: string): void {
  const raw = r.raw.slice(0, 2000);
  expect(r.isError, `${what}: no error (${r.ms} ms)\n${raw}`).toBe(true);
  expect(r.text, `${what}: the connection to the workspace dropped, nothing was explained\n${raw}`).not.toMatch(/connection closed|server may have restarted|timed? ?out/i);
  expect(r.text, `${what}: a crash\n${raw}`).not.toMatch(CRASH);
  expect(r.text, `${what}: the error does not explain the limit it hit\n${raw}`).toMatch(/too deep|nesting|too (long|large|big)|size limit|maximum/i);
  expect(r.ms, `${what}: took ${r.ms} ms`).toBeLessThan(BOUND_MS);
}

test('MCP load_file and evaluate on deeply nested source: an explained tool error, and the workspace still answers 1 + 1', async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await scaffold(uat, 'hostile_mcp');
  // Outside src/, so `--start` loads a clean project: the hostile files come in through the tools.
  const files = await Promise.all(DEEP.map(({ body }, i) => writeSource(project, `hostile/deep${i}.bt`, deepSource(body(), `Deep${i}`))));
  const mcp = await uat.step('beamtalk-mcp --start', () => McpSession.start(uat, project), { timeoutMs: 150_000 });
  const timed = async (name: string, args: Record<string, unknown>) => {
    const t = Date.now();
    const r = await mcp.call(name, args, KILL_MS);
    return { ...r, ms: Date.now() - t };
  };
  try {
    for (const [i, { what }] of DEEP.entries()) {
      await uat.step(`load_file of ${what}: an explained tool error`, async () => {
        expectExplainedError(await timed('load_file', { path: files[i]! }), `load_file (${what})`);
      }, { timeoutMs: KILL_MS + 10_000 });
    }
    for (const { what, body } of [DEEP[0]!, DEEP[5]!]) {
      await uat.step(`evaluate ${what}: an explained tool error`, async () => {
        expectExplainedError(await timed('evaluate', { code: body() }), `evaluate (${what})`);
      }, { timeoutMs: KILL_MS + 10_000 });
    }
    await uat.step('the workspace still answers 1 + 1', async () => {
      const r = await mcp.call('evaluate', { code: '1 + 1' }, 60_000);
      expect(r.isError, r.raw).toBe(false);
      expect(r.text).toMatch(/\b2\b/);
    });
  } finally {
    await uat.step('stop the server and the workspace', () => mcp.stop(), { timeoutMs: 90_000 });
  }
  expect(await runningWorkspaces(uat.env.home)).toEqual([]);
});

// ── an unterminated string and a block comment ─────────────────────────────

/** Line 3 holds the hostile text; `alpha` and `beta` come after it and must still parse. */
const UNTERMINATED = `// An unterminated string on line 3 (BT-5182).
Object subclass: Unclosed
  class bad => "never closed

  class alpha => 1

  class beta => 2
`;

const BLOCK_COMMENT = `// A block comment on line 3 (BT-5229).
Object subclass: Blocky
  /* not a comment in Beamtalk */

  class alpha => 1

  class beta => 2
`;

for (const { what, file, source, message } of [
  { what: 'an unterminated string on line 3', file: 'unclosed.bt', source: UNTERMINATED, message: /unterminated string literal starting at line 3, column 16/ },
  { what: 'a /* on line 3', file: 'blocky.bt', source: BLOCK_COMMENT, message: /block comments are not supported/ },
]) {
  test(`${what}: build reports one error at line 3, not a cascade, and the LSP outline still lists the methods after it`, async ({ uat }) => {
    const project = await scaffold(uat, 'recovery');
    const path = await writeSource(project, `src/${file}`, source);
    await uat.step('beamtalk build: exit 1 and exactly one error, located at line 3', async () => {
      const r = await uat.bt(['build'], { cwd: project, timeoutMs: KILL_MS });
      expect(r.code, outline(r)).toBe(1);
      expect(r.stdout + r.stderr, `a crash\n${outline(r)}`).not.toMatch(CRASH);
      expect(r.stderr, outline(r)).toMatch(message);
      expect(r.stderr, `the error is located at line 3 of ${file}\n${outline(r)}`).toContain(`${file}:3:`);
      expect(errorDiagnostics(r.stderr), `one error, not a cascade\n${outline(r)}`).toHaveLength(1);
    }, { timeoutMs: KILL_MS + 10_000 });
    await uat.step('beamtalk-lsp: documentSymbol lists alpha and beta, after the hostile line', async () => {
      const lsp = await startLsp(uat, project);
      try {
        const uri = pathToFileURL(path).href;
        lsp.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text: source } });
        const r = await lsp.request('textDocument/documentSymbol', { textDocument: { uri } }, BOUND_MS);
        expect(r.json.error, r.raw).toBeUndefined();
        const names = symbolNames(r.json.result);
        expect(names, r.raw).toContain('alpha');
        expect(names, r.raw).toContain('beta');
      } finally {
        await lsp.stop();
      }
    });
  });
}
