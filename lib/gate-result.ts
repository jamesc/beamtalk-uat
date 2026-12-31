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
import { z } from 'zod';
import { TargetName, type Channel } from '../schemas/index.ts';
import { classify, FAILURE_CLASSES, type Annotation, type FailureClass } from './classify.ts';
import { gatesOn, runsOnChannel, statusOn, type TargetsFile } from './targets.ts';

export type Outcome = 'passed' | 'failed' | 'skipped';

export interface TestResult {
  id: string;
  outcome: Outcome;
  /** A failed test's class (lib/classify.ts): its last `failure-class` annotation, else `toolchain`. */
  cls?: FailureClass;
  /** The test has no result at all: it never started (a globalTimeout, an interrupted run). */
  notStarted?: boolean;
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
  /**
   * The run hit Playwright's globalTimeout (BT-5424): the report says "Timed out waiting Ns for
   * the test suite to run". Tests after that point never started, so coverage is missing.
   */
  global_timeout: boolean;
  /** Tests that gate on this leg and never started (no result at all), the timeout's victims. */
  not_started: string[];
  /** id -> outcome for every test that gates on this leg (the graduation bot reads this). */
  results: Record<string, Outcome>;
  /**
   * id -> failure class of every red test that gates on this leg (the run verdict reads
   * this). Absent in artifacts written before BT-5314.
   */
  failure_classes?: Record<string, FailureClass>;
}

interface ReportSpec {
  title: string;
  file?: string;
  tests?: Array<{ projectName?: string; results?: Array<{ status?: string }>; status?: string; annotations?: Annotation[] }>;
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

/** Playwright's globalTimeout message (ANSI colours and all): `Timed out waiting 1500s for the test suite to run`. */
export const GLOBAL_TIMEOUT_ERROR = /Timed out waiting \d+s for the test suite to run/;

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
        // No result, or only an `interrupted` one (running when the timeout fired): never finished.
        const notStarted = outcome === 'skipped' && (t.results ?? []).every((r) => r.status === 'interrupted');
        out.push(outcome === 'failed' ? { id, outcome, cls: classify(t.annotations) } : { id, outcome, ...(notStarted ? { notStarted } : {}) });
      }
    }
    for (const c of s.suites ?? []) walk(c, file, [...path, ...(c.title ? [c.title] : [])]);
  };
  for (const top of report.suites ?? []) walk(top, top.file ?? top.title ?? '', []);
  return out;
}

/** Whether a test id is in a leg's scope: `dirs` (unset: all) minus the `exclude` id prefixes. */
export function legScope(opts: { dirs?: string[]; exclude?: string[] }): (id: string) => boolean {
  return (id) => (!opts.dirs || opts.dirs.some((d) => id.startsWith(`${d}/`))) && !(opts.exclude ?? []).some((x) => id.startsWith(x));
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
  opts: { complete?: boolean; dirs?: string[]; exclude?: string[]; channel?: Channel } = {},
): GateResult {
  // `channel`: the run's channel; a test whose `channels` leaves it out does not gate (unset: every test does).
  // `dirs`: the test directories (under tests/) this leg ran; unset: every listed test.
  // `exclude`: id prefixes this leg never runs (J9 runs only in its own isolated jobs).
  // A test outside the scope is never "absent" from this leg.
  const inScope = legScope(opts);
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
    global_timeout: (report.errors ?? []).some((e) => GLOBAL_TIMEOUT_ERROR.test(e.message ?? '')),
    not_started: [],
    results: {},
    failure_classes: {},
  };
  for (const r of collectResults(report)) {
    const entry = listed.get(r.id);
    if (!entry) {
      res.unlisted.push(r.id);
      continue;
    }
    if (!gatesOn(entry, leg.target, leg.otp) || !runsOnChannel(entry, opts.channel)) continue;
    if (r.notStarted) res.not_started.push(r.id);
    // A leg runs a test once; if sharding/projects repeat an id, a failure wins.
    const prev = res.results[r.id];
    res.results[r.id] = prev === 'failed' || r.outcome === 'failed' ? 'failed' : r.outcome;
    if (r.outcome !== 'failed') continue;
    // Two reds of one id (shards, projects): a toolchain red wins over a non-failing class.
    const classes = (res.failure_classes ??= {});
    const prevCls = classes[r.id];
    classes[r.id] = prevCls && !NON_FAILING_CLASSES.has(prevCls) ? prevCls : (r.cls ?? 'toolchain');
    const status = statusOn(entry, leg.target);
    (status === 'blocking' ? res.blocking_failures : status === 'advisory' ? res.advisory_failures : res.incubating_failures).push(r.id);
  }
  for (const entry of targets.test) {
    if (!gatesOn(entry, leg.target, leg.otp) || !runsOnChannel(entry, opts.channel) || statusOn(entry, leg.target) !== 'blocking') continue;
    const outcome = res.results[entry.id];
    if (outcome === 'skipped' || (outcome === undefined && opts.complete && inScope(entry.id))) res.blocking_not_run.push(entry.id);
  }
  if (res.blocking_failures.length || res.blocking_not_run.length || res.unlisted.length || res.errors.length || res.global_timeout) res.verdict = 'fail';
  return res;
}

