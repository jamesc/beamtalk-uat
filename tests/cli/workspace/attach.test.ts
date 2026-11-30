// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace attach` (ADR 0154 § 5, BT-5316): attaches a REPL to a
// workspace that is already running; it never starts one. Here stdin is closed, so the
// session connects, shows the workspace and ends.

import { expect, test } from '../../../lib/index.ts';
import { nodeEnv, withRunningWorkspace, names } from '../support.ts';

test('workspace attach connects to the running workspace and exits 0 when input ends', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env, port }) => {
    await uat.step('beamtalk workspace attach hot', async () => {
      const r = await uat.bt(['workspace', 'attach', hot], { cwd: dir, env, input: '', timeoutMs: 90_000 });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Attaching to workspace: ${hot}`);
      expect(r.stdout).toContain(`Connected to REPL backend on port ${port}`);
      expect(r.stdout).toContain('Goodbye');
    }, { timeoutMs: 100_000 });
    await uat.step('attach did not stop the workspace', async () => {
      const r = await uat.bt(['workspace', 'status', hot], { cwd: dir, env });
      expect(r.stdout).toMatch(/^Status:\s+running$/m);
    });
  });
});

test('workspace attach to an unknown or stopped workspace exits 1 and does not start one', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const env = await nodeEnv(uat);
  await uat.step('unknown', async () => {
    const r = await uat.bt(['workspace', 'attach', 'nope'], { env, input: '' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Workspace 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk workspace list is still empty', async () => {
    expect((await uat.bt(['workspace', 'list'], { env })).stdout).toContain('No workspaces found');
  });
});

test('workspace attach --port needs a --cookie, and cannot be combined with a name', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await uat.step('--port without --cookie', async () => {
    const r = await uat.bt(['workspace', 'attach', '--port', '1'], { input: '' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('a --cookie is required');
    expect(r.stdout).toBe('');
  });
  await uat.step('a name and --port', async () => {
    const r = await uat.bt(['workspace', 'attach', hot, '--port', '5'], { input: '' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('cannot be used with');
    expect(r.stdout).toBe('');
  });
});

test('workspace attach accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace attach nope ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'attach', 'nope', flag], { input: '' });
      expect(r.code).toBe(1);
    });
  }
  await uat.step('beamtalk workspace attach --help', async () => {
    const r = await uat.bt(['workspace', 'attach', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace attach/);
    expect(r.stderr).toBe('');
  });
});
