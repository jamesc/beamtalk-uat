// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Running the user-level perf measurements (BT-5321, ADR 0154 § 8). The method (runs,
 * percentiles, the gate) is lib/bench.ts; this is the plumbing around it:
 *
 *  - the two SIDES of a benchmark: the candidate under test and the previous stable
 *    release (the baseline), each with its own HOME (so neither reads the other's caches
 *    or workspaces) and its own `bin/` first on PATH;
 *  - the baseline install (`scripts/prepare-baseline.ts` -> `.uat/baseline.json`);
 *  - {@link runBenchmark}: set each side up, measure them interleaved, write the record
 *    (test-results/bench/<benchmark>.json, read as data by the perf report job), and
 *    apply the gate;
 *  - {@link replTimings}: a REPL session with timestamps (the pty helper's clock on
 *    POSIX, stdio events on Windows, where there is no pty).
 */
import { expect, type TestInfo } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { ToolchainInfo, type ThresholdsFile } from '../schemas/index.ts';
import { buildRecord, CLUSTER_SEND_BASELINE_SINCE, loadThresholds, MEASURED_RUNS, measuredRuns, measureInterleaved, runnerClass, WARMUP_RUNS, type Benchmark, type Role } from './bench.ts';
import { annotateFailureClass } from './classify.ts';
import { githubSource } from './github.ts';
import { candidateVersion, compareSemver } from './registry.ts';
import type { Uat } from './index.ts';
import { findProcessesMentioning, Proc, run, sleep, type RunResult } from './proc.ts';
import { runInPty, type PtyStep } from './pty.ts';
import type { ReleaseHost } from './release.ts';
import { parseWorkspaceIds, workspaceEpmdLeaks } from './project.ts';
import { StdioRpc } from './rpc.ts';
import { resolve } from './resolve.ts';
import { BASELINE_PIN_ENV, verifyBundle } from './provenance.ts';
import { parseSelector } from './selector.ts';
import { hostTarget } from './targets.ts';
import { installFromManifest, uatDir, useLocal } from './toolchain.ts';

export { CLUSTER_SEND_BASELINE_SINCE };

// ── the baseline install ───────────────────────────────────────────────────

export const baselineJson = (): string => join(uatDir(), 'baseline.json');

/** `.uat/baseline.json`: the baseline toolchain, or why there is none. */
export const BaselineFile = z.union([z.object({ toolchain: ToolchainInfo }), z.object({ none: z.string().min(1) })]);
export type BaselineFile = z.infer<typeof BaselineFile>;

/**
 * Install the previous stable release (the paired ratio's baseline) and write
 * `.uat/baseline.json`. CI: from the resolve job's baseline artifact
 * (`BEAMTALK_UAT_BASELINE_DIR`, sha256 re-checked). Local: `BEAMTALK_UAT_BASELINE` is a
 * selector (`vX.Y.Z`, `latest`, `local:<path>`). Neither: no baseline. A failure
 * here is not the candidate's, so it is recorded as the reason, never thrown: with no ratio the
 * gate is report-only, which is never a green for graduation.
 */
export async function prepareBaseline(env: NodeJS.ProcessEnv = process.env): Promise<BaselineFile> {
  const prefix = join(uatDir(), 'baseline');
  const dir = env.BEAMTALK_UAT_BASELINE_DIR;
  const sel = env.BEAMTALK_UAT_BASELINE;
  let out: BaselineFile;
  // BT-5766: a baseline that is not the resolve job's fails the job (outside the catch below): a
  // missing baseline is a diagnostic, a replaced one is not.
  if (dir && existsSync(dir) && env[BASELINE_PIN_ENV] !== undefined && (env[BASELINE_PIN_ENV] !== '' || existsSync(join(dir, 'manifest.json')))) {
    await verifyBundle(dir, env[BASELINE_PIN_ENV]);
  }
  try {
    if (dir && existsSync(join(dir, 'manifest.json'))) {
      out = { toolchain: await installFromManifest(dir, hostTarget(), prefix) };
    } else if (sel) {
      const s = parseSelector(sel);
      if (s.kind === 'local') out = { toolchain: await useLocal(s.path) };
      else {
        const resolved = join(uatDir(), 'baseline-resolved');
        await resolve({ kind: 'selector', selector: s }, githubSource, resolved);
        out = { toolchain: await installFromManifest(resolved, hostTarget(), prefix) };
      }
    } else {
      out = { none: dir ? `no baseline artifact in ${dir} (no previous stable release was resolved)` : 'no baseline: neither BEAMTALK_UAT_BASELINE_DIR nor BEAMTALK_UAT_BASELINE is set' };
    }
  } catch (e) {
    out = { none: `the baseline did not install: ${(e as Error).message.split('\n')[0]}` };
  }
  await mkdir(uatDir(), { recursive: true });
  await writeFile(baselineJson(), JSON.stringify(out, null, 2) + '\n');
  return out;
}

