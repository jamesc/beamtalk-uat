// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The perf report (BT-5321, ADR 0154 § 8, § 7): what perf.yml's TRUSTED report job makes of
 * the isolated perf jobs' artifacts. Those jobs ran registry code, so everything here is
 * DATA: report.json and the bench/*.json records are parsed (JSON + Zod), never executed,
 * and every string that reaches a job summary or a workflow command is escaped.
 *
 * The report job does not take a perf job's word for its gate. It recomputes every
 * statistic and the gate from the raw samples (lib/bench.ts verifyRecord), against its own
 * checkout's bench/thresholds.toml. A breach it finds is a red of that benchmark's test
 * (class `performance`) whatever the perf job reported, and counts like any red: it fails
 * the verdict only if the test is `blocking` on that leg (it graduated there).
 */
import { BENCHMARKS, fmt, MEASURED_RUNS, MORE_MEASURED_RUNS, verifyRecord } from './bench.ts';
import { FAILURE_CLASS_ANNOTATION } from './classify.ts';
import { evaluateLeg, renderLeg, type GateResult, type PlaywrightReport } from './gate-result.ts';
import type { MatrixLeg } from './resolve.ts';
import { gatesOn, ISOLATED_SUITES, PERF_SOLO_BENCHMARKS, statusOn, type PerfPart, type TargetsFile } from './targets.ts';
import type { BenchRecord, ThresholdsFile } from '../schemas/index.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parsePlaywrightReport } from './untrusted.ts';

export const PERF_FILE = ISOLATED_SUITES.perf.file;
/** The runner class perf.yml declares (BEAMTALK_UAT_RUNNER_CLASS) and the report judges with. */
export const CI_RUNNER_CLASS = 'github-hosted';

/**
 * The artifact a perf leg uploads; perf.yml builds the same name. The `rest` part (and a leg
 * with no part) keeps the name it always had; a job of its own (BT-5891) adds its part.
 */
export const perfArtifact = (leg: Pick<MatrixLeg, 'target' | 'otp_role' | 'part'>) =>
  `perf-report-${leg.target}-otp${leg.otp_role}${leg.part && leg.part !== 'rest' ? `-${leg.part}` : ''}`;

/** ", 15 for `release.start` on macos-arm64, ..."`: where the method measures more often (BT-7254). */
const moreRuns = (): string =>
  Object.entries(MORE_MEASURED_RUNS)
    .flatMap(([target, of]) => Object.entries(of ?? {}).map(([b, n]) => `, ${n} for \`${b}\` on ${target}`))
    .join('');

/** The benchmarks a part's job measures: one for a solo part, the others for `rest`. */
export function benchmarksOfPart(part: PerfPart | undefined): string[] {
  const solo = Object.values(PERF_SOLO_BENCHMARKS) as string[];
  if (part && part !== 'rest') return [PERF_SOLO_BENCHMARKS[part]];
  return (BENCHMARKS as readonly string[]).filter((b) => !solo.includes(b));
}

/**
 * Where a leg's artifact landed under `root` (actions/download-artifact with `pattern`): its
 * own `<artifact>/` directory, except when the pattern matched exactly ONE artifact, which
 * download-artifact extracts into `root` itself. A one-leg matrix (ci.yml's perf check) is
 * that case.
 */
export function perfArtifactDir(root: string, leg: Pick<MatrixLeg, 'target' | 'otp_role' | 'part'>, legs: number, exists: (p: string) => boolean = existsSync): string {
  const own = join(root, perfArtifact(leg));
  if (exists(own)) return own;
  if (legs === 1 && (exists(join(root, 'report.json')) || exists(join(root, 'bench')))) return root;
  return own;
}

/** The test that measures `benchmark` (its title starts with `<benchmark>: `). */
export function testIdFor(benchmark: string, targets: TargetsFile): string | undefined {
  return targets.test.find((t) => t.id.startsWith(`${PERF_FILE}::${benchmark}: `))?.id;
}

