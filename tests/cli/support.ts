// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Shared by the Layer-1 files whose commands start Erlang nodes (workspace/*, run, repl).
// Not a test file: Playwright only runs `*.test.ts`.

import { epmdPortEnv } from '../../lib/node.ts';
import { expect, runInPty, scaffold, type RunResult, type Uat } from '../../lib/index.ts';

// Hang guards, sized so a setup, a body and a cleanup all fit in the 5-minute per-test budget.
export const BUILD = { timeoutMs: 150_000 };
export const SLOW = { timeoutMs: 120_000 };
/** A step that starts or stops a node only (no build): the toolchain's own start timeout is 30s. */
export const NODE_STEP = { timeoutMs: 100_000 };
const NODE_CMD = { timeoutMs: 90_000 };

/** The env entry that gives this test its own epmd (`uat.privateEpmd()`, lib/node.ts). */
export async function nodeEnv(uat: Uat): Promise<Record<string, string>> {
  return epmdPortEnv(await uat.privateEpmd());
}

/**
 * A scaffolded library with `name` running as a background workspace
 * (`workspace create --background`), stopped again (best effort) when `fn` is done.
 * A failed `fn` stays the reported failure: the stop result is not asserted, and the
 * teardown sweep reports anything left behind.
 */
export async function withRunningWorkspace(
  uat: Uat,
  name: string,
  fn: (ctx: { dir: string; env: Record<string, string>; name: string; port: number }) => Promise<void>,
): Promise<void> {
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  let port = 0;
  try {
    await uat.step(`setup: workspace create ${name} --background`, async () => {
      const r = await uat.bt(['workspace', 'create', name, '--background'], { cwd: dir, env, ...NODE_CMD });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      port = Number(/Port:\s+(\d+)/.exec(r.stdout)?.[1]);
      expect(port, r.stdout).toBeGreaterThan(0);
    }, NODE_STEP);
    await fn({ dir, env, name, port });
  } finally {
    await uat.step(`cleanup: workspace stop ${name}`, async () => stopQuietly(uat, name, dir, env), NODE_STEP);
  }
}

/** `workspace stop --force <name>`; a workspace that is already stopped is fine. */
export async function stopQuietly(uat: Uat, name: string, dir: string, env: Record<string, string>): Promise<RunResult> {
  return uat.bt(['workspace', 'stop', '--force', name], { cwd: dir, env, ...NODE_CMD });
}

/**
 * Workspace names unique to this test. A workspace node is named `beamtalk_workspace_<name>`;
 * it registers on the test's private epmd (BT-5396 shipped), but its state lives under the
 * test's HOME and a leak must stay attributable, so concurrent tests still never share a name.
 */
export function names(uat: Uat): { hot: string; cold: string } {
  return { hot: `hot-${uat.env.id}`, cold: `cold-${uat.env.id}` };
}

/** `workspace create <name>` (no node is started), as a named setup step. */
export async function createStopped(uat: Uat, name: string, dir: string, env: Record<string, string>): Promise<void> {
  await uat.step(`setup: workspace create ${name}`, async () => {
    const r = await uat.bt(['workspace', 'create', name], { cwd: dir, env });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });
}

/**
 * Evaluate `lines` in the running workspace `name` through one `workspace attach` REPL session
 * in a pty (each line waits for the next prompt, so it has been evaluated when this returns).
 * The trigger the stream tests use: something the workspace does that the stream must show.
 */
export async function attachAndEval(
  uat: Uat,
  ctx: { dir: string; env: Record<string, string> },
  name: string,
  lines: string[],
): Promise<{ code: number | null; ok: boolean; output: string }> {
  const steps = [
    { waitFor: '> ', timeoutSeconds: 60 },
    ...lines.flatMap((l) => [{ send: `${l}\r`, timeoutSeconds: 3 }, { waitFor: '> ', timeoutSeconds: 30 }]),
    { send: '\x04', timeoutSeconds: 5 },
  ];
  const r = await runInPty(uat.env.tmp, uat.toolchain.bin, ['workspace', 'attach', name], steps, {
    cwd: ctx.dir,
    env: uat.env.childEnv(ctx.env),
    transcript: uat.transcript,
    exitTimeoutSeconds: 30,
  });
  return { code: r.code, ok: r.allWaitsMet, output: r.output };
}
