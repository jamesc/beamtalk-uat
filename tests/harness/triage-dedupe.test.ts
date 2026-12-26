// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5449: triage files ONE Bug per defect, not one per leg or per error text.
//   1. a red test whose targets.toml entry links an OPEN issue gets a comment there, no new Bug;
//   2. the same test red on another leg (or with another error line) comments on the open
//      triage Bug for that test (the `uat-test-` marker), not a new one;
//   3. every linked issue closed (Done, Canceled, Duplicate of a closed one) is a regression:
//      file, and say which issue it regressed from. A Done one only when its fix is in the
//      candidate (BT-5599, triage-fix-in-candidate.test.ts): here each Done link carries a
//      merged fix PR that `inCandidate` says the candidate contains;
//   4. the link PR never adds an ID already listed, nor a Duplicate or Canceled Bug;
//   6. a dry run prints the decision for each red.
// Linear is a FAKE throughout; nothing here touches the network.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as triage from '../../lib/triage.ts';
import { linkIssues, markFlaky, planTriage, executeTriage, extractReds, type CommitLookup, type DetailedReport, type LinearClient, type LinearIssue, type NewIssue, type Red, type RunContext } from '../../lib/triage.ts';
import { parseTargets, TARGETS_TOML } from '../../lib/targets.ts';
import { asIncubating } from './incubating.ts';
import { linearClient } from '../../scripts/triage/linear.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const FIX = join(import.meta.dirname, 'fixtures', 'triage');
const TEST_ID = 'smoke/plumbing.test.ts::beamtalk new scaffolds a project that builds';
const targetsText = asIncubating(readFileSync(TARGETS_TOML, 'utf8'), TEST_ID);
const loadTargets = () => parseTargets(targetsText);
/** targets.toml with TEST_ID linking `issues`. */
const withLinks = (...issues: string[]) => parseTargets(linkIssues(targetsText, issues.map((issue) => ({ id: TEST_ID, issue }))));
const report = (): DetailedReport => JSON.parse(readFileSync(join(FIX, 'in', 'report-linux-x86_64-otp28-1-1', 'test-results', 'report.json'), 'utf8'));
const LINUX = { target: 'linux-x86_64', otp: 'min' } as const;
const MAC = { target: 'macos-arm64', otp: 'max' } as const;
const redsOn = (targets = loadTargets(), leg: { target: 'linux-x86_64' | 'macos-arm64'; otp: 'min' | 'max' } = LINUX) =>
  markFlaky(extractReds(report(), targets, leg, 1), () => false);

type StateType = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled' | 'duplicate';
interface FakeIssue extends LinearIssue {
  title: string;
  description: string;
  labels: string[];
  state: StateType;
  stateName: string;
  duplicateOf?: string;
  comments: string[];
  /** Attachment URLs (a fix PR), read by fixEvidence (BT-5599). */
  links?: string[];
}
const OPEN = (s: StateType) => !['completed', 'canceled', 'duplicate'].includes(s);

/** In-memory Linear with workflow states and duplicate relations. */
class FakeLinear implements LinearClient {
  issues: FakeIssue[] = [];
  calls = { create: 0, comment: 0 };
  seed(identifier: string, state: StateType = 'backlog', extra: Partial<FakeIssue> = {}): FakeIssue {
    const names: Record<StateType, string> = { backlog: 'Backlog', unstarted: 'Todo', started: 'In Progress', completed: 'Done', canceled: 'Canceled', duplicate: 'Duplicate' };
    const i: FakeIssue = { id: `seed-${identifier}`, identifier, title: identifier, description: '', labels: [], state, stateName: names[state], comments: [], ...extra };
    this.issues.push(i);
    return i;
  }
  async findOpenByToken(token: string) {
    return this.issues.find((i) => OPEN(i.state) && i.description.includes(token)) ?? null;
  }
  async getIssue(identifier: string) {
    const i = this.issues.find((x) => x.identifier === identifier);
    return i ? { issue: i, stateType: i.state, stateName: i.stateName, duplicateOf: i.duplicateOf ?? null } : null;
  }
  async fixEvidence(identifier: string) {
    return { links: this.issues.find((x) => x.identifier === identifier)?.links ?? [], comments: [] };
  }
  async createIssue(n: NewIssue) {
    this.calls.create++;
    const i: FakeIssue = { id: `id-${this.issues.length + 1}`, identifier: `BT-${9000 + this.issues.length}`, title: n.title, description: n.description, labels: n.labels, state: 'backlog', stateName: 'Backlog', comments: [] };
    this.issues.push(i);
    return i;
  }
  async hasComment(id: string, token: string) {
    return this.issues.find((i) => i.id === id)!.comments.some((c) => c.includes(token));
  }
  async addComment(id: string, body: string) {
    this.calls.comment++;
    this.issues.find((i) => i.id === id)!.comments.push(body);
  }
}

