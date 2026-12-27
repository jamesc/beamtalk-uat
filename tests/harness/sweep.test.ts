// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The teardown sweep and private epmds (lib/node.ts, BT-5311). A test that starts
// nodes gets its own epmd port; teardown must report anything still registered there
// and kill that epmd, so it never outlives the test or serves another one. Uses a
// fake epmd: hermetic, no Erlang needed.

import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EPMD_PORT_RANGE, allocateEpmdPort, releaseEpmdPort } from '../../lib/env.ts';
import { Transcript, Uat, UatEnv, type EpmdClient } from '../../lib/index.ts';

class FakeEpmd implements EpmdClient {
  /** port ("default" when ERL_EPMD_PORT is unset) -> registered names */
  readonly registry = new Map<string, string[]>();
  readonly killed: string[] = [];
  readonly stopped: string[] = [];
  private key(env: NodeJS.ProcessEnv): string {
    return env.ERL_EPMD_PORT ?? 'default';
  }
  /** ports ("default" for the shared one) on which `epmd -names` itself fails */
  readonly failing = new Set<string>();
  async names(env: NodeJS.ProcessEnv) {
    if (this.failing.has(this.key(env))) return { names: [], raw: 'epmd -names exited 2', missing: true };
    const names = this.registry.get(this.key(env)) ?? [];
    return { names, raw: names.map((n) => `name ${n} at port 1`).join('\n') };
  }
  async stop(name: string, env: NodeJS.ProcessEnv) {
    this.stopped.push(`${this.key(env)}:${name}`);
    this.registry.set(this.key(env), (this.registry.get(this.key(env)) ?? []).filter((n) => n !== name));
  }
  async kill(env: NodeJS.ProcessEnv) {
    this.killed.push(this.key(env));
  }
}

async function makeUat(epmd: FakeEpmd): Promise<Uat> {
  const env = await UatEnv.create();
  return new Uat(env, { bin: 'beamtalk', version: 'x', selector: 'local:x' }, new Transcript(join(env.root, 't')), epmd);
}

test('a registration left on a private epmd is a leak, and that epmd is killed', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const port = await uat.privateEpmd();
    epmd.registry.set(String(port), ['someone_else_named_it']);
    const leaks = await uat.sweep();
    expect(leaks).toEqual([`epmd registration left behind on private epmd port ${port}: someone_else_named_it`]);
    expect(epmd.stopped).toEqual([`${port}:someone_else_named_it`]);
    expect(epmd.killed).toEqual([String(port)]);
  } finally {
    await uat.env.dispose();
  }
});

test('a clean private epmd is killed without a leak; the shared epmd is never killed', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const a = await uat.privateEpmd();
    const b = await uat.privateEpmd();
    expect(a).not.toBe(b);
    epmd.registry.set('default', ['another_tests_node']); // not ours: not a leak, never stopped
    expect(await uat.sweep()).toEqual([]);
    expect(epmd.killed.sort()).toEqual([String(a), String(b)].sort());
    expect(epmd.stopped).toEqual([]);
  } finally {
    await uat.env.dispose();
  }
});

test('on the shared epmd, only this test’s node-name prefix is a leak', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const mine = uat.env.nodeName('n');
    epmd.registry.set('default', [mine, 'another_tests_node']);
    expect(await uat.sweep()).toEqual([`epmd registration left behind: ${mine}`]);
    expect(epmd.killed).toEqual([]);
  } finally {
    await uat.env.dispose();
  }
});