export async function loadBaseline(): Promise<BaselineFile> {
  if (!existsSync(baselineJson())) return { none: 'no baseline prepared (run scripts/prepare-baseline.ts)' };
  return BaselineFile.parse(JSON.parse(await readFile(baselineJson(), 'utf8')));
}

// ── sides ─────────────────────────────────────────────────────────────────

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** One toolchain of a benchmark, sandboxed under the test's root with its own HOME. */
export class Side {
  readonly home: string;
  /** This side's work directory (projects are created here). */
  readonly work: string;
  /** This side's TMPDIR/TEMP/TMP, so neither side sees the other's temporary files. */
  readonly tmp: string;
  constructor(
    readonly uat: Uat,
    readonly role: Role,
    readonly toolchain: ToolchainInfo,
  ) {
    this.home = join(uat.env.root, `home-${role}`);
    this.work = join(uat.env.work, role);
    this.tmp = join(uat.env.root, `tmp-${role}`);
  }

  async init(): Promise<this> {
    await mkdir(this.home, { recursive: true });
    await mkdir(this.work, { recursive: true });
    await mkdir(this.tmp, { recursive: true });
    return this;
  }

  /** A sibling executable of `beamtalk` in this side's bundle (beamtalk-lsp, ...). */
  sibling(name: string): string {
    return join(dirname(this.toolchain.bin), exe(name));
  }

  /** The test's isolated environment, with this side's HOME and bin/ first on PATH. */
  env(extra: Record<string, string | undefined> = {}, home = this.home): NodeJS.ProcessEnv {
    const env = this.uat.env.childEnv();
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    return this.uat.env.childEnv({
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      TMPDIR: this.tmp,
      TEMP: this.tmp,
      TMP: this.tmp,
      [pathKey]: [dirname(this.toolchain.bin), env[pathKey] ?? ''].filter(Boolean).join(delimiter),
      ...extra,
    });
  }