/**
 * How a leg's job ends (BT-7553). `superseded` when its only reds that count are blocking tests
 * classed `superseded`: the test proved, from the published sha256 and bytes, that the rolling
 * release was replaced while it ran (lib/install.ts `supersededReason`). The job then ends without
 * failing, as a run whose release is replaced while resolving does. Everything else is the leg's
 * verdict: any other blocking red (`infra` too, which triage.yml re-runs), a blocking test that did
 * not run, an unlisted test, a report error or a global timeout fails it, and so does any red on a
 * channel that is not rolling. The leg's data does not change (`verdict` stays `fail`, the test
 * stays in `blocking_failures`), so the run's result is `inconclusive`, never `success`, and it is
 * no green night for graduation.
 */
export function legEnding(res: GateResult, channel: Channel | undefined): 'pass' | 'fail' | 'superseded' {
  if (res.verdict === 'pass') return 'pass';
  if (channel !== 'edge' && channel !== 'nightly') return 'fail';
  if (res.blocking_not_run.length || res.unlisted.length || res.errors.length || res.global_timeout) return 'fail';
  const superseded = res.blocking_failures.length > 0 && res.blocking_failures.every((id) => res.failure_classes?.[id] === 'superseded');
  return superseded ? 'superseded' : 'fail';
}

/**
 * A leg's job-summary markdown and its workflow commands (`::error ...`). The ids come
 * from a Playwright report; in the J9 report job that report was written by a job that
 * ran third-party code, so it is untrusted data.
 */
export function renderLeg(res: GateResult, ending: ReturnType<typeof legEnding> = res.verdict): { summary: string; commands: string[] } {
  const superseded = ending === 'superseded';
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
    not_started: res.not_started.map(md),
    unlisted: res.unlisted.map(md),
    errors: res.errors.map((m) => md(m.split('\n')[0] ?? '')),
  };
  const summary = [
    `**${res.target} · OTP ${res.otp}: ${ending.toUpperCase()}**`,
    ...res.blocking_failures.map((id) => (superseded ? `- ⏭️ superseded (the release moved on; did not pass, nothing filed): \`${id}\`` : `- ❌ blocking: \`${id}\``)),
    ...res.incubating_failures.map((id) => `- ⚠️ incubating (does not block; file a Bug): \`${id}\``),
    ...res.advisory_failures.map((id) => `- ⚠️ advisory (never blocks; file a Bug): \`${id}\``),
    ...res.blocking_not_run.map((id) => `- ❌ blocking test did not run: \`${id}\``),
    ...res.unlisted.map((id) => `- ❌ not listed in targets.toml: \`${id}\``),
    ...(res.global_timeout ? [`- ❌ global timeout: ${res.not_started.length} test(s) did not run`] : []),
    ...res.errors.map((m) => `- ❌ report error: ${m.split('\n')[0]}`),
  ].join('\n');
  const commands = [
    ...res.incubating_failures.map((id) => `::warning title=incubating red::${cmd(id)}`),
    ...res.advisory_failures.map((id) => `::warning title=advisory red::${cmd(id)}`),
    ...res.blocking_failures.map((id) => (superseded ? `::notice title=superseded::the release was replaced while this test ran; it did not pass: ${cmd(id)}` : `::error title=blocking red::${cmd(id)}`)),
    ...res.blocking_not_run.map((id) => `::error title=blocking test did not run::${cmd(id)}`),
    ...(res.global_timeout
      ? [`::error title=global timeout::the leg hit its global timeout; ${res.not_started.length} test(s) that gate on it did not run`]
      : []),
    ...res.unlisted.map((id) => `::error title=unlisted test::${cmd(id)} is not in targets.toml`),
  ];
  return { summary, commands };
}

