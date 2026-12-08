// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The test API: `import { test, expect } from '../../lib'`.
 *
 * `uat` is the per-test handle. It owns an isolated {@link UatEnv}, records a
 * transcript per step, kills the process tree on teardown, attaches a failure
 * bundle on red and turns anything left running (process or epmd registration)
 * into a red step.
 */
import { test as base, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ToolchainInfo } from '../schemas/index.ts';
import { buildFailureBundle } from './artifacts.ts';
import { reclassAfterSuperseded } from './classify.ts';
import { UatEnv, allocateEpmdPort, releaseEpmdPort } from './env.ts';
import { workspaceRecords } from './signals.ts';
import {
  Proc,
  Transcript,
  type Tracked,
  findProcessesMentioning,
  realEpmd,
  type EpmdClient,
  isAlive,
  killTree,
  run,
  withHangGuard,
  type RunOptions,
  type RunResult,
} from './proc.ts';
import { loadToolchain } from './toolchain.ts';

export { expect };
export { UatEnv } from './env.ts';
export * from './proc.ts';

export const DEFAULT_STEP_TIMEOUT_MS = 60_000;
/** The checked teardown's own hang guard: a stuck sweep is named, not a bare test timeout. */
export const TEARDOWN_TIMEOUT_MS = 120_000;


export class Uat {
  readonly procs: Tracked[] = [];
  /** Private epmd ports handed out by {@link privateEpmd}; teardown checks and kills each. */
  readonly epmdPorts: number[] = [];
  constructor(
    readonly env: UatEnv,
    readonly toolchain: ToolchainInfo,
    readonly transcript: Transcript,
    readonly epmd: EpmdClient = realEpmd,
  ) {}

  /**
   * A private epmd port for this test (see `lib/node.ts`): pass `{ ERL_EPMD_PORT }` from
   * `epmdPortEnv(port)` to every erl/launcher the test runs. The first node started
   * on it starts that epmd. Call it just before the first node starts, not earlier
   * (see `allocateEpmdPort`). Teardown reports any registration still on it as a leak,
   * then kills it, so one test's epmd never outlives it or serves another test.
   */
  async privateEpmd(): Promise<number> {
    const port = await allocateEpmdPort();
    this.epmdPorts.push(port);
    return port;
  }

  /**
   * A private epmd port for EVERY child this test runs from now on: `bt`, `run`, `spawn`, and
   * each helper that builds its env from `uat.env.childEnv()` (REPL, MCP, LSP clients). For a
   * test whose nodes the toolchain starts itself (`run .`, `repl`, `workspace create
   * --background`, `beamtalk-mcp --start`): since BT-5396 they honour `ERL_EPMD_PORT`, so they
   * register here, not on the shared 4369, and the CLI finds them here too. Call it just before
   * the first such node starts (see {@link privateEpmd}). Teardown checks and kills it like any
   * {@link privateEpmd} port. A second call returns the same port: moving the test's children
   * to another epmd would lose the nodes already on this one.
   */
  async privateEpmdForAll(): Promise<number> {
    const set = this.env.childDefault('ERL_EPMD_PORT');
    if (set !== undefined) return Number(set);
    const port = await this.privateEpmd();
    this.env.setChildDefault('ERL_EPMD_PORT', String(port));
    return port;
  }

  /** Run `beamtalk <args>` in `cwd` (default: the test's work dir). */
  bt(args: string[], opts: Omit<RunOptions, 'env'> & { env?: Record<string, string | undefined> } = {}): Promise<RunResult> {
    return run(this.toolchain.bin, args, {
      cwd: opts.cwd ?? this.env.work,
      env: this.env.childEnv(opts.env),
      timeoutMs: opts.timeoutMs,
      input: opts.input,
      transcript: this.transcript,
    });
  }

  /** Run any command in the isolated environment. */
  run(cmd: string, args: string[], opts: Omit<RunOptions, 'env'> & { env?: Record<string, string | undefined> } = {}): Promise<RunResult> {
    return run(cmd, args, {
      cwd: opts.cwd ?? this.env.work,
      env: this.env.childEnv(opts.env),
      timeoutMs: opts.timeoutMs,
      input: opts.input,
      windowsVerbatimArguments: opts.windowsVerbatimArguments,
      transcript: this.transcript,
    });
  }

