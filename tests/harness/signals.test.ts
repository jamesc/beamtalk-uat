// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/signals.ts (BT-5319) tested hermetically: interrupting a process at a chosen moment,
// telling "interrupted" from "finished first", finding what it left running, and reading the
// toolchain's workspace records. The processes are Node scripts; no toolchain, no network.

import { expect, test } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAlive, listProcesses, Proc } from '../../lib/proc.ts';
import { exitWithin, interrupt, interruptWhen, isEmulatorFor, isNodeProcessFor, survivors, workspaceRecords } from '../../lib/signals.ts';

const node = (src: string, label: string) => Proc.spawn(process.execPath, ['-e', src], { label });

test('interruptWhen sends the signal once the moment comes, and records the children first', async () => {
  // A parent that prints "working", then a child that sleeps; neither exits on its own.
  // The child is `detached`: on Windows, libuv otherwise puts a Node parent's children in a job
  // object that kills them with it, which is the fixture's doing, not the process under test's.
  const p = await node(
    `const { spawn } = require('child_process');
     spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000) /* uat-child */'], { stdio: 'ignore', detached: true });
     setTimeout(() => console.log('working'), 200);
     setInterval(() => {}, 1000);`,
    'parent',
  );
  try {
    const o = await interruptWhen(p, 'SIGKILL', ({ output }) => /working/.test(output), { timeoutMs: 20_000 });
    expect(o.interrupted).toBe(true);
    if (!o.interrupted) return;
    expect(o.afterMs).toBeGreaterThanOrEqual(150);
    expect(o.descendants.length, 'the child was recorded before the kill').toBeGreaterThanOrEqual(1);
    const exit = await exitWithin(p, 10_000);
    expect(exit).toBeDefined();
    expect(exit!.code === 0 && exit!.signal === null).toBe(false);
    // The signal went to the parent only: its child is still running, and survivors says so.
    const child = o.descendants.find((d) => d.cmd.includes('uat-child'));
    expect(child, `the child among ${JSON.stringify(o.descendants.map((d) => d.cmd.slice(0, 80)))}`).toBeDefined();
    const left = await survivors(o.descendants, 500);
    expect(left.map((d) => d.pid)).toContain(child!.pid);
    for (const d of o.descendants) await interrupt(d.pid, 'SIGKILL');
    expect(await survivors(o.descendants, 10_000)).toEqual([]);
  } finally {
    await p.stop();
  }
});

test('interruptWhen says "not interrupted" when the process finishes before the moment', async () => {
  const p = await node(`console.log('done')`, 'quick');
  const o = await interruptWhen(p, 'SIGTERM', ({ output }) => /never printed/.test(output), { timeoutMs: 20_000 });
  expect(o).toEqual({ interrupted: false, exitCode: 0 });
});

test('interruptWhen gives up, naming the process, when the moment never comes', async () => {
  const p = await node(`setInterval(() => {}, 1000)`, 'idle');
  try {
    await expect(interruptWhen(p, 'SIGTERM', () => false, { timeoutMs: 300 })).rejects.toThrow(/never came within 300ms/);
  } finally {
    await p.stop();
  }
});

test('interrupt reports a process that is already gone, and SIGTERM ends a live one', async () => {
  const done = await node(`0`, 'gone');
  await done.done;
  expect(await interrupt(done.pid!, 'SIGTERM')).toBe(false);
  const live = await node(`setInterval(() => {}, 1000)`, 'live');
  try {
    expect(await interrupt(live.pid!, 'SIGTERM')).toBe(true);
    expect(await exitWithin(live, 10_000)).toBeDefined();
    expect(isAlive(live.pid!)).toBe(false);
  } finally {
    await live.stop();
  }
});

