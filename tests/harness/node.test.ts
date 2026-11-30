// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/node.ts hardKill (BT-5324, J5's "kill a node"): it must end a process that would
// survive a polite stop, return only once the process is gone, and be safe on a pid that
// already exited.

import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { hardKill } from '../../lib/node.ts';
import { isAlive, sleep } from '../../lib/proc.ts';

/** A child that ignores SIGTERM and SIGINT (as a busy node might), and says when it is ready. */
async function stubborn(): Promise<number> {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});console.log('ready');setInterval(()=>{},1000)"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
  child.unref();
  return child.pid!;
}

test('hardKill ends a process that ignores SIGTERM, and returns only once it is gone', async () => {
  const pid = await stubborn();
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGTERM');
    await sleep(300);
    expect(isAlive(pid), 'the stub must survive SIGTERM, or this test proves nothing').toBe(true);
  }
  await hardKill(pid);
  expect(isAlive(pid)).toBe(false);
});

test('hardKill on a pid that already exited returns quietly', async () => {
  const pid = await stubborn();
  await hardKill(pid);
  await hardKill(pid); // a second kill of the same, now dead, pid
  expect(isAlive(pid)).toBe(false);
});

test('hardKill refuses something that is not a process id', async () => {
  await expect(hardKill(0)).rejects.toThrow(/not a process id/);
  await expect(hardKill(-1)).rejects.toThrow(/not a process id/);
  await expect(hardKill(Number.NaN)).rejects.toThrow(/not a process id/);
});