  /** `beamtalk <args>` with this side's toolchain, transcribed. */
  bt(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; home?: string; timeoutMs?: number } = {}): Promise<RunResult> {
    return run(this.toolchain.bin, args, {
      cwd: opts.cwd ?? this.work,
      env: this.env(opts.env, opts.home),
      timeoutMs: opts.timeoutMs ?? 180_000,
      transcript: this.uat.transcript,
    });
  }

  /**
   * Wait up to `seconds` for every process of this side (anything mentioning its HOME, where
   * its workspaces live, or its work dir) to exit. Returns what is still running.
   */
  async processesGone(seconds: number): Promise<string[]> {
    let left: string[] = [];
    for (let i = 0; i < seconds * 2; i++) {
      left = (await findProcessesMentioning([this.home, this.work])).map((p) => `${p.pid} ${p.cmd.slice(0, 160)}`);
      if (left.length === 0) break;
      await sleep(500);
    }
    return left;
  }

  /**
   * Workspace registrations on the epmd this side's children use (both sides' workspaces
   * register there). With `own` (this side's workspace ids, see {@link workspaceIds}) only
   * those count, so another workspace on the same epmd never miscounts.
   */
  workspaceRegistrations(own?: string[], names?: Parameters<typeof workspaceEpmdLeaks>[2]): Promise<string[]> {
    return workspaceEpmdLeaks(this.env(), own, names);
  }

  /** The ids of the workspaces of the project at `cwd`, listed with this side's own toolchain. Empty when the listing fails. */
  async workspaceIds(cwd: string): Promise<string[]> {
    const r = await this.bt(['workspace', 'list', '--format', 'json', '--project', cwd], { cwd });
    return r.code === 0 ? parseWorkspaceIds(r.stdout) : [];
  }

  /**
   * Start a stdio JSON-RPC server (an LSP) with this side's environment, tracked in
   * `uat.procs` so the teardown sweep sees it. The caller stops it.
   */
  startServer(cmd: string, args: string[], cwd: string): StdioRpc {
    const server = new StdioRpc(cmd, args, 'content-length', { cwd, env: this.env(), transcript: this.uat.transcript });
    this.uat.procs.push(server);
    return server;
  }

  /** `beamtalk-lsp` of this side's bundle, started in `cwd` (see {@link startServer}). */
  startLsp(cwd: string): StdioRpc {
    return this.startServer(this.sibling('beamtalk-lsp'), [], cwd);
  }

  /** What lib/release.ts needs to build and drive a release with this side's toolchain and env. */
  releaseHost(): ReleaseHost {
    return {
      bt: (args, o = {}) => this.bt(args, { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs }),
      run: (cmd, args, o = {}) =>
        run(cmd, args, { cwd: o.cwd ?? this.work, env: this.env(o.env), timeoutMs: o.timeoutMs, windowsVerbatimArguments: o.windowsVerbatimArguments, transcript: this.uat.transcript }),
      spawn: async (cmd, args, o = {}) => {
        const p = await Proc.spawn(cmd, args, { cwd: o.cwd ?? this.work, env: this.env(o.env), label: o.label, windowsVerbatimArguments: o.windowsVerbatimArguments, transcript: this.uat.transcript });
        this.uat.procs.push(p);
        return p;
      },
    };
  }

  /** `beamtalk <args>` that must exit 0; returns the result and its wall time. */
  async btOk(args: string[], opts: Parameters<Side['bt']>[1] = {}): Promise<{ r: RunResult; ms: number }> {
    const t0 = performance.now();
    const r = await this.bt(args, opts);
    const ms = performance.now() - t0;
    if (r.code !== 0) throw new Error(`${this.role}: beamtalk ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`.slice(0, 4000));
    return { r, ms };
  }
}

// ── one benchmark ──────────────────────────────────────────────────────────

export interface BenchSpec<C> {
  benchmark: Benchmark;
  /** What one sample is, in a sentence (it goes in the record and the report). */
  measures: string;
  /** Untimed set-up per side (a project, a server). Not part of any sample. */
  setup?: (side: Side) => Promise<C>;
  /** One sample, in milliseconds. Throw on any failure: the candidate's fails the test. */
  sample: (side: Side, ctx: C, iteration: number) => Promise<number>;
  /** Untimed tear-down per side; runs whatever happened. */
  teardown?: (side: Side, ctx: C) => Promise<void>;
  /**
   * The oldest baseline release this benchmark can be set up on, and why (BT-5657). A baseline
   * older than `version` is not set up at all: the record says `unavailable: <reason>` and has no
   * ratio. From `version` on, the baseline runs as normal. It never touches the candidate.
   */
  baselineSince?: { version: string; reason: string };
}

/**
 * Why the baseline is unavailable under the floor `since` (a spec's `baselineSince`), or
 * undefined when it runs: no floor, a baseline at or above it (by release number, so a
 * pre-release of the floor counts), or a version line that cannot be read (then the baseline
 * runs as normal and any failure is its own set-up's).
 */
export function baselineUnavailable(since: BenchSpec<unknown>['baselineSince'], versionLine: string): string | undefined {
  if (!since) return undefined;
  let version: string;
  try {
    version = candidateVersion(versionLine);
  } catch {
    return undefined;
  }
  // Only the release number counts: a 0.7.0 pre-release (edge, nightly, rc) is built from the
  // same line as 0.7.0, so it is not "older than 0.7.0".
  if (compareSemver(version.replace(/[-+].*$/, ''), since.version) >= 0) return undefined;
  return `unavailable: ${since.reason} (baseline ${version} < ${since.version})`;
}

/**
 * Hang guards, a new test's own budgets. The set-up and tear-down steps cover the per-command
 * timeouts inside them (the longest set-up, hello_web, is 60 + 170 + 290 s), so a slow but
 * healthy command is never cut off by its step; a step names itself when it really hangs.
 * The measure step is sized per benchmark ({@link measureBudgetMs}, owner-approved in
 * BT-5426). The test budget (tests/bench) covers both set-ups, the measurement and both
 * tear-downs.
 */