// BT-5514: since BT-5396 shipped, a test whose nodes the toolchain starts (workspaces) puts EVERY
// child on its private epmd, and the sweep still looks at the shared one.
test('privateEpmdForAll puts every child on the private port, and the sweep still checks the shared epmd', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    expect(uat.env.childEnv().ERL_EPMD_PORT).toBeUndefined();
    const port = await uat.privateEpmdForAll();
    expect(uat.epmdPorts).toEqual([port]);
    expect(uat.env.childEnv().ERL_EPMD_PORT).toBe(String(port));
    expect(uat.env.childEnv({ PORT: '1' }).ERL_EPMD_PORT).toBe(String(port));
    expect(uat.env.childEnv({ ERL_EPMD_PORT: undefined }).ERL_EPMD_PORT).toBeUndefined();
    expect(uat.env.childEnv({ ERL_EPMD_PORT: '4369' }).ERL_EPMD_PORT).toBe('4369');
    const mine = uat.env.nodeName('n');
    epmd.registry.set('default', [mine, 'another_tests_node']);
    expect(await uat.sweep()).toEqual([`epmd registration left behind: ${mine}`]);
    expect(epmd.stopped).toEqual([`default:${mine}`]);
    expect(epmd.killed).toEqual([String(port)]);
  } finally {
    await uat.env.dispose();
  }
});

test('a workspace of this test\'s HOME registered on the shared epmd is a leak (BT-5396); another test\'s is not', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const dir = join(uat.env.home, '.beamtalk', 'workspaces', 'abc123');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'metadata.json'), JSON.stringify({ workspace_id: 'abc123', node_name: 'beamtalk_workspace_abc123@localhost', project_path: uat.env.work }));
    epmd.registry.set('default', ['beamtalk_workspace_abc123', 'beamtalk_workspace_foreign']);
    const port = await uat.privateEpmdForAll();
    epmd.registry.set(String(port), []);
    expect(await uat.sweep()).toEqual([
      'workspace node registered on the shared epmd, not this test\'s private one (BT-5396): beamtalk_workspace_abc123',
    ]);
    expect(epmd.stopped).toEqual(['default:beamtalk_workspace_abc123']);
  } finally {
    await uat.env.dispose();
  }
});

test('a test that never called privateEpmdForAll keeps its workspaces on the shared epmd: not a BT-5396 leak', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const dir = join(uat.env.home, '.beamtalk', 'workspaces', 'abc123');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'metadata.json'), JSON.stringify({ workspace_id: 'abc123', node_name: 'beamtalk_workspace_abc123@localhost', project_path: uat.env.work }));
    epmd.registry.set('default', ['beamtalk_workspace_abc123']);
    expect(await uat.sweep()).toEqual([]);
  } finally {
    await uat.env.dispose();
  }
});

test('privateEpmdForAll twice keeps the first port: the nodes already on it stay reachable', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const a = await uat.privateEpmdForAll();
    expect(await uat.privateEpmdForAll()).toBe(a);
    expect(uat.epmdPorts).toEqual([a]);
    expect(uat.env.childEnv().ERL_EPMD_PORT).toBe(String(a));
  } finally {
    await uat.env.dispose();
  }
});

test('a test that used a private epmd but cannot find epmd at all is not clean', async () => {
  const epmd = new FakeEpmd();
  epmd.names = async () => ({ names: [], raw: 'no epmd executable found', missing: true });
  const uat = await makeUat(epmd);
  try {
    const port = await uat.privateEpmd();
    expect(await uat.sweep()).toEqual([
      `cannot check private epmd port ${port}: no epmd executable found`,
      'cannot check epmd: no epmd executable found',
    ]);
  } finally {
    await uat.env.dispose();
  }
});

