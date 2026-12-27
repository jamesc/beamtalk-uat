// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * User-level performance gates (ADR 0154 § 8, BT-5321): the method.
 *
 * GOVERNED. Every top-level UPPER_SNAKE constant in this file is watched by the
 * governance tripwire (`governance.yml`, scripts/governance/rules.ts `benchConstants`): a
 * PR that changes, adds or removes one needs the owner's approval. Changing the method
 * (iterations, percentiles, gated targets, the list of benchmarks) is weakening under
 * CLAUDE.md rule 2 unless the owner asks for it. The gate's limit lives in the owner-gated
 * `bench/thresholds.toml`.
 *
 * The method:
 *  - every benchmark is a duration in milliseconds (lower is better);
 *  - {@link WARMUP_RUNS} warmup runs, then {@link MEASURED_RUNS} measured runs, or more where
 *    {@link MORE_MEASURED_RUNS} says so (both toolchains alike; {@link measuredRuns});
 *  - p50, p75 and p95 by the nearest-rank method over the measured runs;
 *  - the candidate and the previous stable release are measured INTERLEAVED in the same
 *    job (iteration by iteration, alternating which goes first); the paired ratio is the
 *    median of the per-iteration candidate/baseline ratios;
 *  - the gate (owner decision on BT-5407): `ratio <= ratio_limit`, on the
 *    {@link GATED_TARGETS} only. Anywhere else, or with no previous release to compare with,
 *    the benchmark is report-only. There is no fixed limit in milliseconds.
 *
 * What it cannot see: a slow drift over several releases, each of them below the limit.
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
/**
 * Where {@link MEASURED_RUNS} pairs are too few for a steady median (owner decision on BT-7254:
 * measure more often, same limit). On macos-arm64 single runs of these two vary up to tenfold
 * within one job, so the median of five pairs crossed 1.5x for an unchanged release. Never fewer
 * than MEASURED_RUNS.
 */
export const MORE_MEASURED_RUNS: Partial<Record<TargetName, Partial<Record<Benchmark, number>>>> = {
  'macos-arm64': { 'release.start': 15, 'actor.throughput': 15 },
};
/** The percentiles every report shows. */
export const REPORT_PERCENTILES = [50, 75, 95] as const;
/** The only targets a breach can fail on (ADR 0154 § 8). Every other target is report-only. */
export const GATED_TARGETS = ['linux-x86_64', 'macos-arm64'] as const;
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
/** Where the gate's limit lives (owner-gated). */
export const THRESHOLDS_TOML = fileURLToPath(new URL('../bench/thresholds.toml', import.meta.url));

export type Benchmark = (typeof BENCHMARKS)[number];
export type Role = 'candidate' | 'baseline';

/** The measured runs of `benchmark` on `target`, for the candidate and the previous release alike. */
export const measuredRuns = (benchmark: string, target: TargetName): number => MORE_MEASURED_RUNS[target]?.[benchmark as Benchmark] ?? MEASURED_RUNS;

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

/**
 * The paired ratio, the statistic the gate judges: the median over measured iterations of candidate/baseline, iteration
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
 * Run {@link WARMUP_RUNS} + `measured` ({@link measuredRuns}) iterations, each running the candidate
 * and (when there is one) the baseline back to back in {@link iterationOrder}. `run`
 * returns one sample in milliseconds. A candidate failure throws (the test is red); a
 * baseline failure discards the WHOLE baseline, its earlier samples included, and stops
 * running it (the ratio needs every pair, and the previous release may simply not support the
 * scenario). The gate is then report-only, never a pass.
 */
