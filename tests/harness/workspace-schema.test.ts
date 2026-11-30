// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The `workspace list --format json` schema (schemas/workspace.ts): it takes what the
// toolchain prints and nothing looser than that.

import { expect, test } from '@playwright/test';
import { parseWorkspaceList } from '../../schemas/index.ts';

const RUNNING = { workspace_id: '7f3abff3a9f1', project_path: '/p/app', kind: 'workspace', status: 'running', port: 37595, pid: 2547, created_at: 1796066916 };
const STOPPED = { ...RUNNING, workspace_id: 'ws1', status: 'stopped', port: null, pid: null };
const text = (v: unknown) => JSON.stringify(v, null, 2);

test('the workspace list schema accepts the toolchain output: empty, running and stopped', () => {
  expect(parseWorkspaceList('[]')).toEqual([]);
  expect(parseWorkspaceList(text([RUNNING, STOPPED])).map((w) => w.status)).toEqual(['running', 'stopped']);
});

test('the workspace list schema rejects drift: a new key, a wrong type, a missing field, a status/port mismatch', () => {
  expect(() => parseWorkspaceList(text([{ ...RUNNING, extra: 1 }]))).toThrow();
  expect(() => parseWorkspaceList(text([{ ...RUNNING, port: '37595' }]))).toThrow();
  const { pid: _pid, ...noPid } = RUNNING;
  expect(() => parseWorkspaceList(text([noPid]))).toThrow();
  expect(() => parseWorkspaceList(text([{ ...RUNNING, port: null }]))).toThrow();
  expect(() => parseWorkspaceList(text([{ ...STOPPED, pid: 4 }]))).toThrow();
  expect(() => parseWorkspaceList(text([{ ...RUNNING, status: 'paused' }]))).toThrow();
  expect(() => parseWorkspaceList(text({ workspaces: [] }))).toThrow();
});
