// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace status` (ADR 0154 § 5, BT-5316): read-only, on stdout.

import { expect, scaffold, snapshot, test } from '../../../lib/index.ts';
import { parseWorkspaceList } from '../../../schemas/index.ts';
import { nodeEnv, withRunningWorkspace, names, createStopped } from '../support.ts';

test('workspace status of a running workspace prints its details on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env, port }) => {
    await uat.step('beamtalk workspace status hot', async () => {
      const r = await uat.bt(['workspace', 'status', hot], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`^Workspace:\\s+${hot}$`, 'm'));
      expect(r.stdout).toMatch(/^Project:\s+\S/m);
      expect(r.stdout).toMatch(/^Status:\s+running$/m);
      expect(r.stdout).toMatch(new RegExp(`^Node:\\s+beamtalk_workspace_${hot}@`, 'm'));
      expect(r.stdout).toMatch(new RegExp(`^Port:\\s+${port}$`, 'm'));
      expect(r.stdout).toMatch(/^PID:\s+\d+$/m);
      expect(r.stderr).toBe('');
    });
    await uat.step('the PID agrees with workspace list --format json', async () => {
      const [w] = parseWorkspaceList((await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env })).stdout);
      const r = await uat.bt(['workspace', 'status', hot], { cwd: dir, env });
      expect(r.stdout).toMatch(new RegExp(`^PID:\\s+${w!.pid}$`, 'm'));
    });
  });
});

test('workspace status of a stopped workspace says so, without a node, port or PID', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await createStopped(uat, cold, dir, env);
  const before = await snapshot(uat.env.home);
  await uat.step('beamtalk workspace status cold', async () => {
    const r = await uat.bt(['workspace', 'status', cold], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^Status:\s+stopped$/m);
    expect(r.stdout).not.toMatch(/^(Node|Port|PID):/m);
    expect(r.stderr).toBe('');
  });
  expect(await snapshot(uat.env.home), 'status is read-only').toEqual(before);
});

test('workspace status of an unknown workspace exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace status nope', async () => {
    const r = await uat.bt(['workspace', 'status', 'nope']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Workspace 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk workspace status (current directory has none)', async () => {
    const r = await uat.bt(['workspace', 'status']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('does not exist');
    expect(r.stdout).toBe('');
  });
});

test('workspace status accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace status nope ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'status', 'nope', flag]);
      expect(r.code).toBe(1);
    });
  }
  await uat.step('beamtalk workspace status --help', async () => {
    const r = await uat.bt(['workspace', 'status', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace status/);
    expect(r.stderr).toBe('');
  });
});
