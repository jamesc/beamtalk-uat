// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The perf layer's plumbing (BT-5321) tested hermetically: the perf legs (one per target,
// never edge), the previous stable release, perf.yml's isolation (ADR § 7), the trusted
// report (it recomputes every gate; a breach is a `performance` red that blocks only once
// graduated), the run verdict, triage, the benchmark runner, sides and the REPL timings.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { BENCHMARKS, buildRecord, GATED_TARGETS, loadThresholds } from '../../lib/bench.ts';
import { classify } from '../../lib/classify.ts';
import { runVerdict } from '../../lib/gate-result.ts';
import { UatEnv } from '../../lib/env.ts';
import { Uat } from '../../lib/index.ts';
import { benchmarksOfPart, buildPerfReport, CI_RUNNER_CLASS, mergePerfParts, PERF_FILE, perfArtifact, perfArtifactDir, perfTriageLegs, testIdFor, type PerfLegInput } from '../../lib/perf-report.ts';
import { baselineUnavailable, CLUSTER_SEND_BASELINE_SINCE, loadBaseline, prepareBaseline, replTimings, runBenchmark, Side, waitForFewer } from '../../lib/perf.ts';
import { findProcessesMentioning, sleep, Transcript } from '../../lib/proc.ts';
import { runInPty } from '../../lib/pty.ts';
import { buildPerfMatrix, j9Cadence, previousStable, type MatrixLeg } from '../../lib/resolve.ts';
import { hostTarget, ISOLATED_SUITES, LISTED_PROJECTS, loadTargets, parseTargets, PERF_PARTS, PERF_PROJECT, PERF_SOLO_BENCHMARKS, THIRDPARTY_TAG } from '../../lib/targets.ts';
import { extractReds } from '../../lib/triage.ts';
import type { Manifest, ThresholdsFile } from '../../schemas/index.ts';
import { asBlocking, asIncubating, graduatingIds } from './incubating.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
const noComments = (s: string) => s.replace(/^\s*#.*$/gm, '');
const ALL = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b', 'macos-x86_64': 'c', 'windows-x86_64': 'd' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
const realTargets = readFileSync(join(ROOT, 'targets.toml'), 'utf8');

// ── the legs ───────────────────────────────────────────────────────────────

test('perf: linux and macos-arm64 on every nightly; every target on a release candidate and weekly; never edge', () => {
  // BT-5891: each target runs one job per part; `rest` is the target's own leg.
  const legs = (c: Parameters<typeof buildPerfMatrix>[1]) => buildPerfMatrix(ALL, c).filter((l) => l.part === 'rest').map((l) => `${l.target}/${l.otp_role}`);
  expect(legs('nightly')).toEqual(['linux-x86_64/min', 'macos-arm64/max']);
  for (const c of ['release', 'weekly'] as const) expect(legs(c)).toEqual(['linux-x86_64/min', 'macos-arm64/max', 'macos-x86_64/min', 'windows-x86_64/max']);
  expect(legs('edge-hourly')).toEqual([]);
  expect(legs(undefined)).toEqual([]);
  // An edge publish to the gate has no cadence, so no perf legs.
  expect(buildPerfMatrix(ALL, j9Cadence({ eventName: 'repository_dispatch', channel: 'edge' }))).toEqual([]);
  // Unsharded jobs, the perf tag only, named for the report.
  for (const l of buildPerfMatrix(ALL, 'weekly')) {
    expect(l).toMatchObject({ grep: '@perf', suite: 'perf', shard: 1, shards: 1 });
    const base = `Perf · ${l.target} · OTP ${l.otp}`;
    expect(l.name).toBe(l.part === 'rest' ? base : `${base} · ${PERF_SOLO_BENCHMARKS[l.part as 'new-build' | 'eval-rtt']}`);
  }
  // A target with no archive is skipped.
  expect([...new Set(buildPerfMatrix({ ...ALL, toolchains: { 'linux-x86_64': 'a' } } as unknown as Manifest, 'weekly').map((l) => l.target))]).toEqual(['linux-x86_64']);
});

test('BT-5891: every target runs three jobs: the twelve quick benchmarks, lifecycle.new_build_test alone, repl.eval_rtt alone', () => {
  expect(PERF_PARTS).toEqual(['rest', 'new-build', 'eval-rtt']);
  expect(PERF_SOLO_BENCHMARKS).toEqual({ 'new-build': 'lifecycle.new_build_test', 'eval-rtt': 'repl.eval_rtt' });
  for (const c of ['nightly', 'release', 'weekly'] as const) {
    const all = buildPerfMatrix(ALL, c);
    const targets = [...new Set(all.map((l) => l.target))];
    expect(all.map((l) => `${l.target}/${l.part}`)).toEqual(targets.flatMap((t) => PERF_PARTS.map((p) => `${t}/${p}`)));
  }
  // Every benchmark is measured by exactly one part, and the method (lib/bench.ts) is untouched.
  const covered = PERF_PARTS.flatMap((p) => benchmarksOfPart(p));
  expect([...covered].sort()).toEqual([...BENCHMARKS].sort());
  expect(benchmarksOfPart('rest')).toHaveLength(12);
  expect(benchmarksOfPart('rest')).not.toContain('lifecycle.new_build_test');
  expect(benchmarksOfPart('rest')).not.toContain('repl.eval_rtt');
  // `rest` keeps the artifact name it always had; a solo part's name carries its part.
  const [rest, newBuild, evalRtt] = buildPerfMatrix(ALL, 'weekly');
  expect([perfArtifact(rest!), perfArtifact(newBuild!), perfArtifact(evalRtt!)]).toEqual(['perf-report-linux-x86_64-otpmin', 'perf-report-linux-x86_64-otpmin-new-build', 'perf-report-linux-x86_64-otpmin-eval-rtt']);
});

test('targets.toml refuses a perf leg on edge, or a sharded one', () => {
  const add = (leg: string) => realTargets.replace('[[perf.leg]]\ntarget = "linux-x86_64"', `[[perf.leg]]\n${leg}\n\n[[perf.leg]]\ntarget = "linux-x86_64"`);
  expect(() => parseTargets(add('target = "linux-x86_64"\notp = "max"\ncadences = ["edge-hourly"]'))).toThrow(/edge runs skip perf/);
  expect(() => parseTargets(add('target = "linux-x86_64"\notp = "max"\ncadences = ["nightly"]\nshards = 2'))).toThrow(/one dedicated job per target/);
});

test('the previous stable release is the highest stable tag older than the candidate', () => {
  const tags = ['v0.4.0', 'v0.6.0', 'v0.5.2', 'v0.10.0-rc.1', 'nightly', 'edge', 'v0.5.10'];
  expect(previousStable('0.7.0', tags)).toBe('v0.6.0');
  expect(previousStable('0.7.0-edge+abc', tags)).toBe('v0.6.0');
  // the weekly run on `latest`: the release before it
  expect(previousStable('v0.6.0', tags)).toBe('v0.5.10');
  expect(previousStable('0.6.0-nightly.20261130', tags)).toBe('v0.5.10');
  expect(previousStable('0.4.0', tags)).toBeUndefined();
  expect(previousStable('1.0.0', [])).toBeUndefined();
  // a rolling selector (the manifest's version is the tag): newer than every stable release
  expect(previousStable('edge', tags)).toBe('v0.6.0');
  expect(previousStable('nightly', tags)).toBe('v0.6.0');
  expect(previousStable('edge', [])).toBeUndefined();
});

// ── isolation (ADR § 7) ────────────────────────────────────────────────────

test('perf.yml: dedicated jobs with no permissions, no secrets, no cache, data-only uploads', () => {
  const yml = noComments(WF('perf.yml'));
  expect(yml).not.toMatch(/secrets\./);
  expect(yml).toMatch(/^permissions: \{\}$/m);
  const perfJob = /\n  perf:\n([\s\S]*?)\n  report:\n/.exec(yml)![1]!;
  expect(perfJob).toContain('permissions: {}');
  expect(perfJob).not.toContain('cache:');
  expect(perfJob).toContain('persist-credentials: false');
  // runs the bench project, the perf tag only (from the matrix, via env, allow-listed), one worker
  expect(perfJob).toContain('--project=bench "${select[@]}" --workers=1');
  expect(perfJob).toContain('PERF_PART: ${{ matrix.part }}');
  expect(perfJob).toContain('SUITE_GREP: ${{ matrix.grep }}');
  expect(/case "\$SUITE_GREP" in ([^)]+)\)/.exec(perfJob)![1]).toBe(ISOLATED_SUITES.perf.grep);
  // the runner class the report judges with
  expect(perfJob).toContain(`BEAMTALK_UAT_RUNNER_CLASS: ${CI_RUNNER_CLASS}`);
  // ...and nothing that could loosen the gate
  expect(yml).not.toContain('BEAMTALK_UAT_BENCH_MULTIPLIER');
  // uploads only report data, under the name the report reads
  // (the artifact name carries the part unless it is `rest`, BT-5891)
  const nameExpr = /name: (perf-report-\$\{\{.*)/.exec(perfJob)![1]!;
  for (const leg of buildPerfMatrix(ALL, 'weekly')) {
    const name = nameExpr
      .replace('${{ matrix.target }}', leg.target)
      .replace('${{ matrix.otp_role }}', leg.otp_role)
      .replace(/\$\{\{ matrix\.part != 'rest' && format\('-\{0\}', matrix\.part\) \|\| '' \}\}/, leg.part === 'rest' ? '' : `-${leg.part}`);
    expect(name, leg.name).toBe(perfArtifact(leg));
  }
  expect(perfJob).toMatch(/path: \|\n\s+test-results\/report\.json\n\s+test-results\/junit-\*\.xml\n\s+test-results\/bench\/\*\.json\n/);
  // the report job reads them as data, with read-only contents
  const report = yml.slice(yml.indexOf('\n  report:\n'));
  expect(report).toContain('contents: read');
  expect(report).toContain('npx tsx scripts/perf-report.ts');
  expect(report).not.toContain('playwright test');
});

test('every caller of perf.yml passes no secrets; only gate.yml and ci.yml call it; no edge workflow does', () => {
  for (const f of ['gate.yml', 'ci.yml']) {
    const job = /\n  (perf|perf-edge):\n([\s\S]*?)(?=\n  [\w-]+:\n|$)/.exec(noComments(WF(f)))![2]!;
    expect(job, f).toContain('uses: ./.github/workflows/perf.yml');
    expect(job, f).not.toContain('secrets');
  }
  for (const f of ['edge-hourly.yml', 'edge-fast.yml', 'edge-hourly-macos.yml', 'fast-set.yml', 'j9.yml', 'post-promotion.yml']) {
    expect(WF(f), f).not.toContain('perf.yml');
    expect(WF(f), f).not.toContain('--project=bench');
  }
  // gate.yml runs perf only when resolve built perf legs (none on edge), and the result reads its verdict
  const gate = WF('gate.yml');
  expect(gate).toContain("needs.resolve.outputs.perf == 'true'");
  expect(gate).toContain('BASELINE_DIR: baseline');
});

test('the perf suite is an isolated suite in its own project, listed and tagged', () => {
  expect(ISOLATED_SUITES.perf).toEqual({ file: 'bench/perf.test.ts', grep: '@perf', workflow: 'perf.yml' });
  expect(PERF_FILE.startsWith(`${PERF_PROJECT}/`)).toBe(true);
  expect(LISTED_PROJECTS).toContain(PERF_PROJECT);
  const src = readFileSync(join(ROOT, 'tests', PERF_FILE), 'utf8');
  const calls = [...src.matchAll(/^test\('([^']+)', (\{[^}]*\})/gm)];
  expect(calls).toHaveLength(BENCHMARKS.length);
  for (const [, , opts] of calls) expect(opts).toBe(`{ tag: ['${ISOLATED_SUITES.perf.grep}', '${THIRDPARTY_TAG}'] }`);
});

test('every benchmark has exactly one test, listed incubating on every target', () => {
  const t = loadTargets();
  const perf = t.test.filter((x) => x.id.startsWith(`${PERF_FILE}::`));
  expect(perf).toHaveLength(BENCHMARKS.length);
  for (const b of BENCHMARKS) {
    const id = testIdFor(b, t);
    expect(id, b).toBeDefined();
    expect(perf.filter((x) => x.id.startsWith(`${PERF_FILE}::${b}: `)), b).toHaveLength(1);
  }
  for (const x of perf) {
    expect(x.status, x.id).toBe('incubating');
    expect(x.targets).toEqual(['linux-x86_64', 'macos-arm64', 'macos-x86_64', 'windows-x86_64']);
    expect(x.exclude).toEqual([]);
  }
});

// ── the trusted report ─────────────────────────────────────────────────────

const LEG: MatrixLeg = buildPerfMatrix(ALL, 'weekly')[0]!;
const LIMIT: ThresholdsFile = { ratio_limit: 1.5 };

/** The real targets.toml with every perf test `incubating`: the bot may have graduated any of them. */
const PERF_INCUBATING = asIncubating(realTargets, ...graduatingIds(realTargets, PERF_FILE));
const incubating = parseTargets(PERF_INCUBATING);
/** ...and with one of them graduated to blocking. */
const graduated = (id: string) => parseTargets(asBlocking(PERF_INCUBATING, id));

/** A report.json in Playwright's shape: every perf test with `status` (default expected). */
function perfReport(status: Partial<Record<string, 'expected' | 'unexpected'>> = {}): string {
  const specs = loadTargets()
    .test.filter((x) => x.id.startsWith(`${PERF_FILE}::`))
    .map((x) => {
      const title = x.id.split('::')[1]!;
      const b = BENCHMARKS.find((n) => title.startsWith(`${n}: `))!;
      return { title, file: PERF_FILE, tests: [{ status: status[b] ?? 'expected', results: [{ status: 'passed' }] }] };
    });
  return JSON.stringify({ suites: [{ title: PERF_FILE, file: PERF_FILE, specs }] });
}

type Samples = { warmup: number[]; samples: number[] };
const runsOf = (ms: number): Samples => ({ warmup: [ms, ms], samples: [ms, ms, ms, ms, ms] });
/** One benchmark's record: a candidate `times` as slow as a 10 ms baseline (null: no baseline). */
const recordOf = (b: (typeof BENCHMARKS)[number], times: number | null, target: 'linux-x86_64' | 'windows-x86_64' = 'linux-x86_64') =>
  buildRecord({
    benchmark: b,
    measures: 'x',
    target,
    runnerClass: CI_RUNNER_CLASS,
    versions: { candidate: 'beamtalk 0.7.0', baseline: 'beamtalk 0.6.0' },
    runs: { candidate: runsOf(times === null ? 10 : 10 * times), ...(times === null ? { baselineError: 'iteration 1: nope' } : { baseline: runsOf(10) }) },
    thresholds: LIMIT,
  });

/** Every benchmark's record, each as fast as the previous release unless `over` says otherwise. */
function records(over: Partial<Record<string, unknown>> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of BENCHMARKS) {
    const rec = over[b] ?? recordOf(b, 1);
    out[`${b}.json`] = JSON.stringify(rec);
  }
  return out;
}

test('every benchmark reported, with its ratio, limit and gate', () => {
  const r = buildPerfReport([{ leg: LEG, report: perfReport(), records: records({ 'lsp.hover': recordOf('lsp.hover', 1.4) }) }], loadTargets(), LIMIT);
  expect(r.verdict).toBe('pass');
  expect(r.complete).toBe(true);
  expect(r.breaches).toEqual([]);
  expect(r.rows).toHaveLength(14);
  expect(r.summary).toContain('| linux-x86_64 | lsp.hover | 14.0 | 14.0 | 14.0 | 10.0 (beamtalk 0.6.0) | 1.400 | 1.5 | ✅ pass |');
  // a target that never gates stays report-only, however slow the candidate
  const win = buildPerfMatrix(ALL, 'weekly').find((l) => l.target === 'windows-x86_64')!;
  const slow = Object.fromEntries(BENCHMARKS.map((b) => [`${b}.json`, JSON.stringify(recordOf(b, 3, 'windows-x86_64'))]));
  const w = buildPerfReport([{ leg: win, report: perfReport(), records: slow }], loadTargets(), LIMIT);
  expect(w.breaches).toEqual([]);
  expect(w.summary).toContain('| windows-x86_64 | lsp.hover | 30.0 | 30.0 | 30.0 | 10.0 (beamtalk 0.6.0) | 3.000 | – | report-only |');
});

test('the report job recomputes the gate: a slowdown over 1.5x is a performance red, incubating until graduated', () => {
  const hover = testIdFor('lsp.hover', loadTargets())!;
  // The perf job says its slow record passed; the report job recomputes a breach from the samples.
  const slow = recordOf('lsp.hover', 1.6);
  const lying = { ...slow, ratio: 1, gate: { ...slow.gate, ratio: 1, state: 'pass', reason: 'fine' } };
  const inputs: PerfLegInput[] = [{ leg: LEG, report: perfReport(), records: records({ 'lsp.hover': lying }) }];
  const r = buildPerfReport(inputs, incubating, LIMIT);
  const why = "breach: 1.600x the previous release's time, limit 1.5x";
  expect(r.breaches).toEqual([`[linux-x86_64] lsp.hover: ${why}`]);
  expect(r.legs[0]!.incubating_failures).toEqual([hover]);
  expect(r.legs[0]!.failure_classes![hover]).toBe('performance');
  expect(r.legs[0]!.errors).toContain(`${LEG.name}: lsp.hover: gate: the record says pass, recomputed breach (${why})`);
  // incubating: reported, never the verdict (third-party code must not block another way)
  expect(r.verdict).toBe('pass');
  // triage files it as a performance Bug: the re-serialised report carries the red
  const [t] = perfTriageLegs(inputs, r, { channel: 'release', version: '0.7.0', tag: 'v0.7.0' });
  expect(t!.dir).toBe('report-perf-linux-x86_64-otpmin');
  const reds = extractReds(t!.report as never, incubating, { target: 'linux-x86_64', otp: 'min' }, 1);
  expect(reds.map((x) => [x.test, x.cls, x.status])).toEqual([[hover, 'performance', 'incubating']]);
  // Graduated on linux, the same breach fails the verdict: a release-candidate breach blocks.
  const g = buildPerfReport(inputs, graduated(hover), LIMIT);
  expect(g.legs[0]!.blocking_failures).toEqual([hover]);
  expect(g.verdict).toBe('fail');
  expect(runVerdict({ resolve: 'success', planned: [], found: [], perf: { job: 'success', verdict: g.verdict } }).result).toBe('failure');
});

test('a blocking perf test with no ratio to judge is inconclusive, never a pass', () => {
  const hover = testIdFor('lsp.hover', loadTargets())!;
  const inputs: PerfLegInput[] = [{ leg: LEG, report: perfReport(), records: records({ 'lsp.hover': recordOf('lsp.hover', null) }) }];
  const r = buildPerfReport(inputs, graduated(hover), LIMIT);
  expect(r.breaches).toEqual([]);
  expect(r.legs[0]!.results[hover]).toBe('skipped');
  expect(r.verdict).toBe('inconclusive');
  expect(r.summary).toContain('| – (the baseline failed: iteration 1: nope) | – | 1.5 | report-only |');
  // incubating: nothing to be inconclusive about
  expect(buildPerfReport(inputs, incubating, LIMIT).verdict).toBe('pass');
  // a red of the blocking test itself still fails
  const both = buildPerfReport([{ ...inputs[0]!, report: perfReport({ 'lsp.hover': 'unexpected' }) }], graduated(hover), LIMIT);
  expect(both.verdict).toBe('fail');
});

test('the report is incomplete when a benchmark did not run or left no record, and a malformed record is an error', () => {
  const recs = records();
  delete recs['cluster.send.json'];
  recs['lsp.hover.json'] = '{"benchmark": "lsp.hover"}';
  const r = buildPerfReport([{ leg: LEG, report: perfReport(), records: recs }], incubating, LIMIT);
  expect(r.complete).toBe(false);
  expect(r.verdict).toBe('pass'); // all incubating
  const errs = r.legs[0]!.errors.join('\n');
  expect(errs).toMatch(/record lsp\.hover\.json is malformed/);
  expect(errs).toContain(`${testIdFor('cluster.send', loadTargets())} passed but wrote no record`);
  // no report at all
  const none = buildPerfReport([{ leg: LEG, records: {} }], loadTargets(), LIMIT);
  expect(none.legs[0]!.errors[0]).toMatch(/no report\.json/);
  expect(none.complete).toBe(false);
});

test('waitForFewer waits for a registration to go, keeps another side\'s, and never reads an unaskable epmd as gone', async () => {
  // this side's workspace deregisters on the third poll; the other side's stays
  let polls = 0;
  const regs = async () => (++polls < 3 ? ['beamtalk_workspace_a', 'beamtalk_workspace_b'] : ['beamtalk_workspace_b']);
  expect(await waitForFewer(regs, 2, 5, 10)).toEqual(['beamtalk_workspace_b']);
  expect(polls).toBe(3);
  // a registration that never goes: the last result, after the deadline
  const stuck = await waitForFewer(async () => ['beamtalk_workspace_a'], 1, 0.05, 10);
  expect(stuck).toEqual(['beamtalk_workspace_a']);
  // an epmd that cannot be asked is never "fewer"
  expect(await waitForFewer(async () => ['cannot check epmd: no epmd'], 1, 0.05, 10)).toHaveLength(1);
  // nothing registered before: nothing to wait for
  let calls = 0;
  await waitForFewer(async () => (calls++, []), 0, 5, 10);
  expect(calls).toBe(1);
});

test('a leg artifact is found in its own directory, or in the root when it was the only one downloaded', () => {
  const leg = { target: 'linux-x86_64', otp_role: 'min' } as const;
  const has = (paths: string[]) => (p: string) => paths.includes(p.replace(/\\/g, '/'));
  expect(perfArtifactDir('a', leg, 2, has(['a/perf-report-linux-x86_64-otpmin']))).toBe(join('a', 'perf-report-linux-x86_64-otpmin'));
  // download-artifact with a pattern that matched ONE artifact extracts it into `a` itself
  expect(perfArtifactDir('a', leg, 1, has(['a/report.json']))).toBe('a');
  expect(perfArtifactDir('a', leg, 1, has(['a/bench']))).toBe('a');
  // with several legs a file in the root is never one leg's
  expect(perfArtifactDir('a', leg, 2, has(['a/report.json']))).toBe(join('a', 'perf-report-linux-x86_64-otpmin'));
});

test('the run verdict: a failed perf verdict fails the run; an unobserved one is inconclusive; a failed incubating leg job is neither', () => {
  const base = { resolve: 'success', planned: [], found: [] };
  expect(runVerdict({ ...base, perf: { job: 'success', verdict: 'pass' } }).result).toBe('success');
  expect(runVerdict({ ...base, perf: { job: 'success', verdict: 'fail' } }).result).toBe('failure');
  expect(runVerdict({ ...base, perf: { job: 'success', verdict: 'inconclusive' } }).result).toBe('inconclusive');
  // the report job never finished: no verdict
  expect(runVerdict({ ...base, perf: { job: 'failure', verdict: '' } }).result).toBe('inconclusive');
  // a perf LEG job failed (its timeout), but the report judged it and nothing blocking is red:
  // with every perf test incubating, that must not hold a release candidate up
  expect(runVerdict({ ...base, perf: { job: 'failure', verdict: 'pass' } }).result).toBe('success');
  expect(runVerdict(base).result).toBe('success');
});

test('a perf leg that left no report is inconclusive once a perf test is blocking there, never a failure, and triage sees it as infra', () => {
  const hover = testIdFor('lsp.hover', loadTargets())!;
  const grad = graduated(hover);
  const inputs: PerfLegInput[] = [{ leg: LEG, records: {} }];
  const r = buildPerfReport(inputs, grad, LIMIT);
  expect(r.legs[0]!.blocking_not_run).toEqual([]);
  expect(r.verdict).toBe('inconclusive');
  expect(runVerdict({ resolve: 'success', planned: [], found: [], perf: { job: 'failure', verdict: r.verdict } }).result).toBe('inconclusive');
  // a report with only a global error (the global timeout) is the same
  expect(buildPerfReport([{ leg: LEG, report: JSON.stringify({ suites: [], errors: [{ message: 'Timed out waiting 9000s' }] }), records: {} }], grad, LIMIT).verdict).toBe('inconclusive');
  // all incubating: nothing to be inconclusive about
  expect(buildPerfReport(inputs, incubating, LIMIT).verdict).toBe('pass');
  // triage: a global error, so an `infra` red (one re-run of the failed jobs)
  const [t] = perfTriageLegs(inputs, r, { channel: 'nightly' });
  const reds = extractReds(t!.report as never, grad, { target: 'linux-x86_64', otp: 'min' }, 1);
  expect(reds.map((x) => [x.test, x.cls])).toEqual([['gate::report error', 'infra']]);
  // ...while a blocking test missing from a report that otherwise ran is still "did not run"
  const partial = JSON.parse(perfReport());
  partial.suites[0].specs = partial.suites[0].specs.filter((x: { title: string }) => !x.title.startsWith('lsp.hover: '));
  const p = buildPerfReport([{ leg: LEG, report: JSON.stringify(partial), records: records() }], grad, LIMIT);
  expect(p.legs[0]!.blocking_not_run).toEqual([hover]);
  expect(p.verdict).toBe('fail');
});

test('a perf test cannot graduate while its gate is report-only: its green is recorded as skipped for graduation', () => {
  const hover = testIdFor('lsp.hover', loadTargets())!;
  const ro = buildPerfReport([{ leg: LEG, report: perfReport(), records: records({ 'lsp.hover': recordOf('lsp.hover', null) }) }], loadTargets(), LIMIT);
  expect(ro.legs[0]!.results[hover]).toBe('skipped');
  // a gated pass is a pass (it can start its streak)
  expect(ro.legs[0]!.results[testIdFor('lsp.completion', loadTargets())!]).toBe('passed');
  // ...and a report-only skip is never a blocking "did not run"
  expect(ro.legs[0]!.blocking_not_run).toEqual([]);
});

// ── the runner ─────────────────────────────────────────────────────────────

async function fakeUat(): Promise<{ uat: Uat; done: () => Promise<void> }> {
  const env = await UatEnv.create({ bin: '/opt/candidate/bin/beamtalk' });
  const uat = new Uat(env, { bin: '/opt/candidate/bin/beamtalk', version: 'beamtalk 0.7.0', selector: 'v0.7.0' }, new Transcript(join(env.root, 'transcripts')));
  return { uat, done: () => env.dispose() };
}

test('a side has its own HOME and its own bin/ first on PATH', async () => {
  const { uat, done } = await fakeUat();
  try {
    const b = await new Side(uat, 'baseline', { bin: join('/opt', 'baseline', 'bin', 'beamtalk'), version: 'beamtalk 0.6.0', selector: 'v0.6.0' }).init();
    const env = b.env();
    expect(env.HOME).toBe(join(uat.env.root, 'home-baseline'));
    expect(env.USERPROFILE).toBe(env.HOME);
    const path = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH')!]!.split(delimiter);
    expect(path[0]).toBe(join('/opt', 'baseline', 'bin'));
    expect(b.sibling('beamtalk-lsp')).toBe(join('/opt', 'baseline', 'bin', process.platform === 'win32' ? 'beamtalk-lsp.exe' : 'beamtalk-lsp'));
    expect(b.work).toBe(join(uat.env.work, 'baseline'));
    // nothing of the runner's secrets, as for any child
    expect(env.GITHUB_TOKEN).toBeUndefined();
  } finally {
    await done();
  }
});

test('a baseline whose set-up hangs past its guard only loses the baseline', async () => {
  const { uat, done } = await fakeUat();
  const out = await mkdtemp(join(tmpdir(), 'btuat-bench-'));
  const saved = process.env.BEAMTALK_UAT_DIR;
  process.env.BEAMTALK_UAT_DIR = out;
  try {
    await writeFile(join(out, 'baseline.json'), JSON.stringify({ toolchain: { bin: '/opt/b/bin/beamtalk', version: 'beamtalk 0.6.0', selector: 'v0.6.0' } }));
    const info = { annotations: [] as Array<{ type: string; description?: string }>, project: { outputDir: out } };
    const perf = await import('../../lib/perf.ts');
    const guard = perf.SETUP_STEP.timeoutMs;
    (perf.SETUP_STEP as { timeoutMs: number }).timeoutMs = 200;
    try {
      await runBenchmark(uat, info, {
        benchmark: 'lsp.hover',
        measures: 'x',
        setup: async (s) => {
          if (s.role === 'baseline') await new Promise((r) => setTimeout(r, 2_000));
        },
        sample: async () => 5,
      }, { thresholds: LIMIT, env: {} });
    } finally {
      (perf.SETUP_STEP as { timeoutMs: number }).timeoutMs = guard;
    }
    const rec = JSON.parse(await readFile(join(out, 'bench', 'lsp.hover.json'), 'utf8'));
    expect(rec.baseline).toBeNull();
    expect(rec.baselineNote).toMatch(/the baseline's set-up failed: .*(hang|exceeded|200)/i);
  } finally {
    if (saved === undefined) delete process.env.BEAMTALK_UAT_DIR;
    else process.env.BEAMTALK_UAT_DIR = saved;
    await rm(out, { recursive: true, force: true });
    await done();
  }
});

// BT-5657 (owner decision, option a): cluster.send's baseline is unavailable, not set up, while the
// baseline release predates the BT-5408 fix (0.7.0); from 0.7.0 it runs as normal.
for (const [line, skipped] of [
  ['beamtalk 0.5.0', true],
  ['beamtalk 0.6.0 (2026-11-20)', true],
  ['beamtalk 0.7.0-rc.1', false],
  ['beamtalk 0.7.0-edge+abc1234 (2026-12-03)', false],
  ['beamtalk 0.6.9-nightly+abc1234', true],
  ['beamtalk 0.7.0 (2026-12-04)', false],
  ['beamtalk 0.7.1', false],
  ['beamtalk 1.0.0', false],
] as const) {
  test(`cluster.send's baseline ${line}: ${skipped ? 'unavailable, never set up' : 'set up and measured as normal'}`, async () => {
    const { uat, done } = await fakeUat();
    const out = await mkdtemp(join(tmpdir(), 'btuat-bench-'));
    const saved = process.env.BEAMTALK_UAT_DIR;
    process.env.BEAMTALK_UAT_DIR = out;
    try {
      await writeFile(join(out, 'baseline.json'), JSON.stringify({ toolchain: { bin: '/opt/b/bin/beamtalk', version: line, selector: 'v0' } }));
      const info = { annotations: [] as Array<{ type: string; description?: string }>, project: { outputDir: out } };
      const setups: string[] = [];
      const samples: string[] = [];
      await runBenchmark(uat, info, {
        benchmark: 'cluster.send',
        measures: 'x',
        baselineSince: CLUSTER_SEND_BASELINE_SINCE,
        setup: async (s) => void setups.push(s.role),
        sample: async (s) => (samples.push(s.role), 7),
      }, { thresholds: LIMIT, env: {} });
      const rec = JSON.parse(await readFile(join(out, 'bench', 'cluster.send.json'), 'utf8'));
      // The candidate is untouched either way: the same set-up and the same 2 + 5 runs.
      expect(setups.filter((r) => r === 'candidate')).toHaveLength(1);
      expect(samples.filter((r) => r === 'candidate')).toHaveLength(7);
      expect(rec.candidate.samples).toEqual([7, 7, 7, 7, 7]);
      if (skipped) {
        expect(setups).not.toContain('baseline');
        expect(samples).not.toContain('baseline');
        expect(rec.baseline).toBeNull();
        expect(rec.ratio).toBeNull();
        expect(rec.baselineNote).toMatch(/^unavailable: baseline release predates BT-5408 \(beamtalk#5940\); rpc cannot reach the release's own classes \(baseline \S+ < 0\.7\.0\)$/);
      } else {
        expect(setups).toContain('baseline');
        expect(samples.filter((r) => r === 'baseline')).toHaveLength(7);
        expect(rec.baseline).not.toBeNull();
        expect(rec.ratio).toBe(1);
        expect(rec.baselineNote).toBeUndefined();
      }
    } finally {
      if (saved === undefined) delete process.env.BEAMTALK_UAT_DIR;
      else process.env.BEAMTALK_UAT_DIR = saved;
      await rm(out, { recursive: true, force: true });
      await done();
    }
  });
}

test('baselineUnavailable: only a readable baseline below the floor is unavailable', () => {
  expect(CLUSTER_SEND_BASELINE_SINCE.version).toBe('0.7.0');
  expect(CLUSTER_SEND_BASELINE_SINCE.reason).toBe("baseline release predates BT-5408 (beamtalk#5940); rpc cannot reach the release's own classes");
  expect(baselineUnavailable(undefined, 'beamtalk 0.5.0')).toBeUndefined();
  expect(baselineUnavailable(CLUSTER_SEND_BASELINE_SINCE, 'beamtalk 0.5.0')).toMatch(/^unavailable: baseline release predates/);
  expect(baselineUnavailable(CLUSTER_SEND_BASELINE_SINCE, 'beamtalk 0.7.0')).toBeUndefined();
  expect(baselineUnavailable(CLUSTER_SEND_BASELINE_SINCE, 'beamtalk 0.7.0-dev')).toBeUndefined();
  expect(baselineUnavailable(CLUSTER_SEND_BASELINE_SINCE, 'beamtalk 0.6.0+build.7')).toMatch(/\(baseline 0\.6\.0\+build\.7 < 0\.7\.0\)$/);
  // A version line that cannot be read: the baseline runs, and its own set-up decides.
  expect(baselineUnavailable(CLUSTER_SEND_BASELINE_SINCE, 'beamtalk (unknown)')).toBeUndefined();
});

test('cluster.send is the only benchmark with a baseline floor', () => {
  const src = readFileSync(join(ROOT, 'tests', 'bench', 'perf.test.ts'), 'utf8');
  expect(src.match(/baselineSince:/g)).toHaveLength(1);
  const cluster = src.slice(src.indexOf("benchmark: 'cluster.send'"));
  expect(cluster.slice(0, cluster.indexOf('setup:'))).toContain('baselineSince: CLUSTER_SEND_BASELINE_SINCE');
});

test('runBenchmark interleaves, writes the record, and turns a breach into a performance red', async () => {
  const { uat, done } = await fakeUat();
  const out = await mkdtemp(join(tmpdir(), 'btuat-bench-'));
  const saved = process.env.BEAMTALK_UAT_DIR;
  process.env.BEAMTALK_UAT_DIR = out;
  try {
    // No baseline prepared: the record says why, and only the candidate runs.
    const calls: string[] = [];
    const info = { annotations: [] as Array<{ type: string; description?: string }>, project: { outputDir: out } };
    await runBenchmark(uat, info, { benchmark: 'lsp.hover', measures: 'x', setup: async (s) => s.role, sample: async (s, c, i) => (calls.push(`${c}${i}`), 10 + i) }, { thresholds: LIMIT, env: {} });
    expect(calls).toEqual(['candidate0', 'candidate1', 'candidate2', 'candidate3', 'candidate4', 'candidate5', 'candidate6']);
    const rec = JSON.parse(await readFile(join(out, 'bench', 'lsp.hover.json'), 'utf8'));
    expect(rec.candidate.samples).toEqual([12, 13, 14, 15, 16]);
    expect(rec.baseline).toBeNull();
    expect(rec.baselineNote).toMatch(/no baseline prepared/);
    expect(rec.runnerClass).toBe('local');
    expect(info.annotations.find((a) => a.type === 'perf')?.description).toMatch(/^lsp\.hover on .*: p50 14\.0 \/ p75 15\.0 \/ p95 16\.0 ms; no baseline/);
    expect(rec.gate.state).toBe('report-only');
    // The test's own proof that a real slowdown is caught: the same work on both sides, except that
    // the candidate takes 1.6x as long. 1.4x passes.
    await writeFile(join(out, 'baseline.json'), JSON.stringify({ toolchain: { bin: '/opt/b/bin/beamtalk', version: 'beamtalk 0.6.0', selector: 'v0' } }));
    for (const times of [1.4, 1.6]) {
      const info2 = { annotations: [] as Array<{ type: string; description?: string }>, project: { outputDir: out } };
      const run = runBenchmark(uat, info2, { benchmark: 'lsp.hover', measures: 'x', sample: async (s, _c, i) => (50 + i) * (s.role === 'candidate' ? times : 1) }, { thresholds: loadThresholds(), env: {} });
      if (times > 1.5 && (GATED_TARGETS as readonly string[]).includes(hostTarget())) {
        await expect(run).rejects.toThrow(/breach: 1\.600x the previous release's time, limit 1\.5x/);
        expect(classify(info2.annotations)).toBe('performance');
      } else {
        await run; // a report-only target never breaches
      }
    }
  } finally {
    if (saved === undefined) delete process.env.BEAMTALK_UAT_DIR;
    else process.env.BEAMTALK_UAT_DIR = saved;
    await rm(out, { recursive: true, force: true });
    await done();
  }
});

test('prepareBaseline: none without a baseline; a local selector; a broken one is a reason, never a throw', async () => {
  const out = await mkdtemp(join(tmpdir(), 'btuat-base-'));
  const saved = process.env.BEAMTALK_UAT_DIR;
  process.env.BEAMTALK_UAT_DIR = out;
  try {
    expect(await prepareBaseline({})).toEqual({ none: 'no baseline: neither BEAMTALK_UAT_BASELINE_DIR nor BEAMTALK_UAT_BASELINE is set' });
    expect(await loadBaseline()).toEqual({ none: 'no baseline: neither BEAMTALK_UAT_BASELINE_DIR nor BEAMTALK_UAT_BASELINE is set' });
    expect(await prepareBaseline({ BEAMTALK_UAT_BASELINE_DIR: join(out, 'missing') })).toMatchObject({ none: expect.stringMatching(/no previous stable release was resolved/) });
    expect(await prepareBaseline({ BEAMTALK_UAT_BASELINE: 'local:/no/such/beamtalk' })).toMatchObject({ none: expect.stringMatching(/did not install: local toolchain does not exist/) });
    if (process.platform !== 'win32') {
      const bin = join(out, 'beamtalk');
      await writeFile(bin, '#!/bin/sh\necho "beamtalk 0.6.0"\n');
      await chmod(bin, 0o755);
      const b = await prepareBaseline({ BEAMTALK_UAT_BASELINE: `local:${bin}` });
      expect(b).toMatchObject({ toolchain: { bin, version: 'beamtalk 0.6.0' } });
      expect(await loadBaseline()).toEqual(b);
    }
  } finally {
    if (saved === undefined) delete process.env.BEAMTALK_UAT_DIR;
    else process.env.BEAMTALK_UAT_DIR = saved;
    await rm(out, { recursive: true, force: true });
  }
});

// ── REPL timings ───────────────────────────────────────────────────────────

/** A fake REPL: a prompt after a delay, then `<a> + 1` answers `a+1` after a delay. */
const FAKE_REPL = `
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await delay(300);
  process.stdout.write('> ');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (d) => {
    buf += d;
    let nl;
    while ((nl = buf.search(/[\\r\\n]/)) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const m = /^(\\d+) \\+ 1$/.exec(line);
      if (!m) continue;
      await delay(200);
      process.stdout.write('\\n' + (Number(m[1]) + 1) + '\\n> ');
    }
  });
  process.stdin.on('end', () => process.exit(0));
})();
`;

test('the hang guards cover the per-command budgets inside them', async () => {
  const { SETUP_STEP, MEASURE_STEP, TEARDOWN_STEP, BENCH_TEST_TIMEOUT_MS } = await import('../../lib/perf.ts');
  // hello_web's set-up: new (60 s) + deps add (170 s) + build (290 s)
  expect(SETUP_STEP.timeoutMs).toBeGreaterThan((60 + 170 + 290) * 1000);
  expect(BENCH_TEST_TIMEOUT_MS).toBeGreaterThan(2 * SETUP_STEP.timeoutMs + MEASURE_STEP.timeoutMs + 2 * TEARDOWN_STEP.timeoutMs);
  // the pty marks are on the monotonic clock
  expect(readFileSync(join(ROOT, 'lib', 'pty.ts'), 'utf8')).not.toMatch(/time\.time\(\) - t0|t0 = time\.time\(\)/);
});

test('the pty helper timestamps each wait and send (POSIX)', async () => {
  if (process.platform === 'win32') return; // no pty there: replTimings pipes stdio (tested below)
  const dir = await mkdtemp(join(tmpdir(), 'btuat-ptymarks-'));
  try {
    const r = await runInPty(dir, process.execPath, ['-e', FAKE_REPL], [
      { waitFor: '> ', send: '41 + 1\r' },
      { waitFor: '42' },
      { waitFor: '> ', send: '\x04' },
    ], { cwd: dir, env: process.env, exitTimeoutSeconds: 10 });
    expect(r.allWaitsMet, r.output).toBe(true);
    const m = r.marks!;
    expect(m).toHaveLength(3);
    expect(m[0]!.met!).toBeGreaterThanOrEqual(250); // the 300 ms start-up
    expect(m[0]!.sent!).toBeGreaterThanOrEqual(m[0]!.met!);
    const rtt = m[1]!.met! - m[0]!.sent!;
    expect(rtt).toBeGreaterThanOrEqual(150); // the 200 ms evaluation
    expect(rtt).toBeLessThan(5_000);
    expect(m[2]!.sent).toBeDefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('replTimings measures start-up and an eval round trip from the REPL output', async () => {
  const { uat, done } = await fakeUat();
  try {
    // A side whose `beamtalk` is node: `beamtalk repl` runs ./repl in the session's cwd, the fake.
    const side = await new Side(uat, 'candidate', { bin: process.execPath, version: 'fake', selector: 'local:fake' }).init();
    await writeFile(join(side.work, 'repl'), FAKE_REPL);
    const marks = await replTimings(side, side.work, [
      { waitFor: '> ', send: '41 + 1\r', timeoutSeconds: 10 },
      { waitFor: '42', timeoutSeconds: 10 },
      { waitFor: '> ', send: '\x04', timeoutSeconds: 10 },
    ]);
    expect(marks[0]!.met!).toBeGreaterThanOrEqual(250);
    expect(marks[1]!.met! - marks[0]!.sent!).toBeGreaterThanOrEqual(150);
    // the REPL exited on end of input, and nothing of the sandbox is left running (the epmd
    // half of the sweep needs Erlang, which the hermetic harness job does not have)
    expect(uat.procs.every((p) => p.exited), 'the REPL exited').toBe(true);
    expect(await findProcessesMentioning([uat.env.root])).toEqual([]);
  } finally {
    await done();
  }
});

test('a perf triage leg carries the candidate sha when the report job has it (BT-5630)', () => {
  const inputs: PerfLegInput[] = [{ leg: LEG, report: perfReport(), records: records() }];
  const r = buildPerfReport(inputs, loadTargets(), LIMIT);
  const [t] = perfTriageLegs(inputs, r, { channel: 'nightly', version: '0.7.0-nightly+abc1234', tag: 'nightly', sha: 'c'.repeat(40) });
  expect((t!.gate as { toolchain: { sha?: string } }).toolchain.sha).toBe('c'.repeat(40));
  const [u] = perfTriageLegs(inputs, r, { channel: 'nightly' });
  expect((u!.gate as { toolchain: { sha?: string } }).toolchain.sha).toBeUndefined();
});

// ── the measure budgets (BT-5426) ──────────────────────────────────────────

test('each benchmark\'s measure step is sized from its own per-command budgets', async () => {
  const { measureBudgetMs, SAMPLE_BUDGET_MS, MEASURE_STEP, BENCH_TEST_TIMEOUT_MS, SETUP_STEP, TEARDOWN_STEP } = await import('../../lib/perf.ts');
  const { WARMUP_RUNS, MEASURED_RUNS } = await import('../../lib/bench.ts');
  const runs = WARMUP_RUNS + MEASURED_RUNS;
  for (const b of BENCHMARKS) {
    expect(SAMPLE_BUDGET_MS[b], b).toBeGreaterThan(0);
    // every run of both sides at its full budget fits, so a slow healthy runner is not cut off
    // (up to the cap: the guard must fire inside perf.yml's 150 min --global-timeout)
    expect(measureBudgetMs(b, 2), b).toBeGreaterThan(Math.min(runs * 2 * SAMPLE_BUDGET_MS[b], 99 * 60_000));
    expect(measureBudgetMs(b, 1), b).toBeLessThan(measureBudgetMs(b, 2));
    expect(MEASURE_STEP.timeoutMs, b).toBeGreaterThanOrEqual(measureBudgetMs(b, 2));
  }
  expect(Object.keys(SAMPLE_BUDGET_MS).sort()).toEqual([...BENCHMARKS].sort());
  // the cheap benchmarks are not given the slowest one's budget
  expect(measureBudgetMs('lsp.hover', 2)).toBeLessThan(measureBudgetMs('lifecycle.new_build_test', 2) / 10);
  // lifecycle runs new (60 s) + build + test (290 s each) per sample
  expect(SAMPLE_BUDGET_MS['lifecycle.new_build_test']).toBeGreaterThanOrEqual((60 + 290 + 290) * 1000);
  expect(BENCH_TEST_TIMEOUT_MS).toBeGreaterThan(2 * SETUP_STEP.timeoutMs + MEASURE_STEP.timeoutMs + 2 * TEARDOWN_STEP.timeoutMs);
  // every guard fires before perf.yml's --global-timeout (150 min), so a hang is named, not a bare abort
  expect(BENCH_TEST_TIMEOUT_MS).toBeLessThan(150 * 60_000);
  expect(MEASURE_STEP.timeoutMs).toBeLessThanOrEqual(100 * 60_000);

  // runBenchmark hands the step its benchmark's own budget (1 side without a baseline)
  const { uat, done } = await fakeUat();
  const out = await mkdtemp(join(tmpdir(), 'btuat-bench-'));
  const saved = process.env.BEAMTALK_UAT_DIR;
  process.env.BEAMTALK_UAT_DIR = out;
  try {
    const seen = new Map<string, number | undefined>();
    const step = uat.step.bind(uat);
    uat.step = (async (name: string, fn: () => Promise<unknown>, opts: { timeoutMs?: number } = {}) => (seen.set(name, opts.timeoutMs), step(name, fn, opts))) as typeof uat.step;
    const info = { annotations: [] as Array<{ type: string; description?: string }>, project: { outputDir: out } };
    await runBenchmark(uat, info, { benchmark: 'lsp.hover', measures: 'x', sample: async () => 5 }, { thresholds: LIMIT, env: {} });
    expect(seen.get('lsp.hover: 2 warmup + 5 measured runs, interleaved')).toBe(measureBudgetMs('lsp.hover', 1));
    await runBenchmark(uat, info, { benchmark: 'lifecycle.new_build_test', measures: 'x', sample: async () => 5 }, { thresholds: LIMIT, env: {} });
    expect(seen.get('lifecycle.new_build_test: 2 warmup + 5 measured runs, interleaved')).toBe(measureBudgetMs('lifecycle.new_build_test', 1));
  } finally {
    if (saved === undefined) delete process.env.BEAMTALK_UAT_DIR;
    else process.env.BEAMTALK_UAT_DIR = saved;
    await rm(out, { recursive: true, force: true });
    await done();
  }
});

// ── hardening (BT-5426) ────────────────────────────────────────────────────

test('each side has its own TMPDIR, TEMP and TMP, apart from the test\'s and the other side\'s', async () => {
  const { uat, done } = await fakeUat();
  try {
    const mk = (role: 'candidate' | 'baseline') => new Side(uat, role, { bin: join('/opt', role, 'bin', 'beamtalk'), version: 'v', selector: 'v0.7.0' }).init();
    const [c, b] = [await mk('candidate'), await mk('baseline')];
    const ce = c.env();
    const be = b.env();
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
      expect(ce[k], `candidate ${k}`).toBe(c.tmp);
      expect(be[k], `baseline ${k}`).toBe(b.tmp);
    }
    expect(c.tmp).not.toBe(b.tmp);
    expect(c.tmp).not.toBe(uat.env.tmp);
    expect(b.tmp).not.toBe(uat.env.tmp);
    expect(c.tmp.startsWith(uat.env.root)).toBe(true);
    // set up on disk, so a child can use it at once
    expect((await import('node:fs')).existsSync(c.tmp)).toBe(true);
    expect((await import('node:fs')).existsSync(b.tmp)).toBe(true);
    // an explicit override still wins, as for any env
    expect(c.env({ TMPDIR: '/x' }).TMPDIR).toBe('/x');
  } finally {
    await done();
  }
});

test('the epmd wait counts only this side\'s own workspace ids', async () => {
  const { uat, done } = await fakeUat();
  try {
    const side = await new Side(uat, 'candidate', { bin: process.execPath, version: 'fake', selector: 'local:fake' }).init();
    const names = async () => ({ missing: false, raw: '', names: ['beamtalk_workspace_aaa', 'beamtalk_workspace_bbb', 'other_node'] });
    // unscoped: every workspace registration counts (the old, miscounting behaviour)
    expect(await side.workspaceRegistrations(undefined, names)).toEqual(['beamtalk_workspace_aaa', 'beamtalk_workspace_bbb']);
    // scoped: only this side's
    expect(await side.workspaceRegistrations(['aaa'], names)).toEqual(['beamtalk_workspace_aaa']);
    // `beamtalk workspace list --format json --project <dir>` of THIS side's toolchain (a fake: `node workspace ...` runs ./workspace)
    await writeFile(join(side.work, 'workspace'), `console.log(JSON.stringify([{ workspace_id: 'aaa' }, { workspace_id: 'ccc' }, { nope: 1 }]));`);
    expect(await side.workspaceIds(side.work)).toEqual(['aaa', 'ccc']);
    // a failing listing leaves the scope empty (unscoped), never throws
    await writeFile(join(side.work, 'workspace'), `process.exit(3);`);
    expect(await side.workspaceIds(side.work)).toEqual([]);
  } finally {
    await done();
  }
});

test('a perf LSP server is in uat.procs, so the teardown sweep sees one the test left running', async () => {
  const { uat, done } = await fakeUat();
  try {
    const side = await new Side(uat, 'candidate', { bin: process.execPath, version: 'fake', selector: 'local:fake' }).init();
    const script = join(side.work, 'idle.cjs');
    await writeFile(script, 'process.stdin.resume();');
    const server = side.startServer(process.execPath, [script], side.work);
    try {
      await sleep(200);
      expect(server.pid).toBeDefined();
      expect(uat.procs.map((p) => p.pid)).toContain(server.pid);
      // not stopped: the sweep names it, and kills it
      const leaks = await uat.sweep();
      expect(leaks.join('\n')).toMatch(new RegExp(`process ${server.pid} .*still running`));
    } finally {
      await server.stop();
    }
    // stopped on purpose: no leak
    const again = side.startServer(process.execPath, [script], side.work);
    await sleep(200);
    await again.stop();
    expect(again.stopped).toBe(true);
    expect((await uat.sweep()).filter((l) => l.includes(String(again.pid)))).toEqual([]);
  } finally {
    await done();
  }
});

// ── BT-5891: the two slow benchmarks run in jobs of their own ───────────────

test('BT-5891: perf.yml selects each part\'s benchmarks and sizes its timeouts, and keeps its isolation', async () => {
  const yml = noComments(WF('perf.yml'));
  const step = /- name: Run the perf suite[\s\S]*?\n      - name: Stop the third-party user/.exec(yml)![0];
  // the part comes from the matrix (trusted), via env, and is allow-listed
  expect(step).toContain('PERF_PART: ${{ matrix.part }}');
  expect([...step.matchAll(/^\s+(rest|new-build|eval-rtt)\) select=/gm)].map((m) => m[1])).toEqual([...PERF_PARTS]);
  expect(step).toMatch(/\*\) echo "::error::unexpected perf part/);
  // each solo part selects exactly its benchmark, and `rest` selects everything else
  const escape = (b: string) => b.replace(/\./g, '\\.');
  expect(step).toContain(`new-build) select=(--grep '${escape(PERF_SOLO_BENCHMARKS['new-build'])}: ')`);
  expect(step).toContain(`eval-rtt) select=(--grep '${escape(PERF_SOLO_BENCHMARKS['eval-rtt'])}: ')`);
  const restGrep = new RegExp(/rest\) select=\(--grep '([^']+)'\)/.exec(step)![1]!);
  for (const b of BENCHMARKS) {
    const full = `bench perf.test.ts ${b}: some title @perf @thirdparty`;
    const matching = PERF_PARTS.filter((p) => (p === 'rest' ? restGrep.test(full) : full.includes(`${PERF_SOLO_BENCHMARKS[p]}: `)));
    expect(matching, b).toHaveLength(1);
    expect(matching[0], b).toBe(benchmarksOfPart('rest').includes(b) ? 'rest' : PERF_PARTS.find((p) => p !== 'rest' && PERF_SOLO_BENCHMARKS[p] === b));
  }
  // one Playwright run per job, still behind the wrapper on Linux, one worker
  expect(step.match(/npx playwright test/g)).toHaveLength(1);
  expect(step).toContain('--workers=1');
  expect(step).toContain('--global-timeout="$global_timeout"');
  const timeouts = Object.fromEntries([...step.matchAll(/^\s+(rest|new-build|eval-rtt)\) .*global_timeout=(\d+) ;;$/gm)].map((m) => [m[1]!, Number(m[2])]));
  expect(timeouts).toEqual({ rest: 150 * 60_000, 'new-build': 200 * 60_000, 'eval-rtt': 200 * 60_000 });

  // a solo part's global timeout covers its whole measure budget (with a baseline, uncapped) plus
  // both set-ups, both tear-downs and a margin; the job outlives it for the upload.
  const { SAMPLE_BUDGET_MS, SETUP_STEP, TEARDOWN_STEP, BENCH_TEST_TIMEOUT_MS } = await import('../../lib/perf.ts');
  const { WARMUP_RUNS, MEASURED_RUNS } = await import('../../lib/bench.ts');
  for (const part of ['new-build', 'eval-rtt'] as const) {
    const b = PERF_SOLO_BENCHMARKS[part];
    const uncapped = (WARMUP_RUNS + MEASURED_RUNS) * 2 * SAMPLE_BUDGET_MS[b] + 60_000;
    const needed = uncapped + 2 * SETUP_STEP.timeoutMs + 2 * TEARDOWN_STEP.timeoutMs;
    expect(timeouts[part]!, part).toBeGreaterThan(needed + 10 * 60_000);
    expect(timeouts[part]!, part).toBeGreaterThan(BENCH_TEST_TIMEOUT_MS);
  }
  // ...which the 150-min shared timeout could not give both together
  expect((WARMUP_RUNS + MEASURED_RUNS) * 2 * (SAMPLE_BUDGET_MS['lifecycle.new_build_test'] + SAMPLE_BUDGET_MS['repl.eval_rtt'])).toBeGreaterThan(timeouts.rest!);
  // job-level timeouts: above each part's global timeout, in both jobs
  const jobTimeouts = [...yml.matchAll(/^ {4}timeout-minutes: (.*)$/gm)].map((m) => m[1]).filter((t) => t!.includes('matrix.part'));
  expect(jobTimeouts).toEqual(Array(2).fill("${{ matrix.part == 'rest' && 180 || 260 }}"));
  expect(260 * 60_000).toBeGreaterThan(timeouts['new-build']!);
  expect(180 * 60_000).toBeGreaterThan(timeouts.rest!);

  // isolation of every job, new parts included: permissions {}, no secrets, no cache, the dedicated
  // user on Linux, provenance recorded as the slot's output
  for (const id of ['perf', 'perf-unisolated']) {
    const block = new RegExp(`\\n  ${id}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`).exec(yml)![1]!;
    expect(block, id).toMatch(/\n {4}permissions: \{\}\n/);
    expect([...block.matchAll(/^ {6}p(\d+): /gm)].map((m) => Number(m[1])), id).toEqual(Array.from({ length: 12 }, (_, i) => i));
  }
  expect(yml).not.toMatch(/secrets\.|actions\/cache|cache: npm/);
  expect(yml).toContain('run: npx tsx scripts/thirdparty-user.ts setup');
  expect(yml).toContain('npx tsx scripts/provenance.ts record test-results');
  // every part is a matrix leg that every perf matrix of every cadence fits in the slots
  const { PROVENANCE_SLOTS } = await import('../../lib/provenance.ts');
  expect(PROVENANCE_SLOTS.perf).toBe(12);
  expect(buildPerfMatrix(ALL, 'weekly')).toHaveLength(4 * PERF_PARTS.length);
  // the report job reads every job's outputs
  const report = yml.slice(yml.indexOf('\n  report:\n'));
  expect(report).toContain('needs: [perf, perf-unisolated]');
  expect(report).toContain('PROVENANCE_ISOLATED: ${{ toJSON(needs.perf.outputs) }}');
  expect(report).toContain('PROVENANCE_UNISOLATED: ${{ toJSON(needs.perf-unisolated.outputs) }}');
});

/** The three parts' inputs for one target, each with only its own benchmarks. */
function partInputs(over: { drop?: string[]; report?: Record<string, string | undefined>; extra?: Record<string, Record<string, string>> } = {}): PerfLegInput[] {
  const legs = buildPerfMatrix(ALL, 'weekly').filter((l) => l.target === 'linux-x86_64');
  const full = records();
  const targets = loadTargets();
  return legs.map((leg) => {
    const own = benchmarksOfPart(leg.part);
    const ids = own.map((b) => testIdFor(b, targets)!);
    const specs = ids.map((id) => ({ title: id.split('::')[1]!, file: PERF_FILE, tests: [{ status: 'expected', results: [{ status: 'passed' }] }] }));
    const report = over.report && leg.part! in over.report ? over.report[leg.part!] : JSON.stringify({ suites: [{ title: PERF_FILE, file: PERF_FILE, specs }] });
    const recs = Object.fromEntries(own.filter((b) => !over.drop?.includes(b)).map((b) => [`${b}.json`, full[`${b}.json`]!]));
    return { leg, report, records: { ...recs, ...over.extra?.[leg.part!] } };
  });
}

test('BT-5891: the report job merges a target\'s parts into one leg: one gate result, every benchmark judged', () => {
  const merged = mergePerfParts(partInputs());
  expect(merged).toHaveLength(1);
  expect(merged[0]!.leg.part).toBe('rest');
  expect(Object.keys(merged[0]!.records).sort()).toEqual(BENCHMARKS.map((b) => `${b}.json`).sort());
  const r = buildPerfReport(merged, loadTargets(), LIMIT);
  expect(r.legs).toHaveLength(1);
  expect(r.verdict).toBe('pass');
  expect(r.complete).toBe(true);
  expect(r.rows).toHaveLength(14);
  // a breach in a solo part's benchmark is decided by the report job, as before
  const slowParts = partInputs().map((p) => ('repl.eval_rtt.json' in p.records ? { ...p, records: { ...p.records, 'repl.eval_rtt.json': JSON.stringify(recordOf('repl.eval_rtt', 2)) } } : p));
  const slow = buildPerfReport(mergePerfParts(slowParts), loadTargets(), LIMIT);
  expect(slow.breaches).toEqual(["[linux-x86_64] repl.eval_rtt: breach: 2.000x the previous release's time, limit 1.5x"]);
  // a matrix without parts (or one leg per target) is unchanged
  const one: PerfLegInput[] = [{ leg: LEG, report: perfReport(), records: records() }];
  expect(mergePerfParts(one)).toEqual(one);
  // two targets stay two legs, each with its own parts
  const two = buildPerfMatrix(ALL, 'weekly').filter((l) => l.target !== 'windows-x86_64' && l.target !== 'macos-x86_64').map((leg) => ({ leg, report: undefined, records: {} }));
  expect(mergePerfParts(two).map((m) => `${m.leg.target}/${m.leg.part}`)).toEqual(['linux-x86_64/rest', 'macos-arm64/rest']);
});

test('BT-5891: a part that left no report makes the leg unobserved, never a green or a blocking "did not run"', () => {
  const targets = loadTargets();
  const evalRtt = testIdFor('repl.eval_rtt', targets)!;
  for (const missing of [undefined, 'not json']) {
    const merged = mergePerfParts(partInputs({ report: { 'eval-rtt': missing }, drop: ['repl.eval_rtt'] }));
    const r = buildPerfReport(merged, targets, LIMIT);
    expect(r.complete, String(missing)).toBe(false);
    expect(r.legs[0]!.errors.some((e) => e.includes('repl.eval_rtt') || e.includes('eval-rtt')), String(missing)).toBe(true);
    expect(r.legs[0]!.results[evalRtt]).toBeUndefined();
    expect(r.legs[0]!.blocking_not_run).toEqual([]);
  }
  // with that test blocking, the leg is inconclusive (the runner's failure), not a pass
  const blocking = graduated(evalRtt);
  const r = buildPerfReport(mergePerfParts(partInputs({ report: { 'eval-rtt': undefined }, drop: ['repl.eval_rtt'] })), blocking, LIMIT);
  expect(r.verdict).toBe('inconclusive');
  // every part missing is a leg with no report at all
  const none = mergePerfParts(partInputs({ report: { rest: undefined, 'new-build': undefined, 'eval-rtt': undefined } }));
  expect(none[0]!.report).toBeUndefined();
});

test('BT-5892: a part\'s report spec for a benchmark that is not its own is dropped, with an error', () => {
  const targets = loadTargets();
  const foreign = testIdFor('lsp.hover', targets)!.split('::')[1]!;
  const spec = { title: foreign, file: PERF_FILE, tests: [{ status: 'expected', results: [{ status: 'passed' }] }] };
  const inputs = partInputs();
  const newBuild = inputs.find((i) => i.leg.part === 'new-build')!;
  const rep = JSON.parse(newBuild.report!);
  rep.suites[0].specs.push(spec);
  newBuild.report = JSON.stringify(rep);
  const merged = mergePerfParts(inputs);
  const titles = (JSON.parse(merged[0]!.report!).suites as Array<{ specs: Array<{ title: string }> }>).flatMap((s) => s.specs.map((x) => x.title));
  // the foreign spec is gone from new-build's contribution; lsp.hover's own spec (from `rest`) stays once
  expect(titles.filter((t) => t === foreign)).toHaveLength(1);
  const r = buildPerfReport(merged, targets, LIMIT);
  expect(r.complete).toBe(false);
  expect(r.legs[0]!.errors.join('\n')).toContain(`spec "${foreign}" is not one of this job's benchmarks; not read`);
});

test('BT-5891: a part\'s record for a benchmark that is not its own is dropped, with an error', () => {
  const full = records();
  const merged = mergePerfParts(partInputs({ extra: { 'new-build': { 'lsp.hover.json': full['lsp.hover.json']! } } }));
  expect(Object.keys(merged[0]!.records)).toHaveLength(14);
  const r = buildPerfReport(merged, loadTargets(), LIMIT);
  expect(r.complete).toBe(false);
  expect(r.legs[0]!.errors.join('\n')).toContain('record lsp.hover.json is not one of this job\'s benchmarks; not read');
});
