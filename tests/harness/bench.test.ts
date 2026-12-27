// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The perf method (lib/bench.ts, BT-5321) tested hermetically: the run counts, the
// nearest-rank percentiles, the interleaved paired ratio, the gate on it, the
// thresholds file, the trusted re-check of an untrusted record, and that the governance tripwire watches the
// method's constants.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BENCHMARKS,
  GATED_TARGETS,
  MEASURED_RUNS,
  measuredRuns,
  MORE_MEASURED_RUNS,
  REPORT_PERCENTILES,
  RUNNER_CLASS_ENV,
  WARMUP_RUNS,
  buildRecord,
  evaluateGate,
  iterationOrder,
  loadThresholds,
  measureInterleaved,
  pairedRatio,
  parseThresholds,
  percentile,
  runnerClass,
  verifyRecord,
  type Role,
} from '../../lib/bench.ts';
import { benchConstants, BENCH_FILE } from '../../scripts/governance/rules.ts';
import type { ThresholdsFile } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const LIMIT: ThresholdsFile = { ratio_limit: 1.5 };

// ── the method ─────────────────────────────────────────────────────────────

test('the method is 2 warmup + 5 measured runs, p50/p75/p95, gated on linux-x86_64 and macos-arm64', () => {
  expect(WARMUP_RUNS).toBe(2);
  expect(MEASURED_RUNS).toBe(5);
  expect(REPORT_PERCENTILES).toEqual([50, 75, 95]);
  expect([...GATED_TARGETS]).toEqual(['linux-x86_64', 'macos-arm64']);
  expect(loadThresholds()).toEqual({ ratio_limit: 1.5 });
});

test('the 14 measurements the issue names, each once', () => {
  expect([...BENCHMARKS].sort()).toEqual(
    [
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
    ].sort(),
  );
  expect(new Set(BENCHMARKS).size).toBe(14);
});

test('the governance tripwire watches every method constant in lib/bench.ts', () => {
  expect(BENCH_FILE).toBe('lib/bench.ts');
  const watched = benchConstants(readFileSync(join(ROOT, BENCH_FILE), 'utf8'));
  for (const name of ['WARMUP_RUNS', 'MEASURED_RUNS', 'REPORT_PERCENTILES', 'GATED_TARGETS', 'RUNNER_CLASS_ENV', 'BENCHMARKS', 'THRESHOLDS_TOML']) {
    expect(watched.has(name), name).toBe(true);
  }
  // A multi-line constant is watched as a whole: dropping one benchmark changes it.
  const src = readFileSync(join(ROOT, BENCH_FILE), 'utf8');
  const fewer = benchConstants(src.replace("  'cluster.send',\n", ''));
  expect(fewer.get('BENCHMARKS')).not.toBe(watched.get('BENCHMARKS'));
});

// ── statistics ─────────────────────────────────────────────────────────────

test('percentiles are nearest-rank: with 5 samples p50, p75 and p95 are the 3rd, 4th and 5th smallest', () => {
  const s = [50, 10, 40, 30, 20];
  expect(percentile(s, 50)).toBe(30);
  expect(percentile(s, 75)).toBe(40);
  expect(percentile(s, 95)).toBe(50);
  expect(percentile([7], 75)).toBe(7);
  expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  expect(percentile([1, 2, 3, 4], 75)).toBe(3);
  // the input is not reordered
  expect(s).toEqual([50, 10, 40, 30, 20]);
  expect(() => percentile([], 50)).toThrow(/no samples/);
  expect(() => percentile([1], 0)).toThrow();
  expect(() => percentile([1, Number.NaN], 50)).toThrow(/not a duration/);
  expect(() => percentile([-1], 50)).toThrow(/not a duration/);
});

