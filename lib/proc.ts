// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Process control: spawn, readiness, transcripts, process-tree kill, leak scans.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execP = promisify(execFile);
const IS_WIN = process.platform === 'win32';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Per-step transcript files: every command, its output and exit status. */
export class Transcript {
  private n = 0;
  private current: string | null = null;
  constructor(readonly dir: string) {}

  /** Start a new step file; returns its path. */
  async beginStep(name: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'step';
    this.current = join(this.dir, `${String(++this.n).padStart(2, '0')}-${slug}.log`);
    await appendFile(this.current, `# step ${this.n}: ${name}\n# started ${new Date().toISOString()}\n`);
    return this.current;
  }

  async write(text: string): Promise<void> {
    if (!this.current) await this.beginStep('setup');
    await appendFile(this.current!, text);
  }
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** Hard limit; the whole process tree is killed when it is hit. Default 60s. */
  timeoutMs?: number;
  transcript?: Transcript;
  /** Windows only: pass `args` to the program as given, with no MSVCRT quoting (for a pre-escaped cmd.exe line). */
  windowsVerbatimArguments?: boolean;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

function render(cmd: string, args: string[]): string {
  return [cmd, ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

/**
 * Windows PowerShell serialises its streams as CLIXML (`#< CLIXML` then `<Objs>` records) when its
 * output is redirected. Return the plain text of such a stream: the `<S S="Error">` (and other
 * text) records with XML entities and `_xHHHH_` escapes (CR/LF included) decoded; progress and
 * other records are dropped. Text that is not CLIXML is returned unchanged.
 */
export function decodeClixml(text: string): string {
  if (!/^\s*#< CLIXML/.test(text)) return text;
  const unescape = (s: string) =>
    s
      .replace(/_x([0-9a-fA-F]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  const parts = [...text.matchAll(/<S S="(?:Error|Warning|Verbose|Debug)">([\s\S]*?)<\/S>/g)].map((m) => unescape(m[1]!));
  // No record matched (truncated by a kill, or a shape not recognised): keep the raw text.
  return parts.length ? parts.join('').replace(/\r\n/g, '\n') : text;
}

export const isPowerShell = (cmd: string) => /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(cmd);

/** Run a command to completion, recording it in the transcript. Never throws on a non-zero exit. */
export async function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const started = Date.now();
  await opts.transcript?.write(`\n$ ${render(cmd, args)}   (cwd=${opts.cwd ?? process.cwd()})\n`);
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: !IS_WIN,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: opts.windowsVerbatimArguments,
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  child.stdin!.on('error', () => {});
  child.stdin!.end(opts.input ?? '');

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) void killTree(child.pid);
  }, timeoutMs);

  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', (e) => {
      stderr += `spawn error: ${e.message}\n`;
      resolve({ code: 127, signal: null });
    });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  if (isPowerShell(cmd)) {
    stdout = decodeClixml(stdout);
    stderr = decodeClixml(stderr);
  }
  const res: RunResult = { code, signal, stdout, stderr, durationMs: Date.now() - started, timedOut };
  await opts.transcript?.write(
    `${stdout ? `[stdout]\n${stdout.endsWith('\n') ? stdout : stdout + '\n'}` : ''}` +
      `${stderr ? `[stderr]\n${stderr.endsWith('\n') ? stderr : stderr + '\n'}` : ''}` +
      `[exit] code=${code} signal=${signal} timedOut=${timedOut} ${res.durationMs}ms\n`,
  );
  return res;
}

/**
 * What the teardown sweep needs of a process a test started: {@link Proc} is one, and so is
 * a `StdioRpc` server (lib/rpc.ts), once the test puts it in `uat.procs`.
 */
export interface Tracked {
  readonly pid: number | undefined;
  readonly label: string;
  readonly exited: boolean;
  /** True once the test stopped it deliberately (so teardown doesn't call it a leak). */
  stopped: boolean;
  stop(): Promise<void>;
}

/** A long-lived child process with readiness helpers. Obtain via {@link Proc.spawn}. */
export class Proc {
  stdout = '';
  stderr = '';
  exitCode: number | null = null;
  exited = false;
  /** True once the test stopped it deliberately (so teardown doesn't call it a leak). */
  stopped = false;
  readonly done: Promise<void>;