export interface PerfLegInput {
  leg: MatrixLeg;
  /** report.json text; undefined when the leg uploaded none. */
  report?: string;
  /** bench/<benchmark>.json file name -> text. */
  records: Record<string, string>;
}

/**
 * BT-5892: remove, from a part's report suites, every spec whose benchmark (the title starts with
 * `<benchmark>: `) is not one of the part's `allowed` benchmarks: the report-side twin of the
 * record check. The dropped titles are appended to `dropped`.
 */
function dropForeignSpecs<S extends { specs?: Array<{ title: string }>; suites?: S[] }>(suites: S[], allowed: string[], dropped: string[]): S[] {
  return suites.map((s) => ({
    ...s,
    ...(s.specs
      ? {
          specs: s.specs.filter((spec) => {
            const own = (BENCHMARKS as readonly string[]).find((b) => spec.title.startsWith(`${b}: `));
            // A title matching no benchmark at all is kept on purpose (unlike an unknown record file):
            // evaluateLeg finds no targets.toml id for it, so it fails the leg as unlisted.
            if (own === undefined || allowed.includes(own)) return true;
            dropped.push(spec.title);
            return false;
          }),
        }
      : {}),
    ...(s.suites ? { suites: dropForeignSpecs(s.suites, allowed, dropped) } : {}),
  }));
}

/**
 * BT-5891: the report of a leg whose benchmarks ran in several jobs (`rest` and one per solo
 * benchmark), as one input. Everything downstream (the gate result, the triage directory, the
 * graduation files) stays one per (target, OTP). Pure data: the parts' reports are parsed, never
 * trusted for more than their own benchmarks.
 *
 * A part that left no report, or an unusable one, is a global error of the merged report, so the
 * leg is unobserved (`inconclusive`, never a blocking "did not run"), exactly as when a single job
 * crashed. A record or report spec that is not one of its part's benchmarks is dropped, with an error.
 */
export function mergePerfParts(inputs: PerfLegInput[]): PerfLegInput[] {
  const groups = new Map<string, PerfLegInput[]>();
  for (const i of inputs) {
    const key = `${i.leg.target}/${i.leg.otp_role}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  return [...groups.values()].map((parts) => {
    if (parts.length === 1 && (parts[0]!.leg.part ?? 'rest') === 'rest') return parts[0]!;
    const main = parts.find((p) => (p.leg.part ?? 'rest') === 'rest') ?? parts[0]!;
    const suites: NonNullable<PlaywrightReport['suites']> = [];
    const errors: NonNullable<PlaywrightReport['errors']> = [];
    const records: Record<string, string> = {};
    let any = false;
    for (const p of parts) {
      const allowed = benchmarksOfPart(p.leg.part);
      if (p.report === undefined) errors.push({ message: `${p.leg.name}: no report.json (the job crashed, was cancelled or uploaded nothing)` });
      else if (p.report.length > MAX_FILE) errors.push({ message: `${p.leg.name}: report.json is larger than ${MAX_FILE} bytes` });
      else {
        try {
          const r = parsePlaywrightReport(p.report);
          const foreign: string[] = [];
          suites.push(...dropForeignSpecs(r.suites ?? [], allowed, foreign));
          for (const title of foreign) errors.push({ message: `${p.leg.name}: spec "${title}" is not one of this job's benchmarks; not read` });
          errors.push(...(r.errors ?? []));
          any = true;
        } catch (e) {
          errors.push({ message: `${p.leg.name}: ${(e as Error).message}` });
        }
      }
      for (const [name, text] of Object.entries(p.records)) {
        if (!allowed.some((b) => `${b}.json` === name)) errors.push({ message: `${p.leg.name}: record ${name} is not one of this job's benchmarks; not read` });
        else records[name] = text;
      }
    }
    return { leg: main.leg, report: any ? JSON.stringify({ suites, errors }) : undefined, records };
  });
}

