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

/** A child that ignores SIGTERM and SIGINT (as a busy node might), once it says it is ready. */
async function stubborn(): Promise<number> {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});console.log('ready');setInterval(()=>{},1000)"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('the stub did not say it was ready within 10 s'));
    }, 10_000);
    child.stdout!.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the stub exited (${code}) before it was ready`));
    });
  });
  child.unref();
  return child.pid!;
}

/** Run `body` with a stub, and SIGKILL it afterwards whatever happened, so a red never orphans it. */
async function withStub(body: (pid: number) => Promise<void>): Promise<void> {
  const pid = await stubborn();
  try {
    await body(pid);
  } finally {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone: the normal case */
    }
  }
}

test('hardKill ends a process that ignores SIGTERM, and returns only once it is gone', async () => {
  await withStub(async (pid) => {
    if (process.platform !== 'win32') {
      process.kill(pid, 'SIGTERM');
      await sleep(300);
      expect(isAlive(pid), 'the stub must survive SIGTERM, or this test proves nothing').toBe(true);
    }
    await hardKill(pid);
    expect(isAlive(pid)).toBe(false);
  });
});

test('hardKill on a pid that already exited returns quietly', async () => {
  await withStub(async (pid) => {
    await hardKill(pid);
    await hardKill(pid); // a second kill of the same, now dead, pid
    expect(isAlive(pid)).toBe(false);
  });
});

test('hardKill refuses something that is not a process id', async () => {
  await expect(hardKill(0)).rejects.toThrow(/not a process id/);
  await expect(hardKill(-1)).rejects.toThrow(/not a process id/);
  await expect(hardKill(Number.NaN)).rejects.toThrow(/not a process id/);
});
