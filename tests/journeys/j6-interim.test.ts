// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6-interim: the legacy `lsp/*` and `mcp_*` scenarios, ported to TypeScript so the Rust
// harness can go (ADR 0154 § 14, BT-5305).
//
// BT-5322 absorbs these into J6 (live development), against a real workspace and with
// Zod-validated results. Until then they keep the legacy contracts, with the same
// substring assertions on the response, and they keep the HAND-ROLLED stdio framing
// (lib/rpc.ts): no JSON-RPC library, so a framing bug in the server cannot be hidden.
//
//  - beamtalk-lsp runs standalone in AST mode (no workspace, no BEAM), Content-Length framed.
//  - beamtalk-mcp --start boots a live `beamtalk repl` workspace, newline-delimited.

import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
  const init = await lsp.request('initialize', { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} });
  expect(init.json.error, init.raw).toBeUndefined();
  lsp.notify('initialized', {});
}

async function lspRequest(
  uat: Uat,
  method: string,
  file: string,
  position?: { line: number; character: number },
): Promise<string> {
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
    return res.raw;
  } finally {
    await lsp.stop();
  }
}

test('lsp/hover: hovering a class name reports what it extends', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/hover', async () => {
    const raw = await lspRequest(uat, 'textDocument/hover', 'LspHover.bt', { line: 4, character: 18 });
    expect(raw).toContain('Extends:');
  });
});

test('lsp/completion: completion offers self', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/completion', async () => {
    const raw = await lspRequest(uat, 'textDocument/completion', 'LspCompletion.bt', { line: 10, character: 18 });
    expect(raw).toContain('"self"');
  });
});

test('lsp/definition: go to definition lands in the defining file', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/definition', async () => {
    const raw = await lspRequest(uat, 'textDocument/definition', 'LspDefinition.bt', { line: 4, character: 18 });
    expect(raw).toContain('LspDefinition.bt');
  });
});

test('lsp/document_symbol: the outline lists the class methods', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('textDocument/documentSymbol', async () => {
    const raw = await lspRequest(uat, 'textDocument/documentSymbol', 'LspDocumentSymbol.bt');
    expect(raw).toContain('increment:');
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
