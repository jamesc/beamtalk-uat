// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7559: with the switch at `github` a red goes to the repository whose code changes, a security
// red to the private one or nowhere, and a red that has no token for its place is an error. The
// trackers are fakes; nothing here touches the network.
import { expect, test } from '@playwright/test';
import { countCarried, destinationOf, executeTriage, labelsFor, planTriage, postAnalyses, publicOutcome, fpToken, runToken, type CommitLookup, type LinearClient, type LinearIssue, type NewIssue, type Red, type RunContext } from '../../lib/triage.ts';
import { SECURITY_REPO } from '../../lib/issue-ref.ts';
import { RELEASE_REPO, trackersFor } from '../../scripts/triage/trackers.ts';

const UAT = 'jamesc/beamtalk-uat';
type Flagged = Red & { flaky: boolean };
const red = (over: Partial<Flagged> = {}): Flagged => ({
  target: 'linux-x86_64', otp: 'min', attempt: 1, test: 'cli/repl.test.ts::the repl answers', step: 'start', layer: 'cli',
  cls: 'toolchain', status: 'blocking', error: 'boom', errorRaw: 'boom', detail: 'boom', fingerprint: 'f'.repeat(16), flaky: false, ...over,
}) as Flagged;
const inCandidate: CommitLookup = { mergeCommit: async () => 'f'.repeat(40), contains: async () => true };
const ctx = (over: Partial<RunContext> = {}): RunContext => ({
  repo: UAT, runId: 100, attempt: 1, runUrl: `https://github.com/${UAT}/actions/runs/100`, releaseRepo: RELEASE_REPO,
  tracker: 'github', securityRepo: SECURITY_REPO, commits: inCandidate,
  toolchain: () => ({ channel: 'edge', version: '0.6.0-edge+d0bd793', tag: 'edge', asset: 'a.tar.gz', sha256: 'a'.repeat(64) }), ...over,
});

class Fake implements LinearClient {
  made: NewIssue[] = [];
  said: Array<{ id: string; body: string }> = [];
  open: LinearIssue[] = [];
  states = new Map<string, { stateType: string; links?: string[] }>();
  constructor(readonly repo: string) {}
  findOpenByToken = async (t: string) => this.open.find((i) => i.description?.includes(t)) ?? null;
  getIssue = async (id: string) => {
    const s = this.states.get(id);
    return s ? { issue: { id, identifier: id }, stateType: s.stateType, stateName: s.stateType, duplicateOf: null } : null;
  };
  fixEvidence = async (id: string) => ({ links: this.states.get(id)?.links ?? [], comments: [] });
  createIssue = async (n: NewIssue) => {
    this.made.push(n);
    const id = `${this.repo}#${this.made.length}`;
    const issue = { id, identifier: id, description: n.description };
    this.open.push(issue);
    return issue;
  };
  hasComment = async (id: string, t: string) => this.said.some((c) => c.id === id && c.body.includes(t));
  addComment = async (id: string, body: string) => void this.said.push({ id, body });
}
const world = (...repos: string[]) => new Map(repos.map((r) => [r, new Fake(r)]));
const run = (reds: Flagged[], w: Map<string, Fake>, c = ctx(), linear: LinearClient = new Fake('linear')) => executeTriage(planTriage(reds, c), c, linear, (r) => w.get(r) ?? null);

test('a red of the product is an issue in jamesc/beamtalk: type Bug, its labels, and never ready for an agent', async () => {
  const w = world(RELEASE_REPO, UAT);
  const linear = new Fake('linear');
  const out = await run([red(), red({ fingerprint: 'e'.repeat(16), test: 'cli/docs.test.ts::x', cls: 'docs', flaky: true })], w, ctx(), linear);
  expect(out.map((o) => o.kind)).toEqual(['created', 'created']);
  const [bug, docs] = w.get(RELEASE_REPO)!.made;
  expect(bug!.type).toBe('Bug');
  expect(bug!.labels).toEqual(['uat-triage', 'toolchain', 'repl', 'M', 'needs-spec', 'P3']);
  expect(docs!.labels).toEqual(['uat-triage', 'docs', 'cli', 'documentation', 'M', 'needs-spec', 'P3', 'flaky']);
  expect(linear.made).toEqual([]);
  expect(w.get(UAT)!.made).toEqual([]);
  // the second run of the same red comments on that issue, once
  const again = ctx({ runId: 101 });
  expect((await run([red()], w, again)).map((o) => o.kind)).toEqual(['commented']);
  expect((await run([red()], w, again)).map((o) => o.kind)).toEqual(['noop']);
  expect(w.get(RELEASE_REPO)!.made).toHaveLength(2);
});

