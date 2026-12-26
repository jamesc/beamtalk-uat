// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Graduation (ADR 0154 § 10, BT-5718): an incubating test becomes blocking on a target after
 * GRADUATION_STREAK consecutive green runs on that target, one of them a release candidate,
 * with no open linked issue and no flaky result. Graduation makes the
 * gate stricter, so the bot needs no owner review for it. Demotion is weakening
 * (CLAUDE.md rule 2) and is never done here.
 */
import { z } from 'zod';
import type { TargetName } from '../schemas/index.ts';
import { TargetName as TargetNameSchema } from '../schemas/index.ts';
import { FAILURE_CLASSES } from './classify.ts';
import { parseLegResultArtifact, type GateResult, type Outcome } from './gate-result.ts';
import { gatesOn, inIsolatedSuite, ISOLATED_SUITES, ISOLATED_TEST_SUITES, parseTargets, PROMOTION_PROJECT, runsOnChannel, statusOn, type IsolatedSuite, type TargetsFile } from './targets.ts';

export const GRADUATION_STREAK = 10;

/** The channel of a gate run: a release candidate (`release`) or a rolling one. */
export type RunChannel = 'edge' | 'nightly' | 'release';

/** One completed gate run: every leg's result. Newest first in a history. */
export interface NightlyRun {
  runId: number;
  /** Absent in older callers: counts as a rolling run, never as the release candidate. */
  channel?: RunChannel;
  legs: GateResult[];
}

export interface Graduation {
  id: string;
  target: TargetName;
}

/**
 * Per (test, target) outcome of one run. A leg narrowed by `grep` legitimately does not
 * run every test, so green means: at least one leg for the target reported the test,
 * none failed it, and none skipped it. No report at all is `missing`, never green.
 * `mergeLegs` makes a red on ANY attempt of the run a red, so a flaky result (red, then green on
 * a re-run) is never green here (BT-5718: "no flaky result in those 10 runs").
 */
export function targetOutcome(run: NightlyRun, id: string, target: TargetName): Outcome | 'missing' {
  const legs = run.legs.filter((l) => l.target === target && id in l.results);
  if (legs.length === 0) return 'missing';
  if (legs.some((l) => l.results[id] === 'failed')) return 'failed';
  return legs.every((l) => l.results[id] === 'passed') ? 'passed' : 'skipped';
}

/** What is known of each linked issue: `open`, or `closed`. An issue not in the map is unknown. */
export type IssueStates = ReadonlyMap<string, 'open' | 'closed'>;

type TestEntry = TargetsFile['test'][number];

/**
 * The gate-run channels that run `entry` on `target` (BT-7006): those of the legs of its suite that
 * it gates on. An isolated suite (J9, J3, perf, the isolated adversarial tests) has legs of its own,
 * and its `edge-hourly` cadence is edge-hourly.yml's, never a gate run's: an edge gate run has a leg
 * on the target but does not run the test, so it says nothing about it. Nor does a run of a channel the
 * entry's own `channels` leaves out. J1 unflagged runs in no gate run.
 */
export function gateChannels(targets: TargetsFile, entry: TestEntry, target: TargetName): Set<RunChannel> {
  if (entry.id.startsWith(`${PROMOTION_PROJECT}/`)) return new Set();
  const here = <L extends { target: TargetName; otp: 'min' | 'max' }>(legs: L[]) => legs.filter((l) => l.target === target && gatesOn(entry, l.target, l.otp));
  const suites = [...Object.keys(ISOLATED_SUITES), ...Object.keys(ISOLATED_TEST_SUITES)] as IsolatedSuite[];
  const suite = suites.find((s) => inIsolatedSuite(entry, s));
  const on = new Set<string>(suite ? here(targets[suite].leg).flatMap((l) => l.cadences) : here(targets.leg).flatMap((l) => l.channels));
  return new Set((['edge', 'nightly', 'release'] as const).filter((c) => on.has(c) && runsOnChannel(entry, c)));
}

