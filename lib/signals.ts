// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Interrupting the toolchain on purpose (BT-5319, ADR 0154 § 7: signals and atomic writes,
 * locks): send a signal to a process at a chosen moment, and see what it left behind.
 *
 * On POSIX a signal goes to the ONE process named (as `kill <pid>` from another shell does),
 * not its group: what the toolchain does with its own children is under test. Windows has no
 * signals, so every interrupt there is `taskkill /F` of that process: a process kill, which is
 * what both "SIGTERM" and "SIGKILL" mean for a Windows user (ADR § 7: "process kill on Windows").
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { descendantsOf, isAlive, listProcesses, sleep, type Proc, type ProcInfo } from './proc.ts';

const execP = promisify(execFile);

export type Interrupt = 'SIGTERM' | 'SIGKILL' | 'SIGINT';

/** Send `sig` to `pid` alone (a process kill on Windows). False if the process was already gone. */
export async function interrupt(pid: number, sig: Interrupt, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!isAlive(pid)) return false;
  if (platform === 'win32') {
    const r = await execP('taskkill', ['/PID', String(pid), '/F']).then(
      () => true,
      () => false,
    );
    return r;
  }
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** What {@link interruptWhen} did: interrupted the process, or the process finished first. */
export type InterruptOutcome = { interrupted: true; afterMs: number; descendants: ProcInfo[] } | { interrupted: false; exitCode: number | null };

/**
 * Poll `when` (every `pollMs`, default 1 ms) while `proc` runs; the moment it holds, record the
 * process's descendants and send `sig` to the process itself. Returns `interrupted: false` when
 * the process exited first (the moment never came), so a caller can tell "no window" from a
 * result. `when` gets the elapsed time, so a delay is `({ ms }) => ms > 300`.
 */
export async function interruptWhen(
  proc: Proc,
  sig: Interrupt,
  when: (s: { ms: number; output: string }) => boolean,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<InterruptOutcome> {
  const started = Date.now();
  const deadline = started + (opts.timeoutMs ?? 120_000);
  // The process table is read in the background (it takes ~1-3 s on Windows), so the signal
  // goes out the moment `when` holds; the descendants are the latest snapshot, at most one
  // read old (a child spawned in the last read's window can be missed, never a long-lived one).
  let descendants: ProcInfo[] = [];
  let watching = true;
  let first!: () => void;
  const firstSnapshot = new Promise<void>((r) => (first = r));
  const snapshots = (async () => {
    while (watching && !proc.exited) {
      try {
        const seen = descendantsOf(proc.pid!, await listProcesses());
        if (watching) descendants = seen;
      } catch {
        // the process table could not be read this time: keep the last snapshot
      }
      first();
      await sleep(50);
    }
    first();
  })();
  try {
    // The condition is polled only once the first snapshot is in: a process killed before it
    // would leave nothing to check its children against (on Windows the read takes seconds).
    await firstSnapshot;
    for (;;) {
      if (proc.exited) return { interrupted: false, exitCode: proc.exitCode };
      if (when({ ms: Date.now() - started, output: proc.stdout + proc.stderr })) {
        const sent = await interrupt(proc.pid!, sig);
        if (!sent) return { interrupted: false, exitCode: proc.exitCode };
        return { interrupted: true, afterMs: Date.now() - started, descendants };
      }
      if (Date.now() > deadline) throw new Error(`interruptWhen: the moment to send ${sig} to ${proc.label} never came within ${opts.timeoutMs ?? 120_000}ms`);
      await sleep(opts.pollMs ?? 1);
    }
  } finally {
    watching = false;
    void snapshots;
  }
}

/** Wait (bounded) for a process to exit; its exit code and signal, or `undefined` if it did not. */
export async function exitWithin(proc: Proc, ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | undefined> {
  await Promise.race([proc.done, sleep(ms)]);
  if (!proc.exited) return undefined;
  return { code: proc.exitCode, signal: (proc.child.signalCode as NodeJS.Signals | null) ?? null };
}

/**
 * The processes among `procs` still alive after up to `ms` (orphans an interrupted process left).
 * A PID counts only while it still runs the command it was snapshotted with: one an unrelated
 * process took over after the original exited (PID reuse) is not a survivor.
 */
export async function survivors(procs: ProcInfo[], ms: number): Promise<ProcInfo[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    let alive = procs.filter((p) => isAlive(p.pid));
    if (alive.length > 0) {
      const now = await listProcesses();
      alive = alive.filter((p) => now.some((q) => q.pid === p.pid && q.cmd === p.cmd));
    }
    if (alive.length === 0 || Date.now() > deadline) return alive;
    await sleep(100);
  }
}

/** A workspace the toolchain recorded under `<home>/.beamtalk/workspaces/<id>/metadata.json`. */
export interface WorkspaceRecord {
  id: string;
  nodeName: string;
  projectPath: string;
}

/** The workspaces recorded under `home` (the test's own HOME), as the toolchain wrote them. */
export function workspaceRecords(home: string): WorkspaceRecord[] {
  const dir = join(home, '.beamtalk', 'workspaces');
  if (!existsSync(dir)) return [];
  const out: WorkspaceRecord[] = [];
  for (const id of readdirSync(dir)) {
    const meta = join(dir, id, 'metadata.json');
    if (!existsSync(meta)) continue;
    try {
      const m = JSON.parse(readFileSync(meta, 'utf8')) as { node_name?: string; project_path?: string; workspace_id?: string };
      if (m.node_name && m.project_path) out.push({ id: m.workspace_id ?? id, nodeName: m.node_name, projectPath: m.project_path });
    } catch {
      // a metadata file being rewritten: not a workspace we can name yet
    }
  }
  return out;
}

/** The OS process of the workspace node serving `project` (its `-sname` names the workspace). */
export async function workspaceNodeProcess(home: string, project: string): Promise<ProcInfo | undefined> {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const rec = workspaceRecords(home).find((w) => norm(w.projectPath) === norm(project));
  if (!rec) return undefined;
  const short = rec.nodeName.split('@')[0]!;
  return (await listProcesses()).find((p) => isNodeProcessFor(p.cmd, short));
}

/** The program `cmd` runs, by its file name: up to the closing quote when quoted (a Windows path can hold spaces), else the first word. */
function programName(cmd: string): string {
  const c = cmd.trim();
  const program = (c.startsWith('"') ? /^"([^"]*)"/.exec(c)?.[1] : /^(\S+)/.exec(c)?.[1]) ?? '';
  return program.split(/[\\/]/).pop() ?? '';
}

