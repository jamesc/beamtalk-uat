// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5599: a closed linked issue is a regression only if its FIX is in the candidate.
// On 2026-12-01 fixes for many linked issues merged after the edge build under test was cut,
// and triage filed ~80 false "regression" Bugs (BT-5518..5598). Now:
//   - the fix commit comes from the issue's merged GitHub PR attachment, else the commit a
//     comment names ("Fixed in #5937 (squash 6e0b18c)");
//   - `compare/{fix}...{candidate}` `ahead`/`identical` means the fix is in the candidate:
//     file the regression Bug as before;
//   - fix not in the candidate, or unknown: comment on the closed issue and file nothing.
// Linear and GitHub are FAKES; nothing here touches the network.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as triage from '../../lib/triage.ts';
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
import { asIncubating } from './incubating.ts';
import { commitLookup } from '../../scripts/triage/github.ts';
import { linearClient } from '../../scripts/triage/linear.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'triage');
const TEST_ID = 'smoke/plumbing.test.ts::beamtalk new scaffolds a project that builds';
const targetsText = asIncubating(readFileSync(TARGETS_TOML, 'utf8'), TEST_ID);
const withLinks = (...issues: string[]) => parseTargets(linkIssues(targetsText, issues.map((issue) => ({ id: TEST_ID, issue }))));
const report = (): DetailedReport => JSON.parse(readFileSync(join(FIX, 'in', 'report-linux-x86_64-otp28-1-1', 'test-results', 'report.json'), 'utf8'));
const redsOn = (targets = withLinks('BT-5395')) => markFlaky(extractReds(report(), targets, { target: 'linux-x86_64', otp: 'min' }, 1), () => false);

type StateType = 'backlog' | 'started' | 'completed' | 'canceled' | 'duplicate';
interface FakeIssue extends LinearIssue {
  description: string;
  labels: string[];
  state: StateType;
  duplicateOf?: string;
  comments: string[];
  evidence: FixEvidence;
}
const NAMES: Record<StateType, string> = { backlog: 'Backlog', started: 'In Progress', completed: 'Done', canceled: 'Canceled', duplicate: 'Duplicate' };