export const SETUP_STEP = { timeoutMs: 10 * 60_000 };
export const TEARDOWN_STEP = { timeoutMs: 3 * 60_000 };

/**
 * What one SAMPLE of each benchmark may take at most, in ms: the sum of the per-command
 * timeouts inside it (tests/bench/perf.test.ts: NET 170 s, BUILD 290 s, `new` 60 s, a REPL
 * wait 120 s, `workspace stop` 120 s + 15 s + 15 s of waits, ...).
 * A `Record<Benchmark, _>`, so a new benchmark cannot be added without one.
 */
export const SAMPLE_BUDGET_MS: Record<Benchmark, number> = {
  'compile.cold': 290_000,
  'compile.warm': 290_000,
  'lifecycle.new_build_test': 60_000 + 290_000 + 290_000,
  // runInPty's own guard is the sum of its waits + exit wait + 30 s (lib/pty.ts), then `workspace stop`
  'repl.startup': 120_000 + 30_000 + 30_000 + 150_000,
  'repl.eval_rtt': 120_000 + 4 * 60_000 + 30_000 + 30_000 + 150_000,
  'release.start': 90_000 + 30_000 + 180_000,
  'actor.throughput': 120_000,
  'actor.latency': 120_000,
  'cluster.send': 120_000,
  'registry.resolve.cold': 60_000 + 170_000,
  'registry.resolve.warm': 60_000 + 170_000,
  'lsp.hover': 30_000,
  'lsp.completion': 30_000,
  'lsp.definition': 30_000,
};
const MEASURE_SLACK_MS = 60_000;
/**
 * No measure step is allowed longer than this. It is below the uncapped budget of
 * lifecycle.new_build_test (~149 min) and repl.eval_rtt (~134 min) once a baseline exists, so a very
 * slow but healthy run of those can be cut off by this guard. perf.yml's `--global-timeout` (150 min)
 * is shared by all the benchmarks, which run one after another, and is the real outer bound: no
 * single guard can be sized to it. Reconciling the two is calibration work (BT-5407).
 */
const MEASURE_CAP_MS = 100 * 60_000;

/**
 * The hang guard of one benchmark's measurement: every warmup and measured run of each
 * toolchain at its full per-command budget, plus a minute, up to {@link MEASURE_CAP_MS}. A slow but healthy runner is
 * never cut off; a step that really hangs is named after at most this long.
 * It does not grow with lib/bench.ts MORE_MEASURED_RUNS: those runs take seconds (BT-7254), so
 * they fit many times over in the guard sized for the standard count.
 */
export function measureBudgetMs(benchmark: Benchmark, sides: 1 | 2): number {
  return Math.min(MEASURE_CAP_MS, (WARMUP_RUNS + MEASURED_RUNS) * sides * SAMPLE_BUDGET_MS[benchmark] + MEASURE_SLACK_MS);
}

/** The longest {@link measureBudgetMs}: what the test's own timeout must cover. */
export const MEASURE_STEP = { timeoutMs: Math.max(...(Object.keys(SAMPLE_BUDGET_MS) as Benchmark[]).map((b) => measureBudgetMs(b, 2))) };
export const BENCH_TEST_TIMEOUT_MS = 2 * SETUP_STEP.timeoutMs + MEASURE_STEP.timeoutMs + 2 * TEARDOWN_STEP.timeoutMs + 2 * 60_000;

/**
 * Measure one benchmark: set up each side, run {@link measureInterleaved} (2 warmup + 5
 * measured, more where lib/bench.ts measuredRuns says so, candidate and baseline back to back), write the record and apply the gate.
 * A breach is annotated `performance` (triage files a performance Bug) and fails the test.
 */
