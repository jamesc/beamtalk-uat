// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/mcp-session.ts toolResult: how a tools/call reply is read (hermetic).

import { expect, test } from '@playwright/test';
import { toolResult } from '../../lib/mcp-session.ts';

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
