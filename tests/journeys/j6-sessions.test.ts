// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 (BT-5722): sessions and evaluations that must be stoppable.
//
//  - an evaluation that never ends is stopped from the terminal (Ctrl-C), and the session still
//    answers (the MCP `interrupt` tool has its test in j6-mcp-tools);
//  - 50 MCP sessions, and 50 REPL connections, opened and closed leave the workspace's session count
//    where it was (`Workspace sessions`), and no node or process of the workspace behind;
//  - the workspace node killed under a connected MCP client and a connected REPL: each answers with
//    an error or comes back, within a bound; neither hangs.
// Real clients, as J6 does (ADR 0154 § 4): the MCP SDK (lib/mcp.ts) and a terminal (lib/repl.ts).

import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, test, workspaceRegistrations, type Uat } from '../../lib/index.ts';
import { McpAgent } from '../../lib/mcp.ts';
import { sleep } from '../../lib/proc.ts';
import { plain } from '../../lib/project.ts';
import { stageFixture } from '../../lib/release.ts';
import { ReplSession } from '../../lib/repl.ts';
import { parseWorkspaceList } from '../../schemas/workspace.ts';
import { toolText } from '../../schemas/mcp.ts';

const TAGS = ['@max-otp', '@j6'];
const SLOW = { timeoutMs: 120_000 };
const SESSIONS = 50;

/** The project (counter_live) in a private epmd; its workspace is stopped, and checked, after. */
async function inProject(uat: Uat, fn: (dir: string) => Promise<void>, opts: { workspaceMayBeGone?: boolean } = {}): Promise<void> {
  await uat.privateEpmdForAll();
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let done = false;
  try {
    await fn(dir);
    done = true;
  } finally {
    const own = await ownWorkspaceIds(uat, dir).catch(() => []);
    const shared = own.length > 0 ? (await workspaceRegistrations(uat, own)).shared : opts.workspaceMayBeGone ? [] : ['no workspace of this project was listed'];
    const stop = await uat.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: 45_000 });
    const left = await remainingWorkspaceProcs(uat, 15, own);
    if (done) {
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'registered on the shared epmd, not this test\'s own (BT-5396)').toEqual([]);
      if (!opts.workspaceMayBeGone) expect(stop.code, stop.stdout + stop.stderr).toBe(0);
    }
  }
}

test('J6 sessions: an evaluation that never ends is stopped with Ctrl-C in the REPL, and the session answers again', { tag: TAGS }, async ({ uat }) => {
  await inProject(uat, async (dir) => {
    const repl = await uat.step('beamtalk repl starts', () => ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 }), SLOW);
    try {
      await uat.step('an endless loop is started, Ctrl-C ends it, and `1 + 1` answers', async () => {
        const from = repl.output.length;
        repl.proc.write('[true] whileTrue: [1 + 1]\r');
        await sleep(2_000);
        repl.proc.write('\x03');
        // The REPL says it interrupted the evaluation, and the next line is answered.
        const deadline = Date.now() + 30_000;
        while (!/Interrupted/.test(repl.output.slice(from)) && Date.now() < deadline) await sleep(100);
        expect(plain(repl.output.slice(from)), 'Ctrl-C did not interrupt the evaluation within 30s').toMatch(/Interrupted/);
        expect(await repl.eval('1 + 1')).toBe('2');
      }, SLOW);
      await uat.step(':exit ends the REPL', async () => {
        expect(await repl.exit(30_000)).toBe(0);
      });
    } finally {
      await repl.stop();
    }
  });
});

/** `Workspace sessions size`, asked through the session that is already connected (a new one would count itself). */
async function sessionCount(holder: McpAgent): Promise<number> {
  const r = await holder.call('evaluate', { code: 'Workspace sessions size' });
  expect(r.isError, toolText(r)).not.toBe(true);
  return Number(toolText(r).trim());
}

