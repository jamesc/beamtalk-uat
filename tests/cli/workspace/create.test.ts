// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace create` (ADR 0154 § 5, BT-5316): registers a named workspace
// for the current project; with --background it also starts the node.

import { expect, listFiles, scaffold, test } from '../../../lib/index.ts';
import { parseWorkspaceList } from '../../../schemas/index.ts';
import { BUILD, SLOW, nodeEnv, stopQuietly, names, NODE_STEP } from '../support.ts';

test('workspace create registers a stopped workspace for the project and starts no node', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await uat.step('beamtalk workspace create cold', async () => {
    const r = await uat.bt(['workspace', 'create', cold], { cwd: dir, env });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`Workspace '${cold}' created`);
    expect(r.stdout).toMatch(/^Project:\s+\S+/m);
    expect(r.stdout).toContain(`beamtalk repl --workspace ${cold}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('it is listed as stopped, for this project, and its state is under the sandbox HOME', async () => {
    const list = parseWorkspaceList((await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env })).stdout);
    expect(list.map((w) => [w.workspace_id, w.status])).toEqual([[cold, 'stopped']]);
    expect(list[0]!.project_path).toMatch(/p$/);
    const files = await listFiles(uat.env.home);
    expect(files.some((f) => f.includes(`workspaces/${cold}`)), files.join(',')).toBe(true);
  });
});

test('workspace create --background starts the node and reports its port', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  try {
    await uat.step('beamtalk workspace create hot --background', async () => {
      const r = await uat.bt(['workspace', 'create', hot, '--background'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Workspace '${hot}' started`);
      expect(r.stdout).toMatch(new RegExp(`^Node:\\s+beamtalk_workspace_${hot}@`, 'm'));
      expect(r.stdout).toMatch(/^Port:\s+\d+$/m);
      expect(r.stderr).toBe('');
    }, BUILD);
    await uat.step('it is listed as running', async () => {
      const list = parseWorkspaceList((await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env })).stdout);
      expect(list.map((w) => [w.workspace_id, w.status])).toEqual([[hot, 'running']]);
    });
  } finally {
    await uat.step('cleanup: workspace stop hot', async () => stopQuietly(uat, hot, dir, env), NODE_STEP);
  }
});

test('workspace create rejects a bad name with exit 1, and a missing name with exit 2', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  for (const bad of ['bad name!', '../x', 'a/b']) {
    await uat.step(`beamtalk workspace create ${JSON.stringify(bad)}`, async () => {
      const r = await uat.bt(['workspace', 'create', bad], { cwd: dir, env });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('Workspace name must contain only letters, numbers');
      expect(r.stdout).toBe('');
    });
  }
  await uat.step('beamtalk workspace create (no name)', async () => {
    const r = await uat.bt(['workspace', 'create'], { cwd: dir, env });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('<NAME>');
    expect(r.stdout).toBe('');
  });
  await uat.step('nothing was registered', async () => {
    expect((await uat.bt(['workspace', 'list'], { cwd: dir, env })).stdout).toContain('No workspaces found');
  });
});

test('workspace create accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await uat.step('beamtalk workspace create cold -vv', async () => {
    const r = await uat.bt(['workspace', 'create', cold, '-vv'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
  });
  await uat.step('beamtalk workspace create --help', async () => {
    const r = await uat.bt(['workspace', 'create', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace create/);
    expect(r.stdout).toContain('--background');
    expect(r.stderr).toBe('');
  });
});
