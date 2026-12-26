// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 framing (BT-5414): `beamtalk-lsp` and `beamtalk-mcp` over the HAND-ROLLED stdio framing
// (lib/rpc.ts), beside j6-live-dev, which uses the real clients. A general JSON-RPC library can
// hide a framing bug in the server (BT-2480), so these two tests stay when j6-interim goes
// (owner decision, 2026-12-01). They also carry j6-interim's checks of each LSP result's
// structure, ranges and positions (BT-5723), which the J6 tests do not make.
//
// The fixture has non-ASCII text on purpose: a Content-Length that counts characters instead of
// bytes desynchronises the stream, so the answers after it are never read.

import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rangeContains, rangeWithin, sameFile, symbolTreeProblems, tokenRange } from '../../lib/lsp-check.ts';
import { CompletionItemKind, LspCompletion, LspDefinition, LspDocumentSymbols, LspHover, SymbolKind } from '../../schemas/lsp.ts';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, scaffold, StdioRpc, test, writeSource, type RpcResponse, type Uat } from '../../lib/index.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** The class the LSP is asked about. Lines and characters below are 0-based into it. */
const SOURCE = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Größe ✓: a fixture class for the framing check.
Object subclass: LspFraming

  /// Return the initial value.
  class start => 0

  /// Add one to n.
  increment: n => n + 1
