// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6-interim: the legacy `lsp/*` and `mcp_*` scenarios, ported to TypeScript so the Rust
// harness can go (ADR 0154 § 14, BT-5305).
//
// BT-5322 absorbs these into J6 (live development), against a real workspace and with
// Zod-validated results. Until then they keep the legacy substring assertions, and (BT-5723)
// each LSP result is also parsed with its schema (schemas/lsp.ts) and checked for structure,
// ranges and positions against the fixture: a substring alone passed a result of the wrong
// shape or pointing at the wrong place. They keep the HAND-ROLLED stdio framing (lib/rpc.ts):
// no JSON-RPC library, so a framing bug in the server cannot be hidden.
//
//  - beamtalk-lsp runs standalone in AST mode (no workspace, no BEAM), Content-Length framed.
//  - beamtalk-mcp --start boots a live `beamtalk repl` workspace, newline-delimited.

import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rangeContains, rangeWithin, sameFile, symbolTreeProblems, tokenRange } from '../../lib/lsp-check.ts';
import { CompletionItemKind, LspCompletion, LspDefinition, LspDocumentSymbols, LspHover, SymbolKind } from '../../schemas/lsp.ts';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, scaffold, StdioRpc, test, writeSource, type RpcResponse, type Uat } from '../../lib/index.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

// Fixture sources (our own; line/character positions below are 0-based into these).
const LSP_SOURCES: Record<string, string> = {
  "LspHover.bt": "// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// A fixture class for the LSP lsp_hover scenario.\nObject subclass: LspHover\n\n  /// Return the initial value.\n  class start => 0\n\n  /// Add one to n.\n  increment: n => n + 1\n",
  "LspCompletion.bt": "// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// A fixture class for the LSP lsp_completion scenario.\nObject subclass: LspCompletion\n\n  /// Return the initial value.\n  class start => 0\n\n  /// Add one to n.\n  increment: n => n + 1\n",
  "LspDefinition.bt": "// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// A fixture class for the LSP lsp_definition scenario.\nObject subclass: LspDefinition\n\n  /// Return the initial value.\n  class start => 0\n\n  /// Add one to n.\n  increment: n => n + 1\n",
  "LspDocumentSymbol.bt": "// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// A fixture class for the LSP lsp_document_symbol scenario.\nObject subclass: LspDocumentSymbol\n\n  /// Return the initial value.\n  class start => 0\n\n  /// Add one to n.\n  increment: n => n + 1\n",
};

/** Spawn beamtalk-lsp and handshake. The caller owns the returned server and must stop it. */
function spawnLsp(uat: Uat, root: string): StdioRpc {
  return new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-lsp')), [], 'content-length', {
    cwd: root,
    env: uat.env.childEnv(),
    transcript: uat.transcript,
  });
}

async function initializeLsp(lsp: StdioRpc, root: string): Promise<void> {
  // The client declares the result forms the tests read (BT-5723): MarkupContent hovers,
  // hierarchical document symbols, plain Locations. Without them the spec lets a server answer
  // with MarkedString, SymbolInformation[] or LocationLink, which the schemas refuse.
  const capabilities = {
    textDocument: {
      hover: { contentFormat: ['markdown', 'plaintext'] },
      documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      definition: { linkSupport: false },
    },
  };
  const init = await lsp.request('initialize', { processId: null, rootUri: pathToFileURL(root).href, capabilities });
  expect(init.json.error, init.raw).toBeUndefined();
  lsp.notify('initialized', {});
}

/** A response, its `result`, and the fixture it was asked about (its path and text). */
interface LspAnswer {
  raw: string;
  result: unknown;
  path: string;
  text: string;
}