/** BT-5599: a merged fix PR whose merge commit the candidate contains. */
const FIXED = { links: ['https://github.com/jamesc/beamtalk/pull/1'] };
const inCandidate: CommitLookup = { mergeCommit: async () => 'f'.repeat(40), contains: async () => true };
const facts = { channel: 'edge', version: '0.6.0-edge+d0bd793', tag: 'edge', asset: 'beamtalk-linux-x86_64.tar.gz', sha256: 'a'.repeat(64) };
const ctx = (over: Partial<RunContext> = {}): RunContext => ({
  repo: 'jamesc/beamtalk-uat',
  runId: 100,
  attempt: 1,
  runUrl: 'https://github.com/jamesc/beamtalk-uat/actions/runs/100',
  releaseRepo: 'jamesc/beamtalk',
  toolchain: () => facts,
  commits: inCandidate,
  ...over,
});
const run = (reds: Array<Red & { flaky: boolean }>, linear: LinearClient, c = ctx()) => executeTriage(planTriage(reds, c), c, linear);

// ───────────────────────────── 1. a linked open issue absorbs the red ─────────────────────────────

test('a red whose targets.toml entry links an OPEN issue comments on it (run, leg, version, first error line) and files nothing', async () => {
  const linear = new FakeLinear();
  const linked = linear.seed('BT-5371', 'backlog');
  const reds = redsOn(withLinks('BT-5371'));
  expect(reds).toHaveLength(1);
  const outcomes = await run(reds, linear);
  expect(outcomes).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5371' } }]);
  expect(linear.calls.create).toBe(0);
  expect(linked.comments).toHaveLength(1);
  const note = linked.comments[0]!;
  expect(note).toContain(ctx().runUrl);
  expect(note).toContain('linux-x86_64');
  expect(note).toContain('0.6.0-edge+d0bd793');
  expect(note).toContain(reds[0]!.errorRaw);
  // the same run triaged again is a no-op; another leg is one more comment, still no Bug
  expect(await run(reds, linear)).toMatchObject([{ kind: 'noop' }]);
  expect(await run(redsOn(withLinks('BT-5371'), MAC), linear)).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5371' } }]);
  expect(linear.calls).toEqual({ create: 0, comment: 2 });
});

test('any open linked issue counts: In Progress after a Done one', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-100', 'completed');
  const open = linear.seed('BT-101', 'started');
  expect(await run(redsOn(withLinks('BT-100', 'BT-101')), linear)).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-101' } }]);
  expect(open.comments).toHaveLength(1);
  expect(linear.calls.create).toBe(0);
});

test('a security red is never folded into the linked toolchain Bug: it files its own P2 Bug; its repeat comments WITHOUT the test, step or error', async () => {
  const linear = new FakeLinear();
  const linked = linear.seed('BT-5371', 'backlog');
  const sec = (leg: typeof LINUX | typeof MAC) => ({ ...redsOn(withLinks('BT-5371'), leg)[0]!, cls: 'security' as const, step: 'secret step', errorRaw: 'leaked-cookie-abc', error: 'leaked-cookie-abc' });
  const created: NewIssue[] = [];
  const create = linear.createIssue.bind(linear);
  linear.createIssue = async (n: NewIssue) => (created.push(n), create(n));
  expect(await run([sec(LINUX)], linear)).toMatchObject([{ kind: 'created' }]);
  expect(created[0]!.priority).toBe(2);
  expect(linked.comments).toHaveLength(0);
  // the same security red on another leg: a comment on ITS Bug, with no details
  expect(await run([{ ...sec(MAC), fingerprint: 'e'.repeat(16) }], linear)).toMatchObject([{ kind: 'commented', issue: { identifier: linear.issues.at(-1)!.identifier } }]);
  const note = linear.issues.at(-1)!.comments[0]!;
  expect(note).toContain(ctx().runUrl);
  expect(note).toContain('macos-arm64');
  expect(note).not.toContain('leaked-cookie-abc');
  expect(note).not.toContain('secret step');
  expect(note).not.toContain('scaffolds a project');
});