export async function measureInterleaved(
  run: (role: Role, iteration: number) => Promise<number>,
  opts: { baseline: boolean; measured?: number },
): Promise<Interleaved> {
  const out: Interleaved = { candidate: { warmup: [], samples: [] } };
  let baseline: Runs | undefined = opts.baseline ? { warmup: [], samples: [] } : undefined;
  const measured = opts.measured ?? MEASURED_RUNS;
  for (let i = 0; i < WARMUP_RUNS + measured; i++) {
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

// ── The limit, the gate ───────────────────────────────────────

export function parseThresholds(text: string): ThresholdsFile {
  return ThresholdsFile.parse(parse(text));
}

export function loadThresholds(path = THRESHOLDS_TOML): ThresholdsFile {
  return parseThresholds(readFileSync(path, 'utf8'));
}

/**
 * Whether this is a CI run: `CI` is SET, whatever its value (even empty, or `false`). The
 * strict reading means a CI run can never pass for a local one.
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

/** Whether a breach can fail on `target` ({@link GATED_TARGETS}). */
export const isGatedTarget = (target: TargetName): boolean => (GATED_TARGETS as readonly string[]).includes(target);

/**
 * `ratio <= ratio_limit`, on a gated target. `ratio` is {@link pairedRatio}'s. With none (no
 * previous release, or it could not run the scenario) there is nothing to compare: report-only,
 * which is never a green for graduation, and leaves a blocking test's leg inconclusive
 * (lib/perf-report.ts).
 */
export function evaluateGate(input: { target: TargetName; ratio: number | null; thresholds: ThresholdsFile }): GateOutcome {
  const { target, ratio, thresholds } = input;
  if (!isGatedTarget(target)) {
    return { ratio, state: 'report-only', reason: `${target} is report-only (gated: ${GATED_TARGETS.join(', ')})` };
  }
  const limit = thresholds.ratio_limit;
  if (ratio === null) return { ratio, limit, state: 'report-only', reason: 'no ratio: the previous release was not measured' };
  const pass = ratio <= limit;
  const how = `${ratio.toFixed(3)}x the previous release's time, limit ${limit}x`;
  return { ratio, limit, state: pass ? 'pass' : 'breach', reason: pass ? how : `breach: ${how}` };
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
}): BenchRecord {
  const { runs } = input;
  if (runs.baseline && !input.versions.baseline) throw new Error(`${input.benchmark}: baseline runs were measured, but no baseline version was given`);
  const candidate = { version: input.versions.candidate, ...summarize(runs.candidate.warmup, runs.candidate.samples) };
  const baseline = runs.baseline && input.versions.baseline ? { version: input.versions.baseline, ...summarize(runs.baseline.warmup, runs.baseline.samples) } : null;
  const ratio = pairedRatio(candidate.samples, baseline?.samples);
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
    ratio,
    gate: evaluateGate({ target: input.target, ratio, thresholds: input.thresholds }),
  });
}

/**
 * What the TRUSTED report job makes of an untrusted record: every statistic and the gate
 * recomputed from the raw samples, against its own checkout's limit and the runner
 * class the trusted matrix names. `problems` lists anything the record got wrong (a
 * wrong count of runs, a statistic or gate that does not match); the recomputed record is
 * what counts.
 */
export function verifyRecord(
  untrusted: unknown,
  trusted: { target: TargetName; runnerClass: string; thresholds: ThresholdsFile },
): { record: BenchRecord; problems: string[] } {
  const r = UntrustedBenchRecord.parse(untrusted) as BenchRecord;
  const problems: string[] = [];
  const badCounts: Role[] = [];
  // By the trusted target, never the one the record names.
  const measured = measuredRuns(r.benchmark, trusted.target);
  if (!(BENCHMARKS as readonly string[]).includes(r.benchmark)) problems.push(`"${r.benchmark}" is not a benchmark`);
  if (r.target !== trusted.target) problems.push(`recorded on ${r.target}, but the leg is ${trusted.target}`);
  const sides: Array<[Role, BenchSide | null]> = [['candidate', r.candidate], ['baseline', r.baseline]];
  const fixed: Partial<Record<Role, BenchSide>> = {};
  for (const [role, s] of sides) {
    if (!s) continue;
    if (s.warmup.length !== WARMUP_RUNS) problems.push(`${role}: ${s.warmup.length} warmup runs, expected ${WARMUP_RUNS}`);
    if (s.samples.length !== measured) problems.push(`${role}: ${s.samples.length} measured runs, expected ${measured}`);
    if (s.warmup.length !== WARMUP_RUNS || s.samples.length !== measured) badCounts.push(role);
    const again = { version: s.version, ...summarize(s.warmup, s.samples) };
    for (const k of ['p50', 'p75', 'p95'] as const) if (again[k] !== s[k]) problems.push(`${role}: ${k} is ${s[k]}, the samples give ${again[k]}`);
    fixed[role] = again;
  }
  const ratio = pairedRatio(fixed.candidate!.samples, fixed.baseline?.samples);
  let gate = evaluateGate({ target: trusted.target, ratio, thresholds: trusted.thresholds });
  // A ratio over the wrong number of runs, on either side, is not the method's: on a gated
  // target it cannot pass (a job that dropped its slow runs must not get a green), and it is
  // not "no baseline" either.
  if (badCounts.length && isGatedTarget(trusted.target)) {
    gate = { ...gate, state: 'breach', reason: `invalid record: the ${badCounts.join(' and the ')} needs ${WARMUP_RUNS} warmup and ${measured} measured runs` };
  }
  if (gate.state !== r.gate.state) problems.push(`gate: the record says ${r.gate.state}, recomputed ${gate.state} (${gate.reason})`);
  return {
    record: { ...r, target: trusted.target, runnerClass: trusted.runnerClass, candidate: fixed.candidate!, baseline: fixed.baseline ?? null, ratio, gate },
    problems,
  };
}
