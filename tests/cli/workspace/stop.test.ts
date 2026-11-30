// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace stop` (ADR 0154 § 5, BT-5316). A stop leaves no BEAM
// process and no epmd registration, and keeps the workspace's on-disk state (that is
// `workspace prune`'s job).

import { expect, remainingWorkspaceProcs, scaffold, test } from '../../../lib/index.ts';
import { parseWorkspaceList } from '../../../schemas/index.ts';
import { BUILD, SLOW, nodeEnv, withRunningWorkspace, names, createStopped } from '../support.ts';

test('workspace stop stops a running workspace, reports on stdout, leaves no process, keeps its state', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace stop hot', async () => {
      const r = await uat.bt(['workspace', 'stop', hot], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Workspace '${hot}' stopped`);
      expect(r.stderr).toContain(`Stopping workspace '${hot}'`);
    }, BUILD);
    await uat.step('no BEAM process is left (workspace nodes register with the default epmd, BT-5396, so the epmd check is left to the teardown), and the workspace is listed as stopped', async () => {
      const { procs } = await remainingWorkspaceProcs(uat);
      expect(procs, 'processes still running').toEqual([]);
      const r = await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env });
      expect(parseWorkspaceList(r.stdout).map((w) => [w.workspace_id, w.status])).toEqual([[hot, 'stopped']]);
    });
  });
});

test('workspace stop with no name stops the current project\'s workspace', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'svc', { app: true });
  const env = await nodeEnv(uat);
  try {
    await uat.step('setup: run . starts the project workspace', async () => {
      const r = await uat.bt(['run', '.'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, BUILD);
    await uat.step('beamtalk workspace stop', async () => {
      const r = await uat.bt(['workspace', 'stop'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Workspace '\S+' stopped/);
    }, BUILD);
    await uat.step('the node is gone shortly after stop returns', async () => {
      const { procs } = await remainingWorkspaceProcs(uat);
      expect(procs, 'processes still running').toEqual([]);
    });
  } finally {
    await uat.step('cleanup: workspace stop', async () => uat.bt(['workspace', 'stop', '--force'], { cwd: dir, env, ...SLOW }), BUILD);
  }
});

test('workspace stop --force stops without a graceful shutdown, still leaving nothing behind', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace stop --force hot', async () => {
      const r = await uat.bt(['workspace', 'stop', '--force', hot], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Workspace '${hot}' stopped`);
    }, BUILD);
    const { procs } = await remainingWorkspaceProcs(uat);
    expect(procs, 'processes still running').toEqual([]);
  });
});

test('workspace stop on a stopped, unknown or ambiguous target exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await createStopped(uat, cold, dir, env);
  await uat.step('stopped', async () => {
    const r = await uat.bt(['workspace', 'stop', cold], { cwd: dir, env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`Workspace '${cold}' is not running`);
    expect(r.stdout).toBe('');
  });
  await uat.step('unknown', async () => {
    const r = await uat.bt(['workspace', 'stop', 'nope'], { cwd: dir, env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Workspace 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('no name, and no workspace for the directory', async () => {
    const r = await uat.bt(['workspace', 'stop'], { env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No workspace found for current directory');
    expect(r.stdout).toBe('');
  });
});

test('workspace stop accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace stop nope ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'stop', 'nope', flag]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('does not exist');
    });
  }
  await uat.step('beamtalk workspace stop --help', async () => {
    const r = await uat.bt(['workspace', 'stop', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace stop/);
    expect(r.stderr).toBe('');
  });
});