test('performance and docs reds are not folded into a linked toolchain Bug (their label and area stay)', async () => {
  for (const cls of ['performance', 'docs'] as const) {
    const linear = new FakeLinear();
    linear.seed('BT-5371', 'backlog');
    const red = { ...redsOn(withLinks('BT-5371'))[0]!, cls };
    expect(await run([red], linear)).toMatchObject([{ kind: 'created' }]);
    expect(linear.issues.at(-1)!.labels).toContain(cls);
  }
});

test('a Post-promotion red (priority floor 2) files a P2 Bug instead of joining a linked or same-test Bug', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5371', 'backlog');
  const reds = redsOn(withLinks('BT-5371'));
  const created: NewIssue[] = [];
  const create = linear.createIssue.bind(linear);
  linear.createIssue = async (n: NewIssue) => (created.push(n), create(n));
  expect(await run(reds, linear, ctx({ priority: 2 }))).toMatchObject([{ kind: 'created' }]);
  expect(created[0]!.priority).toBe(2);
  // another leg of the same Post-promotion run: still its own P2 Bug, not a comment
  expect(await run(redsOn(withLinks('BT-5371'), MAC), linear, ctx({ priority: 2 }))).toMatchObject([{ kind: 'created' }]);
});

// ───────────────────────────── 2. one Bug per test across legs ─────────────────────────────

test('the same test red on another leg comments on its open triage Bug (the uat-test marker), not a new one', async () => {
  const linear = new FakeLinear();
  const linux = redsOn(loadTargets(), LINUX);
  const mac = redsOn(loadTargets(), MAC);
  expect(linux[0]!.fingerprint).not.toBe(mac[0]!.fingerprint); // the old fingerprint differs per leg
  expect(await run(linux, linear)).toMatchObject([{ kind: 'created' }]);
  const bug = linear.issues[0]!;
  expect(bug.description).toContain(triage.testToken(TEST_ID, 'toolchain'));
  expect(bug.description).toContain(triage.fpToken(linux[0]!.fingerprint)); // the exact-repeat marker stays
  expect(await run(mac, linear)).toMatchObject([{ kind: 'commented', issue: { identifier: bug.identifier } }]);
  expect(bug.comments[0]).toContain('macos-arm64');
  expect(linear.calls.create).toBe(1);
});

test('the same test with another first error line comments on the same Bug', async () => {
  const linear = new FakeLinear();
  const [red] = redsOn();
  await run([red!], linear);
  const other = { ...red!, error: 'a different message', errorRaw: 'Error: a different message', fingerprint: 'f'.repeat(16) };
  expect(await run([other], linear)).toMatchObject([{ kind: 'commented' }]);
  expect(linear.issues[0]!.comments[0]).toContain('Error: a different message');
  expect(linear.calls.create).toBe(1);
});

test('same-test matching is off where one test id is many defects: gate:: ids, downstream, J9/J3 consumers', () => {
  const red = redsOn()[0]!;
  expect(triage.matchesByTest(red)).toBe(true);
  expect(triage.matchesByTest({ ...red, test: 'gate::leg produced no report', status: 'leg' })).toBe(false);
  expect(triage.matchesByTest({ ...red, test: 'gate::report error' })).toBe(false);
  expect(triage.matchesByTest({ ...red, cls: 'downstream' })).toBe(false);
  expect(triage.matchesByTest({ ...red, test: 'journeys/j9-canaries.test.ts::J9 canaries › latest tag › consumer: build and test' })).toBe(false);
});

test('two gate:: reds on different legs stay two issues (the owner sees each leg)', async () => {
  const gh = new FakeLinear();
  const leg = (target: 'linux-x86_64' | 'macos-arm64') => ({ ...redsOn()[0]!, target, test: 'gate::leg produced no report', status: 'leg' as const, cls: 'infra' as const, flaky: false, fingerprint: target.slice(0, 5).padEnd(16, '0') });
  const c = ctx({ attempt: 2 });
  await executeTriage(planTriage([leg('linux-x86_64'), leg('macos-arm64')], c), c, new FakeLinear(), () => gh);
  expect(gh.issues).toHaveLength(2);
});

test('both legs in ONE run: one Bug and one comment', async () => {
  const linear = new FakeLinear();
  const outcomes = await run([...redsOn(loadTargets(), LINUX), ...redsOn(loadTargets(), MAC)], linear);
  expect(outcomes.map((o) => o.kind)).toEqual(['created', 'commented']);
  expect(linear.issues).toHaveLength(1);
});

// ───────────────────────────── 3. closed links are a regression ─────────────────────────────

