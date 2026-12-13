// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J5 job farm (BT-6126, gap G13 of BT-6049; ADR 0126 over ADR 0154 § 6): the behaviour the
// in-repo `test-cluster` job (examples/cluster, run on three release nodes) checks, asserted
// against the published bundle so that job can leave per-PR CI. One release is deployed three
// times and run as a coordinator and two workers. The coordinator is driven the way an operator
// drives a release (the launcher's `rpc "Scenario <selector> <worker 1> <worker 2>"`); each
// entry point of the fixture's `Scenario` class checks one behaviour and answers the facts
// asserted here:
//   remote spawn and lookup; sync sends that answer Values; casts that arrive in order; Values
//   over the wire; a remote async send refused; global-scope names; zero shape skew between
//   identical builds; a node lost mid-call with its job reassigned.
// The last step ends with nothing left: no node process, no epmd registration.
//
// All three nodes share one private epmd port (`uat.privateEpmd()`, lib/node.ts).

import { join } from 'node:path';
import { expect, test, type Uat } from '../../lib/index.ts';
import type { ErlValue } from '../../lib/erlterm.ts';
import { parseRpcResult } from '../../lib/printstring.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import type { Proc } from '../../lib/proc.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const NAME = 'cluster_jobs';
const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 150_000 };
/** How long an announcement may take to reach a monitor. Announcements are asynchronous. */
const EVENT = { timeout: 20_000, intervals: [250, 500, 1_000] };

interface FarmNode {
  label: string;
  rel: Release;
  proc: Proc;
  name: string;
}

/** `rpc "Scenario <expr>"` on `node`; it must exit 0. Returns the printed result, parsed. */
async function scenario(node: Pick<FarmNode, 'rel' | 'label'>, expr: string): Promise<ErlValue> {
  const { result, value } = await node.rel.rpcTerm(`Scenario ${expr}`);
  expect(result.code, `${node.label}: rpc "Scenario ${expr}"\n${result.stdout}${result.stderr}`).toBe(0);
  return value as ErlValue;
}