test('the paired ratio is the median of per-iteration ratios, and absent without a baseline', () => {
  expect(pairedRatio([10, 20, 30, 40, 50], [10, 10, 10, 10, 10])).toBe(3);
  // pairing matters: the same samples in another order give another ratio
  expect(pairedRatio([20, 20, 20, 20, 20], [10, 40, 20, 20, 10])).toBe(1);
  expect(pairedRatio([1, 2], [2, 2])).toBe(0.75);
  expect(pairedRatio([10, 20], undefined)).toBeNull();
  expect(pairedRatio([10, 20], [10])).toBeNull();
  expect(pairedRatio([10, 20], [0, 10])).toBeNull();
  // a candidate at 0 ms in most runs has no ratio (and must not crash the record's schema)
  expect(pairedRatio([0, 0, 0, 1, 1], [1, 1, 1, 1, 1])).toBeNull();
  expect(buildRecordWith({ candidate: { warmup: [0, 0], samples: [0, 0, 0, 1, 1] }, baseline: { warmup: [1, 1], samples: [1, 1, 1, 1, 1] } }).ratio).toBeNull();
});

test('iterations alternate which toolchain goes first', () => {
  expect(iterationOrder(0, true)).toEqual(['candidate', 'baseline']);
  expect(iterationOrder(1, true)).toEqual(['baseline', 'candidate']);
  expect(iterationOrder(2, true)).toEqual(['candidate', 'baseline']);
  expect(iterationOrder(3, false)).toEqual(['candidate']);
});

test('measureInterleaved: 7 iterations, warmups dropped, candidate and baseline interleaved', async () => {
  const calls: string[] = [];
  let t = 0;
  const r = await measureInterleaved(async (role: Role, i) => {
    calls.push(`${role[0]}${i}`);
    return role === 'candidate' ? 100 + i : 50 + (t++);
  }, { baseline: true });
  expect(calls).toEqual(['c0', 'b0', 'b1', 'c1', 'c2', 'b2', 'b3', 'c3', 'c4', 'b4', 'b5', 'c5', 'c6', 'b6']);
  expect(r.candidate.warmup).toEqual([100, 101]);
  expect(r.candidate.samples).toEqual([102, 103, 104, 105, 106]);
  expect(r.baseline!.warmup).toEqual([50, 51]);
  expect(r.baseline!.samples).toEqual([52, 53, 54, 55, 56]);
  expect(r.baselineError).toBeUndefined();
});

test('a failing baseline drops the baseline; a failing candidate fails the benchmark', async () => {
  const r = await measureInterleaved(async (role, i) => {
    if (role === 'baseline' && i === 3) throw new Error('old release cannot do this\nmore');
    return 1;
  }, { baseline: true });
  expect(r.baseline).toBeUndefined();
  expect(r.baselineError).toBe('iteration 4: old release cannot do this');
  expect(r.candidate.samples).toHaveLength(MEASURED_RUNS);
  await expect(measureInterleaved(async (role) => (role === 'candidate' ? Promise.reject(new Error('boom')) : 1), { baseline: true })).rejects.toThrow('boom');
  await expect(measureInterleaved(async () => -1, { baseline: false })).rejects.toThrow(/not a duration/);
  // a baseline that returns garbage, or rejects with a non-Error, only loses the baseline
  const nan = await measureInterleaved(async (role) => (role === 'baseline' ? Number.NaN : 1), { baseline: true });
  expect(nan.baseline).toBeUndefined();
  expect(nan.baselineError).toBe('iteration 1: baseline iteration 1: not a duration: NaN');
  const odd = await measureInterleaved(async (role) => (role === 'baseline' ? Promise.reject({ code: 1 }) : 1), { baseline: true });
  expect(odd.baselineError).toBe('iteration 1: [object Object]');
  const str = await measureInterleaved(async (role) => (role === 'baseline' ? Promise.reject('exit 3\nmore') : 1), { baseline: true });
  expect(str.baselineError).toBe('iteration 1: exit 3');
  const solo = await measureInterleaved(async () => 5, { baseline: false });
  expect(solo.baseline).toBeUndefined();
  expect(solo.candidate.samples).toEqual([5, 5, 5, 5, 5]);
});

