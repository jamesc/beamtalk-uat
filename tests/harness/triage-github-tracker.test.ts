// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7559: GitHub's issues behind triage's tracker interface. Every answer of GitHub is made up
// here (the shapes are those of its REST API); nothing touches the network.
import { expect, test } from '@playwright/test';
import { fixCommits, type LinearClient } from '../../lib/triage.ts';
import { githubTracker, withLinear, type GithubTrackerOptions } from '../../scripts/triage/github.ts';

const REPO = 'jamesc/beamtalk';
const OWNER = { user: { login: 'jamesc', type: 'User' }, author_association: 'OWNER' };
const STRANGER = { user: { login: 'mallory', type: 'User' }, author_association: 'NONE' };
const PAST_CONTRIBUTOR = { user: { login: 'mallory', type: 'User' }, author_association: 'CONTRIBUTOR' };
const WORKFLOW = { user: { login: 'github-actions[bot]', type: 'Bot' }, author_association: 'NONE' };
const issue = (number: number, over: object = {}, repo = REPO) => ({ number, html_url: `https://github.com/${repo}/issues/${number}`, body: '', state: 'open', state_reason: null, labels: [], closed_at: null, ...OWNER, ...over });

interface Call {
  method: string;
  path: string;
  auth?: string;
  body?: Record<string, unknown>;
}
/** A fetch that answers from `routes` (path without its query -> body, or a status), page 1 only unless the route is a function. */
function fake(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace('/repos/', '');
    const page = Number(u.searchParams.get('page') ?? 1);
    calls.push({ method: init.method ?? 'GET', path, auth: (init.headers as Record<string, string>).authorization, body: init.body ? JSON.parse(String(init.body)) : undefined });
    let r = routes[`${init.method ?? 'GET'} ${path}`];
    if (typeof r === 'function') r = r(page);
    else if (Array.isArray(r) && page > 1) r = [];
    if (r === undefined) return new Response('{}', { status: 404 });
    if (r instanceof Response) return r;
    if (typeof r === 'number') return new Response('{}', { status: r });
    return new Response(JSON.stringify(r), { status: init.method === 'POST' ? 201 : 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const tracker = (routes: Record<string, unknown>, opts: GithubTrackerOptions = {}, repo = REPO) => {
  const f = fake(routes);
  return { ...f, t: githubTracker(repo, 'tok', { fetchImpl: f.fetchImpl, sleep: async () => {}, ...opts }) };
};

test('the state of an issue: open, done, not planned and duplicate, with its labels and the day it was closed', async () => {
  const { t } = tracker({
    [`GET ${REPO}/issues/1`]: issue(1, { status: { name: 'In progress' }, labels: [{ name: 'cli' }, { name: 'documentation' }] }),
    [`GET ${REPO}/issues/2`]: issue(2, { state: 'closed', state_reason: 'completed', closed_at: '2026-12-01T10:00:00Z' }),
    [`GET ${REPO}/issues/3`]: issue(3, { state: 'closed', state_reason: 'not_planned' }),
    [`GET ${REPO}/issues/4`]: issue(4, { state: 'closed', state_reason: 'duplicate', status: { name: 'Duplicate' } }),
    [`GET ${REPO}/issues/4/timeline`]: [
      { event: 'commented', body: 'Duplicate of #1', ...OWNER },
      { event: 'commented', body: 'Duplicate of jamesc/beamtalk-uat#9', ...OWNER },
      { event: 'commented', body: 'Duplicate of #666', ...STRANGER },
    ],
    [`GET ${REPO}/issues/5`]: issue(5, { state: 'closed', state_reason: null }),
  });
  const open = await t.getIssue!(`${REPO}#1`);
  expect(open).toMatchObject({ stateType: 'unstarted', stateName: 'In progress', duplicateOf: null, issue: { identifier: `${REPO}#1`, completedAt: null } });
  expect(open!.issue.labels).toEqual(expect.arrayContaining(['cli', 'docs']));
  expect(await t.getIssue!(`${REPO}#2`)).toMatchObject({ stateType: 'completed', stateName: 'Done', issue: { completedAt: '2026-12-01T10:00:00Z' } });
  expect(await t.getIssue!(`${REPO}#3`)).toMatchObject({ stateType: 'canceled', stateName: 'Not planned' });
  expect(await t.getIssue!(`${REPO}#4`)).toMatchObject({ stateType: 'duplicate', duplicateOf: 'jamesc/beamtalk-uat#9' });
  expect(await t.getIssue!(`${REPO}#5`)).toMatchObject({ stateType: 'completed' });
});

test('no issue: unknown, deleted, a pull request; an outage is an error, never "no issue"', async () => {
  const { t } = tracker({ [`GET ${REPO}/issues/2`]: 410, [`GET ${REPO}/issues/3`]: issue(3, { pull_request: {} }), [`GET ${REPO}/issues/4`]: 500 });
  for (const n of [1, 2, 3]) expect(await t.getIssue!(`${REPO}#${n}`)).toBeNull();
  await expect(t.getIssue!(`${REPO}#4`)).rejects.toThrow('HTTP 500');
});

test('an issue that moved answers from its new repository, and is written to there', async () => {
  const { t, calls } = tracker(
    { [`GET ${REPO}/issues/1`]: issue(8, {}, 'jamesc/beamtalk-uat'), 'POST jamesc/beamtalk-uat/issues/8/comments': {} },
    { tokenFor: (r) => (r === 'jamesc/beamtalk-uat' ? 'uat-tok' : undefined) },
  );
  const s = await t.getIssue!(`${REPO}#1`);
  expect(s!.issue.identifier).toBe('jamesc/beamtalk-uat#8');
  await t.addComment(s!.issue.id, 'hello');
  expect(calls.at(-1)).toMatchObject({ method: 'POST', path: 'jamesc/beamtalk-uat/issues/8/comments', auth: 'Bearer uat-tok' });
});

test('a token goes to its own repository only; without one an issue is read, and never written', async () => {
  const { t, calls } = tracker({ 'GET jamesc/other/issues/1': issue(1, {}, 'jamesc/other') });
  await t.getIssue!('jamesc/other#1');
  expect(calls[0]!.auth).toBeUndefined();
  await expect(t.addComment('jamesc/other#1', 'x')).rejects.toThrow('no token to write to jamesc/other');
  expect(calls).toHaveLength(1);
});

test("a stranger's words decide nothing: not a planted token, not a comment, not a fix", async () => {
  const planted = 'uat-fp-0123456789abcdef';
  const { t } = tracker({
    [`GET ${REPO}/issues`]: [
      issue(1, { body: planted, ...STRANGER }),
      issue(2, { body: planted, ...PAST_CONTRIBUTOR }),
      issue(3, { body: planted, user: { login: 'other[bot]', type: 'Bot' }, author_association: 'NONE' }),
      issue(4, { body: planted, pull_request: {} }),
    ],
    [`GET ${REPO}/issues/9/comments`]: [{ body: 'uat-run-1-1-x', ...STRANGER }],
    [`GET ${REPO}/issues/9/timeline`]: [
      { event: 'commented', body: 'Fixed in abcdef1234', created_at: '2026-12-02T00:00:00Z', ...STRANGER },
      { event: 'cross-referenced', source: { issue: { ...issue(50), ...PAST_CONTRIBUTOR, html_url: '', body: `Fixes #9`, pull_request: { merged_at: '2026-12-01T00:00:00Z' }, repository: { full_name: REPO } } } },
    ],
  });
  expect(await t.findOpenByToken(planted)).toBeNull();
  expect(await t.hasComment(`${REPO}#9`, 'uat-run-1-1-x')).toBe(false);
  expect(await t.fixEvidence!(`${REPO}#9`)).toEqual({ links: [], comments: [] });
});

test("the words of our workflows, of the token's own account and of people who may write count", async () => {
  const self = { user: { login: 'triage-account', type: 'User' }, author_association: 'NONE' };
  for (const by of [OWNER, WORKFLOW, self, { user: { login: 'friend', type: 'User' }, author_association: 'COLLABORATOR' }]) {
    const { t } = tracker({ [`GET ${REPO}/issues`]: [issue(1, { body: 'uat-fp-1', ...by })], [`GET ${REPO}/issues/1/comments`]: [{ body: 'uat-run-1', ...by }], 'GET /user': { login: 'triage-account' } });
    expect((await t.findOpenByToken('uat-fp-1'))?.identifier).toBe(`${REPO}#1`);
    expect(await t.hasComment(`${REPO}#1`, 'uat-run-1')).toBe(true);
  }
});

test('where a fix is: the commit or the merged PR that closed the issue, not a mention, not what closed it before it was opened again', async () => {
  const pr = (number: number, body: string, merged: string | null = '2026-12-01T00:00:00Z', repo = REPO) => ({ event: 'cross-referenced', source: { issue: { ...issue(number), body, pull_request: { merged_at: merged }, repository: { full_name: repo } } } });
  const closed = (sha: string) => ({ event: 'closed', commit_id: sha, commit_url: `https://api.github.com/repos/${REPO}/commits/${sha}` });
  const { t } = tracker({
    [`GET ${REPO}/issues/9/timeline`]: [
      closed('a'.repeat(40)),
      { event: 'reopened' },
      pr(51, 'Part of #9'),
      pr(52, 'fixes #9', null),
      pr(53, 'Fixes #99, closes jamesc/beamtalk-uat#9'),
      pr(54, 'This resolves: #9.'),
      pr(55, `Closes ${REPO}#9`, '2026-12-01T00:00:00Z', 'jamesc/beamtalk-uat'),
      { event: 'closed', commit_id: null },
      closed('b'.repeat(40)),
      { event: 'commented', body: 'older', created_at: '2026-12-02T00:00:00Z', ...OWNER },
      { event: 'commented', body: 'newer', created_at: '2026-12-03T00:00:00Z', ...OWNER },
      { event: 'commented', body: 'Still red. uat-run-1-1-x', created_at: '2026-12-04T00:00:00Z', ...WORKFLOW },
    ],
  });
  const ev = await t.fixEvidence!(`${REPO}#9`);
  expect(ev.links).toEqual([`https://github.com/${REPO}/pull/54`, 'https://github.com/jamesc/beamtalk-uat/pull/55', `https://github.com/${REPO}/commit/${'b'.repeat(40)}`]);
  expect(ev.comments).toEqual(['newer', 'older']);
  // lib/triage.ts reads them as it reads Linear's: only what is of the released repository.
  const fix = await fixCommits(ev, REPO, { mergeCommit: async (_r, n) => (n === 54 ? 'c'.repeat(40) : null), contains: async () => true });
  expect(fix.commits).toEqual(['c'.repeat(40), 'b'.repeat(40)]);
});

test('a long timeline is read to its end; one longer than that is an error, never a missing answer', async () => {
  const filler = Array.from({ length: 100 }, () => ({ event: 'labeled' }));
  const last = [{ event: 'commented', body: 'fixed in abcdef1', created_at: '2026-12-03T00:00:00Z', ...OWNER }];
  const { t } = tracker({ [`GET ${REPO}/issues/9/timeline`]: (page: number) => (page < 3 ? filler : last), [`GET ${REPO}/issues/8/timeline`]: () => filler });
  expect((await t.fixEvidence!(`${REPO}#9`)).comments).toEqual(['fixed in abcdef1']);
  await expect(t.fixEvidence!(`${REPO}#8`)).rejects.toThrow('more than 3000 entries');
});

test('an issue is created with its labels and type; writes keep a second apart, and a secondary limit is waited for', async () => {
  const waits: number[] = [];
  let first = true;
  const { t, calls } = tracker(
    {
      [`POST ${REPO}/issues`]: issue(1, { labels: [{ name: 'uat-triage' }] }),
      [`POST ${REPO}/issues/1/comments`]: () => (first ? ((first = false), new Response('{}', { status: 403, headers: { 'retry-after': '7' } })) : {}),
    },
    { sleep: async (ms) => void waits.push(ms) },
  );
  const made = await t.createIssue({ title: 'T', description: 'D', labels: ['uat-triage'], priority: 3, type: 'Bug' });
  expect(made.identifier).toBe(`${REPO}#1`);
  expect(calls[0]!.body).toEqual({ title: 'T', body: 'D', labels: ['uat-triage'], type: 'Bug' });
  await t.addComment(made.id, 'x');
  expect(waits).toEqual([1000, 7000]);
});

test('a refusal without a waiting time is an error at once', async () => {
  const { t, calls } = tracker({ [`POST ${REPO}/issues`]: 403 });
  await expect(t.createIssue({ title: 'T', description: 'D', labels: [], priority: 3 })).rejects.toThrow('HTTP 403');
  expect(calls).toHaveLength(1);
});

test('a tracker for security findings writes to a private repository only', async () => {
  const sec = 'jamesc/beamtalk-uat-security';
  for (const [repoAnswer, ok] of [[{ private: true }, true], [{ private: false }, false], [{}, false]] as const) {
    const { t, calls } = tracker({ [`GET ${sec}`]: repoAnswer, [`POST ${sec}/issues`]: issue(1, {}, sec), [`POST ${sec}/issues/1/comments`]: {} }, { privateOnly: true }, sec);
    const create = t.createIssue({ title: 'T', description: 'D', labels: [], priority: 2 });
    if (ok) {
      expect((await create).identifier).toBe(`${sec}#1`);
      await t.addComment(`${sec}#1`, 'x');
    } else {
      await expect(create).rejects.toThrow('never filed in a public repository');
      await expect(t.addComment(`${sec}#1`, 'x')).rejects.toThrow('never filed in a public repository');
      expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    }
  }
});

test('both forms at once: an issue is read and answered where it lives', async () => {
  const { t, calls } = tracker({ [`GET ${REPO}/issues/1`]: issue(1), [`POST ${REPO}/issues/1/comments`]: {} });
  const said: string[] = [];
  const linear: LinearClient = {
    findOpenByToken: async () => null,
    getIssue: async (id) => ({ issue: { id: 'uuid-1', identifier: id }, stateType: 'completed', stateName: 'Done' }),
    fixEvidence: async () => ({ links: ['l'], comments: [] }),
    createIssue: async () => Promise.reject(new Error('nothing new goes to Linear')),
    hasComment: async () => false,
    addComment: async (id) => void said.push(id),
  };
  const both = withLinear(t, linear);
  expect((await both.getIssue!('BT-5'))!.issue.id).toBe('uuid-1');
  expect((await both.getIssue!(`${REPO}#1`))!.issue.id).toBe(`${REPO}#1`);
  expect(await both.fixEvidence!('BT-5')).toEqual({ links: ['l'], comments: [] });
  await both.addComment('uuid-1', 'x');
  await both.addComment(`${REPO}#1`, 'x');
  expect(said).toEqual(['uuid-1']);
  expect(calls.at(-1)!.method).toBe('POST');
  const alone = withLinear(t, null);
  expect(await alone.getIssue!('BT-5')).toMatchObject({ stateType: 'canceled', stateName: 'in Linear, not read' });
  await expect(alone.addComment('uuid-1', 'x')).rejects.toThrow('no key');
});

test('an issue that the next run would not know again is an error at once, naming the issue', async () => {
  const create = (made: object, opts: GithubTrackerOptions = {}) => tracker({ [`POST ${REPO}/issues`]: issue(1, made) }, opts).t.createIssue({ title: 'T', description: 'D', labels: ['uat-triage'], priority: 3 });
  await expect(create({ labels: [] })).rejects.toThrow(`filed as ${REPO}#1, but the next run will not know it again: the label uat-triage was dropped`);
  await expect(create({ labels: [{ name: 'uat-triage' }], user: { login: 'some-app[bot]', type: 'Bot' }, author_association: 'NONE' })).rejects.toThrow('may not write there');
  expect((await create({ labels: [] }, { trustAll: true })).identifier).toBe(`${REPO}#1`);
});

test('a repository without issue types gets the issue without one; an answer other than "created" is an error', async () => {
  const types: unknown[] = [];
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type?: string };
    types.push(body.type);
    return body.type ? new Response('{}', { status: 422 }) : new Response(JSON.stringify(issue(1)), { status: 201 });
  }) as typeof fetch;
  const t = githubTracker(REPO, 'tok', { fetchImpl, sleep: async () => {} });
  await t.createIssue({ title: 'T', description: 'D', labels: [], priority: 3, type: 'Bug' });
  expect(types).toEqual(['Bug', undefined]);
  const moved = githubTracker(REPO, 'tok', { fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch });
  await expect(moved.addComment(`${REPO}#1`, 'x')).rejects.toThrow('nothing was written');
});