class FakeLinear implements LinearClient {
  issues: FakeIssue[] = [];
  created: NewIssue[] = [];
  seed(identifier: string, state: StateType, evidence: Partial<FixEvidence> = {}, extra: Partial<FakeIssue> = {}): FakeIssue {
    const i: FakeIssue = { id: `seed-${identifier}`, identifier, description: '', labels: [], state, comments: [], evidence: { links: [], comments: [], ...evidence }, ...extra };
    this.issues.push(i);
    return i;
  }
  async findOpenByToken(token: string) {
    return this.issues.find((i) => !['completed', 'canceled', 'duplicate'].includes(i.state) && i.description.includes(token)) ?? null;
  }
  async getIssue(identifier: string) {
    const i = this.issues.find((x) => x.identifier === identifier);
    return i ? { issue: i, stateType: i.state, stateName: NAMES[i.state], duplicateOf: i.duplicateOf ?? null } : null;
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

/** GitHub for jamesc/beamtalk: merged PRs and which fix commits each candidate contains. */
class FakeGitHub implements CommitLookup {
  calls: string[] = [];
  constructor(
    private merges: Record<number, string | null> = {},
    private ancestry: Record<string, boolean | null> = {},
    private dates: Record<string, string> = {},
  ) {}
  async commitDate(repo: string, ref: string) {
    this.calls.push(`commit ${repo}@${ref}`);
    return this.dates[ref] ?? null;
  }
  async mergeCommit(repo: string, pr: number) {
    this.calls.push(`pull ${repo}#${pr}`);
    return this.merges[pr] ?? null;
  }
  async contains(repo: string, fix: string, candidate: string) {
    this.calls.push(`compare ${repo} ${fix}...${candidate}`);
    const v = this.ancestry[`${fix}...${candidate}`];
    if (v === undefined) throw new Error(`unexpected compare ${fix}...${candidate}`);
    return v;
  }
}

const CANDIDATE = 'c'.repeat(40);
const FIXSHA = 'f'.repeat(40);
const PR = 'https://github.com/jamesc/beamtalk/pull/5937';
const facts: ToolchainFacts = { channel: 'edge', version: '0.6.0-edge+e0ded82', tag: 'edge', sha: CANDIDATE, asset: 'beamtalk-edge-linux-x86_64.tar.gz', sha256: 'a'.repeat(64) };
const ctx = (commits: CommitLookup, over: Partial<RunContext> = {}): RunContext => ({
  repo: 'jamesc/beamtalk-uat',
  runId: 46649413130,
  attempt: 1,
  runUrl: 'https://github.com/jamesc/beamtalk-uat/actions/runs/46649413130',
  releaseRepo: 'jamesc/beamtalk',
  toolchain: () => facts,
  commits,
  ...over,
});
const run = (reds: Array<Red & { flaky: boolean }>, linear: LinearClient, c: RunContext) => executeTriage(planTriage(reds, c), c, linear);

test('a Done linked issue whose fix merged AFTER the candidate was cut: comment on it (run, leg, version, "fix not in candidate"), file nothing', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  const out = await run(redsOn(), linear, ctx(gh));
  expect(out).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5395' } }]);
  expect(linear.created).toHaveLength(0);
  expect(gh.calls).toEqual(['pull jamesc/beamtalk#5937', `compare jamesc/beamtalk ${FIXSHA}...${CANDIDATE}`]);
  expect(done.comments).toHaveLength(1);
  const note = done.comments[0]!;
  expect(note).toContain(ctx(gh).runUrl);
  expect(note).toContain('linux-x86_64');
  expect(note).toContain('0.6.0-edge+e0ded82');
  expect(note).toContain('fix not in candidate');
  expect(note).toContain(FIXSHA);
  expect(note).toContain(CANDIDATE);
});

test('the fix IS in the candidate (compare ahead or identical): file the regression Bug as before', async () => {
  for (const [label, merged] of [['ahead', FIXSHA], ['identical', CANDIDATE]] as const) {
    const linear = new FakeLinear();
    const done = linear.seed('BT-5395', 'completed', { links: [PR] });
    const gh = new FakeGitHub({ 5937: merged }, { [`${merged}...${CANDIDATE}`]: true });
    expect(await run(redsOn(), linear, ctx(gh)), label).toMatchObject([{ kind: 'created' }]);
    expect(linear.created, label).toHaveLength(1);
    expect(linear.created[0]!.description).toMatch(/Regression.*BT-5395 \(Done\)/);
    expect(linear.created[0]!.description).toContain(merged);
    expect(done.comments, label).toHaveLength(0);
  }
});

test('the fix commit cannot be determined (no merged PR, no commit in a comment): comment "fix commit unknown", file nothing', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { links: ['https://github.com/jamesc/beamtalk/pull/77'], comments: ['Looks good, closing.'] });
  const gh = new FakeGitHub({ 77: null }); // the attached PR was closed unmerged
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5395' } }]);
  expect(linear.created).toHaveLength(0);
  expect(done.comments[0]).toContain('fix commit unknown');
  expect(gh.calls.filter((c) => c.startsWith('compare'))).toEqual([]);
});

test('with no merged PR attached, the commit a Done comment names is the fix ("Fixed in #5937 (squash 6e0b18c)")', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { comments: ['Fixed in jamesc/beamtalk#5937 (squash 6e0b18c).\n\nsha256 ' + 'd'.repeat(64)] });
  const gh = new FakeGitHub({}, { [`6e0b18c...${CANDIDATE}`]: false });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(gh.calls).toEqual([`compare jamesc/beamtalk 6e0b18c...${CANDIDATE}`]);
  // a commit URL counts too, and triage's own comments never do
  const l2 = new FakeLinear();
  l2.seed('BT-5395', 'completed', { comments: [`Still red: run.\n- sha \`${'9'.repeat(40)}\`\n\nuat-run-1-1-abc`, 'Fixed by https://github.com/jamesc/beamtalk/commit/abcdef1234567'] });
  const gh2 = new FakeGitHub({}, { [`abcdef1234567...${CANDIDATE}`]: true });
  expect(await run(redsOn(), l2, ctx(gh2))).toMatchObject([{ kind: 'created' }]);
});