`;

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

test('J6 framing: beamtalk-lsp over hand-rolled Content-Length framing answers hover, completion, definition and documentSymbol', { tag: ['@j6', '@max-otp'] }, async ({ uat }) => {
  const root = await scaffold(uat, 'lsp');
  const path = await writeSource(root, 'src/LspFraming.bt', SOURCE);
  const uri = pathToFileURL(path).href;
  const onClass = { line: 4, character: 18 };
  const lsp = spawnLsp(uat, root);
  const ask = async (method: string, position?: { line: number; character: number }): Promise<{ raw: string; result: unknown }> => {
    const res = await lsp.request(method, { textDocument: { uri }, ...(position ? { position } : {}) });
    expect(res.json.error, res.raw).toBeUndefined();
    return { raw: res.raw, result: res.json.result };
  };
  try {
    await uat.step('initialize and open a file with non-ASCII text', async () => {
      await initializeLsp(lsp, root);
      lsp.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text: SOURCE } });
    });

    await uat.step('hover: what the class extends and its non-ASCII doc comment, over its name', async () => {
      const { raw, result } = await ask('textDocument/hover', onClass);
      const hover = LspHover.parse(result);
      expect(hover.contents.value, raw).toMatch(/Extends:\W*Object\b/);
      expect(hover.contents.value, raw).toContain('LspFraming');
      expect(hover.contents.value, raw).toContain('Größe ✓');
      expect(hover.range, `a hover over a class name gives its range\n${raw}`).toEqual(tokenRange(SOURCE, 4, 'LspFraming'));
      expect(rangeContains(hover.range!, onClass), raw).toBe(true);
    });

    await uat.step('completion: self as a keyword and the parameter in scope as a variable', async () => {
      const { raw, result } = await ask('textDocument/completion', { line: 10, character: 18 });
      const parsed = LspCompletion.parse(result);
      const items = Array.isArray(parsed) ? parsed : parsed.items;
      const self = items.filter((i) => i.label === 'self');
      expect(self, raw.slice(0, 2000)).toHaveLength(1);
      expect(self[0]!.kind, 'self is a keyword').toBe(CompletionItemKind.Keyword);
      const n = items.filter((i) => i.label === 'n');
      expect(n, `the parameter in scope at the cursor\n${raw.slice(0, 2000)}`).toHaveLength(1);
      expect(n[0]!.kind, 'n is a variable').toBe(CompletionItemKind.Variable);
    });

    await uat.step('definition: exactly one location, at the class name in this file', async () => {
      const { raw, result } = await ask('textDocument/definition', onClass);
      const parsed = LspDefinition.parse(result);
      const locations = Array.isArray(parsed) ? parsed : [parsed];
      expect(locations, raw).toHaveLength(1);
      expect(sameFile(locations[0]!.uri, path), `${locations[0]!.uri} is not ${path}`).toBe(true);
      expect(locations[0]!.range, raw).toEqual(tokenRange(SOURCE, 4, 'LspFraming'));
    });

    await uat.step('documentSymbol: one class with its two methods, each where the file defines it', async () => {
      const { raw, result } = await ask('textDocument/documentSymbol');
      const symbols = LspDocumentSymbols.parse(result);
      expect(symbols, raw).toHaveLength(1);
      const cls = symbols[0]!;
      expect(cls.name, raw).toMatch(/^LspFraming\b/);
      expect(cls.kind, 'the class is a Class').toBe(SymbolKind.Class);
      expect(cls.selectionRange, raw).toEqual(tokenRange(SOURCE, 4, 'LspFraming'));
      // The range covers the whole declaration; the spec lets it include the doc comment above
      // (line 3), and nothing earlier.
      expect(rangeWithin({ start: { line: 4, character: 0 }, end: cls.selectionRange.end }, cls.range), `the class range covers its declaration\n${raw}`).toBe(true);
      expect(cls.range.start.line, 'the class range starts no earlier than its doc comment').toBeGreaterThanOrEqual(3);
      expect([{ line: 3, character: 0 }, { line: 4, character: 0 }], `the class range starts at its doc comment or its declaration\n${raw}`).toContainEqual(cls.range.start);
      const children = cls.children ?? [];
      expect(children.map((c) => c.name).sort(), raw).toEqual(['increment:', 'start']);
      const increment = children.find((c) => c.name === 'increment:')!;
      expect(increment.kind, 'an instance method is a Method').toBe(SymbolKind.Method);
      expect(increment.selectionRange, raw).toEqual(tokenRange(SOURCE, 10, 'increment:'));
      const start = children.find((c) => c.name === 'start')!;
      expect(start.selectionRange, raw).toEqual(tokenRange(SOURCE, 7, 'start'));
      expect(symbolTreeProblems(symbols), raw).toEqual([]);
    });
  } finally {
    await lsp.stop();
  }
});

/** The text of an MCP tool result (content[].text), failing on `isError`. Never the envelope. */
function resultText(res: RpcResponse): string {
  const r = res.json.result as { content?: { type?: string; text?: string }[]; isError?: boolean } | undefined;
  expect(r, res.raw).toBeDefined();
  expect(r!.isError, res.raw).not.toBe(true);
  const text = (r!.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  expect(text, `no text content in ${res.raw}`).not.toBe('');
  return text;
}

test('J6 framing: beamtalk-mcp over hand-rolled newline framing evaluates in the live workspace, with the project loaded', { tag: ['@j6', '@max-otp'] }, async ({ uat }) => {
  // The server and the workspace it starts on this test's own epmd (BT-5396).
  await uat.privateEpmdForAll();
  const root = await scaffold(uat, 'mcp');
  await writeSource(root, 'src/mcp_fixture.bt', 'Object subclass: McpFixture\n\n  class greet => "Größe ✓ from project"\n');
  const mcp = new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-mcp')), ['--start'], 'newline', { cwd: root, env: uat.env.childEnv(), transcript: uat.transcript });
  const evaluate = async (code: string): Promise<string> => {
    const res = await mcp.request('tools/call', { name: 'evaluate', arguments: { code } }, 60_000);
    expect(res.json.error, res.raw).toBeUndefined();
    return resultText(res);
  };
  let done = false;
  try {
    await uat.step('initialize', async () => {
      const init = await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beamtalk-uat', version: '0' } }, 110_000);
      expect(init.json.error, init.raw).toBeUndefined();
      mcp.notify('notifications/initialized', {});
    }, { timeoutMs: 120_000 });
    await uat.step('evaluate answers with non-ASCII text from the project\'s own class', async () => {
      const text = await evaluate('McpFixture greet');
      expect(text, text).toContain('Größe ✓ from project');
    }, { timeoutMs: 90_000 });
    await uat.step('the next answer is read too: evaluate "1 + 1"', async () => {
      // The result text, not the JSON-RPC envelope (whose ids are digits too).
      const text = await evaluate('1 + 1');
      expect(text, text).toMatch(/\b2\b/);
    }, { timeoutMs: 90_000 });
    done = true;
  } finally {
    await mcp.stop();
    // `--start` spawns a workspace that outlives the server: stop it, as a user would.
    const own = await ownWorkspaceIds(uat, root).catch(() => []);
    await uat.bt(['workspace', 'stop'], { cwd: root, timeoutMs: 60_000 });
    const left = await remainingWorkspaceProcs(uat, 15, own);
    if (done) expect(left, 'workspace stop must leave nothing running').toEqual({ procs: [], names: [] });
  }
});