// ── the gate ────────────────────────────────────────────────────

test('the runner class: the env var, else local (unknown under CI)', () => {
  expect(runnerClass({ [RUNNER_CLASS_ENV]: 'github-hosted' })).toBe('github-hosted');
  expect(runnerClass({})).toBe('local');
  expect(runnerClass({ CI: 'true' })).toBe('unknown');
  expect(runnerClass({ CI: '' })).toBe('unknown');
  expect(() => runnerClass({ [RUNNER_CLASS_ENV]: 'Big Runner' })).toThrow();
});

test('the gate: at most 1.5x the previous release on a gated target; report-only otherwise', () => {
  const gate = (target: Parameters<typeof evaluateGate>[0]['target'], ratio: number | null) => evaluateGate({ target, ratio, thresholds: LIMIT });
  for (const target of GATED_TARGETS) {
    expect(gate(target, 1.5)).toMatchObject({ state: 'pass', ratio: 1.5, limit: 1.5 });
    expect(gate(target, 1.51)).toMatchObject({ state: 'breach', reason: "breach: 1.510x the previous release's time, limit 1.5x" });
    // nothing to compare with: report-only, never a pass
    expect(gate(target, null)).toMatchObject({ state: 'report-only', ratio: null, reason: 'no ratio: the previous release was not measured' });
  }
  for (const target of ['macos-x86_64', 'windows-x86_64'] as const) {
    expect(gate(target, 100).state).toBe('report-only');
    expect(gate(target, 100).reason).toBe(`${target} is report-only (gated: linux-x86_64, macos-arm64)`);
  }
});

test('a real slowdown is caught, and a slow runner is not one', async () => {
  // `runner(i)` slows whatever runs in iteration i, as a shared runner does; the candidate also
  // takes `times` as long as the previous release.
  const gateOf = async (times: number, runner: (i: number) => number) => {
    const r = await measureInterleaved(async (role, i) => 100 * runner(i) * (role === 'candidate' ? times : 1), { baseline: true });
    return buildRecordWith(r).gate.state;
  };
  const steady = () => 1;
  const noisy = (i: number) => [1, 1, 3, 1, 5, 2, 4][i]!;
  for (const runner of [steady, noisy]) {
    expect(await gateOf(1, runner)).toBe('pass');
    expect(await gateOf(1.45, runner)).toBe('pass');
    expect(await gateOf(1.6, runner)).toBe('breach');
    expect(await gateOf(3, runner)).toBe('breach');
  }
  // One or two slow candidate runs out of five do not decide it (the median); three do.
  const spikes = (n: number) => buildRecordWith({ candidate: { warmup: [1, 1], samples: [1, 1, 1, 1, 1].map((x, i) => (i < n ? 9 : x)) }, baseline: { warmup: [1, 1], samples: [1, 1, 1, 1, 1] } }).gate.state;
  expect([spikes(1), spikes(2), spikes(3)]).toEqual(['pass', 'pass', 'breach']);
});

// ── the thresholds file ────────────────────────────────────────────────────

test('bench/thresholds.toml holds one limit, and refuses a missing, meaningless or unknown one', () => {
  expect(parseThresholds('ratio_limit = 1.2\n')).toEqual({ ratio_limit: 1.2 });
  // an empty file must not silently leave every benchmark ungated
  expect(() => parseThresholds('')).toThrow();
  for (const v of ['1.0', '0', '-1', 'inf', 'nan', '"1.5"']) expect(() => parseThresholds(`ratio_limit = ${v}\n`), v).toThrow();
  expect(() => parseThresholds('ratio_limit = 1.5\n[threshold."lsp.hover"]\nlinux-x86_64 = 40\n')).toThrow();
});

// ── records, and the trusted re-check ──────────────────────────────────────