test('a PR in another repository is not the fix: ancestry is only known in the release repo', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { links: ['https://github.com/someone/fork/pull/5937'] });
  const gh = new FakeGitHub({ 5937: FIXSHA });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(gh.calls).toEqual([]);
  expect(done.comments[0]).toContain('fix commit unknown');
});

test('a compare GitHub cannot answer (unknown commit, outage) counts as not a regression: comment, file nothing', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: null });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(linear.created).toHaveLength(0);
  expect(done.comments[0]).toMatch(/fix .*unknown|could not/);
  // an outage throws: still a comment, never an error outcome or a Bug
  const l2 = new FakeLinear();
  l2.seed('BT-5395', 'completed', { links: [PR] });
  const broken: CommitLookup = { mergeCommit: async () => { throw new Error('GitHub HTTP 503'); }, contains: async () => true };
  expect(await run(redsOn(), l2, ctx(broken))).toMatchObject([{ kind: 'commented' }]);
  expect(l2.created).toHaveLength(0);
});

test('the candidate commit: the payload sha, else the build metadata of the version; unknown means no regression', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...e0ded82`]: true });
  const noSha = { ...facts, sha: undefined };
  expect(await run(redsOn(), linear, ctx(gh, { toolchain: () => noSha }))).toMatchObject([{ kind: 'created' }]);
  expect(gh.calls.at(-1)).toBe(`compare jamesc/beamtalk ${FIXSHA}...e0ded82`);
  // a rolling tag with no sha and no build metadata cannot be compared (the tag has moved on)
  const l2 = new FakeLinear();
  const done = l2.seed('BT-5395', 'completed', { links: [PR] });
  const gh2 = new FakeGitHub({ 5937: FIXSHA });
  expect(await run(redsOn(), l2, ctx(gh2, { toolchain: () => ({ ...noSha, version: '0.6.0-edge' }) }))).toMatchObject([{ kind: 'commented' }]);
  expect(l2.created).toHaveLength(0);
  expect(done.comments[0]).toContain('candidate commit unknown');
  expect(gh2.calls.filter((c) => c.startsWith('compare'))).toEqual([]);
  // no GitHub lookup wired at all: unknown, never a guess
  const l3 = new FakeLinear();
  l3.seed('BT-5395', 'completed', { links: [PR] });
  expect(await run(redsOn(), l3, ctx(gh, { commits: undefined }))).toMatchObject([{ kind: 'commented' }]);
  expect(l3.created).toHaveLength(0);
});

test('the same run triaged again leaves no second comment', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  await run(redsOn(), linear, ctx(gh));
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'noop' }]);
  expect(done.comments).toHaveLength(1);
});

test('two Done links: one fix in the candidate and one not is still not a regression (comment on the pending one)', async () => {
  const linear = new FakeLinear();
  const inc = linear.seed('BT-1', 'completed', { links: ['https://github.com/jamesc/beamtalk/pull/1'] });
  const pending = linear.seed('BT-2', 'completed', { links: ['https://github.com/jamesc/beamtalk/pull/2'] });
  const gh = new FakeGitHub({ 1: 'a1'.repeat(20), 2: 'b2'.repeat(20) }, { [`${'a1'.repeat(20)}...${CANDIDATE}`]: true, [`${'b2'.repeat(20)}...${CANDIDATE}`]: false });
  expect(await run(redsOn(withLinks('BT-1', 'BT-2')), linear, ctx(gh))).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-2' } }]);
  expect(linear.created).toHaveLength(0);
  expect(pending.comments).toHaveLength(1);
  expect(inc.comments).toHaveLength(0);
});

test('a Duplicate link is checked through the Done issue it duplicates (its PR is the fix)', async () => {
  const linear = new FakeLinear();
  const canonical = linear.seed('BT-5395', 'completed', { links: [PR] });
  linear.seed('BT-5434', 'duplicate', {}, { duplicateOf: 'BT-5395' });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  expect(await run(redsOn(withLinks('BT-5434')), linear, ctx(gh))).toMatchObject([{ kind: 'commented', issue: { identifier: 'BT-5395' } }]);
  expect(canonical.comments).toHaveLength(1);
});

test('security, performance, docs and Post-promotion routing is unchanged: they file their own Bug whatever the linked fix', async () => {
  for (const [cls, priority] of [['security', undefined], ['performance', undefined], ['docs', undefined], ['toolchain', 2]] as const) {
    const linear = new FakeLinear();
    const done = linear.seed('BT-5395', 'completed', { links: [PR] });
    const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
    const red = { ...redsOn()[0]!, cls };
    expect(await run([red], linear, ctx(gh, priority ? { priority } : {})), `${cls} ${priority}`).toMatchObject([{ kind: 'created' }]);
    expect(done.comments).toHaveLength(0);
    expect(gh.calls).toEqual([]);
  }
});

test('the link job never links the closed issue a pending-fix comment landed on', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  const targets = withLinks('BT-5395');
  const out = await run(redsOn(targets), linear, ctx(gh));
  expect(out[0]).toMatchObject({ kind: 'commented', red: { status: 'incubating' } });
  expect(triage.linksFor(out, targets)).toEqual([]);
  // and it is not an analysis target: the Bug it landed on carries no fingerprint of this red
  expect(triage.skipsAnalysis(out[0]!)).toBe(true);
});

test('a dry run says it would comment because the fix is not in the candidate', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  const c = ctx(gh);
  const out = await executeTriage(planTriage(redsOn(), c), c, linear, () => null, { dryRun: true });
  expect(out).toMatchObject([{ kind: 'skipped', reason: expect.stringMatching(/^dry-run: would comment on BT-5395 \(.*fix not in candidate/) }]);
});

test('the real GitHub lookup: merged PR -> merge_commit_sha; compare ahead/identical -> in, behind/diverged -> out, 404 -> unknown; GITHUB_TOKEN only', async () => {
  // fix commit -> what compare/{fix}...{candidate} answers; any other commit is a 404
  const STATUS: Record<string, string> = { aaaaaaa: 'ahead', bbbbbbb: 'identical', ccccccc: 'behind', ddddddd: 'diverged' };
  const urls: string[] = [];
  const auth: Array<string | null> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    urls.push(url);
    auth.push(new Headers(init.headers).get('authorization'));
    if (url.endsWith('/pulls/1')) return json({ merged_at: '2026-12-01T11:00:00Z', merge_commit_sha: FIXSHA });
    if (url.endsWith('/pulls/2')) return json({ merged_at: null, merge_commit_sha: 'e'.repeat(40) });
    const m = /compare\/(\w+)\.\.\.(\w+)$/.exec(url);
    const status = m && STATUS[m[1]!];
    if (m) return status ? json({ status }) : json({ message: 'Not Found' }, 404);
    return json({}, 500);
  }) as unknown as typeof fetch;
  const gh = commitLookup('tok', fetchImpl);
  expect(await gh.mergeCommit('jamesc/beamtalk', 1)).toBe(FIXSHA);
  expect(await gh.mergeCommit('jamesc/beamtalk', 2)).toBeNull();
  expect(await gh.contains('jamesc/beamtalk', 'aaaaaaa', CANDIDATE)).toBe(true);
  expect(await gh.contains('jamesc/beamtalk', 'bbbbbbb', CANDIDATE)).toBe(true);
  expect(await gh.contains('jamesc/beamtalk', 'ccccccc', CANDIDATE)).toBe(false);
  expect(await gh.contains('jamesc/beamtalk', 'ddddddd', CANDIDATE)).toBe(false);
  expect(await gh.contains('jamesc/beamtalk', 'eeeeeee', CANDIDATE)).toBeNull();
  expect(urls[0]).toBe('https://api.github.com/repos/jamesc/beamtalk/pulls/1');
  expect(urls[2]).toBe(`https://api.github.com/repos/jamesc/beamtalk/compare/aaaaaaa...${CANDIDATE}`);
  expect(auth.every((a) => a === 'Bearer tok')).toBe(true);
  // no token: unauthenticated reads of the public API
  const anon: Array<string | null> = [];
  const f2 = (async (_u: string, init: RequestInit = {}) => (anon.push(new Headers(init.headers).get('authorization')), json({ status: 'ahead' }))) as unknown as typeof fetch;
  expect(await commitLookup(undefined, f2).contains('jamesc/beamtalk', 'aaaaaaa', CANDIDATE)).toBe(true);
  expect(anon).toEqual([null]);
  // a ref that is not a commit-ish is never put in a URL
  expect(await commitLookup('tok', fetchImpl).contains('jamesc/beamtalk', '../../x', CANDIDATE)).toBeNull();
});

