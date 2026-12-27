// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: concurrency and hot reload under load (ADR 0154 § 7, BT-5319). The live
// development loop while the system is busy:
//
//   - `:sync` (`Workspace sync`) of a changed method while 4 senders drive the actor at about
//     10k msg/s: no message lost, no crash, and every reply comes from the old method or the new;
//   - five MCP sessions `save_method` on one class at once: every save lands, and the `flush`
//     output holds every method and compiles.
//
// The fixture (fixtures/counter_load) is an actor whose `bump` answers `#v1`; the test rewrites
// it to `#v2` on disk and syncs while the load runs, and the load goes on until the new method has
// answered a fixed number of messages after the sync, however long that sync took. Each test runs every child, the MCP
// workspace included (BT-5396 shipped), on its own epmd (`uat.privateEpmdForAll()`), and the
// leak check is also scoped to this test's HOME.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { out } from '../../lib/adversarial.ts';
import { annotateFailureClass } from '../../lib/classify.ts';
import { expect, sleep, test } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp-session.ts';
import { stageFixture } from '../../lib/release.ts';
import { runningWorkspaces } from '../../lib/signals.ts';

const SENDERS = 4;
// Each sender sends at least BATCHES batches of SIZE messages with a PAUSE_MS pause after each:
// 4 x 40 per 10 ms is 16k msg/s nominal; with the round trips, a little over 10k msg/s, for ~5 s (each sender is paced to absolute deadlines, BT-5484).
const BATCHES = 500;
const SIZE = 40;
const PAUSE_MS = 10;
/** The rate the load must reach (ADR 0154 § 7: "4 senders drive 10k msg/s"). */
const RATE = 10_000;
/** The least the senders send. They go on past it until they are told to stop. */
const TOTAL = SENDERS * BATCHES * SIZE;
/** How long `Workspace sync` may take: the limit of its own call. */
const SYNC_MS = 120_000;
/** How long the replies of the new method may take to come in after the sync. */
const AFTER_SYNC_MS = 20_000;
/**
 * The most batches a sender sends: 30 s more than the sync and the replies after it may take. The load ended at BATCHES
 * before, after ~5 s, and a sync that took 7 s on a busy Intel Mac met no load any more.
 */
const LIMIT = (SYNC_MS + AFTER_SYNC_MS + 30_000) / PAUSE_MS;
/** Replies tallied before the edit lands: the load is under way (a twentieth of it, ~0.4 s at the rate). */
const UNDER_WAY = TOTAL / 20;
/** Replies from `#v2` tallied after the sync has returned, before the senders are told to stop. */
const AFTER_SYNC = UNDER_WAY;

/**
 * Stop every session, each even when another's stop throws (a workspace node that outlived
 * `workspace stop`), then throw naming every failure: no session's server is left unstopped.
 */
async function stopAll(sessions: McpSession[]): Promise<void> {
  const settled = await Promise.allSettled(sessions.map((s) => s.stop()));
  const failures = settled.flatMap((r, k) => (r.status === 'rejected' ? [`session ${k}: ${String(r.reason)}`] : []));
  if (failures.length > 0) throw new Error(`stopping the MCP sessions failed:\n${failures.join('\n')}`);
}

/** A list or tuple of numbers in an evaluate result (`[a, b]`, `#(a, b)`), of any length. */
function numbers(text: string): number[] {
  const m = /\[([\d,\s]+)\]|#\(([\d,\s]+)\)/.exec(text);
  if (!m) throw new Error(`not a list of numbers: ${JSON.stringify(text.slice(0, 200))}`);
  return (m[1] ?? m[2]!).split(',').map((s) => Number(s.trim()));
}

