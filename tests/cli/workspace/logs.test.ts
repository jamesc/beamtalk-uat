// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace logs` (ADR 0154 § 5, BT-5316): the workspace's log file
// (JSON lines) on stdout. Read-only.

import { existsSync } from 'node:fs';
import { expect, test } from '../../../lib/index.ts';
import { attachAndEval, nodeEnv, NODE_STEP, withRunningWorkspace, names } from '../support.ts';

const levels = (stdout: string) => stdout.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { level: string }).level);

test('workspace logs --path prints the log file path, and the file exists', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace logs hot --path', async () => {
      const r = await uat.bt(['workspace', 'logs', hot, '--path'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      const path = r.stdout.trim();
      expect(path).toMatch(/workspace\.log$/);
      expect(existsSync(path), path).toBe(true);
      expect(r.stderr).toBe('');
    });
  });
});

test('workspace logs prints the workspace log on stdout, nothing on stderr, and changes nothing', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace logs hot', async () => {
      const r = await uat.bt(['workspace', 'logs', hot], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      const lines = r.stdout.split('\n').filter(Boolean);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.length).toBeLessThanOrEqual(50);
      for (const l of lines) expect(JSON.parse(l)).toHaveProperty('level');
      expect(r.stderr).toBe('');
    });
  });
});

test('workspace logs with a --log-format json --level filter drops lower-severity lines', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace logs hot --level error --log-format json', async () => {
      const all = await uat.bt(['workspace', 'logs', hot], { cwd: dir, env });
      expect(levels(all.stdout)).toContain('info');
      const r = await uat.bt(['workspace', 'logs', hot, '--level', 'error', '--log-format', 'json'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(levels(r.stdout).filter((l) => l === 'info' || l === 'debug' || l === 'notice')).toEqual([]);
    });
  });
});

// Red until BT-5392 ships: without --log-format json the level filter lets everything through.
test('workspace logs --level error drops lower-severity lines without --log-format (BT-5392)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env }) => {
    await uat.step('beamtalk workspace logs hot --level error', async () => {
      const r = await uat.bt(['workspace', 'logs', hot, '--level', 'error'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(levels(r.stdout).filter((l) => l === 'info' || l === 'debug' || l === 'notice')).toEqual([]);
    });
  });
});

/**
 * How long the follower may be WAITED ON in all: the 30 s the first line had, plus the 1 s "still
 * alive" sleep it replaces (BT-5723). The time the trigger (a `workspace attach` session) takes is
 * not counted, so a slow REPL never eats the follower's budget, and no wait is longer than the old
 * step's.
 */
const FOLLOW_BUDGET_MS = 31_000;

// Not "still alive after a sleep" (BT-5723): that passes when the follower prints its backlog
// and then stops reading. A line logged after the backlog was printed must arrive on stdout.
test('workspace logs --follow streams until it is stopped, and --level rejects an unknown level', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  const marker = `uat-logs-follow-${uat.env.id}`;
  await withRunningWorkspace(uat, hot, async (ctx) => {
    const { dir, env } = ctx;
    await uat.step('--level bogus', async () => {
      const r = await uat.bt(['workspace', 'logs', hot, '--level', 'bogus'], { cwd: dir, env });
      // A usage error, as for any bad flag value: exit 2, the reason on stderr (owner, BT-5642 #3).
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/invalid value 'bogus' for '--level/);
      expect(r.stdout).toBe('');
    });
    const proc = await uat.spawn(uat.toolchain.bin, ['workspace', 'logs', hot, '--follow'], { cwd: dir, env, label: 'workspace logs --follow' });
    let waited = 0;
    /** Wait for `re` on the follower within what is left of its budget, and count the time spent. */
    const waitFor = async (re: RegExp, capMs: number) => {
      const start = Date.now();
      try {
        return await proc.waitForOutput(re, Math.min(capMs, FOLLOW_BUDGET_MS - waited));
      } finally {
        waited += Date.now() - start;
      }
    };
    try {
      await uat.step('the follower prints the log and stays open', async () => {
        await waitFor(/"level"/, 30_000);
        expect(proc.exited, `exited early (code ${proc.exitCode})`).toBe(false);
      });
      await uat.step('a line logged after the backlog arrives on the open follower, which stays open', async () => {
        const r = await attachAndEval(uat, ctx, hot, [`Logger info: "${marker}"`]);
        expect(r.ok, r.output).toBe(true);
        expect(r.code, r.output).toBe(0);
        // The whole line (its newline too), so the JSON below is never half-written.
        await waitFor(new RegExp(`${marker}[^\\n]*\\n`), FOLLOW_BUDGET_MS);
        const line = proc.stdout.split('\n').find((l) => l.includes(marker));
        expect(line, 'the logged line is program output (stdout)').toBeDefined();
        expect((JSON.parse(line!) as { level?: unknown }).level, line).toBe('info');
        expect(proc.exited, `exited early (code ${proc.exitCode})`).toBe(false);
      }, NODE_STEP);
    } finally {
      await uat.step('stop the follower', async () => proc.stop());
    }
  });
});

test('workspace logs with no workspace for the directory, or an unknown name, exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const env = await nodeEnv(uat);
  for (const args of [['workspace', 'logs'], ['workspace', 'logs', '--path'], ['workspace', 'logs', 'nope']]) {
    await uat.step(`beamtalk ${args.join(' ')}`, async () => {
      const r = await uat.bt(args, { env });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/No workspace found|does not exist/);
      expect(r.stdout).toBe('');
    });
  }
});

test('workspace logs accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace logs nope ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'logs', 'nope', flag]);
      expect(r.code).toBe(1);
    });
  }
  await uat.step('beamtalk workspace logs --help', async () => {
    const r = await uat.bt(['workspace', 'logs', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace logs/);
    expect(r.stderr).toBe('');
  });
});