/** Open and close `SESSIONS` sessions of one kind; the workspace's session count is then back at its baseline. */
async function leakTest(uat: Uat, kind: 'MCP' | 'REPL'): Promise<void> {
  await inProject(uat, async (dir) => {
    const holder = await uat.step('the workspace is started and kept by one MCP session', () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    try {
      const baseline = await uat.step('the session count with only the holder connected', () => sessionCount(holder), { timeoutMs: 120_000 });
      expect(baseline).toBeGreaterThan(0);
      await uat.step(`open and close ${SESSIONS} ${kind} sessions, each evaluating once`, async () => {
        for (let i = 0; i < SESSIONS; i++) {
          if (kind === 'MCP') {
            const a = await McpAgent.connect(uat, dir, { args: [], timeoutMs: 60_000 });
            try {
              expect(toolText(await a.call('evaluate', { code: `${i} + 1` })).trim()).toBe(String(i + 1));
            } finally {
              await a.close();
            }
          } else {
            const r = await uat.bt(['repl'], { cwd: dir, input: `${i} + 1\n:exit\n`, timeoutMs: 60_000 });
            expect(r.code, r.stdout + r.stderr).toBe(0);
            // The result on a line of its own, not digits anywhere in the banner.
            expect(plain(r.stdout).replace(/\r/g, ''), `the evaluation of ${i} + 1`).toMatch(new RegExp(`^${i + 1}$`, 'm'));
          }
        }
      }, { timeoutMs: 290_000 });
      await uat.step('the session count is back at the baseline', async () => {
        const deadline = Date.now() + 30_000;
        let now = await sessionCount(holder);
        while (now > baseline && Date.now() < deadline) {
          await sleep(1_000);
          now = await sessionCount(holder);
        }
        expect(now, `sessions: ${baseline} before, ${now} after ${SESSIONS} ${kind} sessions were closed`).toBe(baseline);
      }, SLOW);
    } finally {
      await holder.close();
    }
  });
}

test(`J6 sessions: ${SESSIONS} MCP sessions opened and closed leave the workspace's session count where it was`, { tag: TAGS }, async ({ uat }) => leakTest(uat, 'MCP'));

test(`J6 sessions: ${SESSIONS} REPL connections opened and closed leave the workspace's session count where it was`, { tag: TAGS }, async ({ uat }) => leakTest(uat, 'REPL'));

test('J6 sessions: the workspace node killed under a connected MCP client and a connected REPL: each reports it or comes back, neither hangs', { tag: TAGS }, async ({ uat }) => {
  await inProject(uat, async (dir) => {
    const mcp = await uat.step('an MCP client connects (--start)', () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    let repl: ReplSession | undefined;
    try {
      repl = await uat.step('a REPL connects to the same workspace', () => ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 }), SLOW);
      const r = repl;
      await uat.step('both answer', async () => {
        expect(toolText(await mcp.call('evaluate', { code: '1 + 1' })).trim()).toBe('2');
        expect(await r.eval('2 + 2')).toBe('4');
      });
      await uat.step('kill the workspace node', async () => {
        const res = await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir });
        const mine = parseWorkspaceList(res.stdout).find((w) => w.status === 'running' && w.project_path.endsWith('counter_live'));
        expect(mine?.pid, res.stdout).toBeGreaterThan(0);
        process.kill(mine!.pid!, 'SIGKILL');
        await sleep(1_000);
      });
      await uat.step('the MCP client answers within 90s: an error that says the workspace is gone, or a result (it came back)', async () => {
        const started = Date.now();
        const res = await mcp.call('evaluate', { code: '1 + 1' }, 90_000).catch((e: Error) => ({ threw: e.message }));
        expect(Date.now() - started, 'the call hung').toBeLessThan(90_000);
        if ('threw' in res) expect(res.threw).toMatch(/workspace|connect|closed|lost|gone|disconnect/i);
        else if (res.isError) expect(toolText(res)).toMatch(/workspace|connect|closed|lost|gone|disconnect|not running/i);
        else expect(toolText(res).trim()).toBe('2');
      }, SLOW);
      await uat.step('the REPL ends or answers within 90s of the next line', async () => {
        const started = Date.now();
        const out = await r.eval('3 + 3', 90_000).catch((e: Error) => (/exited/.test(e.message) ? 'exited' : Promise.reject(e)));
        expect(Date.now() - started, 'the REPL hung').toBeLessThan(90_000);
        expect(out, 'the REPL says the workspace is gone, answers, or exits').toMatch(/exited|\b6\b|workspace|connect|lost|gone|disconnect/i);
      }, SLOW);
    } finally {
      await repl?.stop();
      await mcp.close();
    }
  }, { workspaceMayBeGone: true });
});
