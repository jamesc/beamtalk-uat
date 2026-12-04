// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * User-level performance gates (ADR 0154 § 8, BT-5321): the method.
 *
 * GOVERNED. Every top-level UPPER_SNAKE constant in this file is watched by the
 * governance tripwire (`governance.yml`, scripts/governance/rules.ts `benchConstants`): a
 * PR that changes, adds or removes one needs the owner's approval. Changing the method
 * (iterations, percentile, headroom, gated targets, the list of benchmarks) is weakening
 * under CLAUDE.md rule 2 unless the owner asks for it. Thresholds and multipliers live in
 * the owner-gated `bench/thresholds.toml`.
 *
 * The method:
 *  - every benchmark is a duration in milliseconds (lower is better);
 *  - {@link WARMUP_RUNS} warmup runs, then {@link MEASURED_RUNS} measured runs;
 *  - p50, p75 and p95 by the nearest-rank method over the measured runs;
 *  - the gate: `p75 <= threshold[benchmark][target] x multiplier[runner_class]`, on the
 *    {@link GATED_TARGETS} only; anywhere else, or with no threshold or multiplier, the
 *    benchmark is report-only;
 *  - the candidate and the previous stable release are measured INTERLEAVED in the same
 *    job (iteration by iteration, alternating which goes first), and the report shows the
 *    median of the per-iteration ratios. The ratio is a diagnostic: it never gates;
 *  - `BEAMTALK_UAT_BENCH_MULTIPLIER` overrides the multiplier for a local run, and is
 *    ignored when `CI` is set.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { BenchRecord, ThresholdsFile, UntrustedBenchRecord, type BenchSide, type GateOutcome, type TargetName } from '../schemas/index.ts';

// ── The method (governed) ──────────────────────────────────────────────────

/** Runs before the measured ones, discarded from every statistic. */
export const WARMUP_RUNS = 2;
/** Runs the statistics are computed over. */
export const MEASURED_RUNS = 5;
/** The percentiles every report shows. */
export const REPORT_PERCENTILES = [50, 75, 95] as const;
/** The percentile the gate judges. */
export const GATE_PERCENTILE = 75;
/** Calibration: a proposed threshold is the observed p75 times this, rounded up (BT-5321b). */
export const CALIBRATION_HEADROOM = 1.25;
/** The only targets a breach can fail on (ADR 0154 § 8). Every other target is report-only. */
export const GATED_TARGETS = ['linux-x86_64', 'macos-arm64'] as const;
/** A local run's multiplier override. Ignored when `CI` is set. */
export const MULTIPLIER_ENV = 'BEAMTALK_UAT_BENCH_MULTIPLIER';
/** The runner class a perf job runs on (perf.yml sets it); `local` outside CI. */
export const RUNNER_CLASS_ENV = 'BEAMTALK_UAT_RUNNER_CLASS';
/** The 14 user-level measurements (ADR 0154 § 8). */
export const BENCHMARKS = [
  'compile.cold',
  'compile.warm',
  'lifecycle.new_build_test',
  'repl.startup',
  'repl.eval_rtt',
  'release.start',
  'actor.throughput',
  'actor.latency',
  'cluster.send',
  'registry.resolve.cold',
  'registry.resolve.warm',
  'lsp.hover',
  'lsp.completion',
  'lsp.definition',
] as const;
/**
 * cluster.send's baseline floor (owner decision on BT-5657, option a). Its set-up asks the
 * baseline release for `Bench nodeName` over rpc, which a release older than the BT-5408 fix
 * (beamtalk#5940, first released in 0.7.0) answers with `Class 'Bench' is not loaded`.
 * Part of the method: lib/perf.ts sets up no cluster.send baseline below it (the record says
 * `unavailable: <reason>`, with no ratio).
 */
export const CLUSTER_SEND_BASELINE_SINCE = {
  version: '0.7.0',
  reason: "baseline release predates BT-5408 (beamtalk#5940); rpc cannot reach the release's own classes",
} as const;
/** Where the thresholds live (owner-gated). */
export const THRESHOLDS_TOML = fileURLToPath(new URL('../bench/thresholds.toml', import.meta.url));

export type Benchmark = (typeof BENCHMARKS)[number];
export type Role = 'candidate' | 'baseline';

// ── Statistics ─────────────────────────────────────────────────────────────

