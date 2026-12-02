// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The perf method (lib/bench.ts, BT-5321) tested hermetically: the run counts, the
// nearest-rank percentiles, the interleaved paired ratio, the gate formula, the
// multiplier override (honoured locally, ignored under CI), the thresholds file, the
// trusted re-check of an untrusted record, and that the governance tripwire watches the
// method's constants.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BENCHMARKS,
  CALIBRATION_HEADROOM,
  GATE_PERCENTILE,
  GATED_TARGETS,
  MEASURED_RUNS,
  MULTIPLIER_ENV,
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
  proposeThreshold,
  resolveMultiplier,
  runnerClass,
  verifyRecord,
  type Role,
} from '../../lib/bench.ts';
import { benchConstants, BENCH_FILE } from '../../scripts/governance/rules.ts';
import type { ThresholdsFile } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const NONE: ThresholdsFile = { multiplier: {}, threshold: {} };
const SET: ThresholdsFile = { multiplier: { 'github-hosted': 1.5, local: 2 }, threshold: { 'compile.cold': { 'linux-x86_64': 1000, 'macos-x86_64': 10 } } };

// ── the method ─────────────────────────────────────────────────────────────

test('the method is 2 warmup + 5 measured runs, p50/p75/p95, gated on p75 on linux-x86_64 and macos-arm64', () => {
  expect(WARMUP_RUNS).toBe(2);
  expect(MEASURED_RUNS).toBe(5);
  expect(REPORT_PERCENTILES).toEqual([50, 75, 95]);
  expect(GATE_PERCENTILE).toBe(75);
  expect(CALIBRATION_HEADROOM).toBe(1.25);
  expect([...GATED_TARGETS]).toEqual(['linux-x86_64', 'macos-arm64']);
  expect(MULTIPLIER_ENV).toBe('BEAMTALK_UAT_BENCH_MULTIPLIER');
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
  for (const name of ['WARMUP_RUNS', 'MEASURED_RUNS', 'REPORT_PERCENTILES', 'GATE_PERCENTILE', 'CALIBRATION_HEADROOM', 'GATED_TARGETS', 'MULTIPLIER_ENV', 'RUNNER_CLASS_ENV', 'BENCHMARKS', 'THRESHOLDS_TOML']) {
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

// ── multiplier and gate ────────────────────────────────────────────────────

test('BEAMTALK_UAT_BENCH_MULTIPLIER is honoured locally and ignored when CI is set', () => {
  expect(resolveMultiplier(SET, 'local', { [MULTIPLIER_ENV]: '3' })).toEqual({ value: 3, source: 'env' });
  expect(resolveMultiplier(SET, 'local', {})).toEqual({ value: 2, source: 'thresholds' });
  const ci = resolveMultiplier(SET, 'github-hosted', { CI: 'true', [MULTIPLIER_ENV]: '100' });
  expect(ci.value).toBe(1.5);
  expect(ci.source).toBe('thresholds');
  expect(ci.note).toMatch(/ignored when CI is set/);
  // ...even when the file has no multiplier for the class: no gate, never the override
  const none = resolveMultiplier(NONE, 'github-hosted', { CI: '1', [MULTIPLIER_ENV]: '100' });
  expect(none.value).toBeUndefined();
  // the real cause (no calibration yet) is kept next to the ignored override
  expect(none.note).toBe(`no [multiplier] for runner class "github-hosted"; ${MULTIPLIER_ENV} is ignored when CI is set`);
  // CI counts as set whatever its value: an empty or "false" CI cannot re-enable the override
  for (const CI of ['', 'false', '0']) expect(resolveMultiplier(SET, 'local', { CI, [MULTIPLIER_ENV]: '100' }).value, `CI=${JSON.stringify(CI)}`).toBe(2);
  expect(resolveMultiplier(NONE, 'local', {})).toEqual({ source: 'none', note: 'no [multiplier] for runner class "local"' });
  expect(() => resolveMultiplier(SET, 'local', { [MULTIPLIER_ENV]: 'lots' })).toThrow(MULTIPLIER_ENV);
  expect(() => resolveMultiplier(SET, 'local', { [MULTIPLIER_ENV]: '0' })).toThrow();
});

test('the runner class: the env var, else local (unknown under CI)', () => {
  expect(runnerClass({ [RUNNER_CLASS_ENV]: 'github-hosted' })).toBe('github-hosted');
  expect(runnerClass({})).toBe('local');
  expect(runnerClass({ CI: 'true' })).toBe('unknown');
  expect(runnerClass({ CI: '' })).toBe('unknown');
  expect(() => runnerClass({ [RUNNER_CLASS_ENV]: 'Big Runner' })).toThrow();
});

test('the gate: p75 <= threshold x multiplier on a gated target; report-only otherwise', () => {
  const m = { value: 1.5, source: 'thresholds' as const };
  const pass = evaluateGate({ benchmark: 'compile.cold', target: 'linux-x86_64', observed: 1500, thresholds: SET, multiplier: m });
  expect(pass).toMatchObject({ state: 'pass', percentile: 75, observed: 1500, threshold: 1000, multiplier: 1.5, limit: 1500 });
  const breach = evaluateGate({ benchmark: 'compile.cold', target: 'linux-x86_64', observed: 1500.5, thresholds: SET, multiplier: m });
  expect(breach.state).toBe('breach');
  expect(breach.reason).toMatch(/^breach: p75 1501 ms vs 1000 ms x 1.5/);
  // The record's gate judges the GATE_PERCENTILE of the measured runs (4th of 5), not the median.
  const gated = buildRecordWith({ candidate: { warmup: [1, 1], samples: [100, 100, 100, 1001, 1001] } }, { thresholds: SET, multiplier: { value: 1, source: 'thresholds' } });
  expect(gated.candidate.p50).toBe(100);
  expect(gated.gate).toMatchObject({ state: 'breach', observed: 1001 });
  // A threshold on a report-only target never gates, however far over it is.
  const mac = evaluateGate({ benchmark: 'compile.cold', target: 'macos-x86_64', observed: 1e6, thresholds: SET, multiplier: m });
  expect(mac.state).toBe('report-only');
  expect(mac.reason).toMatch(/macos-x86_64 is report-only/);
  expect(evaluateGate({ benchmark: 'compile.cold', target: 'windows-x86_64', observed: 1e6, thresholds: SET, multiplier: m }).state).toBe('report-only');
  // No threshold, or no multiplier: report-only, with the reason.
  const unset = evaluateGate({ benchmark: 'compile.warm', target: 'macos-arm64', observed: 1e6, thresholds: SET, multiplier: m });
  expect(unset).toMatchObject({ state: 'report-only' });
  expect(unset.reason).toMatch(/no threshold for compile.warm on macos-arm64/);
  const nomult = evaluateGate({ benchmark: 'compile.cold', target: 'linux-x86_64', observed: 1e6, thresholds: SET, multiplier: { source: 'none', note: 'no [multiplier] for runner class "x"' } });
  expect(nomult).toMatchObject({ state: 'report-only', reason: 'no [multiplier] for runner class "x"' });
});

test('calibration proposes the observed p75 x 1.25, rounded up', () => {
  expect(proposeThreshold([800, 1000, 900, 1100, 950, 1000, 990, 1020, 870, 940])).toBe(1250);
  expect(proposeThreshold([101])).toBe(127);
});

// ── the thresholds file ────────────────────────────────────────────────────

test('bench/thresholds.toml parses, and names only real benchmarks and targets', () => {
  const t = loadThresholds();
  for (const name of Object.keys(t.threshold)) expect(BENCHMARKS as readonly string[], name).toContain(name);
  for (const v of Object.values(t.multiplier)) expect(v).toBeGreaterThan(0);
});

test('the thresholds file refuses an unknown benchmark, a bad target, and a non-positive value', () => {
  const ok = parseThresholds('[multiplier]\ngithub-hosted = 1.2\n[threshold."lsp.hover"]\nlinux-x86_64 = 40\n');
  expect(ok.threshold['lsp.hover']).toEqual({ 'linux-x86_64': 40 });
  expect(() => parseThresholds('[threshold."lsp.hovr"]\nlinux-x86_64 = 40\n')).toThrow(/not a benchmark/);
  expect(() => parseThresholds('[threshold."lsp.hover"]\nlinux-arm64 = 40\n')).toThrow();
  expect(() => parseThresholds('[threshold."lsp.hover"]\nlinux-x86_64 = 0\n')).toThrow();
  expect(() => parseThresholds('[multiplier]\ngithub-hosted = -1\n')).toThrow();
  expect(() => parseThresholds('[thresholds."lsp.hover"]\nlinux-x86_64 = 1\n')).toThrow();
});

// ── records, and the trusted re-check ──────────────────────────────────────

const buildRecordWith = (r: Parameters<typeof buildRecord>[0]['runs'], over: Partial<Parameters<typeof buildRecord>[0]> = {}) =>
  buildRecord({ benchmark: 'compile.cold', measures: 'x', target: 'linux-x86_64', runnerClass: 'local', versions: { candidate: 'c', baseline: 'b' }, runs: r, thresholds: NONE, multiplier: { source: 'none' }, ...over });

const runs = { candidate: { warmup: [9, 9], samples: [10, 30, 20, 50, 40] }, baseline: { warmup: [8, 8], samples: [10, 10, 10, 10, 10] } };
const rec = (over: Partial<Parameters<typeof buildRecord>[0]> = {}) =>
  buildRecord({
    benchmark: 'compile.cold',
    measures: 'build --force of hello_web, offline',
    target: 'linux-x86_64',
    runnerClass: 'github-hosted',
    versions: { candidate: 'beamtalk 0.7.0', baseline: 'beamtalk 0.6.0' },
    runs,
    thresholds: NONE,
    multiplier: { source: 'none' },
    ...over,
  });

test('a record carries both sides, the paired ratio and the gate', () => {
  const r = rec();
  expect(r.candidate).toMatchObject({ version: 'beamtalk 0.7.0', p50: 30, p75: 40, p95: 50, warmup: [9, 9] });
  expect(r.baseline).toMatchObject({ version: 'beamtalk 0.6.0', p50: 10 });
  expect(r.ratio).toBe(3);
  expect(r.gate.state).toBe('report-only');
  const solo = rec({ runs: { candidate: runs.candidate, baselineError: 'iteration 2: nope' } });
  expect(solo.baseline).toBeNull();
  expect(solo.ratio).toBeNull();
  expect(solo.baselineNote).toBe('the baseline failed: iteration 2: nope');
  expect(rec({ runs: { candidate: runs.candidate }, baselineNote: 'no previous stable release' }).baselineNote).toBe('no previous stable release');
  const gated = rec({ thresholds: SET, multiplier: { value: 1, source: 'thresholds' } });
  expect(gated.gate).toMatchObject({ state: 'pass', limit: 1000 });
  // measured baseline runs without the baseline's version are a caller bug, not "no baseline"
  expect(() => rec({ versions: { candidate: 'beamtalk 0.7.0' } })).toThrow(/no baseline version/);
});

test('the report job recomputes an untrusted record against its own thresholds', () => {
  const trusted = { target: 'linux-x86_64' as const, runnerClass: 'github-hosted', thresholds: { ...SET, threshold: { 'compile.cold': { 'linux-x86_64': 20 } } }, multiplier: { value: 1, source: 'thresholds' as const } };
  // An honest report-only record, judged with a threshold the job knows: the recomputed gate is a breach.
  const v = verifyRecord(JSON.parse(JSON.stringify(rec())), trusted);
  expect(v.record.gate.state).toBe('breach');
  expect(v.problems).toEqual(['gate: the record says report-only, recomputed breach (breach: p75 40.0 ms vs 20.0 ms x 1 (thresholds) = 20.0 ms)']);
  // A record that lies about its p75 is corrected from its samples.
  const lying = { ...rec(), candidate: { ...rec().candidate, p75: 1 } };
  const w = verifyRecord(lying, { ...trusted, thresholds: NONE });
  expect(w.record.candidate.p75).toBe(40);
  expect(w.problems).toContain('candidate: p75 is 1, the samples give 40');
  // Too few runs, or the wrong target, is reported.
  const short = { ...rec(), candidate: { ...rec().candidate, samples: [1, 2, 3], p50: 2, p75: 3, p95: 3 } };
  expect(verifyRecord(short, { ...trusted, thresholds: NONE }).problems).toContain('candidate: 3 measured runs, expected 5');
  // ...and where the gate applies, a record with too few runs cannot pass, however fast it looks.
  const dropped = { ...rec(), candidate: { ...rec().candidate, warmup: [], samples: [5], p50: 5, p75: 5, p95: 5 } };
  const d = verifyRecord(dropped, trusted);
  expect(d.record.gate.state).toBe('breach');
  expect(d.record.gate.reason).toMatch(/^invalid record/);
  // on a report-only target it stays report-only (the count problems are still reported)
  expect(verifyRecord(dropped, { ...trusted, target: 'windows-x86_64' }).record.gate.state).toBe('report-only');
  expect(verifyRecord(rec(), { ...trusted, target: 'macos-arm64', thresholds: NONE }).problems).toContain('recorded on linux-x86_64, but the leg is macos-arm64');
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