test('the real Linear client reads an issue\'s attachment URLs and comment bodies (newest first) as fix evidence', async () => {
  const bodies: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response(
      JSON.stringify({
        data: {
          issue: {
            attachments: { nodes: [{ url: PR }, { url: 'https://example.com/x' }] },
            comments: { nodes: [{ body: 'old', createdAt: '2026-11-01T00:00:00Z' }, { body: 'Fixed (squash 6e0b18c)', createdAt: '2026-12-01T00:00:00Z' }] },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const ev = await linearClient('k', fetchImpl).fixEvidence!('BT-5395');
  expect(ev).toEqual({ links: [PR, 'https://example.com/x'], comments: ['Fixed (squash 6e0b18c)', 'old'] });
  expect(bodies[0]).toContain('attachments');
  expect(bodies[0]).toContain('comments');
});

test('the gate leg records the candidate sha, and run.ts wires the GitHub lookup', () => {
  const root = join(import.meta.dirname, '..', '..');
  expect(readFileSync(join(root, 'scripts', 'governance', 'gate-result.ts'), 'utf8')).toMatch(/sha: m\.sha/);
  expect(readFileSync(join(root, 'scripts', 'triage', 'run.ts'), 'utf8')).toMatch(/commits: commitLookup\(/);
});

// ───────────────────────────── review follow-ups ─────────────────────────────

test('a comment that names a commit WITHOUT calling it the fix is not the fix ("root cause: commit abc1234")', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { comments: ['Root cause: commit abc1234 introduced it.'] });
  const gh = new FakeGitHub();
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(gh.calls).toEqual([]);
  expect(done.comments[0]).toContain('fix commit unknown');
  // "fixed in <sha>" and "merged as <sha>" do name it
  for (const text of ['Fixed in 1234abcd on main.', 'Merged as 1234abcd.']) {
    const l = new FakeLinear();
    l.seed('BT-5395', 'completed', { comments: [text] });
    const g = new FakeGitHub({}, { [`1234abcd...${CANDIDATE}`]: true });
    expect(await run(redsOn(), l, ctx(g)), text).toMatchObject([{ kind: 'created' }]);
  }
});

test('a commit URL attached to the Done issue is its fix', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: ['https://github.com/jamesc/beamtalk/commit/6e0b18c'] });
  const gh = new FakeGitHub({}, { [`6e0b18c...${CANDIDATE}`]: false });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(gh.calls).toEqual([`compare jamesc/beamtalk 6e0b18c...${CANDIDATE}`]);
});

test('a release candidate tag (vX.Y.Z-rc.N) is a candidate commit when no sha is recorded; a rolling tag never is', () => {
  const base = { channel: 'release', version: '0.6.0-rc.1', asset: undefined, sha256: undefined } as const;
  expect(triage.candidateCommit({ ...base, tag: 'v0.6.0-rc.1' })).toBe('v0.6.0-rc.1');
  expect(triage.candidateCommit({ ...base, tag: 'v0.6.0' , version: '0.6.0' })).toBe('v0.6.0');
  expect(triage.candidateCommit({ ...base, channel: 'edge', tag: 'edge', version: '0.6.0-edge' })).toBeNull();
  expect(triage.candidateCommit({ ...base, tag: 'v0.6.0', sha: 'ABC1234' })).toBe('ABC1234');
});

test('one Linear and one GitHub lookup per Done issue in a run, however many reds and legs link it', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  let evidence = 0;
  const ev = linear.fixEvidence.bind(linear);
  linear.fixEvidence = async (id: string) => (evidence++, ev(id));
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false });
  const [red] = redsOn();
  const many = Array.from({ length: 5 }, (_, i) => ({ ...red!, fingerprint: String(i).repeat(16) }));
  const out = await run(many, linear, ctx(gh));
  expect(out.map((o) => o.kind)).toEqual(Array(5).fill('commented'));
  expect(evidence).toBe(1);
  expect(gh.calls).toEqual(['pull jamesc/beamtalk#5937', `compare jamesc/beamtalk ${FIXSHA}...${CANDIDATE}`]);
});

