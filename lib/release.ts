// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Releases (ADR 0125; J4 in ADR 0154 § 6): build one with `beamtalk release`, and
 * drive its generated launcher the way an operator does.
 *
 * The launcher is `bin/<name>` (POSIX sh) and `bin/<name>.cmd` (Windows). Its verbs
 * are `foreground | stop | ping | remote_console | eval | rpc | version`; there is
 * no `start`/`daemon`, so "start" is `foreground` run in the background (as a
 * service manager would). `rpc`/`eval` take ONE argument, `"ClassName selector"`.
 * The node and its client verbs read `RELEASE_NODE` (instance name),
 * `RELEASE_COOKIE` and, for TLS distribution, `RELEASE_DISTRIBUTION=tls`,
 * `RELEASE_HOST`, `RELEASE_DIST_INTERFACE` and `RELEASE_SSL_DIST_OPTFILE`.
 */
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseErlTerm } from './erlterm.ts';
import type { Proc, RunResult } from './proc.ts';

/** Fixture projects (real Beamtalk packages) live under `fixtures/`. */
export const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** The subset of the `uat` handle a release needs (kept narrow so it is easy to fake). */
export interface ReleaseHost {
  bt(args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }): Promise<RunResult>;
  run(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }): Promise<RunResult>;
  spawn(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; label?: string }): Promise<Proc>;
}

/** How to invoke a release's launcher on `platform`: the program and its leading args. */
export interface LauncherInvocation {
  /** The launcher file itself (`bin/<name>` or `bin/<name>.cmd`). */
  path: string;
  cmd: string;
  prefix: string[];
}

export function launcherFor(releaseDir: string, name: string, platform: NodeJS.Platform = process.platform): LauncherInvocation {
  if (platform === 'win32') {
    const path = join(releaseDir, 'bin', `${name}.cmd`);
    // A .cmd is run by cmd.exe; `/d` skips AutoRun so the runner's profile can't interfere.
    return { path, cmd: 'cmd.exe', prefix: ['/d', '/c', path] };
  }
  const path = join(releaseDir, 'bin', name);
  return { path, cmd: path, prefix: [] };
}

/** What `beamtalk release` reports it built: `Built release <name>-<vsn> (...)` and the `→ <dir>` lines. */
export interface BuiltRelease {
  name: string;
  vsn: string;
  dir: string;
  tarball?: string;
}

export function parseBuiltRelease(output: string): BuiltRelease {
  const built = /^Built release (\S+?)-(\d[^\s(]*)\s/m.exec(output);
  if (!built) throw new Error(`\`beamtalk release\` did not report "Built release <name>-<vsn>":\n${output}`);
  const arrows = [...output.matchAll(/^\s*(?:→|->)\s+(.+?)\s*$/gm)].map((m) => m[1]!.replace(/\s+\(\d[\d.]* [KMG]?B\)$/, ''));
  const tarball = arrows.find((a) => /\.t(ar\.)?gz$/.test(a));
  const dir = arrows.find((a) => a !== tarball);
  if (!dir) throw new Error(`\`beamtalk release\` did not report the release directory (a "→ <dir>" line):\n${output}`);
  return { name: built[1]!, vsn: built[2]!, dir, tarball };
}

/** Copy `fixtures/<name>` into `dest` (a fresh project the test can edit). */
export async function stageFixture(name: string, dest: string): Promise<string> {
  await cp(join(FIXTURES, name), dest, { recursive: true });
  return dest;
}

/** Set `[package] version` in a project's beamtalk.toml. */
export async function setPackageVersion(projectDir: string, vsn: string): Promise<void> {
  const path = join(projectDir, 'beamtalk.toml');
  const text = await readFile(path, 'utf8');
  const next = text.replace(/^(version\s*=\s*)"[^"]*"/m, `$1"${vsn}"`);
  if (next === text && !text.includes(`version = "${vsn}"`)) throw new Error(`no [package] version line in ${path}`);
  await writeFile(path, next);
}

/**
 * A built release and the environment its launcher runs with. Every verb is run
 * through the `uat` handle, so it is transcribed and hang-guarded like any command.
 */
export class Release {
  readonly launcher: LauncherInvocation;
  constructor(
    readonly host: ReleaseHost,
    readonly built: BuiltRelease,
    /** RELEASE_* (and ERL_EPMD_PORT) the launcher is run with. */
    readonly env: Record<string, string | undefined>,
    readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.launcher = launcherFor(built.dir, built.name, platform);
  }

  /** The same release with a different environment (e.g. a loopback client next to a TLS node). */
  withEnv(env: Record<string, string | undefined>): Release {
    return new Release(this.host, this.built, env, this.platform);
  }

  verb(verb: string, args: string[] = [], opts: { timeoutMs?: number } = {}): Promise<RunResult> {
    return this.host.run(this.launcher.cmd, [...this.launcher.prefix, verb, ...args], {
      cwd: this.built.dir,
      env: this.env,
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
  }

  /** "start": the node in the foreground verb, in the background. Stop it with {@link stop}. */
  foreground(label = `${this.built.name} foreground`): Promise<Proc> {
    return this.host.spawn(this.launcher.cmd, [...this.launcher.prefix, 'foreground'], {
      cwd: this.built.dir,
      env: this.env,
      label,
    });
  }

  ping(): Promise<RunResult> {
    return this.verb('ping');
  }

  stop(): Promise<RunResult> {
    return this.verb('stop');
  }

  /** `rpc "ClassName selector"`: evaluate on the running node and print the result. */
  rpc(expr: string): Promise<RunResult> {
    return this.verb('rpc', [expr]);
  }

  /** `rpc` and read the printed Erlang term. */
  async rpcTerm(expr: string): Promise<{ result: RunResult; value: unknown }> {
    const result = await this.rpc(expr);
    if (result.code !== 0) return { result, value: undefined };
    return { result, value: parseErlTerm(result.stdout.trim()) };
  }

  version(): Promise<RunResult> {
    return this.verb('version');
  }
}

/** Run `beamtalk release [args]` in `projectDir` and read what it built. */
export async function buildRelease(
  host: ReleaseHost,
  projectDir: string,
  args: string[] = [],
  opts: { timeoutMs?: number } = {},
): Promise<{ result: RunResult; built: BuiltRelease | undefined }> {
  const result = await host.bt(['release', ...args], { cwd: projectDir, timeoutMs: opts.timeoutMs ?? 240_000 });
  if (result.code !== 0) return { result, built: undefined };
  return { result, built: parseBuiltRelease(result.stdout + '\n' + result.stderr) };
}
