// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J5 Two-node cluster (ADR 0154 § 6, BT-5324): ADR 0126's distribution, from installed
// artifacts. Two deploys of the `farm_cluster` release run as two nodes on one host: they
// connect, a named send crosses nodes, a class reference crosses the wire, a hot reload on
// one node makes both announce the shape skew, and when one node is killed the survivor
// sees `NodeDown`. Then nothing may be left: no node and no epmd registration.
//
// Everything is driven the way an operator drives a release: the launcher's `foreground`,
// `ping`, `rpc` and `stop` verbs (lib/release.ts). The fixture's `Farm` class holds the
// entry points; `Watchtower`, a named actor on each node, records that node's
// NodeUp / NodeDown / NodeShapeSkew announcements, which announcements are node-local
// (ADR 0126 § 8), so each node is asked for its own.
//
// The release is a live image (`[release] include-compiler = true`, ADR 0125 § 1.5): that
// is how a hot reload reaches a running release node at all.
//
// Both nodes share one private epmd port (`uat.privateEpmd()`, lib/node.ts): they must,
// to find each other, and no other test's node can see them. Hot relup is not tested: it
// is not a v1 capability (ADR 0125 § 2.1).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Uat } from '../../lib/index.ts';
import { parseErlTerm, type ErlValue } from '../../lib/erlterm.ts';
import { epmdPortEnv, hardKill, waitForClient, waitForExit } from '../../lib/node.ts';
import type { Proc } from '../../lib/proc.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const NAME = 'farm_cluster';
const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
/** How long an announcement may take to reach the watchtower. Announcements are asynchronous. */
const EVENT = { timeout: 20_000, intervals: [250, 500, 1_000] };

/** `Silo` at shape version 2 (a `moisture` slot added, with its migration): the hot reload. */
const SILO_V2 = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Grain storage at shape version 2: v1 had only \`grain\`; v2 adds \`moisture\`.
Actor subclass: Silo
  shapeVersion: 2
  state: grain = 0
  state: moisture = 0

  class migrateFromV1: old :: Dictionary -> Dictionary =>
    old at: #moisture put: 0

  fill => self.grain := self.grain + 1
`;

/** One running node: its release, the launcher's foreground process, and its full node name. */
interface FarmNode {
  label: string;
  rel: Release;
  proc: Proc;
  name: string;
}

/** `rpc "Farm <expr>"` on `node`; it must exit 0. Returns the printed result, parsed. */
async function farm(node: Pick<FarmNode, 'rel' | 'label'>, expr: string): Promise<ErlValue> {
  const { result, value } = await node.rel.rpcTerm(`Farm ${expr}`);
  expect(result.code, `${node.label}: rpc "Farm ${expr}"\n${result.stdout}${result.stderr}`).toBe(0);
  return value as ErlValue;
}