test('a lookup that failed is asked again by the next red (an outage is not cached)', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  let n = 0;
  const flaky: CommitLookup = {
    mergeCommit: async () => (n++ === 0 ? Promise.reject(new Error('GitHub HTTP 502')) : FIXSHA),
    contains: async () => true,
  };
  const [red] = redsOn();
  const out = await run([red!, { ...red!, fingerprint: '1'.repeat(16) }], linear, ctx(flaky));
  expect(out.map((o) => o.kind)).toEqual(['commented', 'created']);
});

test('a regression that joins an open Bug carries the fix evidence in its comment', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: true });
  const [red] = redsOn();
  expect(await run([red!], linear, ctx(gh))).toMatchObject([{ kind: 'created' }]);
  const bug = linear.issues.at(-1)!;
  expect(await run([red!], linear, ctx(gh, { runId: 2 }))).toMatchObject([{ kind: 'commented', issue: { identifier: bug.identifier } }]);
  expect(bug.comments[0]).toContain(`Fix in the candidate (BT-5599): BT-5395: fix ${FIXSHA}`);
});

test('the GitHub lookup never puts a ref with `..` or a path in a URL', async () => {
  const urls: string[] = [];
  const f = (async (u: string) => (urls.push(u), new Response(JSON.stringify({ status: 'ahead' }), { status: 200 }))) as unknown as typeof fetch;
  const gh = commitLookup(undefined, f);
  for (const bad of ['v1..main', 'v1.2.3/../x', 'main', '../x']) expect(await gh.contains('jamesc/beamtalk', 'abcdef1', bad), bad).toBeNull();
  expect(await gh.contains('jamesc/beamtalk', 'abcdef1', 'v0.6.0-rc.1')).toBe(true);
  expect(urls).toEqual(['https://api.github.com/repos/jamesc/beamtalk/compare/abcdef1...v0.6.0-rc.1']);
});

