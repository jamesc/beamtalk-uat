// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace transcript` (ADR 0154 § 5, BT-5316): a stream that stays
// connected to a running workspace until it is interrupted.

import { expect, sleep, test } from '../../../lib/index.ts';
import { nodeEnv, withRunningWorkspace, names } from '../support.ts';

test('workspace transcript stays connected to a running workspace until it is stopped', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    const proc = await uat.spawn(uat.toolchain.bin, ['workspace', 'transcript', '--recent', '5', hot], { cwd: dir, env, label: 'workspace transcript' });
    try {
      await uat.step('the stream is still open after a few seconds', async () => {
        await sleep(4_000);
        expect(proc.exited, `exited early (code ${proc.exitCode}):\n${proc.stdout}${proc.stderr}`).toBe(false);
      });
    } finally {
      await uat.step('stop the stream', async () => proc.stop());
    }
  });
});

test('workspace transcript of an unknown workspace exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const env = await nodeEnv(uat);
  await uat.step('beamtalk workspace transcript nope', async () => {
    const r = await uat.bt(['workspace', 'transcript', 'nope'], { env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Workspace 'nope' does not exist");
    expect(r.stdout).toBe('');
  });
});

test('workspace transcript accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace transcript nope ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'transcript', 'nope', flag]);
      expect(r.code).toBe(1);
    });
  }
  await uat.step('beamtalk workspace transcript --help', async () => {
    const r = await uat.bt(['workspace', 'transcript', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace transcript/);
    expect(r.stderr).toBe('');
  });
});