async function lspRequest(
  uat: Uat,
  method: string,
  file: string,
  position?: { line: number; character: number },
): Promise<LspAnswer> {
  const root = join(uat.env.work, 'lsp');
  await scaffold(uat, 'lsp');
  const path = await writeSource(root, `src/${file}`, LSP_SOURCES[file]!);
  const uri = pathToFileURL(path).href;
  // Spawned before the handshake and inside the try, so a failed `initialize` still stops it.
  const lsp = spawnLsp(uat, root);
  try {
    await initializeLsp(lsp, root);
    lsp.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'beamtalk', version: 1, text: LSP_SOURCES[file] },
    });
    const res = await lsp.request(method, { textDocument: { uri }, ...(position ? { position } : {}) });
    expect(res.json.error, res.raw).toBeUndefined();
    return { raw: res.raw, result: res.json.result, path, text: LSP_SOURCES[file]! };
  } finally {
    await lsp.stop();
  }
}

test('lsp/hover: hovering a class name reports what it extends', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/hover', async () => {
    const position = { line: 4, character: 18 };
    const { raw, result, text } = await lspRequest(uat, 'textDocument/hover', 'LspHover.bt', position);
    expect(raw).toContain('Extends:');
    // BT-5723: a Hover whose content says what the hovered class extends, over the hovered token.
    const hover = LspHover.parse(result);
    expect(hover.contents.value, raw).toMatch(/Extends:\W*Object\b/);
    expect(hover.contents.value, raw).toContain('LspHover');
    expect(hover.range, `a hover over a class name gives its range\n${raw}`).toEqual(tokenRange(text, 4, 'LspHover'));
    expect(rangeContains(hover.range!, position), raw).toBe(true);
  });
});

test('lsp/completion: completion offers self', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/completion', async () => {
    const { raw, result } = await lspRequest(uat, 'textDocument/completion', 'LspCompletion.bt', { line: 10, character: 18 });
    expect(raw).toContain('"self"');
    // BT-5723: `self` is offered as a keyword, and the method's parameter `n`, in scope at the
    // cursor (`increment: n => n + 1`), as a variable.
    const parsed = LspCompletion.parse(result);
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    const self = items.filter((i) => i.label === 'self');
    expect(self, raw.slice(0, 2000)).toHaveLength(1);
    expect(self[0]!.kind, 'self is a keyword').toBe(CompletionItemKind.Keyword);
    const n = items.filter((i) => i.label === 'n');
    expect(n, `the parameter in scope at the cursor\n${raw.slice(0, 2000)}`).toHaveLength(1);
    expect(n[0]!.kind, 'n is a variable').toBe(CompletionItemKind.Variable);
  });
});

test('lsp/definition: go to definition lands in the defining file', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/definition', async () => {
    const { raw, result, path, text } = await lspRequest(uat, 'textDocument/definition', 'LspDefinition.bt', { line: 4, character: 18 });
    expect(raw).toContain('LspDefinition.bt');
    // BT-5723: exactly one location, in this file, at the class name it was asked about.
    const parsed = LspDefinition.parse(result);
    const locations = Array.isArray(parsed) ? parsed : [parsed];
    expect(locations, raw).toHaveLength(1);
    expect(sameFile(locations[0]!.uri, path), `${locations[0]!.uri} is not ${path}`).toBe(true);
    expect(locations[0]!.range, raw).toEqual(tokenRange(text, 4, 'LspDefinition'));
  });
});