test('every linked issue closed (Done, Canceled): file again and name the issue it regressed from', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-200', 'completed', FIXED);
  linear.seed('BT-201', 'canceled');
  expect(await run(redsOn(withLinks('BT-200', 'BT-201')), linear)).toMatchObject([{ kind: 'created' }]);
  const bug = linear.issues.at(-1)!;
  expect(bug.description).toMatch(/[Rr]egress/);
  expect(bug.description).toContain('BT-200');
  expect(bug.description).toContain('BT-201');
});

test('a Duplicate link follows duplicateOf: an open canonical issue gets the comment', async () => {
  const linear = new FakeLinear();
  const canonical = linear.seed('BT-5371', 'backlog');
  linear.seed('BT-5434', 'duplicate', { duplicateOf: 'BT-5371' });
  expect(await run(redsOn(withLinks('BT-5434')), linear)).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5371' } }]);
  expect(canonical.comments).toHaveLength(1);
  expect(linear.calls.create).toBe(0);
});

test('a Duplicate of a closed issue (or with no canonical) is closed: file, naming it', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-300', 'completed', FIXED);
  linear.seed('BT-301', 'duplicate', { duplicateOf: 'BT-300' });
  linear.seed('BT-302', 'duplicate');
  expect(await run(redsOn(withLinks('BT-301', 'BT-302')), linear)).toMatchObject([{ kind: 'created' }]);
  const body = linear.issues.at(-1)!.description;
  expect(body).toContain('BT-300');
  expect(body).toContain('BT-302');
});

test('a regression that joins an open same-test Bug says so in its comment', async () => {
  const linear = new FakeLinear();
  const [red] = redsOn(); // not linked yet: files BT-9000 with the test marker
  await run([red!], linear);
  linear.seed('BT-10', 'completed', FIXED);
  const again = { ...redsOn(withLinks('BT-10'), MAC)[0]! };
  expect(await run([again], linear)).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-9000' } }]);
  expect(linear.issues[0]!.comments[0]).toMatch(/Regression.*BT-10 \(Done\)/);
});

test('a Duplicate triage Bug no longer absorbs reds by fingerprint or test marker', async () => {
  const linear = new FakeLinear();
  const [red] = redsOn();
  await run([red!], linear);
  linear.issues[0]!.state = 'duplicate';
  expect(await run([red!], linear, ctx({ runId: 101 }))).toMatchObject([{ kind: 'created' }]);
});

test('the real Linear client treats Duplicate as closed and reads duplicateOf from the relations', async () => {
  const bodies: string[] = [];
  const reply = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    bodies.push(body);
    if (body.includes('relations'))
      return reply({ issue: { id: 'u1', identifier: 'BT-5434', url: 'x', state: { type: 'duplicate', name: 'Duplicate' }, relations: { nodes: [{ type: 'related', relatedIssue: { identifier: 'BT-5449' } }, { type: 'duplicate', relatedIssue: { identifier: 'BT-5371' } }] } } });
    return reply({ issues: { nodes: [] } });
  }) as unknown as typeof fetch;
  const client = linearClient('k', fetchImpl);
  await client.findOpenByToken('uat-fp-x');
  expect(bodies[0]).toContain('duplicate');
  const st = await client.getIssue!('BT-5434');
  expect(st).toMatchObject({ stateType: 'duplicate', stateName: 'Duplicate', duplicateOf: 'BT-5371', issue: { identifier: 'BT-5434' } });
});

// ───────────────────────────── 4. the link PR ─────────────────────────────

test('links: never an ID the test already lists, never a Duplicate or Canceled Bug, each once', () => {
  const targets = withLinks('BT-5371');
  const red = redsOn(targets)[0]!;
  const o = (identifier: string, stateType?: string) => ({ kind: 'commented' as const, red, issue: { id: identifier, identifier, ...(stateType ? { stateType } : {}) } });
  const links = triage.linksFor([o('BT-5371'), o('BT-9001'), o('BT-9001'), o('BT-9002', 'duplicate'), o('BT-9003', 'canceled'), o('acme/pkg#1')], targets);
  expect(links).toEqual([{ id: TEST_ID, issue: 'BT-9001' }]);
  // a blocking test is never linked by the bot
  expect(triage.linksFor([{ ...o('BT-9004'), red: { ...red, status: 'blocking' } }], targets)).toEqual([]);
});

test('the link job does not carry the links of a CLOSED bot PR (the 45 duplicates of #58 must not come back)', () => {
  const wf = readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8');
  const step = wf.slice(wf.indexOf('Open or update the link PR'));
  expect(step).toMatch(/pulls\?head=.*state=closed/);
  // prev.toml (the carried links) is skipped only when the branch is a closed PR's head;
  // a failed lookup carries (keeps links) instead of ending the retry loop
  expect(step.indexOf('state=closed')).toBeLessThan(step.indexOf('> prev.toml && prev=(prev.toml)'));
  expect(step).toContain('|| closed_heads=""');
  expect(step).toContain('$(git rev-parse FETCH_HEAD)');
});

