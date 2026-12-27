// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * User-level performance (ADR 0154 § 8, BT-5321): the record one benchmark writes, and
 * `bench/thresholds.toml`. The method (iterations, percentiles, the paired ratio, the gate) lives in
 * `lib/bench.ts`, whose constants the governance tripwire watches.
 *
 * A record is written by the isolated perf job (it builds and runs registry code, so it is
 * untrusted) and read AS DATA by the perf report job, which recomputes every statistic and
 * the gate from the raw samples and its own checkout's limit.
 */
import { z } from 'zod';
import { measuredRuns, WARMUP_RUNS } from '../lib/bench.ts';
import { TargetName } from './manifest.ts';

/** `area.name`, e.g. `compile.cold`, `registry.resolve.warm`. lib/bench.ts BENCHMARKS is the list. */
export const BenchmarkName = z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, 'a benchmark is area.name (lower case, dot separated)');
export type BenchmarkName = z.infer<typeof BenchmarkName>;

/** One duration in milliseconds. Every benchmark is a duration, so lower is better. */
const Ms = z.number().finite().nonnegative();

/** The fields of one toolchain's samples of one benchmark, whatever the number of runs. */
const sideShape = {
  /** `beamtalk --version` of the toolchain that produced the samples. */
  version: z.string().min(1),
  p50: Ms,
  p75: Ms,
  p95: Ms,
};

/**
 * One toolchain's samples of one benchmark. A record is valid only with the method's run
 * counts: exactly WARMUP_RUNS warmup runs, and exactly the measured runs of its benchmark on its
 * target (lib/bench.ts `measuredRuns`, read at parse time; checked by {@link BenchRecord}, which
 * knows both).
 */
export const BenchSide = z.object({
  ...sideShape,
  /** The warmup runs, in order (reported, never used in a statistic). */
  warmup: z.array(Ms).refine((a) => a.length === WARMUP_RUNS, { error: () => `a record has exactly ${WARMUP_RUNS} warmup runs (lib/bench.ts WARMUP_RUNS)` }),
  /** The measured runs, in order. */
  samples: z.array(Ms).min(1),
});
export type BenchSide = z.infer<typeof BenchSide>;

/**
 * The shape of a side as an UNTRUSTED perf job wrote it, with any number of runs. Only
 * `verifyRecord` parses with it: the trusted report job must read a record that dropped its
 * slow runs and turn it into a breach where the gate applies, not refuse it as malformed
 * (a refusal is an inconclusive leg, not a red). It then checks the counts itself.
 */
export const UntrustedBenchSide = z.object({ ...sideShape, warmup: z.array(Ms), samples: z.array(Ms).min(1) });

export const GateState = z.enum(['pass', 'breach', 'report-only']);
export type GateState = z.infer<typeof GateState>;

export const GateOutcome = z.object({
  state: GateState,
  /** The paired ratio the gate judged; null when there was nothing to compare with. */
  ratio: z.number().positive().finite().nullable(),
  /** The most the ratio may be (`ratio_limit`); absent on a target that never gates. */
  limit: z.number().positive().finite().optional(),
  /** Why the gate is report-only, or how it was decided. */
  reason: z.string().min(1),
});
export type GateOutcome = z.infer<typeof GateOutcome>;

const recordShape = <S extends typeof BenchSide | typeof UntrustedBenchSide>(side: S) =>
  z
  .object({
    schema: z.literal(1),
    benchmark: BenchmarkName,
    unit: z.literal('ms'),
    /** What one sample is, in a sentence (for the report). */
    measures: z.string().min(1),
    target: TargetName,
    runnerClass: z.string().min(1),
    candidate: side,
    /** The previous stable release, measured interleaved in the same job; null when unavailable. */
    baseline: side.nullable(),
    /** Why there is no baseline (none resolved, or it failed to run). */
    baselineNote: z.string().optional(),
    /** Median of the per-iteration candidate/baseline ratios: what the gate judges. */
    ratio: z.number().positive().finite().nullable(),
    gate: GateOutcome,
  })
  .strict();

export const BenchRecord = recordShape(BenchSide).superRefine((r, ctx) => {
  const measured = measuredRuns(r.benchmark, r.target);
  for (const role of ['candidate', 'baseline'] as const) {
    const side = r[role];
    if (side && side.samples.length !== measured) {
      ctx.addIssue({ code: 'custom', path: [role, 'samples'], message: `a record of ${r.benchmark} on ${r.target} has exactly ${measured} measured runs (lib/bench.ts measuredRuns)` });
    }
  }
});
/** {@link UntrustedBenchSide}'s record: `verifyRecord`'s parse, nothing else's. */
export const UntrustedBenchRecord = recordShape(UntrustedBenchSide);
export type BenchRecord = z.infer<typeof BenchRecord>;

/**
 * `bench/thresholds.toml` (owner-gated, CODEOWNERS): the gate's one limit, required, so an
 * empty file cannot silently leave every benchmark ungated.
 *
 *   ratio_limit = 1.5     the most the candidate's time may be, over the previous release's (> 1)
 */
export const ThresholdsFile = z.object({ ratio_limit: z.number().gt(1).finite() }).strict();
export type ThresholdsFile = z.infer<typeof ThresholdsFile>;