/** Does `run` count for a test that runs on `target` in the runs of `channels`? */
function countsFor(run: NightlyRun, target: TargetName, channels?: ReadonlySet<RunChannel>): boolean {
  if (channels && run.channel && !channels.has(run.channel)) return false;
  // A run with no result at all (it crashed before any leg reported) is red for every target.
  return run.legs.length === 0 || run.legs.some((l) => l.target === target);
}

/**
 * Whether graduation still needs a run of `channel`, given the newer runs already read (BT-7006): some
 * incubating (test, target) that such a run would run has fewer than `streak` runs that count. Edge
 * runs start every 20 minutes and skip some targets, so a fixed number of the newest runs never
 * reaches back to ten runs of those targets; older edge runs are skipped instead.
 */
export function needsRun(targets: TargetsFile, history: NightlyRun[], channel: RunChannel, streak = GRADUATION_STREAK): boolean {
  const wanted = new Map<string, [TargetName, Set<RunChannel>]>();
  for (const e of targets.test) {
    if (e.status === 'advisory') continue;
    for (const t of e.targets) {
      if (statusOn(e, t) === 'blocking') continue;
      const channels = gateChannels(targets, e, t);
      if (channels.has(channel)) wanted.set(`${t} ${[...channels].join()}`, [t, channels]);
    }
  }
  return [...wanted.values()].some(([t, channels]) => history.filter((r) => countsFor(r, t, channels)).length < streak);
}

/**
 * Why `entry` is held back from graduating on a target, or null when the bar is met
 * (owner decision on BT-5718, 2026-12-02): the newest GRADUATION_STREAK runs that ran a leg on the
 * target are all green for the test, at least one is a release-candidate run (the rest edge or
 * nightly), no linked issue is open, and no result is flaky (see {@link targetOutcome}).
 * A linked issue whose state is unknown holds the test: never a silent pass.
 * `channels` ({@link gateChannels}) are the runs that run the test there; a run of another channel
 * is not one of its runs. A run of these channels without a result for the test is not green.
 */
export function heldBack(
  entry: { id: string; issues: readonly string[] },
  target: TargetName,
  history: NightlyRun[],
  issueStates: IssueStates,
  streak = GRADUATION_STREAK,
  channels?: ReadonlySet<RunChannel>,
): string | null {
  const open = entry.issues.filter((i) => issueStates.get(i) !== 'closed');
  if (open.length) return `linked issue ${open.join(', ')} is open or its state is unknown`;
  if (channels && !channels.has('release')) return `no release-candidate run has a leg for it on ${target}`;
  const onTarget = history.filter((r) => countsFor(r, target, channels));
  const recent = onTarget.slice(0, streak);
  if (recent.length < streak) return `${recent.length} of ${streak} runs on ${target}`;
  const notGreen = recent.find((r) => targetOutcome(r, entry.id, target) !== 'passed');
  if (notGreen) return `not green in run ${notGreen.runId} (${targetOutcome(notGreen, entry.id, target)})`;
  if (!recent.some((r) => r.channel === 'release')) return `no release-candidate run among the last ${streak} on ${target}`;
  return null;
}

/**
 * Tests that earned `blocking` on a target. `history` is the completed gate runs (edge, nightly
 * and release), newest first; superseded/cancelled runs must be left out by the caller. The bar is
 * per target ({@link heldBack}): a target whose runs are fewer, or that has no release-candidate
 * run among its last ten, graduates nothing.
 */
export function findGraduations(targetsText: string, history: NightlyRun[], issueStates: IssueStates = new Map(), streak = GRADUATION_STREAK): Graduation[] {
  const targets = parseTargets(targetsText);
  const out: Graduation[] = [];
  for (const entry of targets.test) {
    if (entry.status === 'advisory') continue; // never blocks, so never graduates
    for (const target of entry.targets) {
      if (statusOn(entry, target) === 'blocking') continue;
      if (!(['min', 'max'] as const).some((o) => gatesOn(entry, target, o))) continue;
      if (heldBack(entry, target, history, issueStates, streak, gateChannels(targets, entry, target)) === null) out.push({ id: entry.id, target });
    }
  }
  return out;
}