test('private epmd ports avoid the ephemeral range, are never handed out twice, and skip a busy port', async () => {
  const seen = new Set<number>();
  for (let i = 0; i < 20; i++) {
    const p = await allocateEpmdPort();
    expect(p).toBeGreaterThanOrEqual(EPMD_PORT_RANGE.min);
    expect(p).toBeLessThanOrEqual(EPMD_PORT_RANGE.max);
    expect(seen.has(p), `port ${p} handed out twice`).toBe(false);
    seen.add(p);
  }
  // Give them back: one of these random picks may be the port the last check below expects to be free.
  for (const p of seen) releaseEpmdPort(p);
  // Below every OS's ephemeral range (Linux 32768+, macOS/Windows 49152+).
  expect(EPMD_PORT_RANGE.max).toBeLessThan(32_768);
  // A port something else is listening on (on every interface) is skipped for the next candidate.
  const busy = createServer();
  const port = await new Promise<number>((resolve) => busy.listen(0, '0.0.0.0', () => resolve((busy.address() as { port: number }).port)));
  try {
    const candidates = [port, port, EPMD_PORT_RANGE.max];
    expect(await allocateEpmdPort(() => candidates.shift()!)).toBe(EPMD_PORT_RANGE.max);
  } finally {
    await new Promise<void>((r) => busy.close(() => r()));
  }
});

// BT-5904: J2's library test starts no node, so its private epmd port is never bound, and the
// J2 application test in the other worker could be handed the same port. Its workspace then
// showed up on the library test's epmd as "left behind". A port another live process holds is
// never handed out; a dead process's is.
test('a private epmd port another worker process holds is never handed out (BT-5904)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uat-epmd-claims-'));
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const taken = EPMD_PORT_RANGE.min + 7;
    const free = EPMD_PORT_RANGE.min + 8;
    // The claim of a different, live process (the other Playwright worker).
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(dir, String(taken)));
    writeFileSync(join(dir, String(taken), 'pid'), String(other.pid));
    // Both candidates are free to bind, so only the claim tells them apart.
    const candidates = [taken, free];
    expect(await allocateEpmdPort(() => candidates.shift()!, dir)).toBe(free);
    // A released port can be handed out again; this process's own claim is not reusable before that.
    const again = [free, free];
    await expect(allocateEpmdPort(() => again.shift() ?? free, dir)).rejects.toThrow(/could not find a free epmd port/);
    releaseEpmdPort(free, dir);
    expect(await allocateEpmdPort(() => free, dir)).toBe(free);
    releaseEpmdPort(free, dir);
    // The owner dies (a crashed worker): its claim is taken over, not leaked forever.
    other.kill('SIGKILL');
    await new Promise((r) => other.once('exit', r));
    expect(await allocateEpmdPort(() => taken, dir)).toBe(taken);
    releaseEpmdPort(taken, dir);
  } finally {
    other.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('a test\'s teardown gives its private epmd ports back (BT-5904)', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const port = await uat.privateEpmd();
    const { existsSync } = await import('node:fs');
    const { EPMD_CLAIM_DIR } = await import('../../lib/env.ts');
    expect(existsSync(join(EPMD_CLAIM_DIR, String(port)))).toBe(true);
    await uat.sweep();
    expect(existsSync(join(EPMD_CLAIM_DIR, String(port)))).toBe(false);
  } finally {
    await uat.env.dispose();
  }
});

test('an epmd that cannot be queried is a harness error, never a clean sweep', async () => {
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    const port = await uat.privateEpmd();
    epmd.failing.add(String(port));
    epmd.failing.add('default');
    expect(await uat.sweep()).toEqual([
      `cannot check private epmd port ${port}: epmd -names exited 2`,
      'cannot check epmd: epmd -names exited 2',
    ]);
  } finally {
    await uat.env.dispose();
  }
});

// A test's "nothing left behind" check is scoped to the workspace ids it created (kept since
// BT-5396 shipped: on a private epmd it only adds strictness, and a regression stays attributable).
test('scopeWorkspaceNames: a foreign workspace is ignored, the test\'s own leak still counts', async () => {
  const { scopeWorkspaceNames } = await import('../../lib/project.ts');
  const names = ['beamtalk_workspace_mine', 'beamtalk_workspace_other', 'u1a2b3c_n1', 'rebar_node'];
  expect(scopeWorkspaceNames(names, ['mine'])).toEqual(['beamtalk_workspace_mine']);
  expect(scopeWorkspaceNames(['beamtalk_workspace_other'], ['mine'])).toEqual([]);
  expect(scopeWorkspaceNames(names)).toEqual(['beamtalk_workspace_mine', 'beamtalk_workspace_other']);
  // An empty list is "none recorded": it must not hide a real leak.
  expect(scopeWorkspaceNames(names, [])).toEqual(['beamtalk_workspace_mine', 'beamtalk_workspace_other']);
});