/**
 * The nearest-rank percentile: the smallest sample with at least p% of the samples at or
 * below it. With 5 samples p50, p75 and p95 are the 3rd, 4th and 5th smallest.
 */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) throw new Error('percentile of no samples');
  if (!(p > 0 && p <= 100)) throw new Error(`percentile ${p} is not in (0, 100]`);
  for (const s of samples) if (!Number.isFinite(s) || s < 0) throw new Error(`not a duration: ${s}`);
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1]!;
}

const median = (xs: readonly number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** One side of a record (without its version) from its runs: the {@link REPORT_PERCENTILES}. */
export function summarize(warmup: readonly number[], samples: readonly number[]): Omit<BenchSide, 'version'> {
  const stats = Object.fromEntries(REPORT_PERCENTILES.map((p) => [`p${p}`, percentile(samples, p)])) as Pick<BenchSide, 'p50' | 'p75' | 'p95'>;
  return { warmup: [...warmup], samples: [...samples], ...stats };
}

/** The statistic the gate judges: the {@link GATE_PERCENTILE} of the measured runs. */
export const gatedStatistic = (samples: readonly number[]) => percentile(samples, GATE_PERCENTILE);

/**
 * The paired ratio: the median over measured iterations of candidate/baseline, iteration
 * by iteration (the two ran back to back, so the drift of a shared runner cancels). Null
 * when there is no baseline or a pair cannot be divided.
 */
export function pairedRatio(candidate: readonly number[], baseline: readonly number[] | undefined): number | null {
  if (!baseline || baseline.length !== candidate.length || candidate.length === 0) return null;
  const ratios: number[] = [];
  for (let i = 0; i < candidate.length; i++) {
    if (!(baseline[i]! > 0)) return null;
    ratios.push(candidate[i]! / baseline[i]!);
  }
  // A candidate measured at 0 ms in most runs has no meaningful ratio either.
  const m = median(ratios);
  return m > 0 && Number.isFinite(m) ? m : null;
}

/** Which toolchain runs first in iteration `i`: alternating, so neither always goes first. */
export function iterationOrder(i: number, hasBaseline: boolean): Role[] {
  if (!hasBaseline) return ['candidate'];
  return i % 2 === 0 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
}

export interface Runs {
  warmup: number[];
  samples: number[];
}

export interface Interleaved {
  candidate: Runs;
  /** Absent when there was no baseline, or it failed (then `baselineError` says why). */
  baseline?: Runs;
  baselineError?: string;
}

/**
 * Run {@link WARMUP_RUNS} + {@link MEASURED_RUNS} iterations, each running the candidate
 * and (when there is one) the baseline back to back in {@link iterationOrder}. `run`
 * returns one sample in milliseconds. A candidate failure throws (the test is red); a
 * baseline failure discards the WHOLE baseline, its earlier samples included, and stops
 * running it (the ratio needs every pair; it is a diagnostic, and the previous release may
 * simply not support the scenario).
 */
export async function measureInterleaved(
  run: (role: Role, iteration: number) => Promise<number>,
  opts: { baseline: boolean },
): Promise<Interleaved> {
  const out: Interleaved = { candidate: { warmup: [], samples: [] } };
  let baseline: Runs | undefined = opts.baseline ? { warmup: [], samples: [] } : undefined;
  for (let i = 0; i < WARMUP_RUNS + MEASURED_RUNS; i++) {
    for (const role of iterationOrder(i, baseline !== undefined)) {
      const runs = role === 'candidate' ? out.candidate : baseline!;
      let ms: number;
      try {
        ms = await run(role, i);
        if (!Number.isFinite(ms) || ms < 0) throw new Error(`${role} iteration ${i + 1}: not a duration: ${ms}`);
      } catch (e) {
        if (role === 'candidate') throw e;
        out.baselineError = `iteration ${i + 1}: ${String((e as Error | undefined)?.message ?? e).split('\n')[0]}`;
        baseline = undefined;
        continue;
      }
      (i < WARMUP_RUNS ? runs.warmup : runs.samples).push(ms);
    }
  }
  if (baseline) out.baseline = baseline;
  return out;
}

// ── Thresholds, multiplier, the gate ───────────────────────────────────────

export function parseThresholds(text: string): ThresholdsFile {
  const t = ThresholdsFile.parse(parse(text));
  for (const name of Object.keys(t.threshold)) {
    if (!(BENCHMARKS as readonly string[]).includes(name)) throw new Error(`bench/thresholds.toml: "${name}" is not a benchmark (lib/bench.ts BENCHMARKS)`);
  }
  return t;
}

export function loadThresholds(path = THRESHOLDS_TOML): ThresholdsFile {
  return parseThresholds(readFileSync(path, 'utf8'));
}

/**
 * Whether this is a CI run: `CI` is SET, whatever its value (even empty, or `false`). The
 * strict reading means a workflow can never turn the multiplier override back on.
 */
export const isCI = (env: NodeJS.ProcessEnv = process.env) => env.CI !== undefined;

/** The runner class of this run: `BEAMTALK_UAT_RUNNER_CLASS`, else `local` (or `unknown` under CI). */
export function runnerClass(env: NodeJS.ProcessEnv = process.env): string {
  const v = env[RUNNER_CLASS_ENV]?.trim();
  if (v) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(v)) throw new Error(`${RUNNER_CLASS_ENV}=${JSON.stringify(v)}: expected lower-case letters, digits, - and _`);
    return v;
  }
  return isCI(env) ? 'unknown' : 'local';
}

