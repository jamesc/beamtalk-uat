// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The teardown sweep and private epmds (lib/node.ts, BT-5311). A test that starts
// nodes gets its own epmd port; teardown must report anything still registered there
// and kill that epmd, so it never outlives the test or serves another one. Uses a
// fake epmd: hermetic, no Erlang needed.

import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { Transcript, Uat, UatEnv, type EpmdClient } from '../../lib/index.ts';

class FakeEpmd implements EpmdClient {
  /** port ("default" when ERL_EPMD_PORT is unset) -> registered names */
  readonly registry = new Map<string, string[]>();
  readonly killed: string[] = [];
  readonly stopped: string[] = [];
  private key(env: NodeJS.ProcessEnv): string {
    return env.ERL_EPMD_PORT ?? 'default';
  }
  async names(env: NodeJS.ProcessEnv) {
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

test('a test that used a private epmd but cannot find epmd at all is not clean', async () => {
  const epmd = new FakeEpmd();
  epmd.names = async () => ({ names: [], raw: 'no epmd executable found', missing: true });
  const uat = await makeUat(epmd);
  try {
    const port = await uat.privateEpmd();
    expect(await uat.sweep()).toEqual([`cannot check private epmd port ${port}: no epmd executable found`]);
  } finally {
    await uat.env.dispose();
  }
});
