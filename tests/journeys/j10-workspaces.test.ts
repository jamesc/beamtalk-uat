// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J10 Workspaces lifecycle (ADR 0154 § 6, BT-5318): a named workspace across shells.
// create -> `repl` attaches -> a second shell `workspace attach`es and sees the same
// workspace bindings (`Workspace bind:as:`; `:=` stays session-local, ADR 0081) ->
// `transcript` streams -> stop -> status says stopped -> kill -9 a running workspace node ->
// list and status do not say running -> prune -> nothing left in epmd.
//
// Since BT-5396 a workspace node honours `ERL_EPMD_PORT`, so each J10 test runs every child
// on its own epmd (`uat.privateEpmdForAll()`) and checks the node registers there and never
// on the shared epmd. Every check is still scoped to this test's own node as well: the
// workspace is named with this test's unique id, so `beamtalk_workspace_<id>...` is attributable.

import { expect, plain, remainingWorkspaceProcs, runInPty, scaffold, test, type Uat } from '../../lib/index.ts';
import { workspaceRegistrations } from '../../lib/project.ts';
import { findProcessesMentioning, killTree, sleep } from '../../lib/proc.ts';

const SLOW = { timeoutMs: 180_000 };
const STEP = { timeoutMs: 200_000 };

interface ListedWorkspace {
  workspace_id: string;
  status: string;
  pid: number | null;
  port: number | null;
}

async function listed(uat: Uat, cwd: string, name: string): Promise<ListedWorkspace | undefined> {
  const r = await uat.bt(['workspace', 'list', '--format', 'json'], { cwd });
  expect(r.code, r.stdout + r.stderr).toBe(0);
  return (JSON.parse(r.stdout) as ListedWorkspace[]).find((w) => w.workspace_id === name);
}

/**
 * This test's workspace registrations (the workspace name carries the test id), on its private
 * epmd and on the shared one: a node left on either is left behind.
 */
async function ownRegistrations(uat: Uat, name: string): Promise<string[]> {
  const where = await workspaceRegistrations(uat, [name]);
  return [...where.private, ...where.shared];
}

/** One REPL session in a pty, `attach` being the argv after `beamtalk`. */
async function session(uat: Uat, cwd: string, attach: string[], lines: string[]): Promise<{ code: number | null; ok: boolean; output: string }> {
  const steps = [
    { waitFor: '> ', timeoutSeconds: 90 },
    ...lines.flatMap((l) => [{ send: `${l}\r`, timeoutSeconds: 3 }, { waitFor: '> ', timeoutSeconds: 60 }]),
    { send: '\x04', timeoutSeconds: 5 },
  ];
  const r = await runInPty(uat.env.tmp, uat.toolchain.bin, attach, steps, {
    cwd,
    env: uat.env.childEnv(),
    transcript: uat.transcript,
    exitTimeoutSeconds: 30,
  });
  return { code: r.code, ok: r.allWaitsMet, output: r.output };
}