export interface Multiplier {
  value?: number;
  source: 'env' | 'thresholds' | 'none';
  /** Set when the override was ignored, or when there is no multiplier at all. */
  note?: string;
}

/**
 * multiplier[runner_class] from the thresholds file. A local run may override it with
 * {@link MULTIPLIER_ENV}; under CI the override is ignored (and says so), so a workflow
 * cannot loosen its own gate.
 */
export function resolveMultiplier(thresholds: ThresholdsFile, runner: string, env: NodeJS.ProcessEnv = process.env): Multiplier {
  const raw = env[MULTIPLIER_ENV];
  const fromFile = thresholds.multiplier[runner];
  const missing = `no [multiplier] for runner class "${runner}"`;
  if (raw !== undefined && raw !== '') {
    if (isCI(env)) {
      const ignored = `${MULTIPLIER_ENV} is ignored when CI is set`;
      return fromFile === undefined ? { source: 'none', note: `${missing}; ${ignored}` } : { value: fromFile, source: 'thresholds', note: ignored };
    }
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) throw new Error(`${MULTIPLIER_ENV}=${JSON.stringify(raw)}: expected a positive number`);
    return { value: v, source: 'env' };
  }
  if (fromFile !== undefined) return { value: fromFile, source: 'thresholds' };
  return { source: 'none', note: missing };
}

/**
 * `p75 <= threshold[benchmark][target] x multiplier[runner_class]`, on a gated target.
 * `observed` is the {@link GATE_PERCENTILE} of the measured runs ({@link gatedStatistic}).
 */
export function evaluateGate(input: {
  benchmark: Benchmark;
  target: TargetName;
  observed: number;
  thresholds: ThresholdsFile;
  multiplier: Multiplier;
}): GateOutcome {
  const { benchmark, target, observed: p75, thresholds, multiplier } = input;
  const threshold = thresholds.threshold[benchmark]?.[target];
  const base = { percentile: GATE_PERCENTILE, observed: p75, ...(threshold !== undefined ? { threshold } : {}), ...(multiplier.value !== undefined ? { multiplier: multiplier.value } : {}) };
  if (!(GATED_TARGETS as readonly string[]).includes(target)) {
    return { ...base, state: 'report-only', reason: `${target} is report-only (gated: ${GATED_TARGETS.join(', ')})` };
  }
  if (threshold === undefined) {
    return { ...base, state: 'report-only', reason: `no threshold for ${benchmark} on ${target} in bench/thresholds.toml (calibration, BT-5321b)` };
  }
  if (multiplier.value === undefined) {
    return { ...base, state: 'report-only', reason: multiplier.note ?? 'no multiplier' };
  }
  const limit = threshold * multiplier.value;
  const how = `p${GATE_PERCENTILE} ${fmt(p75)} ms vs ${fmt(threshold)} ms x ${multiplier.value} (${multiplier.source}) = ${fmt(limit)} ms`;
  return { ...base, limit, state: p75 <= limit ? 'pass' : 'breach', reason: p75 <= limit ? how : `breach: ${how}` };
}

/** Calibration (BT-5321b): the threshold to propose from nightly p75s, `p75 x headroom` rounded up. */
export function proposeThreshold(nightlyP75s: readonly number[]): number {
  return Math.ceil(percentile(nightlyP75s, GATE_PERCENTILE) * CALIBRATION_HEADROOM);
}

export const fmt = (ms: number) => (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2));

// ── Records ────────────────────────────────────────────────────────────────

