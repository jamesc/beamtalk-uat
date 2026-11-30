// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * User-level performance (ADR 0154 § 8, BT-5321): the record one benchmark writes, and
 * `bench/thresholds.toml`. The method (iterations, percentiles, the gate formula) lives in
 * `lib/bench.ts`, whose constants the governance tripwire watches.
 *
 * A record is written by the isolated perf job (it builds and runs registry code, so it is
 * untrusted) and read AS DATA by the perf report job, which recomputes every statistic and
 * the gate from the raw samples and its own checkout's thresholds.
 */
import { z } from 'zod';
import { TargetName } from './manifest.ts';

/** `area.name`, e.g. `compile.cold`, `registry.resolve.warm`. lib/bench.ts BENCHMARKS is the list. */
export const BenchmarkName = z.string().regex(/^[a-z]+(\.[a-z_]+)+$/, 'a benchmark is area.name (lower case, dot separated)');
export type BenchmarkName = z.infer<typeof BenchmarkName>;

/** One duration in milliseconds. Every benchmark is a duration, so lower is better. */
const Ms = z.number().finite().nonnegative();

/** One toolchain's samples of one benchmark. */
export const BenchSide = z.object({
  /** `beamtalk --version` of the toolchain that produced the samples. */
  version: z.string().min(1),
  /** The warmup runs, in order (reported, never used in a statistic). */
  warmup: z.array(Ms),
  /** The measured runs, in order. */
  samples: z.array(Ms).min(1),
  p50: Ms,
  p75: Ms,
  p95: Ms,
});
export type BenchSide = z.infer<typeof BenchSide>;

export const GateState = z.enum(['pass', 'breach', 'report-only']);
export type GateState = z.infer<typeof GateState>;

export const GateOutcome = z.object({
  state: GateState,
  /** Which percentile the gate judged (lib/bench.ts GATE_PERCENTILE), and its value. */
  percentile: z.number().int().min(1).max(100),
  observed: Ms,
  /** threshold[benchmark][target], when there is one. */
  threshold: Ms.optional(),
  /** multiplier[runner_class], when there is one. */
  multiplier: z.number().positive().finite().optional(),
  /** threshold x multiplier: the most p75 may be. */
  limit: Ms.optional(),
  /** Why the gate is report-only, or how it was decided. */
  reason: z.string().min(1),
});
export type GateOutcome = z.infer<typeof GateOutcome>;

export const BenchRecord = z
  .object({
    schema: z.literal(1),
    benchmark: BenchmarkName,
    unit: z.literal('ms'),
    /** What one sample is, in a sentence (for the report). */
    measures: z.string().min(1),
    target: TargetName,
    runnerClass: z.string().min(1),
    candidate: BenchSide,
    /** The previous stable release, measured interleaved in the same job; null when unavailable. */
    baseline: BenchSide.nullable(),
    /** Why there is no baseline (none resolved, or it failed to run). */
    baselineNote: z.string().optional(),
    /** Median of the per-iteration candidate/baseline ratios. A diagnostic only, never gated. */
    ratio: z.number().positive().finite().nullable(),
    gate: GateOutcome,
  })
  .strict();
export type BenchRecord = z.infer<typeof BenchRecord>;

/**
 * `bench/thresholds.toml` (owner-gated, CODEOWNERS). Empty until calibration: every
 * benchmark is then report-only. A name that is not a benchmark is an error, so a typo
 * cannot silently leave a benchmark ungated.
 *
 *   [multiplier]                 runner_class = factor (> 0)
 *   [threshold."compile.cold"]   <target> = milliseconds (> 0)
 */
export const ThresholdsFile = z
  .object({
    multiplier: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), z.number().positive().finite()).default({}),
    threshold: z.record(BenchmarkName, z.partialRecord(TargetName, z.number().positive().finite())).default({}),
  })
  .strict();
export type ThresholdsFile = z.infer<typeof ThresholdsFile>;
