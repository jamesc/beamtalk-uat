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
import { parseRpcResult } from './printstring.ts';
import type { Proc, RunResult } from './proc.ts';

/** Fixture projects (real Beamtalk packages) live under `fixtures/`. */
export const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** The subset of the `uat` handle a release needs (kept narrow so it is easy to fake). */
export interface ReleaseHost {
  bt(args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }): Promise<RunResult>;
  run(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number; windowsVerbatimArguments?: boolean }): Promise<RunResult>;
  spawn(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined>; label?: string; windowsVerbatimArguments?: boolean }): Promise<Proc>;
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

/** A program, its args, and whether Windows must pass them verbatim (a pre-escaped cmd.exe line). */
export interface LauncherCommand {
  cmd: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/** cmd.exe's metacharacters (`%` and `!` expand variables, `^ & | < > ( )` are syntax, `"` toggles quoting). */
const CMD_META = /[()%!^"<>&|]/g;

/**
 * Quote one argument for a `.cmd` launcher the way cross-spawn does: quote it for the
 * program's own parser (MSVCRT rules), then `^`-escape every cmd.exe metacharacter,
 * the quotes included, so cmd.exe passes it on unchanged and expands nothing.
 */
export function escapeCmdArgument(arg: string): string {
  let a = `${arg}`;
  a = a.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"'); // backslashes before a quote
  a = a.replace(/(?=(\\+?)?)\1$/, '$1$1'); // trailing backslashes, before the closing quote
  a = `"${a}"`;
  return a.replace(CMD_META, '^$&');
}

/**
 * The command that runs `verb args` on a launcher. On Windows this is one pre-escaped
 * `cmd.exe /d /s /c "<line>"` (no MSVCRT re-quoting), so `%VAR%`, `&`, `|`, `^`, `<`
 * and `>` in an `rpc`/`eval` expression reach the launcher unchanged.
 */
export function launcherCommand(inv: LauncherInvocation, args: string[]): LauncherCommand {
  if (inv.cmd !== 'cmd.exe') return { cmd: inv.cmd, args: [...inv.prefix, ...args] };
  // The program path is quoted for real (a `^"` does not group, so a path with a space would
  // split). Inside real quotes `& | < > ^` are literal; `%` would still expand, and a path has none.
  if (/[%"]/.test(inv.path)) throw new Error(`cannot run a launcher whose path contains % or ": ${inv.path}`);
  const line = [`"${inv.path}"`, ...args.map(escapeCmdArgument)].join(' ');
  return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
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
  // Only the `[package]` table: from its header to the next table header (or the end).
  const table = /^\[package\][ \t]*(?:#.*)?\r?\n(?:(?!\[[^\]\n]+\][ \t]*(?:#.*)?\r?$).*(?:\r?\n|$))*/m.exec(text);
  const version = /^(version\s*=\s*)"[^"]*"/m;
  if (!table || !version.test(table[0])) throw new Error(`no [package] version line in ${path}`);
  const rewritten = table[0].replace(version, `$1"${vsn}"`);
  await writeFile(path, text.slice(0, table.index) + rewritten + text.slice(table.index + table[0].length));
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
    const c = launcherCommand(this.launcher, [verb, ...args]);
    return this.host.run(c.cmd, c.args, {
      windowsVerbatimArguments: c.windowsVerbatimArguments,
      cwd: this.built.dir,
      env: this.env,
      timeoutMs: opts.timeoutMs ?? 60_000,
    });
  }

  /** "start": the node in the foreground verb, in the background. Stop it with {@link stop}. */
  foreground(label = `${this.built.name} foreground`): Promise<Proc> {
    const c = launcherCommand(this.launcher, ['foreground']);
    return this.host.spawn(c.cmd, c.args, {
      windowsVerbatimArguments: c.windowsVerbatimArguments,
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

  /**
   * `rpc` and read the printed result as data: a Beamtalk print string (BT-5377), or an
   * Erlang term for a plain Erlang result such as `releaseInfo`'s map (lib/printstring.ts).
   */
  async rpcTerm(expr: string): Promise<{ result: RunResult; value: unknown }> {
    const result = await this.rpc(expr);
    if (result.code !== 0) return { result, value: undefined };
    return { result, value: parseRpcResult(result.stdout) };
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
  const result = await host.bt(['release', ...args], { cwd: projectDir, timeoutMs: opts.timeoutMs ?? 150_000 });
  if (result.code !== 0) return { result, built: undefined };
  return { result, built: parseBuiltRelease(result.stdout + '\n' + result.stderr) };
}