  private constructor(
    readonly child: ChildProcess,
    readonly label: string,
    private readonly transcript?: Transcript,
  ) {
    child.stdout!.on('data', (d: Buffer) => {
      const s = d.toString();
      this.stdout += s;
      void transcript?.write(`[${label} stdout] ${s}`);
    });
    child.stderr!.on('data', (d: Buffer) => {
      const s = d.toString();
      this.stderr += s;
      void transcript?.write(`[${label} stderr] ${s}`);
    });
    this.done = new Promise<void>((resolve) => {
      child.once('close', (code) => {
        this.exited = true;
        this.exitCode = code;
        void transcript?.write(`[${label} exit] code=${code}\n`);
        resolve();
      });
      child.once('error', () => {
        this.exited = true;
        resolve();
      });
    });
  }

  static async spawn(
    cmd: string,
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; transcript?: Transcript; label?: string; windowsVerbatimArguments?: boolean } = {},
  ): Promise<Proc> {
    const label = opts.label ?? cmd;
    await opts.transcript?.write(`\n$ ${render(cmd, args)} &   (cwd=${opts.cwd ?? process.cwd()})\n`);
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: !IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: opts.windowsVerbatimArguments,
    });
    child.stdin!.on('error', () => {});
    return new Proc(child, label, opts.transcript);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  write(text: string): void {
    this.child.stdin!.write(text);
  }

  /** Resolve when `re` appears in stdout+stderr; reject on timeout or early exit. */
  async waitForOutput(re: RegExp, timeoutMs = 30_000): Promise<RegExpExecArray> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = re.exec(this.stdout + this.stderr);
      if (m) return m;
      if (this.exited) {
        throw new Error(`${this.label} exited (code ${this.exitCode}) before output matched ${re}\n${this.tail()}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`${this.label}: no output matching ${re} within ${timeoutMs}ms\n${this.tail()}`);
      }
      await sleep(50);
    }
  }

  /** Resolve when something accepts TCP connections on host:port. */
  async waitForPort(port: number, host = '127.0.0.1', timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await canConnect(port, host)) return;
      if (this.exited) throw new Error(`${this.label} exited (code ${this.exitCode}) before ${host}:${port} opened\n${this.tail()}`);
      if (Date.now() > deadline) throw new Error(`${this.label}: ${host}:${port} not open within ${timeoutMs}ms\n${this.tail()}`);
      await sleep(100);
    }
  }

  private tail(): string {
    const t = (this.stdout + this.stderr).split('\n').slice(-20).join('\n');
    return `--- last output of ${this.label} ---\n${t}`;
  }

  /** Stop the process and everything it started. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.exited) return;
    if (this.child.pid) await killTree(this.child.pid);
    await Promise.race([this.done, sleep(5_000)]);
  }
}

export function canConnect(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ port, host });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => (s.destroy(), resolve(false)));
  });
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  cmd: string;
}

/** Snapshot of every process on the machine. */
export async function listProcesses(): Promise<ProcInfo[]> {
  if (IS_WIN) {
    const { stdout } = await execP(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const raw = JSON.parse(stdout || '[]') as
      | { ProcessId: number; ParentProcessId: number; CommandLine: string | null }
      | { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    return (Array.isArray(raw) ? raw : [raw]).map((p) => ({
      pid: p.ProcessId,
      ppid: p.ParentProcessId,
      cmd: p.CommandLine ?? '',
    }));
  }
  const { stdout } = await execP('ps', ['-axo', 'pid=,ppid=,args='], { maxBuffer: 64 * 1024 * 1024 });
  return stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! }));
}

/** All descendants of `root` (not including it) in `procs`. */
export function descendantsOf(root: number, procs: ProcInfo[]): ProcInfo[] {
  const kids = new Map<number, ProcInfo[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out: ProcInfo[] = [];
  const walk = (pid: number) => {
    for (const k of kids.get(pid) ?? []) {
      out.push(k);
      walk(k.pid);
    }
  };
  walk(root);
  return out;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Kill `pid` and every descendant, children first. Safe to call on a dead pid. */
export async function killTree(pid: number): Promise<void> {
  if (IS_WIN) {
    await execP('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {});
    return;
  }
  // Collect descendants BEFORE signalling: once the parent dies they are re-parented
  // to init and can no longer be found by walking from `pid`.
  let kids: ProcInfo[] = [];
  try {
    kids = descendantsOf(pid, await listProcesses());
  } catch {
    // fall through: the process-group kill below still gets the common case
  }
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    for (const p of [...kids.reverse(), { pid, ppid: 0, cmd: '' }]) {
      try {
        process.kill(p.pid, sig);
      } catch {
        /* already gone */
      }
    }
    try {
      process.kill(-pid, sig); // the whole process group (we spawn detached)
    } catch {
      /* no such group */
    }
    const deadline = Date.now() + (sig === 'SIGTERM' ? 2_000 : 3_000);
    while (Date.now() < deadline && [pid, ...kids.map((k) => k.pid)].some(isAlive)) await sleep(50);
    if (![pid, ...kids.map((k) => k.pid)].some(isAlive)) return;
  }
}

/** Human-readable process tree rooted at `roots` (or every process when empty). */
export async function renderProcessTree(roots: number[]): Promise<string> {
  const procs = await listProcesses();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const lines: string[] = [];
  const walk = (p: ProcInfo, depth: number) => {
    lines.push(`${'  '.repeat(depth)}${p.pid} ${p.cmd.slice(0, 300)}`);
    for (const k of procs.filter((c) => c.ppid === p.pid)) walk(k, depth + 1);
  };
  for (const r of roots) {
    const p = byPid.get(r);
    if (p) walk(p, 0);
    else lines.push(`${r} (exited)`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Does `cmd` mention one of `needles`? Windows paths are case-insensitive, and the
 * same directory shows up as `C:\Users\...` in one place and `c:\Users\...` in
 * another (a release reports its directory with a lower-case drive), so on Windows
 * the match ignores case and treats `/` and `\` alike.
 */
export function mentions(cmd: string, needles: string[], platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return needles.some((n) => n && cmd.includes(n));
  const norm = (s: string) => s.replace(/\//g, '\\').toLowerCase();
  const c = norm(cmd);
  return needles.some((n) => n && c.includes(norm(n)));
}

/** Processes anywhere on the machine whose command line mentions one of `needles`. */
export async function findProcessesMentioning(needles: string[]): Promise<ProcInfo[]> {
  const self = process.pid;
  return (await listProcesses()).filter(
    (p) => p.pid !== self && mentions(p.cmd, needles) && !/\b(ps|powershell|Get-CimInstance)\b.*-axo|Win32_Process/.test(p.cmd),
  );
}

/** Parse `epmd -names` output into registered node names. */
export function parseEpmdNames(out: string): string[] {
  return [...out.matchAll(/^name\s+(\S+)\s+at port\s+\d+/gm)].map((m) => m[1]!);
}

/** The first `name` (with Windows executable extensions) in the `PATH`-style list `pathValue`. */
export function findOnPath(name: string, pathValue: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathValue.split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}

/** `epmd` under an OTP root: `<root>/erts-<vsn>/bin/epmd[.exe]` (the newest ERTS first). */
export function findEpmdUnder(root: string, platform: NodeJS.Platform = process.platform): string | undefined {
  let erts: string[];
  try {
    erts = readdirSync(root).filter((d) => /^erts-\d/.test(d));
  } catch {
    return undefined;
  }
  const vsn = (d: string) => d.slice(5).split('.').map(Number);
  erts.sort((a, b) => {
    const [x, y] = [vsn(a), vsn(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  });
  for (const d of erts) {
    const p = join(root, d, 'bin', platform === 'win32' ? 'epmd.exe' : 'epmd');
    if (existsSync(p)) return p;
  }
  return undefined;
}

const erlRootEpmd = new Map<string, Promise<string | undefined>>();

/** The value of `PATH` in `env`, whatever its case (Windows has `Path`). */
function pathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  return (key && env[key]) || '';
}

/**
 * A version manager's shim (asdf, mise: `<data dir>/shims/<cmd>`), not an OTP's own binary.
 * A shim picks its version from the `.tool-versions` nearest its working directory, so what
 * it runs depends on where it is run from (BT-5654).
 */
export function isVersionManagerShim(file: string): boolean {
  return basename(dirname(file)) === 'shims';
}

/**
 * Where the epmd helpers run their commands: `env`'s HOME, as a user's shell starts there,
 * else the system temp dir. Never the harness's own cwd: the uat checkout has a
 * `.tool-versions` of its own, which a version manager's shim would obey instead of the
 * version the user (or J1's documented install, `asdf set -u`) chose (BT-5654).
 */
export function neutralCwd(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE;
  try {
    if (home && statSync(home).isDirectory()) return home;
  } catch {
    // no such HOME: fall through
  }
  return tmpdir();
}

/**
 * The `epmd` that `env` would run: on its `PATH` (Linux and macOS installs put it in
 * `<otp>/bin`), else under the root of the `erl` on that `PATH`. A Windows OTP install
 * has `erl.exe` in `<otp>/bin` but `epmd.exe` only in `<otp>/erts-<vsn>/bin`, so
 * `epmd` is not on PATH there. When the `epmd` on PATH is a version manager's shim, the
 * real one under the OTP root that `erl` (asked from {@link neutralCwd}) reports is
 * preferred, and the shim is the fallback (BT-5654). `undefined` when there is no Erlang at all.
 */
export async function epmdExecutable(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const path = pathOf(env);
  const found = findOnPath('epmd', path);
  if (found && !isVersionManagerShim(found)) return found;
  const erl = findOnPath('erl', path);
  if (!erl) return found;
  const cwd = neutralCwd(env);
  // Cached per (erl, cwd): the same shim asked from the same directory resolves the same OTP.
  // That holds while callers do not vary a version manager's own override variable (such as
  // ASDF_ERLANG_VERSION) between calls with the same erl and cwd; the harness never sets one.
  // HOME is per test (UatEnv), so the temp-dir fallback is not reached in gated runs.
  const key = `${erl}\0${cwd}`;
  let p = erlRootEpmd.get(key);
  if (!p) {
    p = execP(erl, ['-noshell', '-eval', 'io:format("~ts",[code:root_dir()]),halt().'], { env, cwd, timeout: 60_000 })
      .then(({ stdout }) => findEpmdUnder(stdout.trim()))
      .catch(() => undefined);
    erlRootEpmd.set(key, p);
  }
  return (await p) ?? found;
}

/**
 * Registered epmd node names right now. `[]` when no epmd daemon answers on the port
 * (epmd itself says `Cannot connect to local epmd`: nothing can be registered).
 *
 * `[]` with `missing: true` means "could not check", and callers must not read it as
 * "nothing there": no `epmd` executable was found, or `epmd -names` failed (non-zero exit,
 * timeout) for any reason other than that no-daemon message. `raw` says why.
 */
export async function epmdNames(env: NodeJS.ProcessEnv): Promise<{ names: string[]; raw: string; missing?: boolean }> {
  const epmd = await epmdExecutable(env);
  if (!epmd) return { names: [], raw: 'no epmd executable found (not on PATH, nor under the root of `erl`)', missing: true };
  try {
    const { stdout } = await execP(epmd, ['-names'], { env, cwd: neutralCwd(env), timeout: 10_000 });
    return { names: parseEpmdNames(stdout), raw: stdout };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    const raw = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message}`;
    // epmd exits 1 with this message when no daemon runs: a definite "nothing registered".
    if (/Cannot connect to local epmd/.test(raw)) return { names: [], raw };
    return { names: [], raw, missing: true };
  }
}