const buildRecordWith = (r: Parameters<typeof buildRecord>[0]['runs'], over: Partial<Parameters<typeof buildRecord>[0]> = {}) =>
  buildRecord({ benchmark: 'compile.cold', measures: 'x', target: 'linux-x86_64', runnerClass: 'local', versions: { candidate: 'c', baseline: 'b' }, runs: r, thresholds: LIMIT, ...over });

const runs = { candidate: { warmup: [9, 9], samples: [10, 30, 20, 50, 40] }, baseline: { warmup: [8, 8], samples: [10, 10, 10, 10, 10] } };
const rec = (over: Partial<Parameters<typeof buildRecord>[0]> = {}) =>
  buildRecord({
    benchmark: 'compile.cold',
    measures: 'build --force of hello_web, offline',
    target: 'linux-x86_64',
    runnerClass: 'github-hosted',
    versions: { candidate: 'beamtalk 0.7.0', baseline: 'beamtalk 0.6.0' },
    runs,
    thresholds: LIMIT,
    ...over,
  });

test('a record carries both sides, the paired ratio and the gate', () => {
  const r = rec();
  expect(r.candidate).toMatchObject({ version: 'beamtalk 0.7.0', p50: 30, p75: 40, p95: 50, warmup: [9, 9] });
  expect(r.baseline).toMatchObject({ version: 'beamtalk 0.6.0', p50: 10 });
  expect(r.ratio).toBe(3);
  expect(r.gate).toMatchObject({ state: 'breach', ratio: 3, limit: 1.5 });
  const solo = rec({ runs: { candidate: runs.candidate, baselineError: 'iteration 2: nope' } });
  expect(solo.baseline).toBeNull();
  expect(solo.ratio).toBeNull();
  expect(solo.gate.state).toBe('report-only');
  expect(solo.baselineNote).toBe('the baseline failed: iteration 2: nope');
  expect(rec({ runs: { candidate: runs.candidate }, baselineNote: 'no previous stable release' }).baselineNote).toBe('no previous stable release');
  const gated = rec({ runs: { candidate: runs.candidate, baseline: { warmup: [8, 8], samples: [10, 30, 20, 50, 40] } } });
  expect(gated.gate).toMatchObject({ state: 'pass', ratio: 1, limit: 1.5 });
  // measured baseline runs without the baseline's version are a caller bug, not "no baseline"
  expect(() => rec({ versions: { candidate: 'beamtalk 0.7.0' } })).toThrow(/no baseline version/);
});