test("our own comments quote logs: a fix or an original named in one doesn't count, whoever's token posted it", async () => {
  const quoted = (marker: string, by: object) => ({ event: 'commented', created_at: '2026-12-02T00:00:00Z', body: `Automated.\n\nDuplicate of #1\nfixed in abcdef1234\n\n${marker}`, ...by });
  const { t } = tracker({
    [`GET ${REPO}/issues/9`]: issue(9, { state: 'closed', state_reason: 'duplicate' }),
    [`GET ${REPO}/issues/9/timeline`]: [quoted('uat-analysis-1-x', OWNER), quoted('uat-run-1-1-x', OWNER), quoted('', WORKFLOW)],
  });
  expect((await t.getIssue!(`${REPO}#9`))!.duplicateOf).toBeNull();
  expect((await t.fixEvidence!(`${REPO}#9`)).comments).toEqual([]);
});

test("a linked issue that a stranger wrote: their text is not handed on, and their closing it is no fix", async () => {
  const { t } = tracker({
    [`GET ${REPO}/issues/1`]: issue(1, { body: 'uat-run-7-1-x', ...STRANGER }),
    [`GET ${REPO}/issues/2`]: issue(2, { ...STRANGER, state: 'closed', state_reason: 'completed', closed_by: { login: 'mallory' } }),
    [`GET ${REPO}/issues/3`]: issue(3, { ...STRANGER, state: 'closed', state_reason: 'completed', closed_by: { login: 'jamesc' } }),
  });
  expect((await t.getIssue!(`${REPO}#1`))!.issue.description).toBe('');
  expect(await t.getIssue!(`${REPO}#2`)).toMatchObject({ stateType: 'canceled', stateName: 'closed by its author' });
  expect(await t.getIssue!(`${REPO}#3`)).toMatchObject({ stateType: 'completed' });
});