// ───────────────────────────── 6. dry run ─────────────────────────────

test('dry run with a Linear client prints the decision per red and writes nothing', async () => {
  const linear = new FakeLinear();
  const linked = linear.seed('BT-5371', 'backlog');
  const c = ctx();
  const comment = await executeTriage(planTriage(redsOn(withLinks('BT-5371')), c), c, linear, () => null, { dryRun: true });
  expect(comment).toMatchObject([{ kind: 'skipped', reason: expect.stringMatching(/^dry-run: would comment on BT-5371/) }]);
  const file = await executeTriage(planTriage(redsOn(), c), c, linear, () => null, { dryRun: true });
  expect(file).toMatchObject([{ kind: 'skipped', reason: expect.stringMatching(/^dry-run: would file a Bug/) }]);
  expect(linear.calls).toEqual({ create: 0, comment: 0 });
  expect(linked.comments).toHaveLength(0);
});

test('a dry run whose lookup fails reports it and never errors', async () => {
  const linear = new FakeLinear();
  linear.findOpenByToken = async () => {
    throw new Error('Linear HTTP 503');
  };
  const c = ctx();
  const out = await executeTriage(planTriage(redsOn(), c), c, linear, () => null, { dryRun: true });
  expect(out).toMatchObject([{ kind: 'skipped', reason: expect.stringContaining('could not check (Linear HTTP 503)') }]);
});

test('the analysis note is skipped only where it could never be posted: linked or same-test, not an exact repeat', async () => {
  // exact repeat on a later run: the Bug carries this red's uat-fp- token, so the note is posted
  const linear = new FakeLinear();
  const [red] = redsOn();
  const first = await run([red!], linear);
  expect(first).toMatchObject([{ kind: 'created' }]);
  expect(triage.skipsAnalysis(first[0]!)).toBe(false);
  const repeat = await run([red!], linear, ctx({ runId: 101 }));
  expect(repeat).toMatchObject([{ kind: 'commented', via: 'fingerprint' }]);
  expect(triage.skipsAnalysis(repeat[0]!)).toBe(false);
  expect(await triage.postAnalyses(linear, [{ fingerprint: red!.fingerprint, text: 'note' }], 101)).toEqual([{ fingerprint: red!.fingerprint, posted: true }]);
  // another leg (same-test marker): that Bug lacks the new fingerprint, so no note is prepared
  const mac = redsOn(loadTargets(), MAC)[0]!;
  const other = await run([mac], linear, ctx({ runId: 101 }));
  expect(other).toMatchObject([{ kind: 'commented', via: 'test' }]);
  expect(triage.skipsAnalysis(other[0]!)).toBe(true);
  // linked open issue: no note either
  const l2 = new FakeLinear();
  l2.seed('BT-5371', 'backlog');
  const linked = await run(redsOn(withLinks('BT-5371')), l2);
  expect(linked).toMatchObject([{ kind: 'commented', via: 'linked' }]);
  expect(triage.skipsAnalysis(linked[0]!)).toBe(true);
  // run.ts drops exactly those reds' notes
  expect(readFileSync(join(ROOT, 'scripts', 'triage', 'run.ts'), 'utf8')).toContain('outcomes.filter(skipsAnalysis)');
});

test('the CLI dry run (no LINEAR_API_KEY) prints "would comment on BT-n" for a linked test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-dedupe-'));
  const toml = join(dir, 'targets.toml');
  writeFileSync(toml, linkIssues(targetsText, [{ id: TEST_ID, issue: 'BT-5371' }]));
  const env = { ...process.env, LINEAR_API_KEY: '', GH_TOKEN: '', DOWNSTREAM_TOKEN: '' };
  const text = execFileSync('npx', ['tsx', 'scripts/triage/run.ts', '--dir', join(FIX, 'in'), '--run-id', '7', '--attempt', '1', '--dry-run', '--targets', toml, '--out', join(dir, 'out')], { cwd: ROOT, env, encoding: 'utf8', shell: process.platform === 'win32' });
  expect(text).toMatch(/skipped [0-9a-f]{16} \(toolchain\): dry-run: would comment on BT-5371/);
  expect(JSON.parse(readFileSync(join(dir, 'out', 'links.json'), 'utf8'))).toEqual([]);
});
