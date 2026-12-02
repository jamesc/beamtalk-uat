// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5643: a `docs` red follows its targets.toml links to docs-LABELLED Bugs only.
//   - open docs Bug: comment on it;
//   - every linked docs Bug closed: the BT-5599 path (fix in the candidate: file a regression
//     with the fixedIn line; otherwise pending, a comment on the Done Bug only);
//   - only non-docs links: unchanged, the red files its own docs Bug.
// security, performance and downstream routing, and Post-promotion filing, stay as they were.
// Linear and GitHub are FAKES; nothing here touches the network.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  executeTriage,
  extractReds,
  linkIssues,
  markFlaky,
  planTriage,
  type CommitLookup,
  type DetailedReport,
  type FixEvidence,
  type LinearClient,
  type LinearIssue,
  type NewIssue,
  type Red,
  type RunContext,
  type ToolchainFacts,
} from '../../lib/triage.ts';
import { parseTargets, TARGETS_TOML } from '../../lib/targets.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'triage');
const TEST_ID = 'smoke/plumbing.test.ts::beamtalk new scaffolds a project that builds';
const targetsText = readFileSync(TARGETS_TOML, 'utf8');
const withLinks = (...issues: string[]) => parseTargets(linkIssues(targetsText, issues.map((issue) => ({ id: TEST_ID, issue }))));
const report = (): DetailedReport => JSON.parse(readFileSync(join(FIX, 'in', 'report-linux-x86_64-otp28-1-1', 'test-results', 'report.json'), 'utf8'));
const redsOn = (...links: string[]) => markFlaky(extractReds(report(), withLinks(...links), { target: 'linux-x86_64', otp: 'min' }, 1), () => false);
const as = (cls: Red['cls']) => redsOn('BT-5513').map((r) => ({ ...r, cls }));

type StateType = 'backlog' | 'started' | 'completed' | 'canceled' | 'duplicate';
interface FakeIssue extends LinearIssue {
  description: string;
  labels: string[];
  state: StateType;
  duplicateOf?: string;
  comments: string[];
  evidence: FixEvidence;
}

class FakeLinear implements LinearClient {
  issues: FakeIssue[] = [];
  created: NewIssue[] = [];
  seed(identifier: string, state: StateType, labels: string[], links: string[] = []): FakeIssue {
    const i: FakeIssue = { id: `seed-${identifier}`, identifier, description: '', labels, state, comments: [], evidence: { links, comments: [] } };
    this.issues.push(i);
    return i;
  }
  async findOpenByToken(token: string) {
    return this.issues.find((i) => !['completed', 'canceled', 'duplicate'].includes(i.state) && i.description.includes(token)) ?? null;
  }
  async getIssue(identifier: string) {
    const i = this.issues.find((x) => x.identifier === identifier);
    return i ? { issue: i, stateType: i.state, stateName: i.state, duplicateOf: i.duplicateOf ?? null } : null;
  }
  async fixEvidence(identifier: string) {
    return this.issues.find((x) => x.identifier === identifier)!.evidence;
  }
  async createIssue(n: NewIssue) {
    this.created.push(n);
    const i: FakeIssue = { id: `id-${this.issues.length + 1}`, identifier: `BT-${9000 + this.issues.length}`, description: n.description, labels: n.labels, state: 'backlog', comments: [], evidence: { links: [], comments: [] } };
    this.issues.push(i);
    return i;
  }
  async hasComment(id: string, token: string) {
    return this.issues.find((i) => i.id === id)!.comments.some((c) => c.includes(token));
  }
  async addComment(id: string, body: string) {
    this.issues.find((i) => i.id === id)!.comments.push(body);
  }
}

const CANDIDATE = 'c'.repeat(40);
const FIXSHA = 'f'.repeat(40);
const PR = 'https://github.com/jamesc/beamtalk/pull/5937';
const gh = (inside: boolean): CommitLookup => ({ mergeCommit: async () => FIXSHA, contains: async () => inside });
const facts: ToolchainFacts = { channel: 'edge', version: '0.6.0-edge+e0ded82', tag: 'edge', sha: CANDIDATE, asset: 'beamtalk-edge-linux-x86_64.tar.gz', sha256: 'a'.repeat(64) };
const ctx = (commits: CommitLookup, over: Partial<RunContext> = {}): RunContext => ({
  repo: 'jamesc/beamtalk-uat',
  runId: 1,
  attempt: 1,
  runUrl: 'https://github.com/jamesc/beamtalk-uat/actions/runs/1',
  releaseRepo: 'jamesc/beamtalk',
  toolchain: () => facts,
  commits,
  ...over,
});
const run = (reds: Array<Red & { flaky: boolean }>, linear: LinearClient, c: RunContext) => executeTriage(planTriage(reds, c), c, linear);