test('the report job recomputes an untrusted record against its own limit', () => {
  const trusted = { target: 'linux-x86_64' as const, runnerClass: 'github-hosted', thresholds: LIMIT };
  // A record that says it passed: the samples give 3x, so the recomputed gate is a breach.
  const lied = { ...rec(), ratio: 1, gate: { ...rec().gate, ratio: 1, state: 'pass', reason: 'fine' } };
  const v = verifyRecord(JSON.parse(JSON.stringify(lied)), trusted);
  expect(v.record.gate.state).toBe('breach');
  expect(v.record.ratio).toBe(3);
  expect(v.problems).toEqual(["gate: the record says pass, recomputed breach (breach: 3.000x the previous release's time, limit 1.5x)"]);
  // A record that lies about its p75 is corrected from its samples.
  const lying = { ...rec(), candidate: { ...rec().candidate, p75: 1 } };
  const w = verifyRecord(lying, trusted);
  expect(w.record.candidate.p75).toBe(40);
  expect(w.problems).toContain('candidate: p75 is 1, the samples give 40');
  // Too few runs, or the wrong target, is reported.
  const short = { ...rec(), candidate: { ...rec().candidate, samples: [1, 2, 3], p50: 2, p75: 3, p95: 3 } };
  expect(verifyRecord(short, trusted).problems).toContain('candidate: 3 measured runs, expected 5');
  // ...and where the gate applies, a record with too few runs cannot pass, however fast it looks:
  // on the candidate's side, the baseline's, or both.
  const few = { warmup: [], samples: [5], p50: 5, p75: 5, p95: 5 };
  const dropped = { ...rec(), candidate: { ...rec().candidate, ...few } };
  const droppedBase = { ...rec(), baseline: { ...rec().baseline!, ...few } };
  const droppedBoth = { ...dropped, baseline: droppedBase.baseline };
  for (const [r, who] of [[dropped, 'candidate'], [droppedBase, 'baseline'], [droppedBoth, 'candidate and the baseline']] as const) {
    const d = verifyRecord(r, trusted);
    expect(d.record.gate.state, who).toBe('breach');
    expect(d.record.gate.reason).toBe(`invalid record: the ${who} needs 2 warmup and 5 measured runs`);
  }
  // ...also with no baseline to compare with
  expect(verifyRecord({ ...dropped, baseline: null }, trusted).record.gate.state).toBe('breach');
  // A record that dropped its baseline has no ratio: report-only, never a pass.
  const hidden = { ...rec(), baseline: null, baselineNote: 'none', ratio: 1 };
  expect(verifyRecord(hidden, trusted).record).toMatchObject({ ratio: null, gate: { state: 'report-only' } });
  // on a report-only target it stays report-only (the count problems are still reported)
  expect(verifyRecord(dropped, { ...trusted, target: 'windows-x86_64' }).record.gate.state).toBe('report-only');
  expect(verifyRecord(rec(), { ...trusted, target: 'macos-arm64' }).problems).toContain('recorded on linux-x86_64, but the leg is macos-arm64');
  // Not a record at all: Zod refuses it.
  expect(() => verifyRecord({ benchmark: 'compile.cold' }, trusted)).toThrow();
  expect(() => verifyRecord({ ...rec(), extra: 1 }, trusted)).toThrow();
});

test('a record is valid only with the method\'s run counts; the report job still turns a short one into a breach', async () => {
  const { BenchRecord } = await import('../../schemas/index.ts');
  const ok = JSON.parse(JSON.stringify(rec()));
  expect(() => BenchRecord.parse(ok)).not.toThrow();
  const withSide = (patch: Record<string, unknown>) => ({ ...ok, candidate: { ...ok.candidate, ...patch } });
  // samples: exactly MEASURED_RUNS
  expect(() => BenchRecord.parse(withSide({ samples: [1, 2, 3], p50: 2, p75: 3, p95: 3 }))).toThrow(/exactly 5 measured runs/);
  expect(() => BenchRecord.parse(withSide({ samples: [...ok.candidate.samples, 1] }))).toThrow(/exactly 5 measured runs/);
  // warmup: exactly WARMUP_RUNS
  expect(() => BenchRecord.parse(withSide({ warmup: [] }))).toThrow(/exactly 2 warmup runs/);
  expect(() => BenchRecord.parse(withSide({ warmup: [1, 2, 3] }))).toThrow(/exactly 2 warmup runs/);
  // the baseline's side too
  expect(() => BenchRecord.parse({ ...ok, baseline: { ...ok.candidate, samples: [1] } })).toThrow(/exactly 5 measured runs/);
});

// ── BT-5657: the bench fixture only sends selectors Beamtalk's String defines ──────────────

test('cluster.send names its peer with String asAtom: Beamtalk has no String asSymbol (BT-5657)', () => {
  // `asSymbol` is a Pharo selector; Beamtalk's String converts with `asAtom` (stdlib
  // string.bt; docs/stdlib-implementation-status.md lists `asSymbol` as not defined). With
  // it, every candidate's `rpc "Bench clusterSend"` failed "String does not understand
  // 'asSymbol'" (nightly 0.6.0-nightly+fe5c138, and edge c813cd8 by hand).
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'fixtures', 'bench_app', 'src', 'bench.bt'), 'utf8');
  expect(src).not.toMatch(/\basSymbol\b/);
  const clusterSend = /class clusterSend =>\n([\s\S]*?)\n\n/.exec(src)?.[1] ?? '';
  expect(clusterSend).toContain('(Node named: (System getEnv: "BENCH_PEER") asAtom) unwrap');
});