/** The record a benchmark writes (test-results/bench/<benchmark>.json). */
export function buildRecord(input: {
  benchmark: Benchmark;
  measures: string;
  target: TargetName;
  runnerClass: string;
  versions: { candidate: string; baseline?: string };
  runs: Interleaved;
  baselineNote?: string;
  thresholds: ThresholdsFile;
  multiplier: Multiplier;
}): BenchRecord {
  const { runs } = input;
  if (runs.baseline && !input.versions.baseline) throw new Error(`${input.benchmark}: baseline runs were measured, but no baseline version was given`);
  const candidate = { version: input.versions.candidate, ...summarize(runs.candidate.warmup, runs.candidate.samples) };
  const baseline = runs.baseline && input.versions.baseline ? { version: input.versions.baseline, ...summarize(runs.baseline.warmup, runs.baseline.samples) } : null;
  const note = runs.baselineError ? `the baseline failed: ${runs.baselineError}` : input.baselineNote;
  return BenchRecord.parse({
    schema: 1,
    benchmark: input.benchmark,
    unit: 'ms',
    measures: input.measures,
    target: input.target,
    runnerClass: input.runnerClass,
    candidate,
    baseline,
    ...(baseline ? {} : { baselineNote: note ?? 'no baseline' }),
    ratio: pairedRatio(candidate.samples, baseline?.samples),
    gate: evaluateGate({ benchmark: input.benchmark, target: input.target, observed: gatedStatistic(candidate.samples), thresholds: input.thresholds, multiplier: input.multiplier }),
  });
}

/**
 * What the TRUSTED report job makes of an untrusted record: every statistic and the gate
 * recomputed from the raw samples, against its own checkout's thresholds and the runner
 * class the trusted matrix names. `problems` lists anything the record got wrong (a
 * wrong count of runs, a statistic or gate that does not match); the recomputed record is
 * what counts.
 */
export function verifyRecord(
  untrusted: unknown,
  trusted: { target: TargetName; runnerClass: string; thresholds: ThresholdsFile; multiplier: Multiplier },
): { record: BenchRecord; problems: string[] } {
  const r = UntrustedBenchRecord.parse(untrusted) as BenchRecord;
  const problems: string[] = [];
  let counts = true;
  if (!(BENCHMARKS as readonly string[]).includes(r.benchmark)) problems.push(`"${r.benchmark}" is not a benchmark`);
  if (r.target !== trusted.target) problems.push(`recorded on ${r.target}, but the leg is ${trusted.target}`);
  const sides: Array<[Role, BenchSide | null]> = [['candidate', r.candidate], ['baseline', r.baseline]];
  const fixed: Partial<Record<Role, BenchSide>> = {};
  for (const [role, s] of sides) {
    if (!s) continue;
    if (s.warmup.length !== WARMUP_RUNS) problems.push(`${role}: ${s.warmup.length} warmup runs, expected ${WARMUP_RUNS}`);
    if (s.samples.length !== MEASURED_RUNS) problems.push(`${role}: ${s.samples.length} measured runs, expected ${MEASURED_RUNS}`);
    if (role === 'candidate' && (s.warmup.length !== WARMUP_RUNS || s.samples.length !== MEASURED_RUNS)) counts = false;
    const again = { version: s.version, ...summarize(s.warmup, s.samples) };
    for (const k of ['p50', 'p75', 'p95'] as const) if (again[k] !== s[k]) problems.push(`${role}: ${k} is ${s[k]}, the samples give ${again[k]}`);
    fixed[role] = again;
  }
  let gate = evaluateGate({ benchmark: r.benchmark as Benchmark, target: trusted.target, observed: gatedStatistic(fixed.candidate!.samples), thresholds: trusted.thresholds, multiplier: trusted.multiplier });
  // A statistic over the wrong number of runs is not the method's: where the gate applies,
  // it cannot pass (a job that dropped its slow runs must not get a green).
  if (!counts && gate.state !== 'report-only') {
    gate = { ...gate, state: 'breach', reason: `invalid record: the candidate needs ${WARMUP_RUNS} warmup and ${MEASURED_RUNS} measured runs` };
  }
  if (gate.state !== r.gate.state) problems.push(`gate: the record says ${r.gate.state}, recomputed ${gate.state} (${gate.reason})`);
  const ratio = pairedRatio(fixed.candidate!.samples, fixed.baseline?.samples);
  return {
    record: { ...r, target: trusted.target, runnerClass: trusted.runnerClass, candidate: fixed.candidate!, baseline: fixed.baseline ?? null, ratio, gate },
    problems,
  };
}
