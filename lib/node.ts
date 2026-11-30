// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Erlang node lifecycle helpers for journeys that start long-lived nodes (a
 * release, later a cluster): readiness by polling a client verb, a bounded wait
 * for the node's OS process to exit, and the per-test private epmd.
 *
 * A private epmd: epmd is one daemon per host *port*, shared by every node on it,
 * and it is started by whichever node comes first (from that node's ERTS). Tests run
 * in parallel, so a test that started the shared epmd and then cleaned it up would
 * pull the registry out from under another test's node. Each node-starting test
 * therefore gets its own epmd port (`ERL_EPMD_PORT`, which erl, epmd and the release
 * launcher all honour) from `uat.privateEpmd()`; the `uat` teardown checks that port
 * for leftover registrations and then kills that epmd. Nothing about the product
 * changes: the same launcher code paths run, on a port nobody else uses.
 */
import type { Proc, RunResult } from './proc.ts';
import { isAlive, sleep } from './proc.ts';

/** Poll `probe` until it exits 0. Fails early if `proc` (the node) exits first. */
export async function waitForClient(
  probe: () => Promise<RunResult>,
  opts: { proc?: Proc; timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  let last: RunResult | undefined;
  for (;;) {
    last = await probe();
    if (last.code === 0) return last;
    if (opts.proc?.exited) {
      throw new Error(
        `${opts.what ?? 'node'}: the node process exited (code ${opts.proc.exitCode}) before it answered\n` +
          `last probe: exit ${last.code}\n${last.stdout}${last.stderr}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`${opts.what ?? 'node'}: no answer within ${timeoutMs}ms; last probe exit ${last.code}\n${last.stdout}${last.stderr}`);
    }
    await sleep(opts.intervalMs ?? 500);
  }
}

/** Wait (bounded) for a spawned process to exit; returns its exit code, or throws on timeout. */
export async function waitForExit(proc: Proc, timeoutMs = 30_000): Promise<number | null> {
  await Promise.race([proc.done, sleep(timeoutMs)]);
  if (!proc.exited) throw new Error(`${proc.label} (pid ${proc.pid}) still running ${timeoutMs}ms after it was told to stop`);
  return proc.exitCode;
}

/** The child-env entry that points erl, epmd and a release launcher at a private epmd port. */
export function epmdPortEnv(port: number): Record<string, string> {
  return { ERL_EPMD_PORT: String(port) };
}

/**
 * Kill the OS process `pid` at once, with no chance to shut down (SIGKILL; on Windows,
 * `process.kill` is TerminateProcess). This is "a node crashed", not "a node was stopped":
 * the BEAM never runs `init:stop`, so its peers learn of it only from the dropped
 * distribution connection. Waits (bounded) until the process is gone.
 */
export async function hardKill(pid: number, timeoutMs = 10_000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`hardKill: not a process id: ${pid}`);
  try {
    process.kill(pid, 'SIGKILL');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  }
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`hardKill: pid ${pid} still alive ${timeoutMs}ms after SIGKILL`);
    await sleep(50);
  }
}
