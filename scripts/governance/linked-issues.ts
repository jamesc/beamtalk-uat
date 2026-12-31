// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10, BT-5715, BT-5736). An `incubating` test may stay red because of a
// filed Bug only while that Bug exists and is open. A link to an issue that does not exist, or a
// link to a closed issue while the test is still red, keeps a test out of the gate for no reason:
// the test must graduate, or the link must be replaced by the open Bug that keeps it red.
//
// The rule (owner decision on BT-5736, 2026-12-02, "Accept 1"), for each incubating entry's links:
//   - a link to an issue that does not exist fails;
//   - a Duplicate or Canceled link always fails, naming the original issue;
//   - an open link holds the entry;
//   - with no open link, a Done link holds only if the test was green on every leg it ran in the
//     latest completed nightly Gate run. The link stays (triage's BT-5599 regression logic reads
//     it). A red on any leg fails: link the open Bug that keeps it red. "Green" is per target: the
//     test must have passed on every target it is incubating on that has a nightly leg for its
//     suite in targets.toml (a target whose leg reported no result is not green, whatever the
//     other targets did). A test that did not run there, or a nightly that could not be read,
//     fails closed: it is never a silent pass.
//
// Linear is not reachable from the hermetic harness tests, so this runs from
// `linked-issues.yml` (main and schedule only, with LINEAR_API_KEY; never for a PR or a fork).
// tests/harness/blocking-set.test.ts stays hermetic and checks only that a link is present.
import type { GateResult } from '../../lib/gate-result.ts';
import { parseIssueRef } from '../../lib/issue-ref.ts';
import { gatesOn, inIsolatedSuite, ISOLATED_SUITES, ISOLATED_TEST_SUITES, runsOnChannel, statusOn, type IsolatedSuite, type TargetsFile } from '../../lib/targets.ts';

/** What the check needs to know about one issue; null when it does not exist. */
export interface LinkedIssue {
  /** Linear's state type: triage, backlog, unstarted, started, completed, canceled, duplicate. An issue of GitHub gets the one that fits. */
  stateType: string;
  stateName?: string;
  /** For a Duplicate: the issue it duplicates. */
  duplicateOf?: string | null;
}

/** Closed state types (as lib/triage.ts CLOSED_STATES). */
export const CLOSED = new Set(['completed', 'canceled', 'duplicate']);
/** How far a chain of Duplicates is followed to name the original. */
const MAX_HOPS = 5;

export type Lookup = (identifier: string) => Promise<LinkedIssue | null>;

/** A test's result on one target in one nightly: red if it failed on any leg there, green if it passed on every leg it ran there. */
export type NightlyOutcome = 'green' | 'red';
/** test id -> target -> outcome. A target where the test never ran (or was only skipped) is absent. */
export type NightlyOutcomes = ReadonlyMap<string, ReadonlyMap<string, NightlyOutcome>>;

/**
 * The latest completed nightly Gate run, as the check sees it: each test's outcome, or why the
 * run could not be read (then every Done link that needs it fails closed).
 */
export type Nightly = { runId: number; outcomes: NightlyOutcomes } | { error: string };

/**
 * Each test's outcome per target over every leg of one nightly (its `gate-result-*` files, shards
 * and OTP roles and all): `red` on a target if it failed on any leg there, else `green` if it
 * passed on at least one. A target where it was only skipped, or never appears, is absent.
 */
export function nightlyOutcomes(legs: GateResult[]): Map<string, Map<string, NightlyOutcome>> {
  const out = new Map<string, Map<string, NightlyOutcome>>();
  for (const leg of legs) {
    for (const [id, o] of Object.entries(leg.results)) {
      if (o === 'skipped') continue;
      const byTarget = out.get(id) ?? new Map<string, NightlyOutcome>();
      out.set(id, byTarget);
      if (o === 'failed') byTarget.set(leg.target, 'red');
      else if (!byTarget.has(leg.target)) byTarget.set(leg.target, 'green');
    }
  }
  return out;
}

/** One completed nightly run, as the check needs it. */
export interface NightlyRow {
  databaseId: number;
  conclusion: string;
  attempt: number;
}

/** How many skipped nights (a `success` with no artifacts) are passed over before giving up. */
const MAX_SKIPPED_NIGHTS = 5;

/**
 * The latest completed nightly Gate run (`list`: newest first) and its outcomes. `read` gives a
 * run's gate-result files: `undefined` when it has no `gate-result-*` artifact, and it throws when
 * the artifacts could not be fetched. A `success` with no artifacts is a skipped night (the
 * rolling release was not published), as graduation counts it, so the one before it is read.
 * Everything else that cannot be read is an error, on which the check fails closed: a failed
 * night with no result, a fetch that failed, a run whose files all failed the schema, no nightly.
 */
export function latestNightlyFrom(list: () => NightlyRow[], read: (row: NightlyRow) => GateResult[] | undefined): Nightly {
  const why = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0];
  let rows: NightlyRow[];
  try {
    rows = list();
  } catch (e) {
    return { error: `listing the nightly Gate runs failed: ${why(e)}` };
  }
  for (const row of rows.slice(0, MAX_SKIPPED_NIGHTS)) {
    let parts: GateResult[] | undefined;
    try {
      parts = read(row);
    } catch (e) {
      return { error: `reading nightly run ${row.databaseId} failed: ${why(e)}` };
    }
    if (parts === undefined && row.conclusion === 'success') continue;
    if (!parts?.length) return { error: `nightly run ${row.databaseId} has no readable gate result` };
    return { runId: row.databaseId, outcomes: nightlyOutcomes(parts) };
  }
  return { error: rows.length ? `none of the last ${Math.min(rows.length, MAX_SKIPPED_NIGHTS)} completed nightlies has a gate result` : 'no completed nightly Gate run' };
}