test('lsp/document_symbol: the outline lists the class methods', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/documentSymbol', async () => {
    const { raw, result, text } = await lspRequest(uat, 'textDocument/documentSymbol', 'LspDocumentSymbol.bt');
    expect(raw).toContain('increment:');
    // BT-5723: one class, its two methods as its children, each where the fixture defines it,
    // and a tree that is sound by the spec (selection inside range, child inside parent).
    const symbols = LspDocumentSymbols.parse(result);
    expect(symbols, raw).toHaveLength(1);
    const cls = symbols[0]!;
    expect(cls.name, raw).toMatch(/^LspDocumentSymbol\b/);
    expect(cls.kind, 'the class is a Class').toBe(SymbolKind.Class);
    expect(cls.selectionRange, raw).toEqual(tokenRange(text, 4, 'LspDocumentSymbol'));
    // The range covers the whole declaration; the spec lets it include the doc comment above
    // (line 3), and nothing earlier.
    expect(rangeWithin({ start: { line: 4, character: 0 }, end: cls.selectionRange.end }, cls.range), `the class range covers its declaration\n${raw}`).toBe(true);
    expect(cls.range.start.line, 'the class range starts no earlier than its doc comment').toBeGreaterThanOrEqual(3);
    expect([{ line: 3, character: 0 }, { line: 4, character: 0 }], `the class range starts at its doc comment or its declaration\n${raw}`).toContainEqual(cls.range.start);
    const children = cls.children ?? [];
    expect(children.map((c) => c.name).sort(), raw).toEqual(['increment:', 'start']);
    const increment = children.find((c) => c.name === 'increment:')!;
    expect(increment.kind, 'an instance method is a Method').toBe(SymbolKind.Method);
    expect(increment.selectionRange, raw).toEqual(tokenRange(text, 10, 'increment:'));
    const start = children.find((c) => c.name === 'start')!;
    expect(start.selectionRange, raw).toEqual(tokenRange(text, 7, 'start'));
    expect(symbolTreeProblems(symbols), raw).toEqual([]);
  });
});

// MCP: one tool call against a live workspace the server boots with --start.
/** The text of an MCP tool result (content[].text), failing on `isError`. Never the envelope. */
function resultText(res: RpcResponse): string {
  const r = res.json.result as { content?: { type?: string; text?: string }[]; isError?: boolean } | undefined;
  expect(r, res.raw).toBeDefined();
  expect(r!.isError, res.raw).not.toBe(true);
  const text = (r!.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  expect(text, `no text content in ${res.raw}`).not.toBe('');
  return text;
}

async function mcpEvaluate(uat: Uat, source: string, code: string): Promise<string> {
  // The server and the workspace it starts on this test's own epmd (BT-5396 shipped).
  await uat.privateEpmdForAll();
  const root = await scaffold(uat, 'mcp');
  await writeSource(root, 'src/mcp_fixture.bt', source);
  const mcp = new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-mcp')), ['--start'], 'newline', {
    cwd: root,
    env: uat.env.childEnv(),
    transcript: uat.transcript,
  });
  let answered = false;
  try {
    const init = await mcp.request(
      'initialize',
      { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beamtalk-uat', version: '0' } },
      120_000,
    );
    expect(init.json.error, init.raw).toBeUndefined();
    mcp.notify('notifications/initialized', {});
    const res = await mcp.request('tools/call', { name: 'evaluate', arguments: { code } }, 120_000);
    expect(res.json.error, res.raw).toBeUndefined();
    const text = resultText(res);
    answered = true;
    return text;
  } finally {
    await mcp.stop();
    // `--start` spawns a workspace that outlives the server: stop it, as a user would.
    // Scoped to this test's workspaces, so another test's workspace is never this test's leak.
    const own = await ownWorkspaceIds(uat, root).catch(() => []);
    await uat.bt(['workspace', 'stop'], { cwd: root, timeoutMs: 60_000 });
    const left = await remainingWorkspaceProcs(uat, 15, own);
    // Only assert cleanup when the call itself succeeded, so a real failure is not masked.
    if (answered) expect(left, 'workspace stop must leave nothing running').toEqual({ procs: [], names: [] });
  }
}

test('mcp_evaluate: the evaluate tool runs an expression in the live workspace', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('tools/call evaluate "1 + 1"', async () => {
    const text = await mcpEvaluate(uat, 'Object subclass: McpFixture\n\n  class greet => "hi from mcp"\n', '1 + 1');
    // The result text, not the JSON-RPC envelope (which always contains `"id":2`).
    expect(text, text).toMatch(/\b2\b/);
  }, { timeoutMs: 240_000 });
});

test('mcp_project_eval: the workspace loaded the project sources', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('tools/call evaluate "McpFixture greet"', async () => {
    const text = await mcpEvaluate(uat, 'Object subclass: McpFixture\n\n  class greet => "hi from project"\n', 'McpFixture greet');
    expect(text, text).toContain('hi from project');
  }, { timeoutMs: 240_000 });
});
