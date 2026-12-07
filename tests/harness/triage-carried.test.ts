// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5810: a Bug a failed attempt of THIS run created still gets its analysis note. A re-run's
// `created` is 0 for it, so triage also counts `carried` (countCarried) and `analyse` runs when
// `created` or `carried` is non-zero. Linear is a FAKE; nothing here touches the network.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { countCarried, executeTriage, fingerprint, markFlaky, planTriage, extractReds, type DetailedReport, type LinearClient, type LinearIssue, type NewIssue, type Red, type RunContext } from '../../lib/triage.ts';
import { loadTargets } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const FIX = join(import.meta.dirname, 'fixtures', 'triage');
const report = (): DetailedReport => JSON.parse(readFileSync(join(FIX, 'in', 'report-linux-x86_64-otp28-1-1', 'test-results', 'report.json'), 'utf8'));
const base = markFlaky(extractReds(report(), loadTargets(), { target: 'linux-x86_64', otp: 'min' }, 1), () => false)[0]!;
/** Another defect: same leg, another test (so another fingerprint and another same-test marker). */
const other = (name: string): Red & { flaky: boolean } => {
  const test = `${base.test} ${name}`;
  return { ...base, test, fingerprint: fingerprint({ layer: base.layer, test, step: base.step, target: base.target, otp: base.otp, error: base.error }) };
};
const A = other('A');
const B = other('B');

interface Doc extends LinearIssue {
  description: string;
  comments: string[];
}
class FakeLinear implements LinearClient {
  issues: Doc[] = [];
  /** Throw on the nth createIssue (1-based). */
  failCreateAt = 0;
  creates = 0;
  hasCommentFails = false;
  async findOpenByToken(token: string) {
    return this.issues.find((i) => i.description.includes(token)) ?? null;
  }
  async createIssue(n: NewIssue) {
    if (++this.creates === this.failCreateAt) throw new Error('Linear HTTP 503');
    const i: Doc = { id: `id-${this.issues.length + 1}`, identifier: `BT-${9000 + this.issues.length}`, description: n.description, comments: [] };
    this.issues.push(i);
    return i;
  }
  async hasComment(id: string, token: string) {
    if (this.hasCommentFails) throw new Error('Linear HTTP 503');
    return this.issues.find((i) => i.id === id)!.comments.some((c) => c.includes(token));
  }
  async addComment(id: string, body: string) {
    this.issues.find((i) => i.id === id)!.comments.push(body);
  }
}
const ctx = (runId: number, attempt: number): RunContext => ({
  repo: 'jamesc/beamtalk-uat',
  runId,
  attempt,
  runUrl: `https://github.com/jamesc/beamtalk-uat/actions/runs/${runId}`,
  releaseRepo: 'jamesc/beamtalk',
  toolchain: () => ({ channel: 'edge', version: '0.6.0-edge+d0bd793', tag: 'edge', asset: 'beamtalk-linux-x86_64.tar.gz', sha256: 'a'.repeat(64) }),
  commits: { mergeCommit: async () => 'f'.repeat(40), contains: async () => true },
});
/** One triage attempt, as scripts/triage/run.ts does it: the outcomes and the `created` / `carried` outputs. */
async function attempt(linear: FakeLinear, reds: Array<Red & { flaky: boolean }>, runId: number, n: number) {
  const c = ctx(runId, n);
  const actions = planTriage(reds, c);
  const outcomes = await executeTriage(actions, c, linear, () => null);
  return { outcomes, created: outcomes.filter((o) => o.kind === 'created').length, carried: await countCarried(outcomes, actions, linear, runId) };
}

test('attempt 1 creates A and B then fails; attempt 2 of the same run carries both (created 0, carried 2)', async () => {
  const linear = new FakeLinear();
  linear.failCreateAt = 3; // A, B created; the third create (a later red) throws
  const first = await attempt(linear, [A, B, other('C')], 7, 1);
  expect(first.outcomes.some((o) => o.kind === 'error')).toBe(true);
  expect(first.created).toBe(2);
  const second = await attempt(linear, [A, B], 7, 2);
  expect(second.created).toBe(0);
  expect(second.carried).toBe(2);
  expect(second.outcomes.flatMap((o) => ('red' in o ? [o.red.fingerprint] : [])).sort()).toEqual([A.fingerprint, B.fingerprint].sort());
});

test('a carried red that already has uat-analysis-<run>-<fp> is not counted again', async () => {
  const linear = new FakeLinear();
  await attempt(linear, [A, B], 7, 1);
  linear.issues.find((i) => i.description.includes(`uat-fp-${A.fingerprint}`))!.comments.push(`note\n\nuat-analysis-7-${A.fingerprint}`);
  const second = await attempt(linear, [A, B], 7, 2);
  expect(second.created).toBe(0);
  expect(second.carried).toBe(1);
});

test('a Bug created by a DIFFERENT run (an exact repeat) is never carried: today\'s cost behaviour', async () => {
  const linear = new FakeLinear();
  await attempt(linear, [A, B], 6, 1);
  const repeat = await attempt(linear, [A, B], 7, 1);
  expect(repeat.created).toBe(0);
  expect(repeat.carried).toBe(0);
});

test('a Linear error while checking for the note counts the red (fails toward analysing)', async () => {
  const linear = new FakeLinear();
  await attempt(linear, [A], 7, 1);
  const c = ctx(7, 2);
  const actions = planTriage([A], c);
  const outcomes = await executeTriage(actions, c, linear, () => null);
  linear.hasCommentFails = true;
  expect(await countCarried(outcomes, actions, linear, 7)).toBe(1);
});

test('a carried security red (never analysed) and a GitHub-filed Bug are not counted', async () => {
  const linear = new FakeLinear();
  const sec: Red & { flaky: boolean } = { ...other('S'), cls: 'security' };
  await attempt(linear, [sec, A], 7, 1);
  const second = await attempt(linear, [sec, A], 7, 2);
  expect(second.carried).toBe(1); // A only
  // a GitHub-filed Bug (harness, downstream): its id is not a Linear id, so it is never asked
  const gh = { kind: 'commented', via: 'fingerprint', red: A, issue: { id: '12', identifier: 'jamesc/beamtalk-uat#12', description: 'uat-run-7-1-x' } } as const;
  const asked: string[] = [];
  const spy = { ...linear, hasComment: async (id: string) => (asked.push(id), false) } as unknown as LinearClient;
  expect(await countCarried([gh], [{ kind: 'file', red: A }] as never, spy, 7)).toBe(0);
  expect(asked).toEqual([]);
});

test('triage.yml: `triage` exposes carried and `analyse` runs when created OR carried is non-zero', () => {
  const code = readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
  expect(code).toContain('carried: ${{ steps.triage.outputs.carried }}');
  const start = code.indexOf('\n  analyse:\n');
  const cond = /\n {4}if: (.*)\n/.exec(code.slice(start))![1]!;
  expect(cond).toContain("needs.triage.outputs.has_claude == 'true'");
  expect(cond).toContain("needs.triage.outputs.dry_run != 'true'");
  expect(cond).toContain("(needs.triage.outputs.created != '0' && needs.triage.outputs.created != '') || (needs.triage.outputs.carried != '0' && needs.triage.outputs.carried != '')");
});