async function deploy(uat: Uat, project: string, dir: string, env: Record<string, string>): Promise<Release> {
  const { result, built } = await buildRelease(uat, project, ['--output', dir]);
  expect(result.code, `beamtalk release --output ${dir}\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  return new Release(uat, built!, env);
}

/** Start a node (`foreground`, as a service manager would) and wait until `Scenario whoami` answers. */
async function start(label: string, rel: Release, started: Proc[]): Promise<FarmNode> {
  const proc = await rel.foreground(`${label} foreground`);
  started.push(proc);
  const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: label });
  expect(pong.stdout).toMatch(/is running \(pong\)/);
  const who = await waitForClient(() => rel.verb('rpc', ['Scenario whoami'], { timeoutMs: 20_000 }), { proc, timeoutMs: 30_000, what: `${label} Scenario whoami` });
  const name = String(parseRpcResult(who.stdout));
  expect(name, `${label} reports its node name`).toMatch(new RegExp(`^${rel.env.RELEASE_NODE}@`));
  return { label, rel, proc, name };
}

/** After a failed step: stop every node still running so the red stays the step that failed. */
async function cleanUp(rels: Release[], procs: Proc[]): Promise<void> {
  for (const rel of rels) await rel.stop().catch(() => undefined);
  for (const p of procs) {
    if (!p.exited) await waitForExit(p, 30_000).catch(() => p.stop());
    p.stopped = true;
  }
}

test('J5: three cluster_jobs nodes: remote spawn, sync sends, casts, Values, no remote async, global names, no skew, a node lost mid-call', { tag: ['@max-otp'] }, async ({ uat }) => {
  test.setTimeout(12 * 60_000); // three release builds and three nodes
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const cookie = uat.env.cookie();
  const envs = (['j5c', 'j5w1', 'j5w2'] as const).map((n) => ({ RELEASE_NODE: uat.env.nodeName(n), RELEASE_COOKIE: cookie }) as Record<string, string>);

  const rels: Release[] = [];
  for (const [i, e] of envs.entries()) {
    rels.push(await uat.step(`beamtalk release --output <deploy ${i}>`, () => deploy(uat, project, join(uat.env.work, `deploy-${i}`), e), BUILD_STEP));
  }
  const [relC, rel1, rel2] = rels as [Release, Release, Release];

  const port = await uat.privateEpmd();
  for (const e of envs) Object.assign(e, epmdPortEnv(port));

  const started: Proc[] = [];
  let ok = false;
  try {
    const w1 = await uat.step('start worker 1', () => start('worker 1', rel1, started), START_STEP);
    const w2 = await uat.step('start worker 2', () => start('worker 2', rel2, started), START_STEP);
    const c = await uat.step('start the coordinator', () => start('coordinator', relC, started), START_STEP);
    const args = `${w1.name} ${w2.name}`;
    const sc = (expr: string) => scenario(c, expr);
    const events = async () => (await sc('events')) as ErlValue[];

    await uat.step('1. membership: a node reference touches no network; connect reaches both workers; NodeUp for both', async () => {
      expect(await sc(`lazy: ${args}`), 'Node named: connects nothing').toBe(false);
      expect(await sc(`connect: ${args}`)).toBe(true);
      expect(await sc('connected')).toEqual(expect.arrayContaining([w1.name, w2.name]));
      await expect.poll(events, EVENT).toContainEqual(['up', w1.name]);
      await expect.poll(events, EVENT).toContainEqual(['up', w2.name]);
    });

    await uat.step('2. remote spawn and lookup: spawnAs:on: answers a remote actor per node, named: finds it, unknown and duplicate names are errors', async () => {
      expect(await sc(`spawnNamed: ${args}`), 'a remote actor, running on the worker that was asked').toEqual([true, w1.name, w2.name]);
      expect(await sc(`lookup: ${args}`), 'named:on: finds the registered actor').toBe(w1.name);
      expect(await sc(`lookupUnknown: ${args}`), 'an unknown name is an error').toBe(true);
      expect(await sc(`spawnTwice: ${args}`), 'a name registered twice on one node is an error').toBe(true);
      expect(await sc(`spawnLabelled: ${args}`), 'spawnWith:on: delivers the init state').toBe('second');
      expect(await sc(`registered: ${args}`), 'allRegisteredOn: lists the named worker').toBe(true);
    });

    await uat.step('3. a sync send answers a JobResult Value, computed on the worker that was asked', async () => {
      expect(await sc(`process: ${args}`)).toEqual([1, 36, w1.name]);
    });

    await uat.step('4. casts to a remote actor arrive in order', async () => {
      expect(await sc(`casts: ${args}`)).toEqual(['hello', 'world']);
    });

    await uat.step('5. a Value that crossed the wire equals one built locally', async () => {
      expect(await sc(`valueEquals: ${args}`)).toBe(true);
    });

    await uat.step('6. a remote async send is refused at once, not accepted or left hanging', async () => {
      expect(await sc(`remoteAsync: ${args}`)).toBe('unsupported_operation');
    });

    await uat.step("7. a global-scope name registered on the coordinator is found from a worker's own node, and cannot be registered twice", async () => {
      expect(await sc('startLedger')).toBe(0);
      expect(await sc('ledgerFound')).toBe(true);
      expect(await sc(`reportFromWorker: ${args}`), "the worker reached the coordinator's Ledger from its own node").toBe(true);
      expect(await sc('ledgerSize'), "the Ledger holds the worker's report").toBe(1);
      expect(await sc('ledgerAgain'), 'a second global registration is refused').toBe(true);
    });

    await uat.step('8. shape skew is 0 between nodes running identical builds', async () => {
      expect(await sc(`shapeSkew: ${args}`)).toEqual([0, 0]);
    });

    await uat.step('9. worker 2 halts mid-call: the call fails node_down, its job runs again on worker 1, all six jobs finish', async () => {
      const r = (await sc(`farmOut: ${args}`)) as ErlValue[];
      const [count, values, nodes, lost, live] = r;
      expect(count, 'all six jobs finished despite the node loss').toBe(6);
      expect(values, 'every result is right').toEqual([1, 4, 9, 16, 25, 36]);
      expect((nodes as string[]).slice(3), 'no job at or after the kill point ran on the dead node').toEqual([w1.name, w1.name, w1.name]);
      expect(lost, 'the failed call surfaced as node_down').toEqual(['node_down']);
      expect(live, 'one live worker is left').toBe(1);
      await expect.poll(events, EVENT).toContainEqual(['down', w2.name]);
      expect(await sc('connected')).not.toContain(w2.name);
      expect(await sc('connected'), 'the survivor stayed connected').toContain(w1.name);
      await waitForExit(w2.proc, 30_000);
      w2.proc.stopped = true; // halted on purpose by the scenario and confirmed gone: not a leak
      const dead = await rel2.ping();
      expect(dead.code, dead.stdout + dead.stderr).not.toBe(0);
      expect((await rel1.ping()).code, 'worker 1 is still up').toBe(0);
    });

    await uat.step('stop the coordinator and worker 1: each exits cleanly', async () => {
      for (const n of [c, w1]) {
        const r = await n.rel.stop();
        expect(r.code, `${n.label} stop\n${r.stdout}${r.stderr}`).toBe(0);
        expect(await waitForExit(n.proc, 30_000), `${n.label} exit code`).toBe(0);
      }
    });
    ok = true;
  } finally {
    if (!ok) await cleanUp(rels, started);
  }

  await uat.step('10. nothing is left: no node process and no epmd registration', async () => {
    expect(started.length, 'all three nodes were started').toBe(3);
    await Promise.all(started.map((p) => waitForExit(p, 30_000).catch(() => undefined)));
    expect(started.every((p) => p.exited), 'every node process has exited').toBe(true);
    const found = await uat.epmd.names(uat.env.childEnv(epmdPortEnv(port)));
    expect(found.missing, found.raw).toBeFalsy();
    expect(found.names, 'epmd registrations left on the private port').toEqual([]);
  });
});