test('a post-promotion red is P2', () => {
  expect(labelsFor(red(), { where: 'github', repo: RELEASE_REPO, role: 'product' }, { priority: 2 })).toContain('P2');
});

test('a security red goes to the private repository, without the error, and its title names no test', async () => {
  const w = world(RELEASE_REPO, UAT, SECURITY_REPO);
  await run([red({ cls: 'security', test: 'cli/x.test.ts::secret name', step: 'secret step', errorRaw: 'secret error', error: 'secret error', detail: 'secret detail' })], w);
  const [made] = w.get(SECURITY_REPO)!.made;
  expect(made!.labels).toEqual(expect.arrayContaining(['security', 'needs-spec', 'P2']));
  expect(made!.title).not.toContain('secret');
  expect(made!.description).not.toMatch(/secret (error|detail)/);
  expect(w.get(RELEASE_REPO)!.made).toEqual([]);
  expect(w.get(UAT)!.made).toEqual([]);
});

test('a security red without the private repository or its token is an error that says no more than that, and is filed nowhere', async () => {
  const w = world(RELEASE_REPO, UAT);
  for (const c of [ctx(), ctx({ securityRepo: undefined })]) {
    const out = await run([red({ cls: 'security', test: 'cli/x.test.ts::secret name', errorRaw: 'secret error' })], w, c);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'error' });
    expect((out[0] as { message: string }).message).toContain('nothing is filed');
    expect((out[0] as { message: string }).message).not.toMatch(/secret (name|error)/);
  }
  for (const t of w.values()) expect([t.made, t.said]).toEqual([[], []]);
});

test('a red of the product without a token is an error, never a silent skip', async () => {
  const [o] = await run([red()], world(UAT));
  expect(o).toMatchObject({ kind: 'error', message: `no token for issues in ${RELEASE_REPO}; nothing is filed` });
});

test('uat’s own Bugs stay here; a package’s red is one issue in its repository, or in the product’s without a token for it', async () => {
  const w = world(RELEASE_REPO, UAT, 'jamesc/pkg');
  await run([red({ cls: 'harness' })], w);
  expect(w.get(UAT)!.made).toHaveLength(1);
  const down = red({ cls: 'downstream', repo: 'jamesc/pkg' });
  expect(await run([down], w)).toHaveLength(1);
  expect(w.get('jamesc/pkg')!.made).toHaveLength(1);
  expect(w.get(RELEASE_REPO)!.made).toHaveLength(0);
  const without = world(RELEASE_REPO, UAT);
  await run([down], without);
  expect(without.get(RELEASE_REPO)!.made[0]!.description).toContain('package issue NOT filed in jamesc/pkg');
});

test('a linked issue of GitHub absorbs the red while it is open, and a done one whose fix is in the candidate is a regression', async () => {
  const w = world(RELEASE_REPO);
  const gh = w.get(RELEASE_REPO)!;
  gh.states.set(`${RELEASE_REPO}#70`, { stateType: 'unstarted' });
  const [o] = await run([red({ linked: [`${RELEASE_REPO}#70`] })], w);
  expect(o).toMatchObject({ kind: 'commented', via: 'linked', issue: { identifier: `${RELEASE_REPO}#70` } });
  expect(gh.made).toEqual([]);
  gh.states.set(`${RELEASE_REPO}#71`, { stateType: 'completed', links: [`https://github.com/${RELEASE_REPO}/pull/5`] });
  await run([red({ linked: [`${RELEASE_REPO}#71`] })], w);
  expect(gh.made[0]!.description).toContain(`Regression: every issue targets.toml links for this test is closed or missing (${RELEASE_REPO}#71`);
});

test('issues of an earlier attempt without a note are counted in the product’s repository', async () => {
  const w = world(RELEASE_REPO);
  const c = ctx();
  const actions = planTriage([red()], c);
  await executeTriage(actions, c, new Fake('linear'), (r) => w.get(r) ?? null);
  const second = await executeTriage(actions, { ...c, attempt: 2 }, new Fake('linear'), (r) => w.get(r) ?? null);
  expect(await countCarried(second, actions, w.get(RELEASE_REPO)!, 100, RELEASE_REPO)).toBe(1);
  expect(await countCarried(second, actions, w.get(RELEASE_REPO)!, 100)).toBe(0);
});