// ───────────────────────── the run's verdict (BT-5314) ─────────────────────────

/**
 * A red in one of these classes never fails the gate (ADR 0154 § 10, BT-5314): `infra`
 * (the runner, network or a dependency failed) and `superseded` (the release moved on).
 * It does not pass it either: the blocking test did not pass, so the run is
 * `inconclusive`. triage.yml answers an `infra` red with one re-run of the failed jobs; a
 * `superseded` one is not re-run (the release moved on; the next candidate's run decides).
 */
export const NON_FAILING_CLASSES: ReadonlySet<FailureClass> = new Set(['infra', 'superseded']);

/**
 * The gate's result for a whole run, as sent to beamtalk in the `uat-gate` dispatch (the
 * ADR's vocabulary; beamtalk's promote.yml promotes only on `success`).
 *   success       every blocking test that gates on a leg of this run passed (J9 included)
 *   failure       a blocking test is red with a toolchain-side class, did not run, or the
 *                 gate is broken (an unlisted test, a failed resolve of the payload's assets)
 *   inconclusive  no `failure`, but every red blocking observation is `infra`: a blocking
 *                 red classed `infra`/`superseded`, a leg that left no result, or a report
 *                 with global errors (triage.yml classes both of those `infra` too)
 * `incubating` and `advisory` reds never enter it.
 */
export const RunResult = z.enum(['success', 'failure', 'inconclusive']);
export type RunResult = z.infer<typeof RunResult>;

/** One leg a run was planned with (gate.yml's resolve matrix). */
export interface PlannedLeg {
  target: TargetName;
  otp_role: 'min' | 'max';
  shard: number;
  /** The leg's shard count and grep (the matrix's); set by gate-verdict, read by the completeness check. */
  shards?: number;
  grep?: string;
}

/** The leg gate-result artifact name gate.yml uploads: `gate-result-<target>-otp<role>-<shard>-<attempt>`. */
export function legResultArtifact(leg: PlannedLeg, attempt: number | string): string {
  return `gate-result-${leg.target}-otp${leg.otp_role}-${leg.shard}-${attempt}`;
}

const LEG_ARTIFACT = /^gate-result-(linux-x86_64|macos-arm64|macos-x86_64|windows-x86_64)-otp(min|max)-(\d+)-(\d+)$/;

/** Parse a leg gate-result artifact name; null for anything else (J9's, a stray artifact). */
export function parseLegResultArtifact(name: string): (PlannedLeg & { attempt: number }) | null {
  const m = LEG_ARTIFACT.exec(name);
  if (!m) return null;
  return { target: TargetName.parse(m[1]), otp_role: m[2] as 'min' | 'max', shard: Number(m[3]), attempt: Number(m[4]) };
}

/** The fields of a leg's gate-result.json the verdict reads. Older artifacts have no classes. */
export const LegResultFile = z.object({
  target: TargetName,
  otp: z.enum(['min', 'max']),
  blocking_failures: z.array(z.string()),
  blocking_not_run: z.array(z.string()),
  unlisted: z.array(z.string()),
  errors: z.array(z.string()),
  global_timeout: z.boolean().default(false),
  not_started: z.array(z.string()).default([]),
  failure_classes: z.record(z.string(), z.enum(FAILURE_CLASSES)).default({}),
  /** id -> outcome of every test that gates on the leg (absent in artifacts written before BT-5428). */
  results: z.record(z.string(), z.enum(['passed', 'failed', 'skipped'])).optional(),
});
export type LegResultFile = z.infer<typeof LegResultFile>;

