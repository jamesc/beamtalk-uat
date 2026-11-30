// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Turns a Playwright JSON report into a leg's gate result (ADR 0154 § 10).
 *
 * Only a red BLOCKING test on a target and OTP role it declares fails the leg. A red
 * INCUBATING or ADVISORY test is reported (and is what a Bug is filed from) but never fails the
 * gate. A test that is not listed in targets.toml fails the leg: a test nobody
 * classified must not silently run un-gated.
 */
import type { TargetName } from '../schemas/index.ts';
import { gatesOn, statusOn, type TargetsFile } from './targets.ts';

export type Outcome = 'passed' | 'failed' | 'skipped';

export interface TestResult {
  id: string;
  outcome: Outcome;
}

export interface LegIdentity {
  target: TargetName;
  otp: 'min' | 'max';
}

export interface GateResult extends LegIdentity {
  /** `fail` iff `blocking_failures`, `unlisted` or `errors` is non-empty. */
  verdict: 'pass' | 'fail';
  blocking_failures: string[];
  incubating_failures: string[];
  /** Red `advisory` tests: reported and filed, never blocking, never graduating. */
  advisory_failures: string[];
  /** Ran, but is not listed in targets.toml. */
  unlisted: string[];
  /** A blocking test that gates on this leg was skipped, or (on a complete leg) never ran. */
  blocking_not_run: string[];
  /** Global errors in the report (a crashed worker, a setup failure). */
  errors: string[];
  /** id -> outcome for every test that gates on this leg (the graduation bot reads this). */
  results: Record<string, Outcome>;
}

interface ReportSpec {
  title: string;
  file?: string;
  tests?: Array<{ projectName?: string; results?: Array<{ status?: string }>; status?: string }>;
}
interface ReportSuite {
  title?: string;
  file?: string;
  specs?: ReportSpec[];
  suites?: ReportSuite[];
}
export interface PlaywrightReport {
  suites?: ReportSuite[];
  errors?: Array<{ message?: string }>;
}

/** Flatten a report to (id, outcome). `flaky` (green on a rerun) is red: retries are off. */
export function collectResults(report: PlaywrightReport): TestResult[] {
  const out: TestResult[] = [];
  const walk = (s: ReportSuite, file: string, path: string[]) => {
    for (const spec of s.specs ?? []) {
      const f = spec.file ?? file;
      const id = `${f.replaceAll('\\', '/')}::${[...path, spec.title].join(' › ')}`;
      for (const t of spec.tests ?? []) {
        const status = t.status;
        const outcome: Outcome =
          status === 'expected' ? 'passed' : status === 'skipped' ? 'skipped' : 'failed';
        out.push({ id, outcome });
      }
    }
    for (const c of s.suites ?? []) walk(c, file, [...path, ...(c.title ? [c.title] : [])]);
  };
  for (const top of report.suites ?? []) walk(top, top.file ?? top.title ?? '', []);
  return out;
}

/**
 * `complete` says the leg ran the whole project (no `--grep`, one shard), so a blocking
 * test that is absent from the report really did not run (a rename, a removal, a
 * globalTimeout that stopped it starting). Without it only an explicit `skipped` counts.
 */
export function evaluateLeg(
  report: PlaywrightReport,
  targets: TargetsFile,
  leg: LegIdentity,
  opts: { complete?: boolean; dirs?: string[]; exclude?: string[] } = {},
): GateResult {
  // `dirs`: the test directories (under tests/) this leg ran; unset: every listed test.
  // `exclude`: id prefixes this leg never runs (J9 runs only in its own isolated jobs).
  // A test outside the scope is never "absent" from this leg.
  const inScope = (id: string) =>
    (!opts.dirs || opts.dirs.some((d) => id.startsWith(`${d}/`))) && !(opts.exclude ?? []).some((x) => id.startsWith(x));
  const listed = new Map(targets.test.map((t) => [t.id, t]));
  const res: GateResult = {
    ...leg,
    verdict: 'pass',
    blocking_failures: [],
    incubating_failures: [],
    advisory_failures: [],
    unlisted: [],
    blocking_not_run: [],
    errors: (report.errors ?? []).map((e) => e.message ?? 'unknown error'),
    results: {},
  };
  for (const r of collectResults(report)) {
    const entry = listed.get(r.id);
    if (!entry) {
      res.unlisted.push(r.id);
      continue;
    }
    if (!gatesOn(entry, leg.target, leg.otp)) continue;
    // A leg runs a test once; if sharding/projects repeat an id, a failure wins.
    const prev = res.results[r.id];
    res.results[r.id] = prev === 'failed' || r.outcome === 'failed' ? 'failed' : r.outcome;
    if (r.outcome !== 'failed') continue;
    const status = statusOn(entry, leg.target);
    (status === 'blocking' ? res.blocking_failures : status === 'advisory' ? res.advisory_failures : res.incubating_failures).push(r.id);
  }
  for (const entry of targets.test) {
    if (!gatesOn(entry, leg.target, leg.otp) || statusOn(entry, leg.target) !== 'blocking') continue;
    const outcome = res.results[entry.id];
    if (outcome === 'skipped' || (outcome === undefined && opts.complete && inScope(entry.id))) res.blocking_not_run.push(entry.id);
  }
  if (res.blocking_failures.length || res.blocking_not_run.length || res.unlisted.length || res.errors.length) res.verdict = 'fail';
  return res;
}

/**
 * A leg's job-summary markdown and its workflow commands (`::error ...`). The ids come
 * from a Playwright report; in the J9 report job that report was written by a job that
 * ran third-party code, so it is untrusted data.
 */
export function renderLeg(res: GateResult): { summary: string; commands: string[] } {
  // Workflow-command data escaping (what @actions/core does), so a value is one line.
  const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  // Summary markdown: one line, no code-span break-out, bounded.
  const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").slice(0, 500);
  res = {
    ...res,
    blocking_failures: res.blocking_failures.map(md),
    incubating_failures: res.incubating_failures.map(md),
    advisory_failures: res.advisory_failures.map(md),
    blocking_not_run: res.blocking_not_run.map(md),
    unlisted: res.unlisted.map(md),
    errors: res.errors.map((m) => md(m.split('\n')[0] ?? '')),
  };
  const summary = [
    `**${res.target} · OTP ${res.otp}: ${res.verdict.toUpperCase()}**`,
    ...res.blocking_failures.map((id) => `- ❌ blocking: \`${id}\``),
    ...res.incubating_failures.map((id) => `- ⚠️ incubating (does not block; file a Bug): \`${id}\``),
    ...res.advisory_failures.map((id) => `- ⚠️ advisory (never blocks; file a Bug): \`${id}\``),
    ...res.blocking_not_run.map((id) => `- ❌ blocking test did not run: \`${id}\``),
    ...res.unlisted.map((id) => `- ❌ not listed in targets.toml: \`${id}\``),
    ...res.errors.map((m) => `- ❌ report error: ${m.split('\n')[0]}`),
  ].join('\n');
  const commands = [
    ...res.incubating_failures.map((id) => `::warning title=incubating red::${cmd(id)}`),
    ...res.advisory_failures.map((id) => `::warning title=advisory red::${cmd(id)}`),
    ...res.blocking_failures.map((id) => `::error title=blocking red::${cmd(id)}`),
    ...res.blocking_not_run.map((id) => `::error title=blocking test did not run::${cmd(id)}`),
    ...res.unlisted.map((id) => `::error title=unlisted test::${cmd(id)} is not in targets.toml`),
  ];
  return { summary, commands };
}
