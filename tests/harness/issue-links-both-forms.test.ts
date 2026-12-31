// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7559: targets.toml links an issue as `BT-1234` or `owner/repo#123`, and the governance checks
// ask the tracker it lives in. Made-up answers; nothing here touches the network.
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkIssues, linksFor, renumberLinks, type Outcome, type Red } from '../../lib/triage.ts';
import { parseTargets, TARGETS_TOML } from '../../lib/targets.ts';
import { linkedIssueProblems, type Nightly } from '../../scripts/governance/linked-issues.ts';
import { issueLookup, missingToken, skipsWithoutKey } from '../../scripts/governance/issue-lookup.ts';
import { asIncubating } from './incubating.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const TEST_ID = 'smoke/plumbing.test.ts::beamtalk new scaffolds a project that builds';
const base = asIncubating(readFileSync(TARGETS_TOML, 'utf8'), TEST_ID);
const withLinks = (...issues: string[]) => linkIssues(base, issues.map((issue) => ({ id: TEST_ID, issue })));
const linksOf = (text: string) => parseTargets(text).test.find((t) => t.id === TEST_ID)!.issues;
const NIGHTLY: Nightly = { runId: 1, outcomes: new Map() };
const ALL = { LINEAR_API_KEY: 'lin', GH_TOKEN: 'gh', SECURITY_ISSUES_TOKEN: 'sec' };

test('targets.toml takes both forms, and nothing else', () => {
  expect(linksOf(withLinks('BT-1', 'jamesc/beamtalk#12'))).toEqual(expect.arrayContaining(['BT-1', 'jamesc/beamtalk#12']));
  for (const bad of ['#12', 'someone/beamtalk#12', 'https://github.com/jamesc/beamtalk/issues/12', 'BT-1x', 'jamesc/beamtalk#0']) {
    expect(() => parseTargets(withLinks(bad)), bad).toThrow('an issue is BT-1234 or owner/repo#123');
  }
  expect(() => parseTargets(withLinks('jamesc/some-package#5'))).toThrow('a linked issue on GitHub is in the product');
});

/** GitHub and Linear in one fetch: what was asked, with which token. */
function world(issues: Record<string, object>) {
  const asked: Array<[string, string | null]> = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    asked.push([url, new Headers(init.headers).get('authorization')]);
    if (url.startsWith('https://api.linear.app')) return new Response(JSON.stringify({ data: { issue: { id: 'u', identifier: 'BT-1', url: '', state: { type: 'started', name: 'In Progress' }, relations: { nodes: [] } } } }));
    const at = url.replace('https://api.github.com/repos/', '').replace('/issues/', '#').replace(/\/timeline.*/, '/timeline');
    return at in issues ? new Response(JSON.stringify(issues[at])) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { asked, fetchImpl };
}
const gh = (n: number, over: object, repo = 'jamesc/beamtalk') => ({ number: n, html_url: `https://github.com/${repo}/issues/${n}`, state: 'open', labels: [], ...over });

test('an issue is read where it lives, with the token of that place', async () => {
  const w = world({ 'jamesc/beamtalk#2': gh(2, {}), 'jamesc/beamtalk-uat-security#3': gh(3, { state: 'closed', state_reason: 'completed', closed_at: '2026-12-20T00:00:00Z' }, 'jamesc/beamtalk-uat-security') });
  const lookup = issueLookup(ALL, w.fetchImpl);
  expect((await lookup('BT-1'))!.stateType).toBe('started');
  expect((await lookup('jamesc/beamtalk#2'))!.stateType).toBe('unstarted');
  const closed = await lookup('jamesc/beamtalk-uat-security#3');
  // The checks' output is public: that a private issue is closed, not when.
  expect([closed!.stateType, closed!.issue.completedAt]).toEqual(['completed', null]);
  expect(w.asked.map(([, auth]) => auth)).toEqual(['lin', 'Bearer gh', 'Bearer sec']);
  expect(await lookup('jamesc/beamtalk#404')).toBeNull();
});

test('an issue whose token is missing is an error, never "open" and never "no such issue"', async () => {
  const none = world({});
  for (const [id, token] of [['BT-1', 'LINEAR_API_KEY'], ['jamesc/beamtalk#2', 'GH_TOKEN'], ['jamesc/beamtalk-uat-security#3', 'SECURITY_ISSUES_TOKEN']] as const) {
    expect(missingToken(id, {})).toBe(token);
    expect(missingToken(id, ALL)).toBeNull();
    await expect(issueLookup({ ...ALL, [token]: '' }, none.fetchImpl)(id)).rejects.toThrow(`${token} is not set`);
  }
  expect(none.asked).toEqual([]);
});

