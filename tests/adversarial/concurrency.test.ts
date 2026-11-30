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
// The fixture (fixtures/counter_live) is an actor whose `bump` answers `#v1`; the test rewrites
// it to `#v2` on disk and syncs while the load runs. MCP workspaces run on the shared epmd (the
// toolchain fixes a workspace node's environment, so uat.privateEpmd() cannot apply, as in J2
// and J3); the leak check is scoped to this test's HOME.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { out } from '../../lib/adversarial.ts';
import { expect, sleep, test } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp.ts';
import { stageFixture } from '../../lib/release.ts';
import { runningWorkspaces } from '../../lib/signals.ts';

const SENDERS = 4;
// Each sender sends BATCHES batches of SIZE messages with a PAUSE_MS pause after each:
// 4 x 30 per 10 ms is ~12k msg/s nominal, ~10k msg/s with the round trips, for ~6 s.
const BATCHES = 600;
const SIZE = 30;
const PAUSE_MS = 10;
const TOTAL = SENDERS * BATCHES * SIZE;

/** `[a, b, c, d]` (an evaluate result) as numbers. */
function numbers(text: string): number[] {
  const m = /\[([\d,\s]+)\]|#\(([\d,\s]+)\)/.exec(text);
  if (!m) throw new Error(`not a list of numbers: ${JSON.stringify(text.slice(0, 200))}`);
  return (m[1] ?? m[2]!).split(',').map((s) => Number(s.trim()));
}

test(':sync while 4 senders drive 10k msg/s: no message lost, no crash, every reply from the old or the new method', { tag: '@fast' }, async ({ uat }) => {
  const project = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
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
    await uat.step(`start ${SENDERS} senders (${TOTAL} messages, ~10k msg/s)`, async () => {
      expect(await ev(`LoadDriver start: c senders: ${SENDERS} batches: ${BATCHES} size: ${SIZE} pauseMs: ${PAUSE_MS} tally: t`)).toContain(String(SENDERS));
    });
    await uat.step('1.5 s into the load: bump answers #v2 on disk, then Workspace sync', async () => {
      await sleep(1_500);
      // The method body's answer (a line of its own), not the doc comment that names it.
      const text = await readFile(source, 'utf8');
      expect(text).toMatch(/^\s+#v1$/m);
      await writeFile(source, text.replace(/^(\s+)#v1$/m, '$1#v2'));
      const r = await ev('Workspace sync', 120_000);
      expect(r, 'Workspace sync reported errors').toMatch(/#errors => #\(\)/);
      // The load must still be running when the sync lands, or this tested nothing.
      const [, , , done] = numbers(await ev('t report'));
      expect(done, 'every sender had already finished before the sync landed').toBeLessThan(SENDERS);
    }, { timeoutMs: 150_000 });
    const report = await uat.step('every sender finishes', async () => {
      for (;;) {
        const r = numbers(await ev('t report'));
        if (r[3] === SENDERS) return r;
        if (Date.now() - started > 120_000) throw new Error(`senders finished: ${r[3]} of ${SENDERS} after 120 s (report ${JSON.stringify(r)})`);
        await sleep(250);
      }
    }, { timeoutMs: 150_000 });
    const elapsed = (Date.now() - started) / 1000;
    test.info().annotations.push({ type: 'load', description: `${TOTAL} messages in ${elapsed.toFixed(1)} s, ~${Math.round(TOTAL / elapsed)} msg/s; ${report[0]} from #v1, ${report[1]} from #v2` });
    await uat.step('no message lost, every reply #v1 or #v2, both versions answered, and the actor is alive', async () => {
      const [v1, v2, other] = report as [number, number, number, number];
      expect(other, 'replies that were neither #v1 nor #v2').toBe(0);
      expect(v1 + v2, 'replies received').toBe(TOTAL);
      expect(v1, 'replies from the old method (before the sync)').toBeGreaterThan(0);
      expect(v2, 'replies from the new method (after the sync)').toBeGreaterThan(0);
      expect(numbers(`[${await ev('c count')}]`)[0], 'messages the actor counted').toBe(TOTAL);
      expect(await ev('c bump'), 'the actor serves the new method now').toContain('v2');
      expect(await ev('1 + 1')).toMatch(/\b2\b/);
    });
  } finally {
    await uat.step('stop the server and the workspace', () => mcp.stop(), { timeoutMs: 90_000 });
  }
  expect(await runningWorkspaces(uat.env.home)).toEqual([]);
});

test('five MCP sessions save_method one class at once: every save lands, and the flush output holds them all and compiles', async ({ uat }) => {
  const project = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  const source = join(project, 'src', 'live_counter.bt');
  const PER = 20;
  const sessions = await uat.step('five beamtalk-mcp --start sessions on one project', async () => {
    const first = await McpSession.start(uat, project); // boots the workspace
    const rest = await Promise.all([1, 2, 3, 4].map(() => McpSession.start(uat, project)));
    return [first, ...rest];
  }, { timeoutMs: 240_000 });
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
    await uat.step('stop every server and the workspace', async () => {
      for (const s of sessions) await s.stop();
    }, { timeoutMs: 180_000 });
  }
  await uat.step('the flushed project compiles', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
    expect(await runningWorkspaces(uat.env.home)).toEqual([]);
  }, { timeoutMs: 150_000 });
});
