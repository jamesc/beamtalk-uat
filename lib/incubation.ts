// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The ceiling on incubation (ADR 0154 § 10, BT-5718, owner decision 2026-12-02): an incubating
 * test with no open linked issue for more than INCUBATION_CEILING_DAYS must graduate or be deleted,
 * and an incubating test that is red must link an open issue. Pure; the Linear and git reads are
 * done by scripts/governance/check-incubation.ts.
 */
import type { NightlyOutcome } from '../scripts/governance/linked-issues.ts';
import { isGatedTarget } from './bench.ts';
import { gatesOn, inIsolatedSuite, statusOn, type TargetsFile } from './targets.ts';

export const INCUBATION_CEILING_DAYS = 14;

/**
 * Day the check landed. A test that was already incubating then has no age before it, so
 * the first overdue is CEILING_STARTS + INCUBATION_CEILING_DAYS; without this the 240 tests that
 * existed would all fail on the first run (judgement call in BT-5718: the owner may move it).
 */
export const CEILING_STARTS = '2026-12-07';

const DAY_MS = 24 * 3600 * 1000;

/**
 * The date each test id first appeared in targets.toml, from `git log -p --format=%cI --reverse`
 * of that file. Only an added `id = "..."` line counts, and the first time wins.
 */
export function landedDates(gitLogP: string): Map<string, string> {
  const out = new Map<string, string>();
  let date = '';
  for (const line of gitLogP.split('\n')) {
    if (/^\d{4}-\d{2}-\d{2}T/.test(line)) date = line.slice(0, 10);
    else if (line.startsWith('+id = ') && date) {
      try {
        const id = JSON.parse(line.slice('+id = '.length)) as unknown;
        if (typeof id === 'string' && !out.has(id)) out.set(id, date);
      } catch {
        /* not a plain string: not an id line */
      }
    }
  }
  return out;
}

/** A linked issue: open, or closed on `closedOn` (YYYY-MM-DD, when known). */
export type IssueFact = { open: true } | { open: false; closedOn?: string };

export interface IncubationInput {
  targets: TargetsFile;
  now: Date;
  /** Date (YYYY-MM-DD) each test id landed; an id with no date counts from CEILING_STARTS. */
  landed: ReadonlyMap<string, string>;
  /** Linked issue -> fact; an issue not in the map does not exist (a problem). */
  issues: ReadonlyMap<string, IssueFact>;
  /** The latest nightly's outcome per test per target; undefined when it could not be read. */
  nightly?: ReadonlyMap<string, ReadonlyMap<string, NightlyOutcome>>;
}

type Entry = TargetsFile['test'][number];

/**
 * Whether `t` is report-only by design on `target` (owner decision 2026-12-26, BT-7006): a perf test
 * on a target whose gate can never fail (lib/bench.ts `GATED_TARGETS`). It has no green there to
 * graduate on, so the ceiling does not count that target. It still counts the test on every other.
 */
export const reportOnlyByDesign = (t: Entry, target: Entry['targets'][number]): boolean => inIsolatedSuite(t, 'perf') && !isGatedTarget(target);

/**
 * The targets whose incubation the ceiling counts for `t`: those it runs on. A target every OTP role of
 * which is excluded has no run to graduate on, so its default status says nothing (BT-7006). A test
 * excluded everywhere never runs at all: all its targets count, so it stays flagged.
 */
const clockTargets = (t: Entry): Entry['targets'] => {
  const runs = t.targets.filter((x) => (['min', 'max'] as const).some((o) => gatesOn(t, x, o)));
  return runs.length ? runs : t.targets;
};

const later = (a: string, b: string) => (a > b ? a : b);

/**
 * Why a test is over the ceiling, or red without an open link; one line per problem, [] when
 * every incubating test is within it. A security test (by ID only) has the ceiling and no red check.
 */
export function incubationProblems(i: IncubationInput): string[] {
  const out: string[] = [];
  const entries = [
    ...i.targets.test
      .filter((t) => t.status !== 'advisory' && t.targets.some((x) => statusOn(t, x) === 'incubating'))
      .map((t) => ({ id: t.id, issues: t.issues, clock: clockTargets(t).some((x) => statusOn(t, x) === 'incubating' && !reportOnlyByDesign(t, x)), red: t.targets.filter((x) => statusOn(t, x) === 'incubating' && i.nightly?.get(t.id)?.get(x) === 'red') })),
    ...i.targets.security.test.filter((t) => t.status === 'incubating').map((t) => ({ id: t.id, issues: t.issues, clock: true, red: [] as string[] })),
  ];
  for (const e of entries) {
    const facts = e.issues.map((n) => i.issues.get(n));
    if (facts.some((f) => f?.open)) continue; // an open linked issue holds the test, red or not
    // BT-5889: no linked issue is open here (an open one `continue`d above), so a red test fails whether
    // it links nothing or only issues that are closed, canceled, duplicates or do not resolve.
    if (e.red.length) {
      const links = e.issues.length === 0 ? 'links no issue' : `links no open issue (${e.issues.map((n) => `${n} ${i.issues.get(n) ? 'closed' : 'not found'}`).join(', ')})`;
      out.push(`${e.id}: red on ${e.red.join(', ')} in the latest nightly and ${links}; link the open Bug that keeps it red`);
    }
    if (!e.clock) continue; // incubating only where it is report-only by design
    // The clock: since it landed (never before the check did), or since its last linked issue closed.
    let since = later(i.landed.get(e.id) ?? CEILING_STARTS, CEILING_STARTS);
    for (const f of facts) if (f && !f.open && f.closedOn) since = later(since, f.closedOn);
    const days = Math.floor((i.now.getTime() - Date.parse(`${since}T00:00:00Z`)) / DAY_MS);
    if (days > INCUBATION_CEILING_DAYS) {
      out.push(`${e.id}: incubating for ${days} days (since ${since}) with no open linked issue, over the ${INCUBATION_CEILING_DAYS}-day ceiling; graduate it or delete it`);
    }
  }
  return out;
}
