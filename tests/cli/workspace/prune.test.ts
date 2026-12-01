// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace prune` (ADR 0154 § 5, BT-5316): deletes the on-disk state of
// stopped workspaces; running ones are never touched.

import { expect, listFiles, scaffold, test } from '../../../lib/index.ts';
import { parseWorkspaceList } from '../../../schemas/index.ts';
import { BUILD, SLOW, nodeEnv, stopQuietly, names, createStopped, NODE_STEP } from '../support.ts';

const stateOf = async (uat: { env: { home: string } }, name: string) => (await listFiles(uat.env.home)).filter((f) => f.includes(`workspaces/${name}/`));

test('workspace prune with nothing stopped says so on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace prune', async () => {
    const r = await uat.bt(['workspace', 'prune']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Nothing to prune');
    expect(r.stdout).toContain('0 workspace(s) pruned');
    expect(r.stderr).toBe('');
  });
});

test('workspace prune --dry-run lists stopped workspaces and removes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await createStopped(uat, cold, dir, env);
  const before = await stateOf(uat, cold);
  expect(before.length).toBeGreaterThan(0);
  await uat.step('beamtalk workspace prune --dry-run', async () => {
    const r = await uat.bt(['workspace', 'prune', '--dry-run'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`would remove ${cold}`);
    expect(r.stdout).toContain('1 workspace(s) would be removed');
    expect(r.stderr).toBe('');
  });
  expect(await stateOf(uat, cold)).toEqual(before);
});

test('workspace prune removes stopped workspaces\' state and leaves a running one alone', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot, cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  try {
    await uat.step('setup: one stopped and one running workspace', async () => {
      await createStopped(uat, cold, dir, env);
      const r = await uat.bt(['workspace', 'create', hot, '--background'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, BUILD);
    const hotBefore = await stateOf(uat, hot);
    await uat.step('beamtalk workspace prune', async () => {
      const r = await uat.bt(['workspace', 'prune'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain(`removed ${cold}`);
      expect(r.stdout).not.toContain(`removed ${hot}`);
      expect(r.stdout).toContain('1 workspace(s) pruned (1 running');
      expect(r.stderr).toBe('');
    });
    await uat.step('cold is gone from disk and from the list; hot is still running', async () => {
      expect(await stateOf(uat, cold)).toEqual([]);
      const list = parseWorkspaceList((await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env })).stdout);
      expect(list.map((w) => [w.workspace_id, w.status])).toEqual([[hot, 'running']]);
      const hotAfter = await stateOf(uat, hot);
      for (const f of hotBefore) expect(hotAfter, `${f} of the running workspace must survive a prune`).toContain(f);
    });
  } finally {
    await uat.step('cleanup: workspace stop hot', async () => stopQuietly(uat, hot, dir, env), NODE_STEP);
  }
});

test('workspace prune --project only prunes workspaces whose project matches', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await createStopped(uat, cold, dir, env);
  await uat.step('beamtalk workspace prune --project no-such-project', async () => {
    const r = await uat.bt(['workspace', 'prune', '--project', 'no-such-project'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('0 workspace(s) pruned');
  });
  expect((await stateOf(uat, cold)).length).toBeGreaterThan(0);
  await uat.step('beamtalk workspace prune --project P', async () => {
    const r = await uat.bt(['workspace', 'prune', '--project', 'P'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`removed ${cold}`);
  });
  expect(await stateOf(uat, cold)).toEqual([]);
});

test('workspace prune accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace prune --dry-run ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'prune', '--dry-run', flag]);
      expect(r.code, r.stderr).toBe(0);
    });
  }
  await uat.step('beamtalk workspace prune --help', async () => {
    const r = await uat.bt(['workspace', 'prune', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace prune/);
    expect(r.stderr).toBe('');
  });
});

// BT-5423 (rule 4): `--project .` is the current directory's project, as `--project "$PWD"` is.
test('workspace prune --project . prunes the current directory\'s project and no other (BT-5423)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  await createStopped(uat, cold, dir, env);
  expect((await stateOf(uat, cold)).length).toBeGreaterThan(0);
  await uat.step('in another directory: prune --project . removes nothing', async () => {
    const r = await uat.bt(['workspace', 'prune', '--project', '.'], { cwd: uat.env.tmp, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(`removed ${cold}`);
    expect(r.stdout).toContain('0 workspace(s) pruned');
  });
  expect((await stateOf(uat, cold)).length, 'the other project\'s workspace state').toBeGreaterThan(0);
  await uat.step('in the project directory: prune --project . --dry-run would remove it', async () => {
    const r = await uat.bt(['workspace', 'prune', '--project', '.', '--dry-run'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`would remove ${cold}`);
    expect(r.stdout).toContain('1 workspace(s) would be removed');
  });
  await uat.step('in the project directory: prune --project . removes it', async () => {
    const r = await uat.bt(['workspace', 'prune', '--project', '.'], { cwd: dir, env });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`removed ${cold}`);
    expect(r.stderr).toBe('');
  });
  expect(await stateOf(uat, cold)).toEqual([]);
});