test('only at linear does a missing key skip the checks, as before; at github they run', () => {
  expect(skipsWithoutKey('linear', {})).toBe('LINEAR_API_KEY is not set');
  expect(skipsWithoutKey('linear', ALL)).toBeNull();
  expect(skipsWithoutKey('github', {})).toBeNull();
});

test('the rule for linked issues holds for GitHub as for Linear: open holds, not planned and duplicate do not, done needs a green nightly', async () => {
  const w = world({
    'jamesc/beamtalk#1': gh(1, {}),
    'jamesc/beamtalk#2': gh(2, { state: 'closed', state_reason: 'not_planned' }),
    'jamesc/beamtalk#3': gh(3, { state: 'closed', state_reason: 'duplicate' }),
    'jamesc/beamtalk#3/timeline': [{ event: 'commented', body: 'Duplicate of #1', user: { login: 'jamesc', type: 'User' }, author_association: 'OWNER' }],
    'jamesc/beamtalk#4': gh(4, { state: 'closed', state_reason: 'completed' }),
    'jamesc/beamtalk#5': gh(5, { state: 'closed', state_reason: 'duplicate' }),
    'jamesc/beamtalk#5/timeline': [],
  });
  const lookup = issueLookup(ALL, w.fetchImpl);
  const problems = async (link: string) => {
    const t = parseTargets(withLinks(link));
    const only = { ...t, test: t.test.filter((x) => x.id === TEST_ID).map((x) => ({ ...x, issues: [link] })), security: { ...t.security, test: [] } };
    return linkedIssueProblems(only, lookup, NIGHTLY);
  };
  expect(await problems('jamesc/beamtalk#1')).toEqual([]);
  expect((await problems('jamesc/beamtalk#2'))[0]).toContain('is Not planned');
  expect((await problems('jamesc/beamtalk#3'))[0]).toContain('is a Duplicate of jamesc/beamtalk#1 (Open)');
  expect((await problems('jamesc/beamtalk#4'))[0]).toContain('did not run in the latest nightly');
  expect((await problems('jamesc/beamtalk#5'))[0]).toContain('GitHub does not name');
  expect((await problems('jamesc/beamtalk#404'))[0]).toContain('does not exist');
});

test('the link PR gets an issue of the product only with the switch at github, and never a harness issue', () => {
  const o = (identifier: string) => ({ kind: 'created', red: { status: 'incubating', test: TEST_ID } as Red, issue: { id: 'x', identifier } }) as Outcome;
  const outcomes = [o('BT-99901'), o('jamesc/beamtalk#5'), o('jamesc/beamtalk-uat#6')];
  const targets = parseTargets(base);
  expect(linksFor(outcomes, targets).map((l) => l.issue)).toEqual(['BT-99901']);
  expect(linksFor(outcomes, targets, ['jamesc/beamtalk']).map((l) => l.issue)).toEqual(['BT-99901', 'jamesc/beamtalk#5']);
});

test('on the day of the move the links get their new numbers; comments, other links and the order stay', () => {
  const text = `${withLinks('BT-1', 'BT-12', 'BT-3')}\n# BT-1 said so\n`;
  const out = renumberLinks(text, new Map([['BT-1', 'jamesc/beamtalk#7'], ['BT-3', 'jamesc/beamtalk#7']]));
  expect(linksOf(out)).toEqual(linksOf(text).map((x) => (x === 'BT-1' ? 'jamesc/beamtalk#7' : x)).filter((x) => x !== 'BT-3'));
  expect(out).toContain('# BT-1 said so');
  expect(renumberLinks(text, new Map())).toBe(text);
});

test('link.ts: a bot link of either form is written, another text is refused, --renumber rewrites the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uat-link-'));
  for (const d of ['lib', 'schemas', 'scripts']) cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  mkdirSync(join(dir, 'x'));
  copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, 'targets.toml'), base);
  const json = (name: string, v: unknown) => (writeFileSync(join(dir, 'x', name), JSON.stringify(v)), join(dir, 'x', name));
  const link = (...args: string[]) => execFileSync(join(dir, 'node_modules', '.bin', 'tsx'), ['scripts/triage/link.ts', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  link(json('links.json', [{ id: TEST_ID, issue: 'jamesc/beamtalk#5' }, { id: TEST_ID, issue: 'BT-99902' }]));
  const linked = linksOf(readFileSync(join(dir, 'targets.toml'), 'utf8'));
  expect(linked).toEqual(expect.arrayContaining(['jamesc/beamtalk#5', 'BT-99902']));
  expect(() => link(json('bad.json', [{ id: TEST_ID, issue: 'mallory/x#5' }]))).toThrow();
  link('--renumber', json('numbers.json', { 'BT-99902': 'jamesc/beamtalk#6' }));
  expect(linksOf(readFileSync(join(dir, 'targets.toml'), 'utf8'))).toEqual(linked.map((x) => (x === 'BT-99902' ? 'jamesc/beamtalk#6' : x)));
});