  /** Spawn a long-lived process; it is tracked so teardown can check it was stopped. */
  async spawn(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; label?: string; windowsVerbatimArguments?: boolean } = {}): Promise<Proc> {
    const p = await Proc.spawn(cmd, args, {
      cwd: opts.cwd ?? this.env.work,
      env: this.env.childEnv(opts.env),
      transcript: this.transcript,
      label: opts.label,
      windowsVerbatimArguments: opts.windowsVerbatimArguments,
    });
    this.procs.push(p);
    return p;
  }

  /** A named, transcribed, hang-guarded step. */
  async step<T>(name: string, fn: () => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
    const ms = opts.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    return base.step(name, async () => {
      await this.transcript.beginStep(name);
      return withHangGuard(name, ms, fn);
    });
  }

  /** Everything this test left running. Kills it all and returns what it found. */
  async sweep(): Promise<string[]> {
    const leaks: string[] = [];
    for (const p of this.procs) {
      if (!p.stopped && !p.exited) leaks.push(`process ${p.pid} (${p.label}) still running; test never stopped it`);
      if (p.pid && !p.exited) await killTree(p.pid);
    }
    // Private epmds: a registration still there is a node this test left running.
    // Then kill the daemon itself; it is this test's (started from its own ERTS, on
    // its own port), so killing it is cleanup, not a leak. Done before the process
    // scan below, which would otherwise report the daemon as left behind.
    for (const port of this.epmdPorts) {
      const env = this.env.childEnv({ ERL_EPMD_PORT: String(port) });
      const found = await this.epmd.names(env);
      // This test started nodes on that port: not being able to look is not "clean".
      if (found.missing) leaks.push(`cannot check private epmd port ${port}: ${found.raw}`);
      for (const n of found.names) {
        leaks.push(`epmd registration left behind on private epmd port ${port}: ${n}`);
        await this.epmd.stop(n, env);
      }
      await this.epmd.kill(env);
    }
    // A test on `privateEpmdForAll`: a workspace node recorded under its HOME that is
    // registered on the shared epmd ignored `ERL_EPMD_PORT` (BT-5396 is back). Checked before
    // the process scan below kills it, which would take its registration with it. (A test that
    // never moved, J7 until BT-5627, keeps its workspaces on the shared epmd by design.)
    const sharedEnv = this.env.childEnv({ ERL_EPMD_PORT: undefined });
    // One look at the shared epmd serves this check and the prefix check after the scan.
    const shared = await this.epmd.names(sharedEnv);
    if (shared.missing) leaks.push(`cannot check epmd: ${shared.raw}`);
    if (this.env.childDefault('ERL_EPMD_PORT') !== undefined) {
      const ownWorkspaces = new Set(workspaceRecords(this.env.home).map((w) => w.nodeName.split('@')[0]!));
      for (const n of shared.names) {
        if (!ownWorkspaces.has(n)) continue;
        leaks.push(`workspace node registered on the shared epmd, not this test's private one (BT-5396): ${n}`);
        await this.epmd.stop(n, sharedEnv);
      }
    }
    // Anything else in this test's sandbox (a daemonised BEAM, a detached node...).
    const needles = [this.env.root, `${this.env.id}_`];
    for (const p of await findProcessesMentioning(needles)) {
      if (this.procs.some((t) => t.pid === p.pid)) continue;
      leaks.push(`process ${p.pid} left behind: ${p.cmd.slice(0, 200)}`);
      await killTree(p.pid);
    }
    for (const p of this.procs) if (p.pid && isAlive(p.pid) && !p.exited) leaks.push(`process ${p.pid} survived kill`);
    // epmd registrations carrying this test's unique node-name prefix, on the shared epmd
    // (never a private default this test set). A node that registered between the look above
    // and the process scan carries the prefix and is killed by that scan anyway.
    for (const n of shared.names) {
      if (n.startsWith(`${this.env.id}_`)) {
        leaks.push(`epmd registration left behind: ${n}`);
        await this.epmd.stop(n, sharedEnv);
      }
    }
    // Everything this test started is gone: its private ports can go to another test now.
    for (const port of this.epmdPorts) releaseEpmdPort(port);
    return leaks;
  }
}

export const test = base.extend<{ uat: Uat }, { toolchain: ToolchainInfo }>({
  toolchain: [
    async ({}, use) => {
      await use(await loadToolchain());
    },
    { scope: 'worker' },
  ],

  uat: async ({ toolchain }, use, testInfo) => {
    const env = await UatEnv.create({ bin: toolchain.bin });
    const transcript = new Transcript(join(env.root, 'transcripts'));
    const uat = new Uat(env, toolchain, transcript);
    await transcript.beginStep('setup');

    await use(uat);

    const failed = testInfo.status !== testInfo.expectedStatus;
    if (failed) {
      const dir = testInfo.outputPath('failure-bundle');
      const files = await buildFailureBundle({
        dir,
        env,
        transcript,
        toolchain,
        pids: uat.procs.map((p) => p.pid).filter((p): p is number => p !== undefined),
        title: testInfo.titlePath.join(' › '),
        epmdPorts: uat.epmdPorts,
        repro: reproLine(toolchain, testInfo.file, testInfo.title, testInfo.project.name),
      });
      await mkdir(dir, { recursive: true });
      for (const f of files) {
        await testInfo.attach(`bundle/${f.slice(dir.length + 1).replace(/\\/g, '/')}`, { path: f });
      }
    }

    // Checked teardown: leftovers are a red step, not silently cleaned up. The sandbox
    // is removed either way (the bundle above has already copied what it needs).
    try {
      await base.step('teardown: process and epmd leak check', async () => {
        try {
          const leaks = await withHangGuard('teardown: process and epmd leak check', TEARDOWN_TIMEOUT_MS, () => uat.sweep());
          expect(leaks, `left behind:\n${leaks.join('\n')}`).toEqual([]);
        } catch (e) {
          // A leak is its own finding: it must not vanish under a `superseded` class (BT-5499).
          reclassAfterSuperseded(testInfo);
          throw e;
        }
      });
    } finally {
      await env.dispose();
    }
  },
});

/** One line that re-runs just this test against the same toolchain. */
export function reproLine(tc: ToolchainInfo, file: string, title: string, project: string): string {
  const rel = file.replace(/\\/g, '/').replace(/^.*\/(tests\/)/, '$1');
  const sel = tc.selector; // a release tag (edge, nightly, vX.Y.Z) or local:<bin>
  return (
    `BEAMTALK_UAT_VERSION=${JSON.stringify(sel)} npm run install-toolchain && ` +
    `npx playwright test ${rel} --project=${project} -g ${JSON.stringify(title)}`
  );
}
export { annotateDownstream, annotateFailureClass, classify, FAILURE_CLASSES, provisioning, reclassAfterSuperseded, type FailureClass } from './classify.ts';

export * from './project.ts';
export { StdioRpc, type RpcResponse } from './rpc.ts';
export { runInPty, type PtyStep } from './pty.ts';