/** Deregister a leaked node name so one leak doesn't cascade into later tests. */
export async function epmdStop(name: string, env: NodeJS.ProcessEnv): Promise<void> {
  const epmd = await epmdExecutable(env);
  if (epmd) await execP(epmd, ['-stop', name], { env, cwd: neutralCwd(env), timeout: 10_000 }).catch(() => {});
}

/** Kill the epmd that `env` points at (its `ERL_EPMD_PORT`). Ignores an epmd that isn't running. */
export async function epmdKill(env: NodeJS.ProcessEnv): Promise<void> {
  const epmd = await epmdExecutable(env);
  if (epmd) await execP(epmd, ['-kill'], { env, cwd: neutralCwd(env), timeout: 10_000 }).catch(() => {});
}

/** The epmd operations the teardown sweep uses; injectable so the harness can test the sweep. */
export interface EpmdClient {
  names(env: NodeJS.ProcessEnv): Promise<{ names: string[]; raw: string; missing?: boolean }>;
  stop(name: string, env: NodeJS.ProcessEnv): Promise<void>;
  kill(env: NodeJS.ProcessEnv): Promise<void>;
}

export const realEpmd: EpmdClient = { names: epmdNames, stop: epmdStop, kill: epmdKill };

/** Reject with "step <label> exceeded <s>s" if `fn` doesn't settle in time. */
export async function withHangGuard<T>(label: string, ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`step \`${label}\` exceeded ${Math.round(ms / 1000)}s (hang guard)`)), ms);
  });
  try {
    return await Promise.race([fn(), guard]);
  } finally {
    clearTimeout(timer);
  }
}