test('J9/J3 triage legs carry the candidate sha when report.yml has it', () => {
  const root = join(import.meta.dirname, '..', '..');
  expect(readFileSync(join(root, 'scripts', 'j9-report.ts'), 'utf8')).toContain('sha: process.env.BEAMTALK_UAT_SHA');
  expect(readFileSync(join(root, '.github', 'workflows', 'report.yml'), 'utf8')).toMatch(/BEAMTALK_UAT_SHA: \$\{\{ inputs\.status-ref \}\}/);
});

test('the Linear query leaves triage\'s own comments out server-side', async () => {
  const bodies: string[] = [];
  const f = (async (_u: string, init: RequestInit) => (bodies.push(String(init.body)), new Response(JSON.stringify({ data: { issue: null } }), { status: 200 }))) as unknown as typeof fetch;
  expect(await linearClient('k', f).fixEvidence!('BT-1')).toEqual({ links: [], comments: [] });
  expect(bodies[0]).toMatch(/notContains:\\?"uat-run-\\?"/);
});

// ───────────────────────────── governor's decision on #72 ─────────────────────────────
// A fix commit that cannot be found, on a Done issue completed more than 3 days before the
// candidate was built, is taken to be in the candidate: file the regression. Recent: comment.

test('fix commit unknown, issue closed more than 3 days before the candidate was built: file the regression, saying so', async () => {
  const linear = new FakeLinear();
  const done = linear.seed('BT-5395', 'completed', { comments: ['closing'] }, { completedAt: '2026-11-01T10:00:00.000Z' });
  const gh = new FakeGitHub({}, {}, { [CANDIDATE]: '2026-11-20T09:00:00Z' });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'created' }]);
  expect(linear.created[0]!.description).toContain('fix commit unknown; issue closed 2026-11-01');
  expect(linear.created[0]!.description).toMatch(/Regression.*BT-5395 \(Done\)/);
  expect(done.comments).toHaveLength(0);
  expect(gh.calls).toEqual([`commit jamesc/beamtalk@${CANDIDATE}`]);
});