export async function runBenchmark<C>(
  uat: Uat,
  info: Pick<TestInfo, 'annotations'> & { project: Pick<TestInfo['project'], 'outputDir'> },
  spec: BenchSpec<C>,
  deps: { thresholds?: ThresholdsFile; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const target = hostTarget();
  const baselineFile = await loadBaseline();
  const candidate = await new Side(uat, 'candidate', uat.toolchain).init();
  let baselineNote = 'none' in baselineFile ? baselineFile.none : undefined;
  const unavailable = 'toolchain' in baselineFile ? baselineUnavailable(spec.baselineSince, baselineFile.toolchain.version) : undefined;
  if (unavailable) baselineNote = unavailable;
  let baseline = 'toolchain' in baselineFile && !unavailable ? await new Side(uat, 'baseline', baselineFile.toolchain).init() : undefined;
  const ctx = new Map<Role, C>();

  try {
    await uat.step(`${spec.benchmark}: set up the candidate (${candidate.toolchain.version})`, async () => {
      ctx.set('candidate', (await spec.setup?.(candidate)) as C);
    }, SETUP_STEP);
    if (baseline) {
      const b = baseline;
      // The previous release may not support the scenario, or hang in it. That is not the
      // candidate's failure: it only drops the baseline, and the gate is then report-only.
      try {
        await uat.step(`${spec.benchmark}: set up the baseline (${b.toolchain.version})`, async () => {
          ctx.set('baseline', (await spec.setup?.(b)) as C);
        }, SETUP_STEP);
      } catch (e) {
        baselineNote = `the baseline's set-up failed: ${String((e as Error)?.message ?? e).split('\n')[0]}`;
        baseline = undefined;
      }
    }

    const sides = { candidate, baseline };
    const measured = measuredRuns(spec.benchmark, target);
    const runs = await uat.step(`${spec.benchmark}: ${WARMUP_RUNS} warmup + ${measured} measured runs, interleaved`, () =>
      measureInterleaved((role, i) => spec.sample(sides[role]!, ctx.get(role) as C, i), { baseline: baseline !== undefined, measured }), { timeoutMs: measureBudgetMs(spec.benchmark, baseline ? 2 : 1) });

    const thresholds = deps.thresholds ?? loadThresholds();
    const runner = runnerClass(deps.env);
    const record = buildRecord({
      benchmark: spec.benchmark,
      measures: spec.measures,
      target,
      runnerClass: runner,
      versions: { candidate: candidate.toolchain.version, ...(runs.baseline && baseline ? { baseline: baseline.toolchain.version } : {}) },
      runs,
      baselineNote,
      thresholds,
    });
    const dir = join(info.project.outputDir, 'bench');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${spec.benchmark}.json`), JSON.stringify(record, null, 2) + '\n');
    const c = record.candidate;
    info.annotations.push({
      type: 'perf',
      description:
        `${spec.benchmark} on ${target}: p50 ${c.p50.toFixed(1)} / p75 ${c.p75.toFixed(1)} / p95 ${c.p95.toFixed(1)} ms` +
        (record.baseline ? `; baseline ${record.baseline.version} p50 ${record.baseline.p50.toFixed(1)} ms, paired ratio ${record.ratio?.toFixed(3) ?? 'n/a'}` : `; no baseline (${record.baselineNote})`) +
        `; gate ${record.gate.state}: ${record.gate.reason}`,
    });

    await uat.step(`${spec.benchmark}: the gate (${record.gate.state})`, async () => {
      if (record.gate.state === 'breach') annotateFailureClass(info, 'performance');
      expect(record.gate.state, record.gate.reason).not.toBe('breach');
    });
  } finally {
    for (const side of [candidate, baseline]) {
      if (!side || !spec.teardown || !ctx.has(side.role)) continue;
      // Best effort: a failed measurement stays the reported failure; the leak check still
      // catches anything a tear-down could not stop.
      await uat.step(`${spec.benchmark}: tear down the ${side.role}`, async () => {
        await spec.teardown!(side, ctx.get(side.role) as C).catch((e) => uat.transcript.write(`[teardown ${side.role}] ${(e as Error).message}\n`));
      }, TEARDOWN_STEP);
    }
  }
}

/**
 * Poll `fetch` (up to `seconds`) until it returns fewer than `n` entries; return the last
 * result. With `n` 0 there is nothing to wait for. A `cannot check epmd` entry (lib/project.ts)
 * counts as an entry, so an epmd that cannot be asked never reads as "gone".
 */
export async function waitForFewer(fetch: () => Promise<string[]>, n: number, seconds: number, intervalMs = 500): Promise<string[]> {
  let last = await fetch();
  if (n === 0) return last;
  const deadline = Date.now() + seconds * 1000;
  while (last.length >= n && Date.now() < deadline) {
    await sleep(intervalMs);
    last = await fetch();
  }
  return last;
}

/** The wall time of `fn`, in milliseconds. */
export async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

/** `bench_us=<n>` printed or answered by the bench_app fixture, in milliseconds. */
export function benchMicros(text: string): number {
  const m = /bench_us=(\d+)/.exec(text);
  if (!m) throw new Error(`no bench_us=<microseconds> in the output:\n${text.slice(0, 2000)}`);
  return Number(m[1]) / 1000;
}

// ── a timed REPL session ───────────────────────────────────────────────────

export interface ReplStep {
  /** Text to wait for (a prompt, a result). */
  waitFor?: string;
  /** Keys to send once waited ("\r" ends a line; "\x04" is Ctrl+D). */
  send?: string;
  timeoutSeconds?: number;
}

/**
 * Run `beamtalk repl` through `steps`, and return when each wait matched and each send
 * went out, in ms since the REPL was started. POSIX drives a real pty (lib/pty.ts, the
 * helper's own clock); Windows has none, so it pipes stdio as a non-tty client does and
 * timestamps the output as it arrives.
 */
export async function replTimings(side: Side, cwd: string, steps: ReplStep[]): Promise<Array<{ met?: number; sent?: number }>> {
  if (process.platform !== 'win32') {
    const r = await runInPty(side.uat.env.tmp, side.toolchain.bin, ['repl'], steps as PtyStep[], {
      cwd,
      env: side.env(),
      transcript: side.uat.transcript,
      exitTimeoutSeconds: 30,
    });
    if (!r.allWaitsMet) throw new Error(`${side.role}: the REPL never showed what a step waited for\n${r.output.slice(-2000)}`);
    if (r.code !== 0) throw new Error(`${side.role}: the REPL exited ${r.code}\n${r.output.slice(-2000)}`);
    return r.marks ?? [];
  }
  const t0 = performance.now();
  const proc = await Proc.spawn(side.toolchain.bin, ['repl'], { cwd, env: side.env(), transcript: side.uat.transcript, label: `${side.role} repl` });
  side.uat.procs.push(proc);
  // stdout and stderr in arrival order, so a cursor into it stays where it was.
  const out = { text: '' };
  proc.child.stdout!.on('data', (d: Buffer) => (out.text += d.toString()));
  proc.child.stderr!.on('data', (d: Buffer) => (out.text += d.toString()));
  const marks: Array<{ met?: number; sent?: number }> = [];
  let pos = 0;
  try {
    for (const s of steps) {
      const mark: { met?: number; sent?: number } = {};
      marks.push(mark);
      if (s.waitFor) {
        const at = await nextOutput(proc, out, s.waitFor, pos, (s.timeoutSeconds ?? 60) * 1000);
        mark.met = performance.now() - t0;
        pos = at + s.waitFor.length;
      }
      if (s.send !== undefined) {
        if (s.send.includes('\x04')) proc.child.stdin!.end(s.send.replace(/\x04/g, '').replace(/\r/g, '\r\n'));
        else proc.write(s.send.replace(/\r/g, '\r\n'));
        mark.sent = performance.now() - t0;
      }
    }
    await Promise.race([proc.done, new Promise((r) => setTimeout(r, 30_000))]);
    if (!proc.exited) throw new Error(`${side.role}: the REPL did not exit after end of input`);
    proc.stopped = true;
    return marks;
  } finally {
    if (!proc.exited) await proc.stop();
  }
}

/** Resolve with the index of `text` in `out` (the output in arrival order) after `from`, as soon as it arrives. */
function nextOutput(proc: Proc, out: { text: string }, text: string, from: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const at = out.text.indexOf(text, from);
      if (at >= 0) {
        done();
        resolve(at);
      } else if (proc.exited) {
        done();
        reject(new Error(`${proc.label} exited before printing ${JSON.stringify(text)}\n${out.text.slice(-2000)}`));
      }
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`${proc.label}: no ${JSON.stringify(text)} within ${timeoutMs} ms\n${out.text.slice(-2000)}`));
    }, timeoutMs);
    const onData = () => setImmediate(check);
    const done = () => {
      clearTimeout(timer);
      proc.child.stdout!.off('data', onData);
      proc.child.stderr!.off('data', onData);
      proc.child.off('close', onData);
    };
    proc.child.stdout!.on('data', onData);
    proc.child.stderr!.on('data', onData);
    proc.child.on('close', onData);
    check();
  });
}