export interface PerfRow {
  target: string;
  record: BenchRecord;
  problems: string[];
}

export interface PerfReport {
  /**
   * `fail` iff a leg fails: a blocking perf test red (a breach included) or not run, an
   * unlisted test, or a record error where a perf test is blocking. `inconclusive` when no
   * leg fails but a leg where a perf test is blocking left no report or a report with global
   * errors (the runner, not the toolchain: as a gate leg with no result, ADR § 10), or where a
   * blocking perf test passed with no ratio to judge.
   */
  verdict: 'pass' | 'fail' | 'inconclusive';
  /** Every leg reported every benchmark, with no errors. */
  complete: boolean;
  legs: GateResult[];
  rows: PerfRow[];
  /** `[target] benchmark: reason` for every breach the report job computed. */
  breaches: string[];
  /** Per leg: the tests whose red the report job decided (a breach), with the reason. */
  decided: Array<Record<string, string>>;
  summary: string;
  commands: string[];
}

const MAX_FILE = 32 * 1024 * 1024;
const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[`|]/g, "'").replace(/</g, '&lt;').slice(0, 300);
const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export function buildPerfReport(inputs: PerfLegInput[], targets: TargetsFile, thresholds: ThresholdsFile): PerfReport {
  const legs: GateResult[] = [];
  const rows: PerfRow[] = [];
  const breaches: string[] = [];
  const decided: Array<Record<string, string>> = [];
  let complete = true;
  const inconclusiveLegs = new Set<number>();

  for (const input of inputs) {
    const identity = { target: input.leg.target, otp: input.leg.otp_role };
    const here = targets.test.filter((t) => t.id.startsWith(`${PERF_FILE}::`) && gatesOn(t, identity.target, identity.otp));
    const blockingHere = here.filter((t) => statusOn(t, identity.target) === 'blocking');
    const errors: string[] = [];
    let report: PlaywrightReport = { suites: [], errors: [] };
    if (input.report === undefined) errors.push(`${input.leg.name}: no report.json (the leg crashed, was cancelled or uploaded nothing)`);
    else if (input.report.length > MAX_FILE) errors.push(`${input.leg.name}: report.json is larger than ${MAX_FILE} bytes`);
    else {
      try {
        report = parsePlaywrightReport(input.report);
      } catch (e) {
        errors.push(`${input.leg.name}: ${(e as Error).message}`);
      }
    }
    const res = evaluateLeg(report, targets, identity);
    // No report, or a report with global errors (a crashed worker, the global timeout): the
    // leg was not observed. That is the runner's failure until shown otherwise, so it is
    // inconclusive, never a blocking "did not run".
    const unobserved = input.report === undefined || errors.length > 0 || res.errors.length > 0;
    for (const t of here) {
      if (t.id in res.results) continue;
      if (statusOn(t, identity.target) === 'blocking' && !unobserved) {
        if (!res.blocking_not_run.includes(t.id)) res.blocking_not_run.push(t.id);
      } else if (input.report !== undefined) errors.push(`${input.leg.name}: ${t.id} did not run`);
    }

    const legDecided: Record<string, string> = {};
    const seen = new Set<string>();
    const firstRow = rows.length;
    for (const [name, text] of Object.entries(input.records).sort(([a], [b]) => (a < b ? -1 : 1))) {
      let row: PerfRow;
      try {
        if (text.length > MAX_FILE) throw new Error('larger than the limit');
        const v = verifyRecord(JSON.parse(text), { target: identity.target, runnerClass: CI_RUNNER_CLASS, thresholds });
        row = { target: identity.target, record: v.record, problems: v.problems };
      } catch (e) {
        errors.push(`${input.leg.name}: record ${name} is malformed: ${(e as Error).message.split('\n')[0]}`);
        continue;
      }
      const b = row.record.benchmark;
      if (`${b}.json` !== name) errors.push(`${input.leg.name}: record ${name} is for ${b}`);
      if (seen.has(b)) errors.push(`${input.leg.name}: two records for ${b}`);
      seen.add(b);
      rows.push(row);
      for (const p of row.problems) errors.push(`${input.leg.name}: ${b}: ${p}`);
      const id = testIdFor(b, targets);
      if (!id || !gatesOn(targets.test.find((t) => t.id === id)!, identity.target, identity.otp)) continue;
      if (row.record.gate.state !== 'breach') continue;
      breaches.push(`[${identity.target}] ${b}: ${row.record.gate.reason}`);
      // The report job's breach is a red of the benchmark's test, whatever the job reported.
      const classes = (res.failure_classes ??= {});
      classes[id] = 'performance';
      if (res.results[id] !== 'failed') {
        res.results[id] = 'failed';
        legDecided[id] = row.record.gate.reason;
        const status = statusOn(targets.test.find((t) => t.id === id)!, identity.target);
        (status === 'blocking' ? res.blocking_failures : res.incubating_failures).push(id);
        res.blocking_not_run = res.blocking_not_run.filter((x) => x !== id);
      }
    }
    // A benchmark whose test passed must have left its record (else nothing was measured).
    for (const t of here) {
      const b = BENCHMARKS.find((x) => t.id.startsWith(`${PERF_FILE}::${x}: `));
      if (b && res.results[t.id] === 'passed' && !seen.has(b)) errors.push(`${input.leg.name}: ${t.id} passed but wrote no record`);
    }

    // Graduation (graduate.yml reads these results) needs a GATED green: a benchmark that
    // passed while its gate was report-only (a target that never gates, or no previous release
    // to compare with) is recorded as `skipped`, so it cannot count towards graduation. If the
    // test is blocking here, nothing was judged: the leg is inconclusive, never a pass.
    let unjudged = false;
    for (const row of rows.slice(firstRow)) {
      const id = testIdFor(row.record.benchmark, targets);
      if (id && res.results[id] === 'passed' && row.record.gate.state === 'report-only') {
        res.results[id] = 'skipped';
        if (statusOn(targets.test.find((t) => t.id === id)!, identity.target) === 'blocking') unjudged = true;
      }
    }

    res.errors.push(...errors);
    if (res.errors.length) complete = false;
    const recordErrors = res.errors.length && !unobserved;
    const gating = res.blocking_failures.length || res.blocking_not_run.length || res.unlisted.length || (recordErrors && blockingHere.length);
    res.verdict = gating ? 'fail' : 'pass';
    if (!gating && ((unobserved && blockingHere.length) || unjudged)) inconclusiveLegs.add(legs.length);
    legs.push(res);
    decided.push(legDecided);
  }

  const verdict = legs.some((l) => l.verdict === 'fail') ? 'fail' : inconclusiveLegs.size ? 'inconclusive' : 'pass';
  const state = (r: BenchRecord) => (r.gate.state === 'breach' ? '❌ breach' : r.gate.state === 'pass' ? '✅ pass' : 'report-only');
  const table = rows
    .sort((a, b) => (a.target + a.record.benchmark < b.target + b.record.benchmark ? -1 : 1))
    .map(({ target, record: r }) =>
      `| ${target} | ${md(r.benchmark)} | ${fmt(r.candidate.p50)} | ${fmt(r.candidate.p75)} | ${fmt(r.candidate.p95)} | ${r.baseline ? `${fmt(r.baseline.p50)} (${md(r.baseline.version)})` : `– (${md(r.baselineNote ?? 'none')})`} | ${r.ratio === null ? '–' : r.ratio.toFixed(3)} | ${r.gate.limit === undefined ? '–' : r.gate.limit} | ${state(r)} |`,
    );
  const legParts = legs.map((l) => renderLeg(l));
  const summary = [
    `## User-level perf: ${verdict.toUpperCase()}${complete ? '' : ' (incomplete: a leg reported nothing or reported errors)'}`,
    '',
    `${MEASURED_RUNS} measured runs per benchmark (after warmups)${moreRuns()}, in ms. The paired ratio is candidate/previous stable, the median over the iterations. Gating: ratio <= ${thresholds.ratio_limit} on linux-x86_64 and macos-arm64; report-only elsewhere, and with no previous release to compare with.`,
    '',
    `- breaches: **${breaches.length}**`,
    '',
    ...legParts.map((p) => p.summary),
    '',
    '| target | benchmark | p50 | p75 | p95 | baseline p50 | paired ratio | limit | gate |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...table,
  ].join('\n');
  const commands = [
    ...legParts.flatMap((p) => p.commands),
    ...legs.flatMap((l) => l.errors.map((e) => `::${l.verdict === 'fail' ? 'error' : 'warning'} title=perf report::${cmd(e)}`)),
    ...breaches.map((b) => `::warning title=perf breach::${cmd(b)}`),
  ];
  return { verdict, complete, legs, rows, breaches, decided, summary, commands };
}