export interface RunInputs {
  /** `needs.resolve.result`: anything but `success` means the payload's assets were not verified. */
  resolve: string;
  /** Every leg the run was planned with. */
  planned: PlannedLeg[];
  /**
   * Leg results found, from EVERY attempt (BT-5716): a red that fails the gate on any attempt
   * fails the run, so a re-run cannot launder it; only the `inconclusive` reasons come from a
   * leg's newest attempt. A file that did not parse is `null`. `ran` is how many tests the leg's
   * report holds at all (any status); `0` is a red (BT-5716), unset is not checked.
   */
  found: Array<PlannedLeg & { attempt: number; result: LegResultFile | null; ran?: number }>;
  /**
   * BT-5650: reports that were not read because no trusted step recorded them (a file uploaded under
   * a leg's name by another job), and provenance that could not be read. Each is `inconclusive`:
   * never a result, never a green.
   */
  untrusted?: string[];
  /** J9: whether the run had J9 legs, the J9 report job's result and its verdict output. */
  j9?: { job: string; verdict: string };
  /** Perf (BT-5321): set when the run had perf legs; perf.yml's result and its report's verdict. */
  perf?: { job: string; verdict: string };
  /**
   * A release candidate whose private security run was not started: why, and what to do
   * (lib/security-results.ts `securityNotStarted`). A failure, whatever the tests' status (BT-7006).
   */
  securityNotStarted?: string;
  /**
   * BT-5428: set to check, per sharded leg that ran its whole project (no grep), that every
   * blocking test that gates on it was reported by SOME shard. A sharded leg is never
   * `complete` itself, so a test absent from all its shards would otherwise pass unseen.
   */
  completeness?: {
    targets: TargetsFile;
    dirs?: string[];
    exclude?: string[];
    /** The run's channel: a test whose `channels` leaves it out is not expected (unset: every test is). */
    channel?: Channel;
    /**
     * BT-5716: the test ids a grepped leg selects, keyed by its grep, as `playwright test --list`
     * gives them from the TRUSTED checkout. A grepped leg's expected tests are the blocking tests
     * that gate on it AND are in this list; a grepped leg with no list here is a red (fail closed).
     */
    listed?: Record<string, string[]>;
  };
}

export interface RunVerdict {
  result: RunResult;
  /** Why it is `failure` (empty unless it is). */
  failures: string[];
  /** Why it is inconclusive (reported even when `failures` already decides `failure`). */
  inconclusive: string[];
}

const legName = (l: PlannedLeg) => `${l.target} · OTP ${l.otp_role} · shard ${l.shard}`;