/** Whether `cmd` names node `short` with `-sname`/`-name` (exactly that name, not a longer one). */
function namesNode(cmd: string, short: string): boolean {
  return new RegExp(`(^|\\s)-s?name\\s+"?${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(@|"|\\s|$)`).test(cmd);
}

/**
 * Is `cmd` the Erlang emulator itself (`beam.smp`, `beam`) running node `short`?
 * Not an `erl` or shell wrapper naming the same node: on Linux and macOS `erl` is a script
 * that execs the emulator, which writes the files. See {@link isNodeProcessFor} for Windows.
 */
export function isEmulatorFor(cmd: string, short: string): boolean {
  if (!/^beam(\.smp)?(\.exe)?$/i.test(programName(cmd))) return false;
  return namesNode(cmd, short);
}

/**
 * Is `cmd` the OS process of node `short` on `platform`? On Linux and macOS, the emulator
 * ({@link isEmulatorFor}). On Windows there is no `beam.smp` process at all: OTP ships the
 * emulator as `erts-<vsn>\bin\beam.smp.dll`, loaded into `erl.exe` (or `werl.exe`), and
 * beamtalk starts a workspace there as `erl.exe -noshell -sname <node>` without `-detached`
 * (startup_command.rs), so that `erl.exe` is the node (gh #91).
 */
export function isNodeProcessFor(cmd: string, short: string, platform: NodeJS.Platform = process.platform): boolean {
  if (isEmulatorFor(cmd, short)) return true;
  return platform === 'win32' && /^w?erl(\.exe)?$/i.test(programName(cmd)) && namesNode(cmd, short);
}

/**
 * This test's workspaces still running: every workspace recorded under `home` whose node is
 * still a process. Scoped to the test's own HOME, so a parallel test's workspace is never
 * mistaken for a leak. It looks at the process table, not epmd: the epmd side is the teardown
 * sweep's (a test's private epmd, `uat.privateEpmdForAll()`, and its workspaces on the shared one).
 */
export async function runningWorkspaces(home: string): Promise<string[]> {
  const procs = await listProcesses();
  return workspaceRecords(home)
    .filter((w) => procs.some((p) => isNodeProcessFor(p.cmd, w.nodeName.split('@')[0]!)))
    .map((w) => `${w.nodeName} (${w.projectPath})`);
}
