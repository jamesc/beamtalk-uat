// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The per-candidate tally in the gate's step summary (ADR 0154 § 10, BT-5718): how many
 * (test, target) observations were blocking, incubating-green and incubating-red. An incubating
 * red never fails the gate, so without this it is invisible at promotion time.
 */
import type { GateResult } from './gate-result.ts';
import { statusOn, type TargetsFile } from './targets.ts';

export interface GateTally {
  /** Observations of a `blocking` test on a target: green / red. */
  blockingGreen: number;
  blockingRed: number;
  incubatingGreen: number;
  incubatingRed: number;
  /** `id (target)` of every incubating red, sorted, with its linked issues. */
  incubatingRedList: Array<{ id: string; target: string; issues: string[] }>;
}

/**
 * Tally one candidate's legs. One observation is a (test, target): red if it failed on any leg
 * (OTP role, shard, attempt) of that target, else green if it passed on at least one. A skipped
 * result, an `advisory` test and a test not listed in targets.toml are not counted.
 */
export function tallyGate(legs: GateResult[], targets: TargetsFile): GateTally {
  const byId = new Map(targets.test.map((t) => [t.id, t]));
  const seen = new Map<string, 'green' | 'red'>(); // `${id}\0${target}`
  for (const leg of legs) {
    for (const [id, o] of Object.entries(leg.results)) {
      if (o === 'skipped') continue;
      const key = `${id}\0${leg.target}`;
      if (o === 'failed') seen.set(key, 'red');
      else if (!seen.has(key)) seen.set(key, 'green');
    }
  }
  const t: GateTally = { blockingGreen: 0, blockingRed: 0, incubatingGreen: 0, incubatingRed: 0, incubatingRedList: [] };
  for (const [key, o] of seen) {
    const [id, target] = key.split('\0') as [string, (typeof targets.test)[number]['targets'][number]];
    const entry = byId.get(id);
    if (!entry) continue;
    const status = statusOn(entry, target);
    if (status === 'blocking') o === 'red' ? t.blockingRed++ : t.blockingGreen++;
    else if (status === 'incubating') {
      if (o === 'red') {
        t.incubatingRed++;
        t.incubatingRedList.push({ id, target, issues: entry.issues });
      } else t.incubatingGreen++;
    }
  }
  t.incubatingRedList.sort((a, b) => a.id.localeCompare(b.id) || a.target.localeCompare(b.target));
  return t;
}

/** The tally as step-summary markdown; `max` caps the list of incubating reds. */
export function renderTally(t: GateTally, max = 30): string {
  const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").slice(0, 200);
  const lines = [
    '### Tests by status (this candidate)',
    '',
    '| | green | red |',
    '|---|---:|---:|',
    `| blocking | ${t.blockingGreen} | ${t.blockingRed} |`,
    `| incubating | ${t.incubatingGreen} | ${t.incubatingRed} |`,
    '',
    'One count per (test, target). An incubating red does not fail the gate, but it is a known defect in this candidate.',
  ];
  if (t.incubatingRedList.length) {
    lines.push('', `Incubating reds (${t.incubatingRedList.length}):`);
    for (const r of t.incubatingRedList.slice(0, max)) lines.push(`- ${md(r.id)} on ${r.target}${r.issues.length ? ` (${r.issues.join(', ')})` : ' (no linked issue)'}`);
    if (t.incubatingRedList.length > max) lines.push(`- … and ${t.incubatingRedList.length - max} more`);
  }
  return lines.join('\n');
}