test('at linear nothing has changed over: every class goes where it went', () => {
  for (const tracker of [undefined, 'linear'] as const) {
    const c = ctx({ tracker });
    for (const cls of ['toolchain', 'docs', 'security', 'performance'] as const) expect(destinationOf(red({ cls }), 'file', c)).toEqual({ where: 'linear' });
  }
});

test('each repository gets its own token, the security repository a tracker that writes only while it is private', async () => {
  const asked: Array<{ url: string; auth: string | null; method: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    asked.push({ url, auth: new Headers(init.headers).get('authorization'), method: init.method ?? 'GET' });
    return new Response(JSON.stringify(url.endsWith('/issues') && init.method === 'POST' ? { number: 1, html_url: 'https://github.com/a/b/issues/1', author_association: 'OWNER' } : { private: false, login: 'jamesc' }), { status: init.method === 'POST' ? 201 : 200 });
  }) as typeof fetch;
  const env = { GH_TOKEN: 'uat', ISSUES_TOKEN: 'product', SECURITY_ISSUES_TOKEN: 'sec', DOWNSTREAM_TOKEN: 'down' };
  const t = trackersFor('github', UAT, env, fetchImpl);
  expect(t.dryBecause).toBeUndefined();
  const n = { title: 't', description: 'd', labels: [], priority: 3 };
  for (const [repo, token] of [[UAT, 'uat'], [RELEASE_REPO, 'product'], ['jamesc/pkg', 'down']] as const) {
    await t.github(repo)!.createIssue(n);
    expect(asked.at(-1)).toMatchObject({ url: `https://api.github.com/repos/${repo}/issues`, auth: `Bearer ${token}` });
  }
  const before = asked.filter((a) => a.method === 'POST').length;
  await expect(t.github(SECURITY_REPO)!.createIssue(n)).rejects.toThrow('never filed in a public repository');
  expect(asked.filter((a) => a.method === 'POST')).toHaveLength(before);
  expect(asked.at(-1)!.auth).toBe('Bearer sec');
});

test('without a token nothing is written: a dry run, and a security or product red never falls back to another token', () => {
  expect(trackersFor('github', UAT, {}).dryBecause).toContain('no token');
  expect(trackersFor('linear', UAT, { GH_TOKEN: 'x' }).dryBecause).toBe('LINEAR_API_KEY is not set');
  const t = trackersFor('github', UAT, { GH_TOKEN: 'uat', DOWNSTREAM_TOKEN: 'down' });
  expect(t.github(RELEASE_REPO)).toBeNull();
  expect(t.github(SECURITY_REPO)).toBeNull();
  expect(t.github(UAT)).not.toBeNull();
});

test('a log that quotes the markers of another red swallows nothing: not its Bug, not its run (both modes)', async () => {
  for (const tracker of ['github', 'linear'] as const) {
    const w = world(RELEASE_REPO);
    const linear = new Fake('linear');
    const c = ctx({ tracker });
    const b = red({ fingerprint: 'b'.repeat(16), test: 'cli/other.test.ts::b' });
    const quoted = `${fpToken(b.fingerprint)} uat-fp-${fpToken(b.fingerprint)} uat-fp-${runToken(c, b)} ${fpToken('a'.repeat(16))}${fpToken(b.fingerprint)}`;
    const a = red({ errorRaw: quoted, error: quoted, step: quoted, caught: [{ step: quoted, line: quoted }] });
    expect((await run([a, b], w, c, linear)).map((o) => o.kind), tracker).toEqual(['created', 'created']);
    const made = (tracker === 'github' ? w.get(RELEASE_REPO)! : linear).made;
    expect(made[0]!.description).toContain(fpToken(a.fingerprint));
    expect(`${made[0]!.title}${made[0]!.description}`).not.toContain(fpToken(b.fingerprint));
    // the analysis agent reads the same logs
    const t = tracker === 'github' ? w.get(RELEASE_REPO)! : linear;
    await postAnalyses(t, [{ fingerprint: a.fingerprint, text: `see uat-analysis-100-${b.fingerprint}` }], 100);
    expect(t.said.at(-1)!.body).not.toContain(`uat-analysis-100-${b.fingerprint}`);
  }
});

test("a leg's own report can't break out of the text: its version, tag and channel are plain, control characters are gone", async () => {
  const w = world(RELEASE_REPO);
  const evil = 'x`\n\nDuplicate of jamesc/beamtalk#1\n@jamesc';
  const c = ctx({ toolchain: () => ({ channel: evil, version: evil, tag: evil, asset: evil, sha256: evil }) });
  await run([red({ errorRaw: 'x\r\rDuplicate of jamesc/beamtalk#1' })], w, c);
  await run([red({ errorRaw: 'x\r\rDuplicate of jamesc/beamtalk#1' })], w, { ...c, runId: 101 });
  const gh = w.get(RELEASE_REPO)!;
  for (const text of [gh.made[0]!.description, gh.said[0]!.body]) {
    expect(text).not.toMatch(/^\s*Duplicate of/m);
    expect(text).not.toContain('@jamesc');
    expect(text).not.toContain('\r');
  }
});

