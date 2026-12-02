// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10, BT-5715). An `incubating` test may stay red because of a filed
// Bug only while that Bug exists and is open. A link to an issue that does not exist, or to Bugs
// that are all closed, keeps a test out of the gate for no reason: the test must graduate, or the
// link must be replaced by the open Bug that keeps it red.
//
// Linear is not reachable from the hermetic harness tests, so this runs from
// `linked-issues.yml` (main and schedule only, with LINEAR_API_KEY; never for a PR or a fork).
// tests/harness/blocking-set.test.ts stays hermetic and checks only that a link is present.
import { statusOn, type TargetsFile } from '../../lib/targets.ts';

/** What the check needs to know about one issue; null when it does not exist. */
export interface LinkedIssue {
  /** Linear's state type: triage, backlog, unstarted, started, completed, canceled, duplicate. */
  stateType: string;
  stateName?: string;
  /** For a Duplicate: the issue it duplicates. */
  duplicateOf?: string | null;
}

/** Closed state types (as lib/triage.ts CLOSED_STATES). */
const CLOSED = new Set(['completed', 'canceled', 'duplicate']);
/** How far a chain of Duplicates is followed. */
const MAX_HOPS = 5;

export type Lookup = (identifier: string) => Promise<LinkedIssue | null>;

/** The entries with links that must hold: a test incubating on some target, or an incubating security test. */
export function linkedEntries(targets: TargetsFile): Array<{ id: string; issues: string[] }> {
  const tests = targets.test.filter((t) => t.issues.length > 0 && t.targets.some((x) => statusOn(t, x) === 'incubating'));
  const sec = targets.security.test.filter((t) => t.issues.length > 0 && t.status === 'incubating');
  return [...tests, ...sec].map((t) => ({ id: t.id, issues: t.issues }));
}

/**
 * Why a linked issue does not hold, one line per entry; [] when every incubating test's links
 * exist and at least one of them is open (a Duplicate counts when the issue it duplicates is open).
 */
export async function linkedIssueProblems(targets: TargetsFile, lookup: Lookup): Promise<string[]> {
  const cache = new Map<string, Promise<LinkedIssue | null>>();
  const get = (id: string) => {
    if (!cache.has(id)) cache.set(id, lookup(id));
    return cache.get(id)!;
  };
  /** Is `id` open, following Duplicates? `missing` when it does not exist. */
  async function open(id: string): Promise<{ open: boolean; missing: boolean; state: string }> {
    let cur = id;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const s = await get(cur);
      if (!s) return { open: false, missing: cur === id, state: cur === id ? 'does not exist' : `duplicate of ${cur}, which does not exist` };
      if (!CLOSED.has(s.stateType)) return { open: true, missing: false, state: s.stateName ?? s.stateType };
      if (s.stateType === 'duplicate' && s.duplicateOf) {
        cur = s.duplicateOf;
        continue;
      }
      return { open: false, missing: false, state: cur === id ? (s.stateName ?? s.stateType) : `duplicate of ${cur} (${s.stateName ?? s.stateType})` };
    }
    return { open: false, missing: false, state: 'a chain of duplicates too long to follow' };
  }
  const out: string[] = [];
  for (const e of linkedEntries(targets)) {
    const states = await Promise.all(e.issues.map(async (i) => ({ i, ...(await open(i)) })));
    for (const s of states.filter((x) => x.missing)) out.push(`${e.id}: linked issue ${s.i} does not exist`);
    if (!states.some((s) => s.open)) {
      out.push(`${e.id}: every linked issue is closed (${states.map((s) => `${s.i}: ${s.state}`).join(', ')}); graduate the test or link the open Bug that keeps it red`);
    }
  }
  return out;
}
