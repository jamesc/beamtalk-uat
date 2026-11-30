// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/mcp-session.ts toolResult: how a tools/call reply is read (hermetic).

import { expect, test } from '@playwright/test';
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Uat } from '../../lib/index.ts';
import { McpSession, toolResult } from '../../lib/mcp-session.ts';

const reply = (json: Record<string, unknown>) => ({ raw: JSON.stringify(json), json });

test('toolResult reads a result, an isError result and a JSON-RPC error', () => {
  expect(toolResult(reply({ id: 1, result: { content: [{ type: 'text', text: 'ok' }] } }))).toMatchObject({ text: 'ok', isError: false });
  expect(toolResult(reply({ id: 1, result: { content: [{ type: 'text', text: 'bad' }], isError: true } }))).toMatchObject({ text: 'bad', isError: true });
  expect(toolResult(reply({ id: 1, error: { code: -32602, message: 'nope' } })).isError).toBe(true);
});

test('toolResult reads a reply with neither result nor error as an error, never as an empty success', () => {
  const r = toolResult(reply({ jsonrpc: '2.0', id: 1 }));
  expect(r.isError).toBe(true);
  expect(r.text).toMatch(/malformed/);
  // A result that is not an object is malformed too.
  expect(toolResult(reply({ id: 1, result: 'text' })).isError).toBe(true);
});

test('McpSession.start: a failed start stops the workspace it may have booted (workspace stop), then rethrows', async () => {
  // A beamtalk-mcp that exits at once: node itself, which rejects `--start` as a bad option.
  const bin = await mkdtemp(join(tmpdir(), 'uat-mcp-start-'));
  try {
    const mcp = join(bin, process.platform === 'win32' ? 'beamtalk-mcp.exe' : 'beamtalk-mcp');
    if (process.platform === 'win32') await copyFile(process.execPath, mcp);
    else await symlink(process.execPath, mcp);
    const calls: { args: string[]; cwd?: string }[] = [];
    const uat = {
      toolchain: { bin: join(bin, 'beamtalk') },
      env: { childEnv: (e?: Record<string, string | undefined>) => ({ ...process.env, ...e }) },
      transcript: undefined,
      bt: async (args: string[], o: { cwd?: string } = {}) => {
        calls.push({ args, cwd: o.cwd });
        return { code: 0, stdout: '', stderr: '' };
      },
    } as unknown as Uat;
    await expect(McpSession.start(uat, bin, { timeoutMs: 20_000 })).rejects.toThrow();
    expect(calls).toEqual([{ args: ['workspace', 'stop'], cwd: bin }]);
    // A session joining a workspace others share must not stop it on its own failure.
    calls.length = 0;
    await expect(McpSession.start(uat, bin, { timeoutMs: 20_000, stopWorkspaceOnFailure: false })).rejects.toThrow();
    expect(calls, 'workspace commands a sibling session ran').toEqual([]);
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

test('toolResult reads an array result as malformed too', () => {
  expect(toolResult(reply({ id: 1, result: [] })).isError).toBe(true);
});