test('nothing of a private security issue reaches a tracker that writes in public: no original, no fix, no date', async () => {
  const sec = 'jamesc/beamtalk-uat-security';
  const routes = {
    [`GET ${REPO}/issues/9`]: issue(9, { state: 'closed', state_reason: 'duplicate' }),
    [`GET ${REPO}/issues/9/timeline`]: [{ event: 'commented', body: `Duplicate of ${sec}#5`, ...OWNER }],
    [`GET ${sec}/issues/5`]: issue(5, { state: 'closed', state_reason: 'completed', closed_at: '2026-12-01T00:00:00Z', body: 'the exploit' }, sec),
    [`GET ${sec}/issues/5/timeline`]: [{ event: 'commented', body: 'fixed in abcdef1234', created_at: '2026-12-01T00:00:00Z', ...OWNER }],
  };
  const { t } = tracker(routes);
  expect((await t.getIssue!(`${REPO}#9`))!.duplicateOf).toBeNull();
  expect(JSON.stringify(await t.getIssue!(`${sec}#5`))).not.toMatch(/the exploit|2026-12-01/);
  expect(await t.fixEvidence!(`${sec}#5`)).toEqual({ links: [], comments: [] });
  const own = tracker(routes, { privateOnly: true }, sec).t;
  expect((await own.getIssue!(`${sec}#5`))!.issue.description).toBe('the exploit');
  expect((await own.fixEvidence!(`${sec}#5`)).comments).toEqual(['fixed in abcdef1234']);
});