/** The entries with links that must hold: a test incubating on some target, or an incubating security test. */
type TestEntryOf<T> = T extends { test: Array<infer E> } ? E : never;

/**
 * The targets on which a nightly runs `entry`: those with a leg of its suite whose cadence (or
 * channel) includes `nightly` and an OTP role the entry gates on. The suite is its isolated one
 * (J9, J3, perf, adversarial `isolated`), else the gate's `[[leg]]`s.
 */
export function nightlyTargets(targets: TargetsFile, entry: TestEntryOf<TargetsFile>): string[] {
  if (!runsOnChannel(entry, 'nightly')) return [];
  const suites = [...Object.keys(ISOLATED_SUITES), ...Object.keys(ISOLATED_TEST_SUITES)] as IsolatedSuite[];
  const suite = suites.find((x) => inIsolatedSuite(entry, x));
  const legs = suite ? targets[suite].leg.filter((l) => l.cadences.includes('nightly')) : targets.leg.filter((l) => l.channels.includes('nightly'));
  return [...new Set(legs.filter((l) => gatesOn(entry, l.target, l.otp)).map((l) => l.target))];
}

/**
 * `incubatingOn`: the targets the test is incubating on and a nightly runs it on
 * ({@link nightlyTargets}): where a Done link must be shown green. A security test runs in no gate
 * leg, so it has none.
 */
export function linkedEntries(targets: TargetsFile): Array<{ id: string; issues: string[]; incubatingOn: string[] }> {
  const tests = targets.test
    .filter((t) => t.issues.length > 0 && t.targets.some((x) => statusOn(t, x) === 'incubating'))
    .map((t) => ({
      id: t.id,
      issues: t.issues,
      incubatingOn: nightlyTargets(targets, t).filter((x) => statusOn(t, x as (typeof t.targets)[number]) === 'incubating'),
    }));
  const sec = targets.security.test.filter((t) => t.issues.length > 0 && t.status === 'incubating').map((t) => ({ id: t.id, issues: t.issues, incubatingOn: [] }));
  return [...tests, ...sec];
}

/**
 * Why a linked issue does not hold, one line per problem; [] when every incubating entry's links
 * meet the rule at the top of this file.
 */
export async function linkedIssueProblems(targets: TargetsFile, lookup: Lookup, nightly: Nightly): Promise<string[]> {
  const cache = new Map<string, Promise<LinkedIssue | null>>();
  const get = (id: string) => {
    if (!cache.has(id)) cache.set(id, lookup(id));
    return cache.get(id)!;
  };
  /** The issue a Duplicate finally duplicates, and its state: `BT-9 (Done)`. */
  async function original(of: string): Promise<string> {
    let cur = of;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const s = await get(cur);
      if (!s) return `${cur} (which does not exist)`;
      if (s.stateType !== 'duplicate' || !s.duplicateOf) return `${cur} (${s.stateName ?? s.stateType})`;
      cur = s.duplicateOf;
    }
    return `${cur} (a chain of duplicates too long to follow)`;
  }
  const out: string[] = [];
  for (const e of linkedEntries(targets)) {
    const links = await Promise.all(e.issues.map(async (i) => ({ i, s: await get(i) })));
    let held = false;
    const done: string[] = [];
    for (const { i, s } of links) {
      if (!s) {
        out.push(`${e.id}: linked issue ${i} does not exist`);
      } else if (s.stateType === 'duplicate') {
        const orig = s.duplicateOf ? await original(s.duplicateOf) : (parseIssueRef(i)?.where === 'github' ? 'an issue GitHub does not name (say "Duplicate of owner/repo#n" in a comment on it)' : 'an issue Linear does not name');
        out.push(`${e.id}: linked issue ${i} is a Duplicate of ${orig}; link the original, or the open Bug that keeps the test red, instead`);
      } else if (s.stateType === 'canceled') {
        const orig = s.duplicateOf ? `; its original is ${await original(s.duplicateOf)}` : '';
        out.push(`${e.id}: linked issue ${i} is ${s.stateName ?? 'Canceled'}${orig}; link the open Bug that keeps the test red instead`);
      } else if (CLOSED.has(s.stateType)) {
        done.push(i);
      } else {
        held = true;
      }
    }
    if (held || done.length === 0) continue;
    const list = done.join(', ');
    if ('error' in nightly) {
      out.push(`${e.id}: linked issue ${list} is Done, and the latest nightly could not be read (${nightly.error}), so the test cannot be shown green; failing closed`);
      continue;
    }
    const byTarget = nightly.outcomes.get(e.id) ?? new Map<string, NightlyOutcome>();
    const red = [...byTarget].filter(([, o]) => o === 'red').map(([t]) => t).sort();
    const notRun = e.incubatingOn.filter((t) => byTarget.get(t) !== 'green');
    if (red.length) {
      out.push(`${e.id}: linked issue ${list} is Done, but the test was red in the latest nightly (run ${nightly.runId}, on ${red.join(', ')}); link the open Bug that keeps it red`);
    } else if (byTarget.size === 0 || notRun.length) {
      const where = byTarget.size === 0 ? '' : ` on ${notRun.join(', ')}, where it is incubating`;
      out.push(`${e.id}: linked issue ${list} is Done, and the test did not run in the latest nightly (run ${nightly.runId})${where}, so it cannot be shown green; link the open Bug that keeps it out, or graduate it`);
    }
  }
  return out;
}