test(':sync while 4 senders drive 10k msg/s: no message lost, no crash, every reply from the old or the new method', { tag: '@fast' }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await stageFixture('counter_load', join(uat.env.work, 'counter_load'));
  const source = join(project, 'src', 'live_counter.bt');
  const mcp = await uat.step('beamtalk-mcp --start on the fixture', () => McpSession.start(uat, project), { timeoutMs: 150_000 });
  try {
    const ev = async (code: string, timeoutMs = 60_000) => {
      const r = await mcp.call('evaluate', { code, timeout_secs: Math.ceil(timeoutMs / 1000) }, timeoutMs + 10_000);
      expect(r.isError, `${code}\n${r.raw}`).toBe(false);
      return r.text;
    };
    await uat.step('spawn the counter and the tally', async () => {
      expect(await ev('c := LiveCounter spawn')).toContain('LiveCounter');
      expect(await ev('t := Tally spawn')).toContain('Tally');
    });
    const started = Date.now();
    await uat.step(`start ${SENDERS} senders (at least ${TOTAL} messages, ~10k msg/s)`, async () => {
      expect(await ev(`LoadDriver start: c senders: ${SENDERS} batches: ${BATCHES} limit: ${LIMIT} size: ${SIZE} pauseMs: ${PAUSE_MS} tally: t`)).toContain(String(SENDERS));
    });
    await uat.step('once replies are arriving: bump answers #v2 on disk, then Workspace sync', async () => {
      // On an event (BT-5723), not a fixed 1.5 s sleep: the edit lands once the load is visibly
      // under way (UNDER_WAY replies tallied), waiting at most the 1.5 s the sleep took.
      const deadline = Date.now() + 1_500;
      let report = numbers(await ev('t report'));
      while (report[0]! + report[1]! < UNDER_WAY && Date.now() < deadline) {
        await sleep(25);
        report = numbers(await ev('t report'));
      }
      const tallied = report[0]! + report[1]!;
      const how = tallied >= UNDER_WAY ? 'load under way' : 'FALLBACK: the 1.5 s deadline passed first';
      test.info().annotations.push({ type: 'load', description: `edit landed with ${tallied} of ${TOTAL} replies tallied (${UNDER_WAY} wanted): ${how}` });
      // The load must still be running when the edit lands, or this tests nothing (a harness miss).
      const [, , , done] = report;
      if ((done ?? 0) >= SENDERS) {
        annotateFailureClass(test.info(), 'harness');
        throw new Error('every sender finished before the edit: the load never overlapped the sync');
      }
      // The method body's answer (a line of its own), not the doc comment that names it.
      const text = await readFile(source, 'utf8');
      expect(text).toMatch(/^\s+#v1$/m);
      await writeFile(source, text.replace(/^(\s+)#v1$/m, '$1#v2'));
      const syncing = Date.now();
      const r = await ev('Workspace sync', SYNC_MS);
      test.info().annotations.push({ type: 'load', description: `Workspace sync took ${((Date.now() - syncing) / 1000).toFixed(1)} s under load` });
      expect(r, 'Workspace sync reported errors').toMatch(/#errors => #\(\)/);
    }, { timeoutMs: 240_000 });
    await uat.step(`the load goes on until ${AFTER_SYNC} more replies come from the new method, then the senders are told to stop`, async () => {
      const atSync = numbers(await ev('t report'));
      let now = atSync;
      const deadline = Date.now() + AFTER_SYNC_MS;
      while (now[1]! - atSync[1]! < AFTER_SYNC && now[3]! === 0 && Date.now() < deadline) {
        await sleep(25);
        now = numbers(await ev('t report'));
      }
      // Nobody has told them to stop yet: a sender that finished ran into LIMIT, so the load did not outlast the sync.
      if (now[3]! > 0) {
        annotateFailureClass(test.info(), 'harness');
        throw new Error(`${now[3]} of ${SENDERS} senders reached their limit of ${LIMIT} batches before they were told to stop (report ${JSON.stringify(now)})`);
      }
      await ev('t endLoad');
      expect(now[1]! - atSync[1]!, `replies from the new method in the ${AFTER_SYNC_MS / 1000} s after the sync (report ${JSON.stringify(now)})`).toBeGreaterThanOrEqual(AFTER_SYNC);
    });
    let finished = started;
    const report = await uat.step('every sender finishes', async () => {
      const deadline = Date.now() + 120_000; // from here, not from the start: the sync may be slow
      for (;;) {
        const r = numbers(await ev('t report'));
        if (r[3] === SENDERS) {
          finished = Date.now();
          return r;
        }
        if (Date.now() > deadline) throw new Error(`senders finished: ${r[3]} of ${SENDERS} 120 s after the sync (report ${JSON.stringify(r)})`);
        await sleep(100);
      }
    }, { timeoutMs: 240_000 });
    // The load window: from the start call to the poll that saw every sender done (an upper bound).
    const elapsed = (finished - started) / 1000;
    test.info().annotations.push({ type: 'load', description: `${report[4]} messages in ${elapsed.toFixed(1)} s, ~${Math.round(report[4]! / elapsed)} msg/s; ${report[0]} from #v1, ${report[1]} from #v2` });
    await uat.step('no message lost, every reply #v1 or #v2, both versions answered, and the actor is alive', async () => {
      const [v1, v2, other, , sent] = report as [number, number, number, number, number];
      expect(other, 'replies that were neither #v1 nor #v2').toBe(0);
      expect(sent, 'messages sent').toBeGreaterThanOrEqual(TOTAL);
      expect(v1 + v2, 'replies received').toBe(sent);
      expect(v1, 'replies from the old method (before the sync)').toBeGreaterThan(0);
      expect(v2, 'replies from the new method (after the sync)').toBeGreaterThan(0);
      expect(numbers(`[${await ev('c count')}]`)[0], 'messages the actor counted').toBe(sent);
      expect(await ev('c bump'), 'the actor serves the new method now').toContain('v2');
      expect(await ev('1 + 1')).toMatch(/\b2\b/);
    });
    await uat.step('no actor is left suspended by the reload: both answer a message', async () => {
      expect(await ev('c isAlive'), 'the reloaded actor').toContain('true');
      expect(await ev('t isAlive'), 'the tally actor').toContain('true');
      expect(numbers(await ev('t report')).length, 'the tally still answers').toBe(5);
    });
    await uat.step(`the load reached ${RATE} msg/s`, async () => {
      const rate = report[4]! / elapsed;
      if (rate < RATE) annotateFailureClass(test.info(), 'performance');
      expect(Math.round(rate), `${report[4]} messages in ${elapsed.toFixed(1)} s`).toBeGreaterThanOrEqual(RATE);
    });
  } finally {
    await uat.step('stop the server and the workspace', () => mcp.stop(), { timeoutMs: 90_000 });
  }
  expect(await runningWorkspaces(uat.env.home)).toEqual([]);
});

test('five MCP sessions save_method one class at once: every save lands, and the flush output holds them all and compiles', async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await stageFixture('counter_load', join(uat.env.work, 'counter_load'));
  const source = join(project, 'src', 'live_counter.bt');
  const PER = 20;
  const sessions = await uat.step('five beamtalk-mcp --start sessions on one project', async () => {
    const first = await McpSession.start(uat, project); // boots the workspace
    // The others join it: one's failed start must not stop the workspace its siblings share.
    const rest = await Promise.allSettled([1, 2, 3, 4].map(() => McpSession.start(uat, project, { stopWorkspaceOnFailure: false })));
    const started = [first, ...rest.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))];
    const failed = rest.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      await stopAll(started); // nothing started here outlives the red
      throw failed.reason;
    }
    return started;
  }, { timeoutMs: 300_000 });
  try {
    await uat.step(`each session saves ${PER} methods of its own and one shared one, all at once`, async () => {
      const results = await Promise.all(
        sessions.map(async (s, k) => {
          const failed: string[] = [];
          for (let i = 0; i < PER; i++) {
            const r = await s.call('save_method', { class: 'LiveCounter', selector: `s${k}m${i}`, body: `${k * 100 + i}` });
            if (r.isError) failed.push(`session ${k} s${k}m${i}: ${r.text.slice(0, 200)}`);
          }
          const r = await s.call('save_method', { class: 'LiveCounter', selector: 'shared', body: `${k}` });
          if (r.isError) failed.push(`session ${k} shared: ${r.text.slice(0, 200)}`);
          return failed;
        }),
      );
      expect(results.flat(), 'save_method calls that failed').toEqual([]);
    }, { timeoutMs: 240_000 });
    await uat.step('flush: the file holds every method once, and its shared method is one of the five', async () => {
      const r = await sessions[0]!.call('flush', {});
      expect(r.isError, r.raw).toBe(false);
      const text = await readFile(source, 'utf8');
      for (let k = 0; k < sessions.length; k++) {
        for (let i = 0; i < PER; i++) {
          expect(text.match(new RegExp(`^\\s*s${k}m${i}\\s*=>`, 'gm'))?.length ?? 0, `s${k}m${i} in the flushed file`).toBe(1);
        }
      }
      expect(text.match(/^\s*shared\s*=>\s*(\d)\s*$/gm)?.length ?? 0, 'one shared method').toBe(1);
      expect(text).toContain('bump =>');
    });
    await uat.step('the live class answers a method each session saved', async () => {
      for (let k = 0; k < sessions.length; k++) {
        const r = await sessions[k]!.call('evaluate', { code: `LiveCounter spawn s${k}m${PER - 1}` });
        expect(r.isError, r.raw).toBe(false);
        expect(r.text).toContain(String(k * 100 + PER - 1));
      }
    });
  } finally {
    await uat.step('stop every server and the workspace', () => stopAll(sessions), { timeoutMs: 180_000 });
  }
  await uat.step('the flushed project compiles', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
    expect(await runningWorkspaces(uat.env.home)).toEqual([]);
  }, { timeoutMs: 150_000 });
});