/** Build one deploy of the release into its own directory, as an operator installs it on a host. */
async function deploy(uat: Uat, project: string, dir: string, env: Record<string, string>): Promise<Release> {
  const { result, built } = await buildRelease(uat, project, ['--output', dir]);
  expect(result.code, `beamtalk release --output ${dir}\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  return new Release(uat, built!, env);
}

/**
 * Start a node and wait until `ping` answers. An operator (or a service manager) takes that
 * pong as "ready", so the application's own class must answer `rpc` straight away. BT-5406
 * (and BT-5408, the same window) is that it does not yet: `Unknown class: Farm` for about
 * 0.7 s after the first pong. That check is soft, so the cluster steps after it still run
 * and report; the journey stays red until the Bug is fixed. The node is then waited for
 * until `Farm whoami` answers.
 */
async function start(uat: Uat, label: string, rel: Release): Promise<FarmNode> {
  const proc = await rel.foreground(`${label} foreground`);
  const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: label });
  expect(pong.stdout).toMatch(/is running \(pong\)/);

  const first = await rel.rpc('Farm whoami');
  expect.soft(first.code, `${label}: rpc "Farm whoami" straight after the first pong (BT-5406)\n${first.stdout}${first.stderr}`).toBe(0);

  const who = await waitForClient(() => rel.rpc('Farm whoami'), { proc, timeoutMs: 30_000, what: `${label} Farm whoami` });
  const name = String(parseErlTerm(who.stdout.trim()));
  expect(name, `${label} reports its node name`).toMatch(new RegExp(`^${rel.env.RELEASE_NODE}@`));
  return { label, rel, proc, name };
}

/** `stop`, and the node's process exits 0 (a clean `init:stop`, not a kill). */
async function stop(node: FarmNode): Promise<void> {
  const r = await node.rel.stop();
  expect(r.code, `${node.label} stop\n${r.stdout}${r.stderr}`).toBe(0);
  expect(await waitForExit(node.proc, 30_000), `${node.label} exit code`).toBe(0);
}

/** The cluster announcements `node`'s watchtower recorded, oldest first. */
const events = (node: FarmNode) => farm(node, 'events');

test('J5: two farm_cluster releases: connect, named send, a class over the wire, skew on hot reload, NodeDown', async ({ uat }) => {
  test.setTimeout(8 * 60_000); // two release builds, two nodes and a live compile: over the 5-minute default
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const cookie = uat.env.cookie();
  const envA: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j5a'), RELEASE_COOKIE: cookie };
  const envB: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j5b'), RELEASE_COOKIE: cookie };

  const relA = await uat.step('beamtalk release --output <deploy a>', () => deploy(uat, project, join(uat.env.work, 'deploy-a'), envA), BUILD_STEP);
  const relB = await uat.step('beamtalk release --output <deploy b>', () => deploy(uat, project, join(uat.env.work, 'deploy-b'), envB), BUILD_STEP);

  // One private epmd for both nodes, taken just before the first node starts (lib/node.ts).
  const port = await uat.privateEpmd();
  Object.assign(envA, epmdPortEnv(port));
  Object.assign(envB, epmdPortEnv(port));

  const a = await uat.step('start node a', () => start(uat, 'node a', relA), START_STEP);
  let b: FarmNode | undefined;
  let bKilled = false;
  try {
    b = await uat.step('start node b', () => start(uat, 'node b', relB), START_STEP);
    const nb = b;

    await uat.step('1. a connects to b; each node lists the other and announces NodeUp', async () => {
      expect(await farm(a, `connect: ${nb.name}`)).toBe(true);
      expect(await farm(a, 'connected')).toContain(nb.name);
      expect(await farm(nb, 'connected')).toContain(a.name);
      await expect.poll(() => events(a), EVENT).toContainEqual(['up', nb.name]);
      await expect.poll(() => events(nb), EVENT).toContainEqual(['up', a.name]);
    });

    await uat.step("2. a named send crosses nodes: a houses an animal in b's #barn", async () => {
      expect(await farm(a, `house: ${nb.name} cow`), "the remote barn's count, as b answered it").toBe(1);
      expect(await farm(a, `house: ${nb.name} pig`)).toBe(2);
      // The state changed on b, not on a.
      const onB = await nb.rel.rpc('Farm localAnimals');
      expect(onB.code, onB.stdout + onB.stderr).toBe(0);
      expect(onB.stdout).toMatch(/cow[\s\S]*pig/);
      const onA = await a.rel.rpc('Farm localAnimals');
      expect(onA.code, onA.stdout + onA.stderr).toBe(0);
      expect(onA.stdout.trim()).toBe('[]');
    });

    await uat.step("3. a class reference crosses the wire: Crop, sent to b's barn, runs as b's Crop", async () => {
      expect(await farm(a, `plantOn: ${nb.name}`)).toBe(nb.name);
    });

    await uat.step('4. a hot reload of Silo (shape v1 -> v2) on a: both nodes announce NodeShapeSkew', async () => {
      const src = join(uat.env.work, 'silo_v2.bt');
      await writeFile(src, SILO_V2);
      await farm(a, `reload: ${src}`);
      await expect.poll(() => events(a), EVENT).toContainEqual(['skew', nb.name, 'Silo', 2, 1]);
      await expect.poll(() => events(nb), EVENT).toContainEqual(['skew', a.name, 'Silo', 1, 2]);
    }, { timeoutMs: 120_000 });

    await uat.step('5. kill b (SIGKILL, no shutdown): a announces NodeDown and no longer lists b', async () => {
      const pid = await farm(nb, 'osPid');
      expect(typeof pid, `b's OS pid: ${JSON.stringify(pid)}`).toBe('number');
      nb.proc.stopped = true; // killed on purpose: not a leak
      bKilled = true;
      await hardKill(pid as number);
      await waitForExit(nb.proc, 30_000);
      await expect.poll(async () => ((await events(a)) as ErlValue[]).find((e) => Array.isArray(e) && e[0] === 'down'), EVENT).toEqual([
        'down',
        nb.name,
        expect.any(String),
      ]);
      expect(await farm(a, 'connected')).not.toContain(nb.name);
      const r = await nb.rel.ping();
      expect(r.code, r.stdout + r.stderr).not.toBe(0);
      expect(r.stdout + r.stderr).toMatch(/is not running/);
    });
  } finally {
    // A step that failed before b was killed must not leave it to the teardown sweep.
    if (b && !bKilled && !b.proc.exited) await b.rel.stop().catch(() => undefined);
  }

  await uat.step('stop a: it exits cleanly', () => stop(a));

  await uat.step('6. nothing is left: no node process and no epmd registration', async () => {
    expect(a.proc.exited && b!.proc.exited, 'both node processes have exited').toBe(true);
    const found = await uat.epmd.names(uat.env.childEnv(epmdPortEnv(port)));
    expect(found.missing, found.raw).toBeFalsy(); // an epmd we could not ask proves nothing
    expect(found.names, 'epmd registrations left on the private port').toEqual([]);
  });
});