test('a PR mentioned before the issue was opened again counts when it merged after that', async () => {
  const pr = (n: number, merged: string) => ({ event: 'cross-referenced', source: { issue: { ...issue(n), body: 'Fixes #9', pull_request: { merged_at: merged }, repository: { full_name: REPO } } } });
  const { t } = tracker({ [`GET ${REPO}/issues/9/timeline`]: [pr(1, '2026-12-01T00:00:00Z'), pr(2, '2026-12-05T00:00:00Z'), { event: 'reopened', created_at: '2026-12-03T00:00:00Z' }] });
  expect((await t.fixEvidence!(`${REPO}#9`)).links).toEqual([`https://github.com/${REPO}/pull/2`]);
});

test('more open issues than are searched is an error, not "none"; a crafted repository name is refused', async () => {
  const { t } = tracker({ [`GET ${REPO}/issues`]: () => Array.from({ length: 100 }, (_, i) => issue(i + 1)) });
  await expect(t.findOpenByToken('uat-fp-1')).rejects.toThrow('not all were searched');
  for (const bad of ['../user', 'a/..', 'a/b/c', 'a']) expect(() => githubTracker(bad, 'tok'), bad).toThrow('not a repository');
});

test('at linear everybody counts, as before: a package issue is found again whatever our account is there', async () => {
  const { t } = tracker({ [`GET ${REPO}/issues`]: [issue(1, { body: 'uat-fp-1', ...STRANGER })] }, { trustAll: true });
  expect((await t.findOpenByToken('uat-fp-1'))?.identifier).toBe(`${REPO}#1`);
});

test("our own account in another repository is that of the token used there", async () => {
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization;
    if (url.endsWith('/user')) return new Response(JSON.stringify({ login: auth === 'Bearer other' ? 'there' : 'here' }));
    return new Response(JSON.stringify(issue(1, { body: 'text', user: { login: 'there', type: 'User' }, author_association: 'NONE' }, 'jamesc/willow')));
  }) as typeof fetch;
  const read = async (tokenFor: () => string) => (await githubTracker(REPO, 'tok', { fetchImpl, tokenFor }).getIssue!('jamesc/willow#1'))!.issue.description;
  expect(await read(() => 'other')).toBe('text');
  expect(await read(() => 'tok')).toBe('');
});