/**
 * What triage.yml (BT-5309) reads for perf: one `report-perf-<target>-otp<role>` directory
 * per leg, shaped like a gate leg's (report.json + gate-result.json). The report is
 * re-serialised from parsed JSON (never copied as bytes), and a breach the report job
 * decided is written into it as that test's red, class `performance`, so triage files a
 * performance Bug for it.
 */
export function perfTriageLegs(
  inputs: PerfLegInput[],
  r: PerfReport,
  facts: { channel: string | null; version?: string; tag?: string; sha?: string },
): Array<{ dir: string; report: PlaywrightReport; gate: GateResult & { channel: string | null; toolchain: object } }> {
  return inputs.map((input, i) => {
    let report: PlaywrightReport = { suites: [], errors: [] };
    try {
      if (input.report !== undefined && input.report.length <= MAX_FILE) report = parsePlaywrightReport(input.report);
    } catch {
      // already an error on the leg's gate result
    }
    // A leg that left no usable report: a global error, which triage classes `infra` (one
    // re-run of the failed jobs, then the owner is told).
    if (input.report === undefined || !report.suites?.length) {
      report = { suites: report.suites ?? [], errors: [...(report.errors ?? []), { message: `${input.leg.name}: the perf leg left no usable report.json (crashed, timed out or uploaded nothing)` }] };
    }
    const decided = r.decided[i] ?? {};
    type Spec = NonNullable<NonNullable<PlaywrightReport['suites']>[number]['specs']>[number];
    const mark = (spec: Spec, id: string) => {
      const reason = decided[id];
      if (!reason) return;
      for (const t of spec.tests ?? []) {
        const x = t as { status?: string; annotations?: Array<{ type: string; description?: string }>; results?: Array<{ status?: string; error?: { message?: string } }> };
        x.status = 'unexpected';
        x.annotations = [...(x.annotations ?? []), { type: FAILURE_CLASS_ANNOTATION, description: 'performance' }];
        x.results = [...(x.results ?? []), { status: 'failed', error: { message: `perf report: ${reason}` } }];
      }
    };
    const walk = (s: NonNullable<PlaywrightReport['suites']>[number], file: string, path: string[]) => {
      for (const spec of s.specs ?? []) mark(spec, `${(spec.file ?? file).replaceAll('\\', '/')}::${[...path, spec.title].join(' › ')}`);
      for (const c of s.suites ?? []) walk(c, file, [...path, ...(c.title ? [c.title] : [])]);
    };
    for (const top of report.suites ?? []) walk(top, top.file ?? top.title ?? '', []);
    return {
      dir: `report-perf-${input.leg.target}-otp${input.leg.otp_role}`,
      report,
      gate: { ...r.legs[i]!, channel: facts.channel, toolchain: { channel: facts.channel ?? undefined, version: facts.version, tag: facts.tag, ...(facts.sha ? { sha: facts.sha } : {}) } },
    };
  });
}
