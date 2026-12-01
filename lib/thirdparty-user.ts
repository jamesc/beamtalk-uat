// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Third-party code as a dedicated unprivileged user, on Linux (BT-5380, owner decision on
 * 2026-12-01).
 *
 * J9, J3, the isolated adversarial tests and perf build and run registry code. As the runner
 * user, which has passwordless sudo, that code could rewrite the actions under `_work/_actions`
 * that run after it (the upload, the post steps) and so reach the run's Actions runtime token:
 * upload any artifact of the run, write cache entries. So on Linux j9.yml and perf.yml run the
 * toolchain install and the tests as `uat-thirdparty`, created in the job:
 *   - no sudo and no group but its own; created fresh per job (the VM is ephemeral);
 *   - it works in its OWN COPY of the workspace (checkout, node_modules, the resolved
 *     artifact), so it can write nothing the runner reads later; the runner's workspace and
 *     `_actions` are closed to it;
 *   - it reads only what it needs outside its HOME: the OTP and node installs on PATH. Every
 *     other entry of each directory it must traverse under the runner's HOME is closed to it
 *     (`lockdownPlan`). Only entries present at setup are closed: a file a later step creates
 *     in a traversed directory (with o+x, not o+r) is reachable by name, so the steps between
 *     setup and collect write nothing secret there, and collect kills the user first;
 *   - it gets an allowlisted environment (`childEnv`): never ACTIONS_*, GITHUB_TOKEN or any
 *     secret (the jobs hold none);
 *   - afterwards every process it left is killed, the account is locked, and only the leg's
 *     report files (regular files, one link, `RESULT_FILES`) are copied back for the upload.
 * The verdict is still computed elsewhere, from that data (report.yml, perf.yml's report job).
 *
 * macOS and Windows legs still run as the runner user: the dedicated user is Linux-only for
 * now (CLAUDE.md "Third-party code"). Their artifacts are untrusted data all the same.
 */
import { dirname, posix } from 'node:path';

export const THIRDPARTY_USER = 'uat-thirdparty';
export const THIRDPARTY_HOME = `/home/${THIRDPARTY_USER}`;
/** The user's copy of the workspace. */
export const THIRDPARTY_WS = `${THIRDPARTY_HOME}/ws`;

/** Variables passed to the third-party run, besides HOME, USER, LOGNAME and BEAMTALK_UAT_*. */
export const PASSED_ENV = ['PATH', 'CI', 'LANG', 'LC_ALL', 'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_ENVIRONMENT'] as const;
export const PASSED_ENV_PREFIX = 'BEAMTALK_UAT_';

/**
 * The third-party run's whole environment (`env -i`): the allowlist, with any BEAMTALK_UAT_* path
 * into the runner's workspace moved into the user's copy. Nothing else: no ACTIONS_*, no GITHUB_*.
 */
export function childEnv(env: NodeJS.ProcessEnv, workspace: string, copy = THIRDPARTY_WS): Record<string, string> {
  const out: Record<string, string> = { HOME: THIRDPARTY_HOME, USER: THIRDPARTY_USER, LOGNAME: THIRDPARTY_USER };
  for (const k of PASSED_ENV) if (env[k] !== undefined) out[k] = env[k]!;
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith(PASSED_ENV_PREFIX) || v === undefined || !/^[A-Z0-9_]+$/.test(k)) continue;
    out[k] = v === workspace ? copy : v.startsWith(`${workspace}/`) ? copy + v.slice(workspace.length) : v;
  }
  return out;
}

/** The leg's report files: the only files copied back from the user's copy for the upload. */
export const RESULT_FILES = /^(report\.json|junit-[A-Za-z0-9._-]+\.xml|j9\/[A-Za-z0-9._-]+\.json|bench\/[A-Za-z0-9._-]+\.json)$/;

/** Whether a path under the user's test-results is copied back (relative, `/`-separated). */
export function isResultFile(rel: string): boolean {
  return RESULT_FILES.test(rel) && !rel.split('/').includes('..');
}

export type LockdownOp =
  /** chmod o+x: others may pass through, not list. */
  | { op: 'traverse'; path: string }
  /** chmod o-rwx: closed to others. */
  | { op: 'close'; path: string }
  /** chmod -R o+rX, o-w: readable (and runnable) by others, never writable. */
  | { op: 'read'; path: string };

export interface FsView {
  /** The names in a directory. */
  entries(dir: string): string[];
  /** Whether others may already pass through the directory. */
  othersCanTraverse(dir: string): boolean;
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`);

/**
 * What to chmod so `needed` (absolute install roots: OTP, node) are readable by the user, and
 * nothing else under `home` (the runner's HOME) is. Every entry of `home`, and of each directory
 * under it on the way to a needed root, that is not on such a way is closed. Directories outside
 * `home` (/opt/hostedtoolcache, say) are only made passable if they are not already.
 */
export function lockdownPlan(needed: string[], home: string, fs: FsView): LockdownOp[] {
  const roots = [...new Set(needed.map((p) => posix.normalize(p)))];
  for (const r of roots) if (!posix.isAbsolute(r) || r === '/') throw new Error(`not an install root: ${r}`);
  const onWay = (p: string) => roots.some((r) => within(r, p));
  const ops: LockdownOp[] = [];
  const opened = new Set<string>();
  const open = (dir: string) => {
    if (opened.has(dir)) return;
    opened.add(dir);
    for (const name of fs.entries(dir).sort()) {
      const p = posix.join(dir, name);
      if (!onWay(p)) ops.push({ op: 'close', path: p });
    }
  };
  open(home);
  for (const r of roots) {
    const ancestors: string[] = [];
    for (let d = dirname(r); ; d = dirname(d)) {
      ancestors.unshift(d);
      if (d === '/') break;
    }
    for (const a of ancestors) {
      if (within(a, home)) {
        ops.push({ op: 'traverse', path: a });
        open(a);
      } else if (!fs.othersCanTraverse(a)) {
        ops.push({ op: 'traverse', path: a });
      }
    }
    ops.push({ op: 'read', path: r });
  }
  // One op per path, the first decision kept (a traverse is never later closed).
  const seen = new Set<string>();
  return ops.filter((o) => {
    const key = `${o.op}:${o.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** An install root from a binary on PATH: `<root>/bin/<name>` -> `<root>`. */
export function installRoot(realBinary: string): string {
  const bin = dirname(realBinary);
  if (posix.basename(bin) !== 'bin') throw new Error(`${realBinary} is not in a bin/ directory`);
  return dirname(bin);
}