test('docs red + an open docs-labelled link: comment on it, file nothing', async () => {
  const linear = new FakeLinear();
  const open = linear.seed('BT-5513', 'started', ['Bug', 'docs']);
  const out = await run(as('docs'), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5513' } }]);
  expect(linear.created).toHaveLength(0);
  expect(open.comments).toHaveLength(1);
});

test('docs red + a Done docs link whose fix is in the candidate: file a regression with the fixedIn line', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5513', 'completed', ['Bug', 'docs'], [PR]);
  const out = await run(as('docs'), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'created' }]);
  expect(linear.created).toHaveLength(1);
  expect(linear.created[0]!.labels).toContain('docs');
  expect(linear.created[0]!.description).toContain('BT-5513');
  expect(linear.created[0]!.description).toContain('is in the candidate');
});

test('docs red + a Done docs link whose fix is NOT in the candidate: pending, a comment on the Done Bug only', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5513', 'completed', ['Bug', 'docs'], [PR]);
  const out = await run(as('docs'), linear, ctx(gh(false)));
  expect(out).toMatchObject([{ kind: 'commented', via: 'pending-fix', issue: { identifier: 'BT-5513' } }]);
  expect(linear.created).toHaveLength(0);
  expect(done.comments[0]).toContain('fix not in candidate');
});

test('docs red + only non-docs links (a toolchain Bug): files its own docs Bug, unchanged', async () => {
  const linear = new FakeLinear();
  const open = linear.seed('BT-5513', 'started', ['Bug', 'cli']);
  const out = await run(as('docs'), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'created' }]);
  expect(open.comments).toHaveLength(0);
  expect(linear.created[0]!.labels).toContain('docs');
});

test('security, performance and downstream reds never follow a docs link', async () => {
  for (const cls of ['security', 'performance', 'downstream'] as const) {
    const linear = new FakeLinear();
    const open = linear.seed('BT-5513', 'started', ['Bug', 'docs']);
    const reds = as(cls).map((r) => (cls === 'downstream' ? { ...r, repo: 'owner/pkg' } : r));
    await run(reds, linear, ctx(gh(true)));
    expect(open.comments, cls).toHaveLength(0);
  }
});

test('a docs red in a Post-promotion run (priority floor) still files rather than following its docs link', async () => {
  const linear = new FakeLinear();
  const open = linear.seed('BT-5513', 'started', ['Bug', 'docs']);
  const out = await run(as('docs'), linear, ctx(gh(true), { priority: 2 }));
  expect(out).toMatchObject([{ kind: 'created' }]);
  expect(open.comments).toHaveLength(0);
});

test('docs red + links whose labels are unknown: nothing is followed, it files its own docs Bug', async () => {
  const linear = new FakeLinear();
  const open = linear.seed('BT-5513', 'started', []);
  delete (open as { labels?: string[] }).labels;
  const out = await run(as('docs'), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'created' }]);
  expect(open.comments).toHaveLength(0);
});

test('docs red + two links, a non-docs one first: the docs one is still followed', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'started', ['Bug', 'cli']);
  const docs = linear.seed('BT-5513', 'started', ['Bug', 'docs']);
  const out = await run(redsOn('BT-5395', 'BT-5513').map((r) => ({ ...r, cls: 'docs' as const })), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5513' } }]);
  expect(docs.comments).toHaveLength(1);
});

test('docs red + an unlabelled Duplicate of an open docs Bug: the chain is followed to the docs Bug', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5513', 'duplicate', ['Bug'], []).duplicateOf = 'BT-6000';
  const canon = linear.seed('BT-6000', 'started', ['Bug', 'docs']);
  const out = await run(as('docs'), linear, ctx(gh(true)));
  expect(out).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-6000' } }]);
  expect(canon.comments).toHaveLength(1);
});