// ── BT-7254: more measured runs where five pairs are too few ─────────────────────────────

test('release.start and actor.throughput take 15 measured runs on macos-arm64, everything else 5 (BT-7254)', () => {
  expect(MORE_MEASURED_RUNS).toEqual({ 'macos-arm64': { 'release.start': 15, 'actor.throughput': 15 } });
  for (const target of ['linux-x86_64', 'macos-arm64', 'macos-x86_64', 'windows-x86_64'] as const) {
    for (const b of BENCHMARKS) {
      const more = target === 'macos-arm64' && (b === 'release.start' || b === 'actor.throughput');
      expect(measuredRuns(b, target), `${b} on ${target}`).toBe(more ? 15 : MEASURED_RUNS);
    }
  }
  // the tripwire watches the new constant, the whole of it
  const src = readFileSync(join(ROOT, BENCH_FILE), 'utf8');
  const watched = benchConstants(src).get('MORE_MEASURED_RUNS');
  expect(watched).toContain("'release.start':15");
  expect(benchConstants(src.replace("'actor.throughput': 15", "'actor.throughput': 3")).get('MORE_MEASURED_RUNS')).not.toBe(watched);
});

test('with 15 measured runs both toolchains run 17 times, alternating, and the record needs all 15 (BT-7254)', async () => {
  const calls: string[] = [];
  const runs15 = await measureInterleaved(async (role, i) => (calls.push(`${role[0]}${i}`), 100 + i), { baseline: true, measured: 15 });
  expect(calls).toHaveLength(2 * (WARMUP_RUNS + 15));
  expect(calls.slice(0, 4)).toEqual(['c0', 'b0', 'b1', 'c1']);
  expect(calls.slice(-2)).toEqual(['c16', 'b16']);
  expect(runs15.candidate.samples).toHaveLength(15);
  expect(runs15.baseline).toEqual(runs15.candidate);

  const mac = { benchmark: 'release.start' as const, target: 'macos-arm64' as const };
  const trusted = { target: 'macos-arm64' as const, runnerClass: 'github-hosted', thresholds: LIMIT };
  const r = rec({ ...mac, runs: runs15 });
  expect(verifyRecord(r, trusted)).toMatchObject({ problems: [], record: { ratio: 1, gate: { state: 'pass', limit: 1.5 } } });
  // five runs are not enough there, on either side, and 15 are too many anywhere else
  expect(() => rec(mac)).toThrow(/release\.start on macos-arm64 has exactly 15 measured runs/);
  expect(() => rec({ runs: runs15 })).toThrow(/exactly 5 measured runs/);
  expect(() => rec({ ...mac, target: 'linux-x86_64', runs: runs15 })).toThrow(/exactly 5 measured runs/);
  // the report job counts by its own target: a job that dropped its slow runs cannot pass
  const five = { samples: [1, 1, 1, 1, 1], p50: 1, p75: 1, p95: 1 };
  for (const [short, who] of [
    [{ ...r, candidate: { ...r.candidate, ...five } }, 'candidate'],
    [{ ...r, baseline: { ...r.baseline!, ...five } }, 'baseline'],
  ] as const) {
    const v = verifyRecord(short, trusted);
    expect(v.record.gate).toMatchObject({ state: 'breach', reason: `invalid record: the ${who} needs 2 warmup and 15 measured runs` });
    expect(v.problems).toContain(`${who}: 5 measured runs, expected 15`);
  }
  expect(verifyRecord({ ...r, target: 'linux-x86_64', candidate: { ...r.candidate, ...five }, baseline: { ...r.baseline!, ...five } }, trusted).record.gate.state).toBe('breach');
});