/** Decide the run's result from its legs (ADR 0154 § 10): only blocking tests count. */
export function runVerdict(i: RunInputs): RunVerdict {
  const failures: string[] = [];
  const inconclusive: string[] = [];
  if (i.resolve !== 'success') failures.push(`resolve: ${i.resolve} (the payload's assets were not verified)`);

  // After a failed resolve the security run is never asked for: resolve is the one cause to report.
  if (i.securityNotStarted && i.resolve === 'success') failures.push(i.securityNotStarted);

  const newest = new Map<string, (typeof i.found)[number]>();
  for (const f of i.found) {
    const k = legName(f);
    const prev = newest.get(k);
    if (!prev || f.attempt > prev.attempt) newest.set(k, f);
  }
  const planned = new Set(i.planned.map(legName));
  // BT-5716: every attempt's reds count. A blocking red (of a failing class), a blocking test that
  // did not run, an unlisted test, a global timeout, a malformed or mismatched result or a leg
  // that ran no tests on ANY attempt fails the run: a re-run that passes does not clear it.
  // Only the `inconclusive` reasons (an infra red, a report error) are the newest attempt's,
  // because answering those is what the one infra re-run is for.
  const byAttempt = [...i.found].filter((f) => planned.has(legName(f))).sort((a, b) => a.attempt - b.attempt || legName(a).localeCompare(legName(b)));
  const attempts = new Set(byAttempt.map((f) => f.attempt));
  const at = (f: { attempt: number }) => (attempts.size > 1 ? ` (attempt ${f.attempt})` : '');
  for (const f of byAttempt) {
    const leg = f;
    const r = f.result;
    const latest = newest.get(legName(leg)) === f;
    if (!r) {
      failures.push(`${legName(leg)}${at(f)}: its gate result is malformed`);
      continue;
    }
    if (r.target !== leg.target || r.otp !== leg.otp_role) {
      failures.push(`${legName(leg)}${at(f)}: its gate result is for ${r.target} · OTP ${r.otp}`);
      continue;
    }
    if (f.ran === 0) failures.push(`${legName(leg)}${at(f)}: ran no tests at all`);
    for (const id of r.blocking_failures) {
      const cls = r.failure_classes[id] ?? 'toolchain';
      if (!NON_FAILING_CLASSES.has(cls)) failures.push(`${legName(leg)}${at(f)}: blocking red (${cls}): ${id}`);
      else if (latest) inconclusive.push(`${legName(leg)}${at(f)}: blocking red (${cls}): ${id}`);
    }
    for (const id of r.blocking_not_run) failures.push(`${legName(leg)}${at(f)}: blocking test did not run: ${id}`);
    for (const id of r.unlisted) failures.push(`${legName(leg)}${at(f)}: not listed in targets.toml: ${id}`);
    if (r.global_timeout) {
      // Never silent, never `infra`: a re-run would hit the same wall. The leg needs more shards.
      const n = r.not_started.length;
      failures.push(
        `${legName(leg)}${at(f)}: hit its global timeout; ${n} test${n === 1 ? '' : 's'} did not run` +
          (n ? ` (${r.not_started.slice(0, 3).join('; ')}${n > 3 ? '; ...' : ''})` : ''),
      );
    }
    if (latest) for (const e of r.errors) inconclusive.push(`${legName(leg)}${at(f)}: report error: ${e.split('\n')[0]}`);
  }
  for (const leg of i.planned) {
    if (!newest.has(legName(leg))) inconclusive.push(`${legName(leg)}: no gate result (the leg crashed, timed out or was cancelled)`);
  }
  for (const u of i.untrusted ?? []) inconclusive.push(`provenance: ${u}`);

  if (i.completeness) {
    const { targets, dirs, exclude, listed, channel } = i.completeness;
    const inScope = legScope({ dirs, exclude });
    const roles = new Map<string, PlannedLeg[]>();
    // One group per (target, role, grep): a grepped leg of the same role must not switch the
    // whole-project leg's check off.
    for (const leg of i.planned) {
      const k = `${leg.target}/${leg.otp_role}/${leg.grep ?? ''}`;
      roles.set(k, [...(roles.get(k) ?? []), leg]);
    }
    for (const shards of roles.values()) {
      const first = shards[0]!;
      const grep = first.grep ?? '';
      // A whole-project leg on one shard is `complete` itself (evaluateLeg flags its absent
      // blocking tests). Every other leg, sharded or grepped (BT-5716), is checked here once
      // every shard reported a result that lists its tests.
      if (shards.length < 2 && !grep) continue;
      if (shards.length !== (first.shards ?? shards.length)) {
        failures.push(`${first.target} · OTP ${first.otp_role}${grep ? ` (grep ${grep})` : ''}: planned ${shards.length} of ${first.shards} shards`);
        continue;
      }
      const results = shards.map((l) => newest.get(legName(l))?.result);
      if (results.some((r) => !r?.results)) continue;
      const seen = new Set(results.flatMap((r) => Object.keys(r!.results!)));
      const label = `${first.target} · OTP ${first.otp_role}${grep ? ` (grep ${grep})` : ''}`;
      if (seen.size === 0) failures.push(`${label}: no test that gates on the leg ran on any shard`);
      let selects: (id: string) => boolean = () => true;
      if (grep) {
        const ids = listed?.[grep];
        if (!ids) {
          failures.push(`${label}: no expected test list for the grep (the gate cannot tell an absent test from a passing one)`);
          continue;
        }
        const set = new Set(ids);
        selects = (id) => set.has(id);
      }
      for (const entry of targets.test) {
        if (!gatesOn(entry, first.target, first.otp_role) || !runsOnChannel(entry, channel) || statusOn(entry, first.target) !== 'blocking') continue;
        if (inScope(entry.id) && selects(entry.id) && !seen.has(entry.id)) {
          failures.push(`${label}: blocking test did not run on any shard: ${entry.id}`);
        }
      }
    }
  }

  if (i.j9) {
    // J9's verdict already counts only its blocking tests (lib/j9-report.ts). The report job
    // reads third-party output as data; if it did not finish, J9 was not observed.
    if (i.j9.verdict === 'fail') failures.push('J9: a blocking downstream canary is red (see the J9 report)');
    else if (i.j9.job !== 'success' || i.j9.verdict !== 'pass') inconclusive.push(`J9: the report job ended ${i.j9.job} with verdict "${i.j9.verdict}"`);
  }

  if (i.perf) {
    // perf.yml's report job counts only blocking perf tests (a breach of a graduated one), and
    // says `inconclusive` for a perf leg it could not observe. Its verdict decides, not the
    // workflow's result: a perf LEG job that failed (setup, its timeout) is what the report
    // judges, and with every perf test incubating it must not hold a release up. No verdict
    // at all means the report job itself did not finish: inconclusive.
    if (i.perf.verdict === 'fail') failures.push('perf: a blocking perf test is red (see the perf report)');
    else if (i.perf.verdict !== 'pass') inconclusive.push(`perf: the perf report is "${i.perf.verdict || 'missing'}" (perf.yml ended ${i.perf.job})`);
  }

  const result: RunResult = failures.length ? 'failure' : inconclusive.length ? 'inconclusive' : 'success';
  return { result, failures, inconclusive };
}
