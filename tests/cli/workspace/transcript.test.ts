// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace transcript` (ADR 0154 § 5, BT-5316): a stream that stays
// connected to a running workspace until it is interrupted.

import { expect, test } from '../../../lib/index.ts';
import { attachAndEval, nodeEnv, NODE_STEP, withRunningWorkspace, names } from '../support.ts';

/**
 * Each event must reach the stream within this. It replaces a 4 s "still alive" sleep, so it is
 * no longer than that sleep (BT-5723: a deadline-bounded poll never widens the old budget).
 */
const DEADLINE_MS = 4_000;

// Not "still alive after a sleep" (BT-5723): that passes when the stream hung or never
// connected. The stream must replay what was written before it connected (--recent), and then
// show a write made while it is open, on stdout, and still be running.
test('workspace transcript stays connected to a running workspace until it is stopped', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  const before = `uat-transcript-before-${uat.env.id}`;
  const live = `uat-transcript-live-${uat.env.id}`;
  await withRunningWorkspace(uat, hot, async (ctx) => {
    await uat.step('setup: a REPL writes a marker to Transcript before the stream connects', async () => {
      const r = await attachAndEval(uat, ctx, hot, [`Transcript showCr: "${before}"`]);
      expect(r.ok, r.output).toBe(true);
      expect(r.code, r.output).toBe(0);
    }, NODE_STEP);
    const proc = await uat.spawn(uat.toolchain.bin, ['workspace', 'transcript', '--recent', '5', hot], { cwd: ctx.dir, env: ctx.env, label: 'workspace transcript' });
    try {
      await uat.step('on connect, the stream replays the recent entry on stdout', async () => {
        await proc.waitForOutput(new RegExp(before), DEADLINE_MS);
        expect(proc.stdout, 'the replayed entry is program output (stdout)').toContain(before);
        expect(proc.exited, `exited early (code ${proc.exitCode}):\n${proc.stdout}${proc.stderr}`).toBe(false);
      });
      await uat.step('a Transcript write made while it is open arrives on the stream, which stays open', async () => {
        const r = await attachAndEval(uat, ctx, hot, [`Transcript showCr: "${live}"`]);
        expect(r.ok, r.output).toBe(true);
        expect(r.code, r.output).toBe(0);
        // The write has been evaluated (the REPL answered): the stream must show it promptly.
        await proc.waitForOutput(new RegExp(live), DEADLINE_MS);
        expect(proc.stdout, 'the live entry is program output (stdout)').toContain(live);
        expect(proc.exited, `exited early (code ${proc.exitCode}):\n${proc.stdout}${proc.stderr}`).toBe(false);
      }, NODE_STEP);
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