/** The `[[test]]` block (start/end line indexes) whose `id` is `id`. */
function blockOf(lines: string[], id: string): [number, number] {
  const want = `id = ${JSON.stringify(id)}`;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== '[[test]]') continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
    if (lines.slice(i, end).some((l) => l.trim() === want)) return [i, end];
  }
  throw new Error(`targets.toml: no [[test]] block with ${want}`);
}

/**
 * A comment of an entry that calls its test red, at the start of a sentence ("# Red until BT-n
 * ships.", "# BT-m. Red on 0.8.0: ..."), as history: the test has just graduated, so the present
 * tense is wrong. Anything else is kept.
 */
const redAsHistory = (line: string): string =>
  line.replace(/^(#(?: .*\.)? )(?:Expected red|[Rr]ed)(?= (?:until|against|on|\())/, '$1Was red, before it graduated,');

/**
 * Rewrite targets.toml text so each graduation takes effect, keeping every comment. Once a test
 * is blocking on every target, a comment inside its entry that calls it red is put in the past tense
 * ({@link redAsHistory}).
 * When every declared target is (or becomes) blocking the test's own `status` flips
 * and the per-target overrides go; otherwise only that target's override is set.
 */
export function applyGraduations(targetsText: string, grads: Graduation[]): string {
  let text = targetsText;
  const byId = new Map<string, Set<TargetName>>();
  for (const g of grads) byId.set(g.id, (byId.get(g.id) ?? new Set()).add(g.target));
  for (const [id, newly] of byId) {
    const entry = parseTargets(text).test.find((t) => t.id === id);
    if (!entry) throw new Error(`graduation for unknown test ${id}`);
    if (entry.status === 'advisory') throw new Error(`${id} is advisory: it never graduates`);
    const blocking = new Set<TargetName>(entry.targets.filter((t) => statusOn(entry, t) === 'blocking'));
    for (const t of newly) blocking.add(t);
    const lines = text.split('\n');
    const [start, end] = blockOf(lines, id);
    const block = lines.slice(start, end).filter((l) => !/^\s*(status|status_by_target)\s*=/.test(l));
    const idAt = block.findIndex((l) => l.trim().startsWith('id ='));
    const all = entry.targets.every((t) => blocking.has(t));
    const insert = all
      ? [`status = "blocking"`]
      : [
          `status = "incubating"`,
          `status_by_target = { ${[...blocking].sort().map((t) => `${TargetNameSchema.parse(t)} = "blocking"`).join(', ')} }`,
        ];
    block.splice(idAt + 1, 0, ...insert);
    if (all) {
      // Only up to the entry's first blank line. A comment above a header is never touched: it may
      // describe several entries, and the others may still be red.
      for (let i = 0; i < block.length && block[i] !== ''; i++) block[i] = redAsHistory(block[i]!);
    }
    lines.splice(start, end - start, ...block);
    text = lines.join('\n');
  }
  parseTargets(text); // never emit a file the runner cannot read
  return text;
}

/** Merge the shards of one leg (same target and OTP role) into a single result. */
export function mergeLegs(parts: GateResult[]): GateResult[] {
  const merged = new Map<string, GateResult>();
  for (const p of parts) {
    const key = `${p.target}/${p.otp}`;
    const cur = merged.get(key);
    if (!cur) {
      merged.set(key, {
        ...p,
        results: { ...p.results },
        blocking_failures: [...p.blocking_failures],
        incubating_failures: [...p.incubating_failures],
        advisory_failures: [...(p.advisory_failures ?? [])],
        unlisted: [...p.unlisted],
        blocking_not_run: [...(p.blocking_not_run ?? [])],
        errors: [...p.errors],
        global_timeout: p.global_timeout ?? false,
        not_started: [...(p.not_started ?? [])],
      });
      continue;
    }
    for (const [id, o] of Object.entries(p.results)) cur.results[id] = cur.results[id] === 'failed' ? 'failed' : o;
    cur.blocking_failures.push(...p.blocking_failures);
    cur.incubating_failures.push(...p.incubating_failures);
    cur.advisory_failures.push(...(p.advisory_failures ?? []));
    cur.unlisted.push(...p.unlisted);
    cur.blocking_not_run.push(...(p.blocking_not_run ?? []));
    cur.errors.push(...p.errors);
    cur.global_timeout ||= p.global_timeout ?? false;
    cur.not_started.push(...(p.not_started ?? []));
    if (p.verdict === 'fail') cur.verdict = 'fail';
  }
  return [...merged.values()];
}

/**
 * The `gate-result-*` artifacts graduation reads (BT-5380): only the names the trusted jobs
 * upload. The gate's `result` job's (`gate-result-verdict-<attempt>`, BT-5716: every leg of that
 * attempt, evaluated from its report), a gate leg's own from before BT-5716
 * (`gate-result-<target>-otp<role>-<shard>-<attempt>`, for an attempt the run reached), and the
 * report jobs' (`gate-result-j9`, report.yml;
 * `gate-result-perf`, perf.yml), which compute the isolated legs' results from their data. Any
 * other name is not read. A NAME proves nothing about who uploaded it: on macOS and Windows a
 * job running third-party code still holds the run's Actions token and could upload one of
 * these names too (the residual risk, CLAUDE.md "Third-party code").
 */
export function isGraduationArtifact(name: string, runAttempts = Infinity): boolean {
  const leg = parseLegResultArtifact(name);
  if (leg) return leg.attempt >= 1 && leg.attempt <= runAttempts;
  // BT-5716: the gate's `result` job evaluates every leg from its report and uploads that
  // attempt's leg results as one artifact, `gate-result-verdict-<attempt>`.
  const verdict = /^gate-result-verdict-(\d+)$/.exec(name);
  if (verdict) return Number(verdict[1]) >= 1 && Number(verdict[1]) <= runAttempts;
  return name === 'gate-result-j9' || name === 'gate-result-perf';
}

/**
 * One gate-result file, as data (BT-5380): every field graduation reads, typed. A file that does
 * not match is not a result: the night has no green from it.
 */
export const GateResultFile = z.object({
  target: TargetNameSchema,
  otp: z.enum(['min', 'max']),
  verdict: z.enum(['pass', 'fail']),
  blocking_failures: z.array(z.string()),
  incubating_failures: z.array(z.string()),
  advisory_failures: z.array(z.string()).default([]),
  unlisted: z.array(z.string()),
  blocking_not_run: z.array(z.string()).default([]),
  errors: z.array(z.string()),
  global_timeout: z.boolean().default(false),
  not_started: z.array(z.string()).default([]),
  results: z.record(z.string(), z.enum(['passed', 'failed', 'skipped'])),
  failure_classes: z.record(z.string(), z.enum(FAILURE_CLASSES)).optional(),
});

/** Parse one gate-result file's text; `undefined` unless it is JSON that matches the schema. */
export function parseGateResultFile(text: string): GateResult | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const r = GateResultFile.safeParse(json);
  return r.success ? r.data : undefined;
}

/**
 * One completed nightly, for the private security tests (BT-5433): its candidate's `sha` and the
 * security results recorded for that sha (lib/security-tie.ts). `sha` is undefined for a red night
 * that recorded no handshake input; `results` is undefined when no results arrived for the sha.
 */
export interface SecurityNight {
  runId: number;
  sha?: string;
  results?: Record<string, 'pass' | 'fail' | 'skip'>;
}

/**
 * `[[security.test]]` IDs that earned `blocking`: `pass` in each of the last GRADUATION_STREAK
 * nightlies, tied by sha (owner decision on BT-5433). The newest nights whose results have not
 * arrived yet are pending, not counted either way; a night with no results behind a later one that
 * has them, a `fail`, a `skip` or a missing ID breaks the streak.
 */
export function findSecurityGraduations(targetsText: string, history: SecurityNight[], streak = GRADUATION_STREAK): string[] {
  const targets = parseTargets(targetsText);
  let start = 0;
  while (start < history.length && history[start]!.sha !== undefined && history[start]!.results === undefined) start++;
  const recent = history.slice(start, start + streak);
  if (recent.length < streak) return [];
  return targets.security.test.filter((t) => t.status === 'incubating' && recent.every((n) => n.results?.[t.id] === 'pass')).map((t) => t.id);
}

/** Flip each `[[security.test]]` block's `status` to `blocking`, keeping every comment. */
export function applySecurityGraduations(targetsText: string, ids: string[]): string {
  const lines = targetsText.split('\n');
  for (const id of ids) {
    const want = `id = ${JSON.stringify(id)}`;
    let done = false;
    for (let i = 0; i < lines.length && !done; i++) {
      if (lines[i]!.trim() !== '[[security.test]]') continue;
      let end = i + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
      if (!lines.slice(i, end).some((l) => l.trim() === want)) continue;
      const at = lines.slice(i, end).findIndex((l) => /^\s*status\s*=/.test(l));
      if (at < 0) throw new Error(`targets.toml: [[security.test]] ${id} has no status`);
      lines[i + at] = lines[i + at]!.replace(/(status\s*=\s*)"[^"]*"/, '$1"blocking"');
      done = true;
    }
    if (!done) throw new Error(`targets.toml: no [[security.test]] block with ${want}`);
  }
  const text = lines.join('\n');
  parseTargets(text); // never emit a file the runner cannot read
  return text;
}

/** Rows of the per-file table at most: the rest are summed in one line, so the body stays bounded. */
export const GRADUATION_BODY_MAX_FILES = 100;

/**
 * The counts that go in the graduation PR's description: by target and by test file. The full
 * list is not there: GitHub refuses a body over 65536 characters, and on 2026-12-18 one line per
 * graduation (562 of them) went over it, so no PR was opened. {@link graduationList} has the list,
 * for the job summary.
 */
export function graduationBody(grads: Graduation[], securityIds: string[] = []): string {
  const count = (keys: string[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const table = (head: string, rows: Array<[string, number]>) => [`| ${head} | graduations |`, '|---|---:|', ...rows.map(([k, n]) => `| ${k} | ${n} |`)];
  const tests = new Set(grads.map((g) => g.id)).size;
  const lines = [`${grads.length} (test, target) pairs across ${tests} tests, and ${securityIds.length} security IDs.`];
  if (grads.length) {
    const files = count(grads.map((g) => g.id.split('::')[0]!.slice(0, 120)));
    const shown = files.slice(0, GRADUATION_BODY_MAX_FILES);
    lines.push('', ...table('target', count(grads.map((g) => g.target))), '', ...table('file', shown));
    const rest = files.slice(shown.length);
    if (rest.length) lines.push('', `… and ${rest.length} more files with ${rest.reduce((n, [, c]) => n + c, 0)} graduations.`);
  }
  return lines.join('\n') + '\n';
}

/** Every graduation, one per line, for the job summary. */
export function graduationList(grads: Graduation[], securityIds: string[] = []): string {
  const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'");
  return [
    `### Graduations (${grads.length + securityIds.length})`,
    '',
    ...grads.map((g) => `- \`${md(g.id)}\` on ${g.target}`),
    ...securityIds.map((id) => `- ${md(id)} (security)`),
  ].join('\n') + '\n';
}