test('fix commit unknown, issue closed within 3 days of the candidate build (or dates unknown): comment only', async () => {
  for (const [label, completedAt, built] of [
    ['closed 2 days before', '2026-11-18T10:00:00.000Z', '2026-11-20T09:00:00Z'],
    ['closed after the build', '2026-11-21T10:00:00.000Z', '2026-11-20T09:00:00Z'],
    ['no completedAt', undefined, '2026-11-20T09:00:00Z'],
    ['no commit date', '2026-11-01T10:00:00.000Z', undefined],
  ] as const) {
    const linear = new FakeLinear();
    const done = linear.seed('BT-5395', 'completed', {}, completedAt ? { completedAt } : {});
    const gh = new FakeGitHub({}, {}, built ? { [CANDIDATE]: built } : {});
    expect(await run(redsOn(), linear, ctx(gh)), label).toMatchObject([{ kind: 'commented' }]);
    expect(linear.created, label).toHaveLength(0);
    expect(done.comments[0], label).toContain('fix commit unknown');
  }
});

test('a KNOWN fix not in the candidate is never filed, however old the issue', async () => {
  const linear = new FakeLinear();
  linear.seed('BT-5395', 'completed', { links: [PR] }, { completedAt: '2026-01-01T00:00:00.000Z' });
  const gh = new FakeGitHub({ 5937: FIXSHA }, { [`${FIXSHA}...${CANDIDATE}`]: false }, { [CANDIDATE]: '2026-11-20T09:00:00Z' });
  expect(await run(redsOn(), linear, ctx(gh))).toMatchObject([{ kind: 'commented' }]);
  expect(linear.created).toHaveLength(0);
});

test('the real clients: Linear reads completedAt, GitHub reads the candidate commit date', async () => {
  const bodies: string[] = [];
  const lf = (async (_u: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response(JSON.stringify({ data: { issue: { id: 'u', identifier: 'BT-5395', url: 'x', completedAt: '2026-11-01T10:00:00.000Z', state: { type: 'completed', name: 'Done' }, relations: { nodes: [] } } } }), { status: 200 });
  }) as unknown as typeof fetch;
  const st = await linearClient('k', lf).getIssue!('BT-5395');
  expect(bodies[0]).toContain('completedAt');
  expect(st?.issue.completedAt).toBe('2026-11-01T10:00:00.000Z');
  const urls: string[] = [];
  const gf = (async (u: string) => (urls.push(u), new Response(JSON.stringify({ commit: { committer: { date: '2026-11-20T09:00:00Z' } } }), { status: 200 }))) as unknown as typeof fetch;
  expect(await commitLookup(undefined, gf).commitDate!('jamesc/beamtalk', CANDIDATE)).toBe('2026-11-20T09:00:00Z');
  expect(urls).toEqual([`https://api.github.com/repos/jamesc/beamtalk/commits/${CANDIDATE}`]);
});

test('the grace period applies whichever lookup fails: a KNOWN fix whose ancestry check throws, on an old issue, files; on a recent one, comments', async () => {
  for (const [completedAt, kind] of [['2026-11-01T10:00:00.000Z', 'created'], ['2026-11-19T10:00:00.000Z', 'commented']] as const) {
    const linear = new FakeLinear();
    linear.seed('BT-5395', 'completed', { links: [PR] }, { completedAt });
    const outage: CommitLookup = {
      mergeCommit: async () => FIXSHA,
      contains: async () => { throw new Error('GitHub HTTP 503'); },
      commitDate: async () => '2026-11-20T09:00:00Z',
    };
    expect(await run(redsOn(), linear, ctx(outage)), completedAt).toMatchObject([{ kind }]);
  }
});

// ───────────────────────────── BT-5630 ─────────────────────────────

test('a comment that NEGATES the fix ("not fixed by <sha>", "isn\'t fixed in <sha>") never names it (BT-5630)', async () => {
  for (const text of ['Turns out this is not fixed by 6e0b18c, still broken.', "Reopening: isn't fixed in 1234abcd on main.", 'Was NOT fixed by 6e0b18c', 'never fixed in 1234abcd', "wasn't fixed by 6e0b18c"]) {
    const linear = new FakeLinear();
    const done = linear.seed('BT-5395', 'completed', { comments: [text] });
    const gh = new FakeGitHub();
    expect(await run(redsOn(), linear, ctx(gh)), text).toMatchObject([{ kind: 'commented' }]);
    expect(gh.calls, text).toEqual([]);
    expect(done.comments[0], text).toContain('fix commit unknown');
  }
  // a plain "fixed by" still names it
  const l = new FakeLinear();
  l.seed('BT-5395', 'completed', { comments: ['Fixed by 6e0b18c.'] });
  const g = new FakeGitHub({}, { [`6e0b18c...${CANDIDATE}`]: true });
  expect(await run(redsOn(), l, ctx(g))).toMatchObject([{ kind: 'created' }]);
});

