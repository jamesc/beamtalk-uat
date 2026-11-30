// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk repl` (ADR 0154 § 5, BT-5316), the non-interactive contract: flags,
// usage errors, a pty session that evaluates and exits 0 on Ctrl+D, and what is left
// behind afterwards. J2 covers the REPL inside the project lifecycle.

import { expect, plain, remainingWorkspaceProcs, runInPty, scaffold, test } from '../../lib/index.ts';
import { parseWorkspaceList } from '../../schemas/index.ts';
import { nodeEnv } from './support.ts';

test('repl --foreground evaluates an expression, exits 0 on Ctrl+D, and leaves no node behind', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const nodeEnvEntries = await nodeEnv(uat);
  const env = uat.env.childEnv(nodeEnvEntries);
  await uat.step('beamtalk repl --foreground in a pty', async () => {
    const r = await runInPty(
      uat.env.tmp,
      uat.toolchain.bin,
      ['repl', '--foreground'],
      [{ waitFor: '> ', send: '1 + 1\r', timeoutSeconds: 90 }, { waitFor: '> ', send: '\x04', timeoutSeconds: 30 }],
      { cwd: dir, env, transcript: uat.transcript, exitTimeoutSeconds: 30 },
    );
    expect(r.allWaitsMet, r.output).toBe(true);
    expect(r.code, r.output).toBe(0);
    const out = plain(r.output);
    expect(out).toContain('Connected to REPL backend');
    expect(out).toMatch(/^\s*2\s*$/m);
  }, { timeoutMs: 240_000 });
  await uat.step('no BEAM process and no registered workspace is left', async () => {
    const { procs } = await remainingWorkspaceProcs(uat);
    expect(procs, 'processes still running').toEqual([]);
    expect((await uat.bt(['workspace', 'list'], { cwd: dir, env: nodeEnvEntries })).stdout).toContain('No workspaces found');
  });
});

test('repl --ephemeral stops its detached workspace when the session ends', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'p');
  const nodeEnvEntries = await nodeEnv(uat);
  const env = uat.env.childEnv(nodeEnvEntries);
  const eph = `eph-${uat.env.id}`;
  await uat.step('beamtalk repl --ephemeral --workspace <unique> in a pty', async () => {
    const r = await runInPty(
      uat.env.tmp,
      uat.toolchain.bin,
      ['repl', '--ephemeral', '--workspace', eph],
      [{ waitFor: '> ', send: '\x04', timeoutSeconds: 120 }],
      { cwd: dir, env, transcript: uat.transcript, exitTimeoutSeconds: 60 },
    );
    expect(r.allWaitsMet, r.output).toBe(true);
    expect(r.code, r.output).toBe(0);
  }, { timeoutMs: 260_000 });
  await uat.step('the workspace is not running any more', async () => {
    const { procs } = await remainingWorkspaceProcs(uat, 30);
    expect(procs, 'processes still running').toEqual([]);
    const list = parseWorkspaceList((await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env: nodeEnvEntries })).stdout);
    expect(list.filter((w) => w.status === 'running')).toEqual([]);
  });
});

test('repl usage errors exit 2 with the message on stderr and nothing on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const [args, msg] of [
    [['repl', '--port', 'abc'], "invalid value 'abc'"],
    [['repl', '--foreground', '--workspace', 'x'], 'cannot be used with'],
    [['repl', '--foreground', '--persistent'], 'cannot be used with'],
  ] as const) {
    await uat.step(`beamtalk ${args.join(' ')}`, async () => {
      const r = await uat.bt([...args]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(msg);
      expect(r.stdout).toBe('');
    });
  }
});

test('repl --help prints usage and every documented option on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk repl --help', async () => {
    const r = await uat.bt(['repl', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? repl/);
    for (const flag of ['--port', '--foreground', '--workspace', '--persistent', '--ephemeral', '--idle-timeout', '--no-color', '--bind', '--log-level', '-v, --verbose'])
      expect(r.stdout, flag).toContain(flag);
    expect(r.stderr).toBe('');
  });
});
