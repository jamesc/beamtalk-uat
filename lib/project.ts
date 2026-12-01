// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Helpers for tests that work on a Beamtalk package on disk: scaffold one the way a
 * user does (`beamtalk new`), write sources, and compare file-system effects.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { epmdNames, findProcessesMentioning, sleep, type EpmdClient } from './proc.ts';
import type { Uat } from './index.ts';

/** `beamtalk new <name> [--app]` in the test's work dir; fails the test on a non-zero exit. */
export async function scaffold(uat: Uat, name: string, opts: { app?: boolean } = {}): Promise<string> {
  const r = await uat.bt(['new', name, ...(opts.app ? ['--app'] : [])]);
  if (r.code !== 0) throw new Error(`beamtalk new ${name} failed (${r.code}):\n${r.stdout}\n${r.stderr}`);
  return join(uat.env.work, name);
}

/** Write `content` to `dir/rel` (creating parents). Always LF, as the formatter expects. */
export async function writeSource(dir: string, rel: string, content: string): Promise<string> {
  const path = join(dir, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content.replace(/\r\n/g, '\n'));
  return path;
}

/** Every file under `dir` (relative, `/`-separated, sorted). Skips `skip` top-level dir names. */
export async function listFiles(dir: string, skip: string[] = []): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p).split(sep).join('/');
      if (skip.includes(rel.split('/')[0]!)) continue;
      if (e.isDirectory()) await walk(p);
      else out.push(rel);
    }
  }
  await walk(dir);
  return out.sort();
}

/** path -> sha256 of every file under `dir`, to prove a command left files alone. */
export async function snapshot(dir: string, skip: string[] = []): Promise<Record<string, string>> {
  const snap: Record<string, string> = {};
  for (const f of await listFiles(dir, skip)) {
    snap[f] = createHash('sha256').update(await readFile(join(dir, f))).digest('hex');
  }
  return snap;
}

/** Strip ANSI colour escapes, in case a toolchain ignores NO_COLOR. */
export function plain(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

/** The epmd name of a workspace node: `beamtalk_workspace_<workspace id>`. */
export const workspaceNodeName = (id: string): string => `beamtalk_workspace_${id}`;

/**
 * Of the epmd `names`, the workspace registrations; with `own` (workspace ids a test created),
 * only those (an empty list counts as none given). Scoped so that another test's workspace never
 * fails this test's "nothing left behind" check, wherever it registered (kept after BT-5396
 * shipped: on the test's private epmd it only adds strictness).
 */
export function scopeWorkspaceNames(names: string[], own?: string[]): string[] {
  // An empty `own` is "none recorded", not "restrict to nothing": it stays unscoped, so it can never hide a leak.
  const mine = own && own.length > 0 ? own.map(workspaceNodeName) : undefined;
  return names.filter((n) => n.includes('beamtalk_workspace') && (!mine || mine.includes(n)));
}

/** Workspace ids in the JSON of `beamtalk workspace list --format json`; none when it is not that. */
export function parseWorkspaceIds(json: string): string[] {
  try {
    const rows = JSON.parse(json) as unknown;
    return Array.isArray(rows) ? rows.flatMap((r) => (typeof (r as { workspace_id?: unknown })?.workspace_id === 'string' ? [(r as { workspace_id: string }).workspace_id] : [])) : [];
  } catch {
    return [];
  }
}

/**
 * The ids of the workspaces of the project at `cwd` (what this test created and is about to
 * stop), for scoping the "nothing left behind" check to them. Call it while they
 * still exist. Empty when the listing fails: the check then stays unscoped.
 */
export async function ownWorkspaceIds(uat: Uat, cwd: string): Promise<string[]> {
  const r = await uat.bt(['workspace', 'list', '--format', 'json', '--project', cwd], { cwd });
  return r.code === 0 ? parseWorkspaceIds(r.stdout) : [];
}

/**
 * Workspace epmd registrations visible in `env` (only those of `own` workspace ids, when given).
 * When no epmd can be found, or `epmd -names` fails, it cannot say "nothing registered", so it
 * returns one `cannot check epmd` entry that fails any "left nothing behind" assertion (as the
 * teardown sweep treats a missing epmd), instead of a false clean.
 */
export async function workspaceEpmdLeaks(env: NodeJS.ProcessEnv, own?: string[], names: EpmdClient['names'] = epmdNames): Promise<string[]> {
  const found = await names(env);
  if (found.missing) return [`cannot check epmd: ${found.raw}`];
  return scopeWorkspaceNames(found.names, own);
}

/**
 * Where the workspaces `own` (ids this test created; must not be empty) are registered: on the
 * epmd this test's children use (its private one, `uat.privateEpmdForAll()`) and on the shared
 * default epmd. Since BT-5396 a workspace node honours `ERL_EPMD_PORT`, so `shared` must be empty.
 */
export async function workspaceRegistrations(uat: Uat, own: string[]): Promise<{ private: string[]; shared: string[] }> {
  if (own.length === 0) throw new Error('workspaceRegistrations: no workspace ids given (the shared epmd check would be unscoped)');
  // Without a private default both queries would ask the shared epmd and report every name twice.
  if (uat.env.childDefault('ERL_EPMD_PORT') === undefined) throw new Error('workspaceRegistrations: call uat.privateEpmdForAll() first');
  return {
    private: await workspaceEpmdLeaks(uat.env.childEnv(), own, (env) => uat.epmd.names(env)),
    shared: await workspaceEpmdLeaks(uat.env.childEnv({ ERL_EPMD_PORT: undefined }), own, (env) => uat.epmd.names(env)),
  };
}

/**
 * After `beamtalk workspace stop`: wait (up to `seconds`) for every process of this test's
 * sandbox and every workspace epmd registration to be gone. Returns what is still there
 * (empty when clean), so a leak is a named red step, not a flaky teardown.
 */
export async function remainingWorkspaceProcs(uat: Uat, seconds = 15, own?: string[]): Promise<{ procs: string[]; names: string[] }> {
  let procs: string[] = [];
  let names: string[] = [];
  for (let i = 0; i < seconds * 2; i++) {
    procs = (await findProcessesMentioning([uat.env.root])).map((p) => p.cmd.slice(0, 160));
    // This test's own epmd (its private one under `privateEpmdForAll`) and the shared one: a
    // workspace left on either is left behind.
    names = [...new Set([
      ...(await workspaceEpmdLeaks(uat.env.childEnv(), own, (env) => uat.epmd.names(env))),
      ...(await workspaceEpmdLeaks(uat.env.childEnv({ ERL_EPMD_PORT: undefined }), own, (env) => uat.epmd.names(env))),
    ])];
    if (procs.length === 0 && names.length === 0) break;
    await sleep(500);
  }
  return { procs, names };
}