test('gate.yml hands the candidate sha to J9 (report.yml status-ref) and perf (perf.yml sha); resolve outputs it (BT-5630)', () => {
  const root = join(import.meta.dirname, '..', '..');
  const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8');
  expect(read('scripts', 'resolve.ts')).toMatch(/output\('sha', manifest\.sha \?\? ''\)/);
  const gate = read('.github', 'workflows', 'gate.yml');
  expect(gate).toMatch(/^\s+sha: \$\{\{ steps\.resolve\.outputs\.sha \}\}$/m);
  const j9 = gate.slice(gate.indexOf('uses: ./.github/workflows/report.yml'));
  expect(j9.slice(0, j9.indexOf('\n\n'))).toMatch(/status-ref: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  const perf = gate.slice(gate.indexOf('uses: ./.github/workflows/perf.yml'));
  expect(perf.slice(0, perf.indexOf('\n\n'))).toMatch(/\n\s+sha: \$\{\{ needs\.resolve\.outputs\.sha \}\}/);
  // no status is posted from gate.yml's J9 report: that needs a status-context too
  expect(read('.github', 'workflows', 'report.yml')).toMatch(/if: inputs\.status-context != '' && inputs\.status-ref != ''/);
  const perfYml = read('.github', 'workflows', 'perf.yml');
  expect(perfYml).toMatch(/\n {6}sha:\n/);
  expect(perfYml).toMatch(/BEAMTALK_UAT_SHA: \$\{\{ inputs\.sha \}\}/);
  expect(read('scripts', 'perf-report.ts')).toContain('sha: process.env.BEAMTALK_UAT_SHA || undefined');
});

test('negation, the cases a reviewer found: a denied URL, a newer denial of an older fix, more phrasings; a confirming "not seen since fixed" is still a fix (BT-5630)', async () => {
  const pick = async (comments: string[], links: string[] = []) => (await triage.fixCommits({ links, comments }, 'jamesc/beamtalk', new FakeGitHub())).commits;
  // a negated commit URL, with or without its scheme or markdown
  expect(await pick(['Not fixed by https://github.com/jamesc/beamtalk/commit/abc1234def'])).toEqual([]);
  expect(await pick(['Not fixed by [this](https://github.com/jamesc/beamtalk/commit/abc1234def)'])).toEqual([]);
  // a later URL in the same comment is still read when the first is denied
  expect(await pick(['not fixed by https://github.com/jamesc/beamtalk/commit/aaaaaaa; real fix https://github.com/jamesc/beamtalk/commit/bbbbbbb'])).toEqual(['bbbbbbb']);
  // newest first: a newer denial disowns the older "Fixed by" of the same commit
  expect(await pick(['Reopening: not fixed by abc1234, still broken', 'Fixed by abc1234.'])).toEqual([]);
  expect(await pick(['Reopening: not fixed by abc1234567890, still broken', 'Fixed by abc1234.'])).toEqual([]);
  // ...but not another commit an older comment names
  expect(await pick(['not fixed by abc1234', 'Fixed by def5678.'])).toEqual(['def5678']);
  // more ways to deny
  for (const text of ["hasn't been fixed by abc1234", 'isn’t fixed in abc1234', "didn't get fixed by abc1234", 'cannot be fixed by abc1234', "won't be fixed by abc1234", 'not yet fixed in abc1234'])
    expect(await pick([text]), text).toEqual([]);
  // a "not" that does not deny the fix
  expect(await pick(['Not seen since fixed in abc1234.'])).toEqual(['abc1234']);
  expect(await pick(['Not reproducible since fixed by abc1234'])).toEqual(['abc1234']);
  expect(await pick(['Knot: fixed by abc1234'])).toEqual(['abc1234']);
});