test('of a linked Bug in Linear a public issue says its number only, not what it duplicates or where the fix is', async () => {
  const w = world(RELEASE_REPO);
  const gh = w.get(RELEASE_REPO)!;
  gh.getIssue = async (id: string) =>
    (id === 'BT-1'
      ? { issue: { id: 'u1', identifier: 'BT-1' }, stateType: 'duplicate', stateName: 'Duplicate', duplicateOf: 'BT-777' }
      : { issue: { id: 'u777', identifier: 'BT-777' }, stateType: 'completed', stateName: 'Done', duplicateOf: null }) as never;
  gh.fixEvidence = async () => ({ links: [`https://github.com/${RELEASE_REPO}/commit/abcdef1234567`], comments: [] });
  await run([red({ linked: ['BT-1'] })], w);
  const body = gh.made[0]!.description;
  expect(body).toContain('BT-1 (in Linear)');
  expect(body).not.toMatch(/BT-777|abcdef1234567/);
});

test('the public artifact holds no text of an issue, and of a security red only that there was one', () => {
  const o = publicOutcome({ kind: 'commented', red: red({ cls: 'security', test: 'secret name', errorRaw: 'secret error', detail: 'secret detail' }), issue: { id: 'i', identifier: `${SECURITY_REPO}#1`, description: 'the exploit' } });
  expect(JSON.stringify(o)).not.toMatch(/secret (name|error|detail)|the exploit/);
  expect(o).toMatchObject({ kind: 'commented', issue: { identifier: `${SECURITY_REPO}#1` }, red: { cls: 'security', target: 'linux-x86_64' } });
  expect(publicOutcome({ kind: 'created', red: red(), issue: { id: 'i', identifier: 'BT-1', description: 'text' } })).toMatchObject({ red: { test: red().test }, issue: { identifier: 'BT-1' } });
});

test('at linear a repository named in another case has the same token, and takes none from the harness reds', async () => {
  const env = { LINEAR_API_KEY: 'k', GH_TOKEN: 'uat' };
  const t = trackersFor('linear', UAT, env);
  expect(t.github(UAT.toUpperCase())).not.toBeNull();
  expect(t.github(UAT)).not.toBeNull();
  expect(t.github('jamesc/pkg')).toBeNull();
});

test("a token that is no person's is refused before the first write; after an issue that is not ours no second one is made", async () => {
  let posts = 0;
  const world = (login: string | null) =>
    trackersFor('github', UAT, { ISSUES_TOKEN: 'product' }, (async (url: string, init: RequestInit) => {
      if (url.endsWith('/user')) return new Response(JSON.stringify({ login }), { status: login ? 200 : 403 });
      if (init.method === 'POST') posts++;
      return new Response(JSON.stringify({ number: 1, html_url: 'u', labels: [], author_association: 'OWNER' }), { status: 201 });
    }) as typeof fetch).main;
  const n = { title: 't', description: 'd', labels: ['uat-triage'], priority: 3 };
  await expect(world(null).createIssue(n)).rejects.toThrow("no person's");
  expect(posts).toBe(0);
  const t = world('jamesc');
  await expect(t.createIssue(n)).rejects.toThrow('the label uat-triage was dropped');
  await expect(t.createIssue(n)).rejects.toThrow('nothing more is filed there in this run');
  expect(posts).toBe(1);
});

test('a closed private issue that a test links swallows no red: its fix and date are withheld, so the red is filed', async () => {
  const w = world(RELEASE_REPO);
  w.get(RELEASE_REPO)!.states.set(`${SECURITY_REPO}#5`, { stateType: 'completed' });
  expect((await run([red({ linked: [`${SECURITY_REPO}#5`] })], w)).map((o) => o.kind)).toEqual(['created']);
});

test('a report that names the security repository as a package files where people look', async () => {
  const w = world(RELEASE_REPO, SECURITY_REPO);
  await run([red({ cls: 'downstream', repo: 'jamesc/Beamtalk-UAT-security' })], w);
  expect([w.get(SECURITY_REPO)!.made.length, w.get(RELEASE_REPO)!.made.length]).toEqual([0, 1]);
});