test('J10: a named workspace across shells, from create to prune', { tag: ['@max-otp'] }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await scaffold(uat, 'proj');
  const name = `${uat.env.id}ws`;
  let pid: number | null = null;
  let cleanStop = '';

  try {
    await uat.step('workspace create --background starts a named workspace', async () => {
      const r = await uat.bt(['workspace', 'create', name, '--background'], { cwd: dir, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Workspace '${name}' started`);
      const w = await listed(uat, dir, name);
      expect(w?.status).toBe('running');
      pid = w?.pid ?? null;
      expect(pid, 'a running workspace reports its pid').not.toBeNull();
      expect(await ownRegistrations(uat, name), 'the node registers with epmd').not.toEqual([]);
      const where = await workspaceRegistrations(uat, [name]);
      expect(where.private, 'the node registers on this test\'s private epmd').toHaveLength(1);
      expect(where.shared, 'the node registers on the shared epmd (BT-5396)').toEqual([]);
    }, STEP);

    await uat.step('repl --workspace attaches and evaluates', async () => {
      // `:=` binds in this REPL session only (ADR 0081); `Workspace bind:as:` shares a
      // value with every session of the workspace (BT-5397, ADR 0154 § 6 J10 as amended).
      const r = await session(uat, dir, ['repl', '--workspace', name], [
        'j10local := 424200 + 42',
        'Workspace bind: j10local as: #j10shared',
        'j10local',
      ]);
      expect(r.ok, r.output).toBe(true);
      expect(plain(r.output)).toMatch(/^424242\r?$/m);
      expect(r.code, r.output).toBe(0);
    }, STEP);

    await uat.step('a second shell: workspace attach sees the same bindings', async () => {
      const r = await session(uat, dir, ['workspace', 'attach', name], ['j10shared + 1', 'j10local']);
      expect(r.ok, r.output).toBe(true);
      expect(plain(r.output), 'the workspace binding made in the first shell').toMatch(/^424243\r?$/m);
      // ...and the first shell's session-local `:=` binding is not visible here (ADR 0081).
      expect(plain(r.output), "the first shell's := binding stays in that session").not.toMatch(/^424242\r?$/m);
      expect(r.code, r.output).toBe(0);
    }, STEP);

    await uat.step('workspace transcript streams what a REPL writes to Transcript', async () => {
      const t = await uat.spawn(uat.toolchain.bin, ['workspace', 'transcript', name], { cwd: dir, label: 'transcript' });
      try {
        await sleep(2_000);
        expect(t.exited, `transcript exited early: ${t.stdout}${t.stderr}`).toBe(false);
        const r = await session(uat, dir, ['workspace', 'attach', name], ['Transcript showCr: "j10-transcript-marker"']);
        expect(r.ok, r.output).toBe(true);
        await t.waitForOutput(/j10-transcript-marker/, 30_000);
      } finally {
        t.stopped = true;
        await killTree(t.pid!);
      }
    }, STEP);

    await uat.step('status reports it running', async () => {
      const r = await uat.bt(['workspace', 'status', name], { cwd: dir });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Status:\s+running/);
    });

    await uat.step('workspace stop; status shows stopped', async () => {
      const s = await uat.bt(['workspace', 'stop', name], { cwd: dir, ...SLOW });
      expect(s.code, s.stdout + s.stderr).toBe(0);
      const r = await uat.bt(['workspace', 'status', name], { cwd: dir });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Status:\s+stopped/);
      expect((await listed(uat, dir, name))?.status).toBe('stopped');
      cleanStop = r.stdout.match(/Status:.*/)?.[0] ?? '';
    }, STEP);

    await uat.step('the stopped node is gone from epmd and the process table', async () => {
      // Not the contract under test here (the next test covers create right after stop):
      // wait for the node to be fully gone so the kill -9 step starts from a clean slate.
      const left = await remainingWorkspaceProcs(uat, 15, [name]);
      expect(left.procs, 'processes still running').toEqual([]);
      expect(await ownRegistrations(uat, name), 'epmd registrations still present').toEqual([]);
    }, STEP);

    await uat.step('workspace create again, then kill -9 the node: list and status do not say running', async () => {
      const c = await uat.bt(['workspace', 'create', name, '--background'], { cwd: dir, ...SLOW });
      expect(c.code, c.stdout + c.stderr).toBe(0);
      const w = await listed(uat, dir, name);
      expect(w?.status).toBe('running');
      pid = w?.pid ?? null;
      expect(pid).not.toBeNull();
      process.kill(pid!, 'SIGKILL');
      // The CLI reads liveness from the node, so allow it a moment to notice.
      let after: ListedWorkspace | undefined;
      for (let i = 0; i < 20; i++) {
        after = await listed(uat, dir, name);
        if (after?.status !== 'running') break;
        await sleep(500);
      }
      expect(after, 'a killed workspace is still listed, as not running').toBeDefined();
      expect(after?.status, 'a killed node is not running').not.toBe('running');
      expect(after?.pid ?? null, 'and has no pid').toBeNull();
      const r = await uat.bt(['workspace', 'status', name], { cwd: dir });
      expect(r.stdout).not.toMatch(/Status:\s+running/);
      const l = await uat.bt(['workspace', 'list'], { cwd: dir });
      // A killed workspace is `stale`, not `stopped` (BT-5401; owner, BT-5642 #6).
      expect(l.stdout).toContain('(0 running, 0 stopped, 1 stale)');
    }, STEP);

    await uat.step('a killed workspace is reported differently from a cleanly stopped one', async () => {
      // BT-5401: both say `stopped` today, so the user cannot tell the node crashed. Soft, so
      // the prune step still runs; the test stays red.
      const r = await uat.bt(['workspace', 'status', name], { cwd: dir });
      expect.soft(r.stdout.match(/Status:.*/)?.[0] ?? '', 'status of a crashed workspace').not.toBe(cleanStop);
    });

    await uat.step('prune removes it and leaves no epmd registration or process', async () => {
      const p = await uat.bt(['workspace', 'prune'], { cwd: dir });
      expect(p.code, p.stdout + p.stderr).toBe(0);
      expect(p.stdout).toContain(`removed ${name}`);
      expect(await listed(uat, dir, name), 'pruned workspace is gone from list').toBeUndefined();
      let names: string[] = [];
      for (let i = 0; i < 20; i++) {
        names = await ownRegistrations(uat, name);
        if (names.length === 0) break;
        await sleep(500);
      }
      expect(names, 'epmd registrations left behind').toEqual([]);
      expect((await findProcessesMentioning([uat.env.root])).map((x) => x.cmd.slice(0, 160)), 'processes left behind').toEqual([]);
    }, STEP);
  } finally {
    // Best effort: a failed step above must stay the reported failure.
    await uat.bt(['workspace', 'stop', name], { cwd: dir, ...SLOW }).catch(() => undefined);
    await remainingWorkspaceProcs(uat, 15, [name]);
  }
});

test('J10: workspace create works straight after workspace stop', { tag: ['@max-otp'] }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await scaffold(uat, 'proj');
  const name = `${uat.env.id}rs`;
  try {
    await uat.step('create, stop, then create the same name again with no pause', async () => {
      const a = await uat.bt(['workspace', 'create', name, '--background'], { cwd: dir, ...SLOW });
      expect(a.code, a.stdout + a.stderr).toBe(0);
      const s = await uat.bt(['workspace', 'stop', name], { cwd: dir, ...SLOW });
      expect(s.code, s.stdout + s.stderr).toBe(0);
      const b = await uat.bt(['workspace', 'create', name, '--background'], { cwd: dir, ...SLOW });
      expect(b.code, b.stdout + b.stderr).toBe(0);
      expect((await listed(uat, dir, name))?.status).toBe('running');
    }, STEP);
  } finally {
    await uat.bt(['workspace', 'stop', name], { cwd: dir, ...SLOW }).catch(() => undefined);
    await remainingWorkspaceProcs(uat, 15, [name]);
  }
});