// J2, J6 and J3 scope their "nothing left behind" check to the workspaces of their own project.
test('parseWorkspaceIds reads ids from the list JSON; anything else is none (so the check stays unscoped)', async () => {
  const { parseWorkspaceIds, scopeWorkspaceNames } = await import('../../lib/project.ts');
  expect(parseWorkspaceIds('[{"workspace_id":"8cbe25c6928d","status":"running"},{"workspace_id":"ws1"},{"x":1}]')).toEqual(['8cbe25c6928d', 'ws1']);
  expect(parseWorkspaceIds('No workspaces found.')).toEqual([]);
  expect(parseWorkspaceIds('{"workspace_id":"x"}')).toEqual([]);
  // A foreign test's live workspace is ignored; this test's own leaked one still fails the check;
  // and when no id could be read the check sees every workspace, so a leak is never hidden.
  const names = ['beamtalk_workspace_8cbe25c6928d', 'beamtalk_workspace_foreign'];
  expect(scopeWorkspaceNames(['beamtalk_workspace_foreign'], ['8cbe25c6928d'])).toEqual([]);
  expect(scopeWorkspaceNames(names, ['8cbe25c6928d'])).toEqual(['beamtalk_workspace_8cbe25c6928d']);
  expect(scopeWorkspaceNames(names, parseWorkspaceIds('garbage'))).toEqual(names);
});

// BT-5514: J2, J3, J6 and J10 run on a private epmd (privateEpmdForAll) and check both epmds:
// their own workspace must be on the private one and never on the shared one.
test('workspaceRegistrations and remainingWorkspaceProcs look at the private and the shared epmd', async () => {
  const { remainingWorkspaceProcs, workspaceRegistrations } = await import('../../lib/project.ts');
  const epmd = new FakeEpmd();
  const uat = await makeUat(epmd);
  try {
    await expect(workspaceRegistrations(uat, [])).rejects.toThrow(/no workspace ids/);
    // Without a private default, "private" would be the shared epmd too: refused.
    await expect(workspaceRegistrations(uat, ['mine'])).rejects.toThrow(/privateEpmdForAll/);
    const port = await uat.privateEpmdForAll();
    epmd.registry.set(String(port), ['beamtalk_workspace_mine', 'beamtalk_workspace_other']);
    epmd.registry.set('default', ['beamtalk_workspace_foreign']);
    expect(await workspaceRegistrations(uat, ['mine'])).toEqual({ private: ['beamtalk_workspace_mine'], shared: [] });
    epmd.registry.set('default', ['beamtalk_workspace_mine', 'beamtalk_workspace_foreign']);
    expect(await workspaceRegistrations(uat, ['mine'])).toEqual({ private: ['beamtalk_workspace_mine'], shared: ['beamtalk_workspace_mine'] });
    // Left on the shared epmd only: still left behind.
    epmd.registry.set(String(port), []);
    expect((await remainingWorkspaceProcs(uat, 1, ['mine'])).names).toEqual(['beamtalk_workspace_mine']);
    epmd.registry.set('default', ['beamtalk_workspace_foreign']);
    epmd.registry.set(String(port), ['beamtalk_workspace_mine']);
    expect((await remainingWorkspaceProcs(uat, 1, ['mine'])).names).toEqual(['beamtalk_workspace_mine']);
    epmd.registry.set(String(port), []);
    expect(await remainingWorkspaceProcs(uat, 1, ['mine'])).toEqual({ procs: [], names: [] });
  } finally {
    await uat.env.dispose();
  }
});