test('workspaceRecords reads metadata.json, and skips a missing or half-written one', async () => {
  const home = await mkdtemp(join(tmpdir(), 'btuat-sig-'));
  try {
    const ws = join(home, '.beamtalk', 'workspaces');
    await mkdir(join(ws, 'abc123'), { recursive: true });
    await writeFile(join(ws, 'abc123', 'metadata.json'), JSON.stringify({ node_name: 'beamtalk_workspace_abc123@localhost', project_path: '/p/one', workspace_id: 'abc123' }));
    await mkdir(join(ws, 'def456'), { recursive: true });
    await writeFile(join(ws, 'def456', 'metadata.json'), '{"node_name": "beamtalk_works'); // being rewritten
    await mkdir(join(ws, 'empty'), { recursive: true });
    expect(workspaceRecords(home)).toEqual([{ id: 'abc123', nodeName: 'beamtalk_workspace_abc123@localhost', projectPath: '/p/one' }]);
    expect(workspaceRecords(join(home, 'nowhere'))).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('isEmulatorFor picks the emulator of the node, not a wrapper that names it, nor another node', () => {
  const short = 'beamtalk_workspace_abc123';
  expect(isEmulatorFor(`/opt/otp/erts-16.4/bin/beam.smp -- -root /opt/otp -progname erl -- -sname ${short}@localhost -noshell`, short)).toBe(true);
  expect(isEmulatorFor(`"C:\\Program Files\\Erlang OTP\\erts-16.4\\bin\\beam.smp.exe" -- -root C:\\otp -- -sname ${short} -noshell`, short)).toBe(true);
  expect(isEmulatorFor(`/opt/otp/bin/erl -sname ${short}@localhost -noshell`, short), 'erl (the wrapper)').toBe(false);
  expect(isEmulatorFor(`C:\\otp\\bin\\erl.exe -sname ${short}`, short), 'erl.exe (the wrapper)').toBe(false);
  expect(isEmulatorFor(`/bin/sh -c beam.smp -sname ${short}`, short), 'a shell').toBe(false);
  expect(isEmulatorFor(`/opt/otp/erts-16.4/bin/beam.smp -- -sname ${short}0@localhost`, short), 'another workspace whose id extends this one').toBe(false);
  expect(isEmulatorFor(`/opt/otp/erts-16.4/bin/beam.smp -- -name ${short}@127.0.0.1`, short), '-name').toBe(true);
});

test('on Windows the workspace node is the erl.exe hosting beam.smp.dll; elsewhere only the emulator is (gh #91)', () => {
  const short = 'beamtalk_workspace_a8f3ce9ba0e8';
  // How beamtalk starts a workspace on Windows (startup_command.rs: no -detached), as
  // Win32_Process.CommandLine shows it. OTP for Windows has no beam.smp process: its
  // erts-<vsn>\bin holds beam.smp.dll, which erl.exe loads (otp_win64_29.1.3.zip).
  const win = `"C:\\Program Files\\Erlang OTP\\bin\\erl.exe" -noshell -sname ${short}@localhost -pa "C:\\Users\\r\\beamtalk\\ebin"`;
  expect(isNodeProcessFor(win, short, 'win32')).toBe(true);
  expect(isNodeProcessFor(`D:\\otp\\erts-17.1.2\\bin\\werl.exe -sname ${short}`, short, 'win32')).toBe(true);
  // On Linux and macOS `erl` is a script that execs beam.smp: only the emulator counts there.
  expect(isNodeProcessFor(win, short, 'linux')).toBe(false);
  expect(isNodeProcessFor(`/opt/otp/bin/erl -sname ${short}@localhost`, short, 'darwin')).toBe(false);
  expect(isNodeProcessFor(`/opt/otp/erts-16.4/bin/beam.smp -- -sname ${short}@localhost`, short, 'linux')).toBe(true);
  // Never another node, a longer name, or another program naming it.
  expect(isNodeProcessFor(win.replace(short, `${short}0`), short, 'win32'), 'a workspace whose id extends this one').toBe(false);
  expect(isNodeProcessFor(`"C:\\otp\\bin\\erl.exe" -noshell -sname probe_1@localhost -eval "${short}"`, short, 'win32'), 'another node').toBe(false);
  expect(isNodeProcessFor(`D:\\a\\uat\\.uat\\install\\bin\\beamtalk.exe workspace stop -sname ${short}`, short, 'win32'), 'beamtalk.exe').toBe(false);
  expect(isNodeProcessFor(`cmd.exe /c erl.exe -sname ${short}`, short, 'win32'), 'a shell').toBe(false);
});

test('survivors does not count a recycled PID: the PID must still run the command it was snapshotted with', async () => {
  // This process is alive. Snapshotted with another command line, it stands for a PID that an
  // unrelated process took over after the original exited: not a survivor.
  const recycled = { pid: process.pid, ppid: process.ppid, cmd: 'uat-signals-selftest-not-this-command' };
  expect(await survivors([recycled], 300)).toEqual([]);
  // Snapshotted as it really runs, it is one.
  const self = (await listProcesses()).find((p) => p.pid === process.pid);
  expect(self, 'this process in the process listing').toBeDefined();
  expect(await survivors([self!], 300)).toEqual([self]);
});
