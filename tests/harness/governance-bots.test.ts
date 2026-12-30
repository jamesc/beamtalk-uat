// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5715: bot PRs validated by code, the linked-issue check, and the hardened workflows.
// The bot cases replay today's legitimate flows on the real targets.toml with the bots' own
// code (lib/triage.ts linkIssues, lib/graduation.ts applyGraduations), so a rule that would
// refuse a real triage or graduation PR fails here.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkPr, report, type PrCheck } from '../../scripts/governance/diff.ts';
import { collectNightlies, NIGHTLIES_WANTED, type RunRow } from '../../scripts/governance/nightlies.ts';
import { latestNightlyFrom, linkedIssueProblems, nightlyOutcomes, nightlyTargets, type LinkedIssue, type Nightly, type NightlyRow } from '../../scripts/governance/linked-issues.ts';
import type { GateResult } from '../../lib/gate-result.ts';
import { BOT_BRANCHES, botKind } from '../../scripts/governance/targets-diff.ts';
import { applyGraduations, applySecurityGraduations } from '../../lib/graduation.ts';
import { parseTargets, statusOn, type TestEntry } from '../../lib/targets.ts';
import { linkIssues } from '../../lib/triage.ts';
import { asIncubating } from './incubating.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const ON_DISK = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
// No test of the real file has a [[test.exclude]] now (the last ones were for Windows, BT-7532), so one gets one here.
const FILE = withExclude(ON_DISK);

/**
 * Three tests of the real file: one with no links, one already linked, one with a [[test.exclude]];
 * and a security ID. The bot may have graduated any of them, so REAL, the base of every PR below,
 * is the real file with these four `incubating`.
 */
function withExclude(text: string): string {
  const t = parseTargets(text).test.filter((x) => x.status !== 'advisory' && !x.blocking_set && x.targets.includes('macos-x86_64')).at(-1)!;
  const at = text.indexOf(`id = ${JSON.stringify(t.id)}`);
  const next = text.indexOf('\n\n', at);
  return `${text.slice(0, next)}\n\n[[test.exclude]]\ntarget = "macos-x86_64"\nreason = "for this test"${text.slice(next)}`;
}
const file = parseTargets(FILE);
const graduating = file.test.filter((t) => t.status !== 'advisory' && !t.blocking_set);
const picked = [graduating.find((t) => t.issues.length === 0)!, graduating.find((t) => t.issues.length > 0)!, graduating.find((t) => t.exclude.length > 0)!].map((t) => t.id);
const secId = file.security.test[0]!.id;
const REAL = asIncubating(FILE, ...picked, secId);
const real = parseTargets(REAL);
const [unlinked, linked, excluded] = picked.map((id) => real.test.find((t) => t.id === id)!) as [TestEntry, TestEntry, TestEntry];

type Files = Record<string, string>;

function pr(base: Files, head: Files, headRef: string): PrCheck {
  const dir = mkdtempSync(join(tmpdir(), 'govbot-'));
  try {
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8' }).trim();
    const put = (files: Files) => {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), text);
      }
    };
    git('init', '-q', '-b', 'main');
    put(base);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    put(head);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'head');
    return checkPr(dir, baseSha, git('rev-parse', 'HEAD'), headRef);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the bot branches are the ones graduate.yml and triage.yml push', () => {
  expect(BOT_BRANCHES).toEqual({ 'bot/graduation': 'graduation', 'bot/triage-links': 'triage-links' });
  expect(readFileSync(join(ROOT, '.github', 'workflows', 'graduate.yml'), 'utf8')).toContain('branch=bot/graduation');
  expect(readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8')).toContain('branch=bot/triage-links');
  expect(botKind('bt-5715')).toBeUndefined();
  expect(botKind('toString')).toBeUndefined();
});

test("today's triage link PR (linkIssues on the real targets.toml, as #80 and #81 did) passes", () => {
  expect(unlinked && linked && excluded).toBeTruthy();
  const head = linkIssues(REAL, [
    { id: unlinked.id, issue: 'BT-99001' },
    { id: linked.id, issue: 'BT-99002' },
    { id: excluded.id, issue: 'BT-99003' },
  ]);
  const r = pr({ 'targets.toml': REAL }, { 'targets.toml': head }, 'bot/triage-links');
  expect(r.violations).toEqual([]);
  expect(r.bot).toEqual({ kind: 'triage-links', problems: [] });
});

test("today's graduation PR (applyGraduations on the real targets.toml, one target and every target; a security ID) passes", () => {
  const one = applyGraduations(REAL, [{ id: unlinked.id, target: unlinked.targets[0]! }]);
  const all = applyGraduations(REAL, linked.targets.map((target) => ({ id: linked.id, target })));
  const head = applySecurityGraduations(applyGraduations(one, linked.targets.map((target) => ({ id: linked.id, target }))), [secId]);
  for (const h of [one, all, head]) {
    const r = pr({ 'targets.toml': REAL }, { 'targets.toml': h }, 'bot/graduation');
    expect(r.violations).toEqual([]);
    expect(r.bot).toEqual({ kind: 'graduation', problems: [] });
  }
  // ...and the graduated test really is blocking where it graduated.
  expect(statusOn(parseTargets(one).test.find((t) => t.id === unlinked.id)!, unlinked.targets[0]!)).toBe('blocking');
});

test('a graduation PR that lowers a status, adds a link, adds an exclusion or touches another file fails, whatever the approval', () => {
  const grad = applyGraduations(REAL, [{ id: unlinked.id, target: unlinked.targets[0]! }]);
  const blocking = real.test.find((t) => t.status === 'blocking')!;
  const lowered = grad.replace(`id = ${JSON.stringify(blocking.id)}\nstatus = "blocking"`, `id = ${JSON.stringify(blocking.id)}\nstatus = "incubating"`);
  expect(lowered).not.toBe(grad);
  const r1 = pr({ 'targets.toml': REAL }, { 'targets.toml': lowered }, 'bot/graduation');
  expect(r1.bot?.problems.join('\n')).toMatch(/targets-lowered-status/);
  expect(r1.violations.map((v) => v.rule)).toContain('targets-lowered-status');
  expect(pr({ 'targets.toml': REAL }, { 'targets.toml': linkIssues(grad, [{ id: unlinked.id, issue: 'BT-99009' }]) }, 'bot/graduation').bot?.problems.join('\n')).toMatch(/may only raise statuses \(this is link\)/);
  expect(pr({ 'targets.toml': REAL, 'README.md': 'x\n' }, { 'targets.toml': grad, 'README.md': 'y\n' }, 'bot/graduation').bot?.problems).toEqual(['README.md: a graduation PR may change targets.toml only']);
  // A PR on the bot branch that changes nothing in targets.toml is not a graduation either.
  expect(pr({ 'targets.toml': REAL, 'README.md': 'x\n' }, { 'README.md': 'y\n' }, 'bot/graduation').bot?.problems).toContain('a graduation PR with no raise in targets.toml');
});

test('a triage link PR that removes a link, raises or lowers a status, or adds a test fails', () => {
  const r1 = pr({ 'targets.toml': REAL }, { 'targets.toml': REAL.replace(`issues = ["${linked.issues[0]}"`, `issues = ["BT-99010"`) }, 'bot/triage-links');
  expect(r1.bot?.problems.join('\n')).toMatch(/issue links removed/);
  const raised = applyGraduations(REAL, [{ id: unlinked.id, target: unlinked.targets[0]! }]);
  expect(pr({ 'targets.toml': REAL }, { 'targets.toml': raised }, 'bot/triage-links').bot?.problems.join('\n')).toMatch(/may only add issue links \(this is raise\)/);
  const added = REAL + '\n[[test]]\nid = "cli/zz.test.ts::zz"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n';
  expect(pr({ 'targets.toml': REAL }, { 'targets.toml': added }, 'bot/triage-links').bot?.problems.join('\n')).toMatch(/entry added/);
  const blocking = real.test.find((t) => t.status === 'blocking')!;
  const lowered = linkIssues(REAL, [{ id: unlinked.id, issue: 'BT-99011' }]).replace(`id = ${JSON.stringify(blocking.id)}\nstatus = "blocking"`, `id = ${JSON.stringify(blocking.id)}\nstatus = "incubating"`);
  expect(pr({ 'targets.toml': REAL }, { 'targets.toml': lowered }, 'bot/triage-links').bot?.problems.join('\n')).toMatch(/targets-lowered-status/);
});

test('an ordinary branch is not held to a bot rule; the report says when a bot PR is refused', () => {
  const r = pr({ 'targets.toml': REAL }, { 'targets.toml': linkIssues(REAL, [{ id: unlinked.id, issue: 'BT-99012' }]) }, 'jamesc000/bt-1-something');
  expect(r).toEqual({ violations: [] });
  const text = report([], 'jamesc', false, { kind: 'graduation', problems: ['README.md: a graduation PR may change targets.toml only'] });
  expect(text).toMatch(/not one/);
  expect(text).toMatch(/Owner approval does not waive this/);
});

// ── Linked issues of incubating tests ──────────────────────────────────────

const T = `[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["release"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["release"]
[[test]]
id = "cli/a.test.ts::a"
status = "incubating"
targets = ["linux-x86_64"]
otp = ["min"]
issues = ["BT-1", "BT-2"]
[[test]]
id = "cli/b.test.ts::b"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
issues = ["BT-3"]
[[security.test]]
id = "SEC-L01"
category = "leakage"
status = "incubating"
issues = ["BT-4"]
`;

function lookup(states: Record<string, LinkedIssue | null>) {
  const asked: string[] = [];
  const f = async (id: string) => {
    asked.push(id);
    return id in states ? states[id]! : null;
  };
  return { f, asked };
}

/** The latest nightly, with cli/a.test.ts::a green, red or not run in it. */
const nightlyWith = (o?: 'green' | 'red'): Nightly => ({ runId: 7, outcomes: new Map(o ? [['cli/a.test.ts::a', new Map([['linux-x86_64', o]])]] : []) });
const GREEN = nightlyWith('green');

test('linked issues: an open link holds; a missing one is a problem; blocking tests are not checked', async () => {
  const t = parseTargets(T);
  const open = { stateType: 'started' };
  const done = { stateType: 'completed', stateName: 'Done' };
  let l = lookup({ 'BT-1': done, 'BT-2': open, 'BT-4': open });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual([]);
  expect(l.asked).not.toContain('BT-3'); // blocking: its links are history, not a hold
  // An open link holds a red test: its Done link stays as history (BT-5599), and is not judged.
  expect(await linkedIssueProblems(t, l.f, nightlyWith('red'))).toEqual([]);
  expect(await linkedIssueProblems(t, l.f, { error: 'x' })).toEqual([]);
  l = lookup({ 'BT-1': open, 'BT-4': open });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual(['cli/a.test.ts::a: linked issue BT-2 does not exist']);
});

// BT-5736, owner decision 2026-12-02 ("Accept 1"). Each case below fails on the BT-5715 rule.
const DONE = { stateType: 'completed', stateName: 'Done' };

test('linked issues (BT-5736 rule 1): a Done link holds when the test was green on every leg of the latest nightly', async () => {
  const t = parseTargets(T);
  const l = lookup({ 'BT-1': DONE, 'BT-2': DONE, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual([]);
});

test('linked issues (BT-5736 rule 2): a Done link fails when the test was red in the latest nightly', async () => {
  const t = parseTargets(T);
  const l = lookup({ 'BT-1': DONE, 'BT-2': DONE, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, nightlyWith('red'))).toEqual([
    'cli/a.test.ts::a: linked issue BT-1, BT-2 is Done, but the test was red in the latest nightly (run 7, on linux-x86_64); link the open Bug that keeps it red',
  ]);
});

test('linked issues (BT-5736 rule 2): a Done link fails when the test did not run in the latest nightly', async () => {
  const t = parseTargets(T);
  const l = lookup({ 'BT-1': DONE, 'BT-2': DONE, 'BT-4': DONE });
  const p = await linkedIssueProblems(t, l.f, nightlyWith());
  expect(p).toEqual([
    'cli/a.test.ts::a: linked issue BT-1, BT-2 is Done, and the test did not run in the latest nightly (run 7), so it cannot be shown green; link the open Bug that keeps it out, or graduate it',
    // A security test never appears in a gate result: a Done link on one never holds.
    expect.stringMatching(/^SEC-L01: linked issue BT-4 is Done, and the test did not run in the latest nightly/),
  ]);
});

// Green is per target: a pass on a blocking target says nothing about the target the Done link is about.
const T2 = `[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["release"]
[targets.windows-x86_64]
runner = "windows-2022"
required = ["release"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["nightly", "release"]
[[leg]]
target = "windows-x86_64"
otp = "max"
channels = ["nightly", "release"]
[[test]]
id = "cli/w.test.ts::w"
status = "blocking"
status_by_target = { windows-x86_64 = "incubating" }
targets = ["linux-x86_64", "windows-x86_64"]
otp = ["min", "max"]
issues = ["BT-1"]
`;

test('linked issues (BT-5736 rule 1): green must cover every target the test is incubating on; a red on any target fails', async () => {
  const t = parseTargets(T2);
  const l = lookup({ 'BT-1': DONE });
  const at = (m: Record<string, 'green' | 'red'>): Nightly => ({ runId: 7, outcomes: new Map([['cli/w.test.ts::w', new Map(Object.entries(m))]]) });
  expect(await linkedIssueProblems(t, l.f, at({ 'linux-x86_64': 'green', 'windows-x86_64': 'green' }))).toEqual([]);
  // The windows leg reported nothing (an infra crash): linux's pass does not make the Done link hold.
  expect(await linkedIssueProblems(t, l.f, at({ 'linux-x86_64': 'green' }))).toEqual([
    'cli/w.test.ts::w: linked issue BT-1 is Done, and the test did not run in the latest nightly (run 7) on windows-x86_64, where it is incubating, so it cannot be shown green; link the open Bug that keeps it out, or graduate it',
  ]);
  // Red on any leg fails, even on a target where it is blocking (the owner's "red on any leg").
  expect(await linkedIssueProblems(t, l.f, at({ 'linux-x86_64': 'red', 'windows-x86_64': 'green' }))).toEqual([expect.stringContaining('was red in the latest nightly (run 7, on linux-x86_64)')]);
});

test('linked issues: a Done link is judged only on the targets a nightly runs the test on', async () => {
  // J9's macOS and Windows legs are weekly: a nightly runs J9 on linux only.
  const j9 = real.test.find((t) => t.id === 'journeys/j9-canaries.test.ts::J9 canaries › latest tag › consumer: build and test')!;
  expect(nightlyTargets(real, j9)).toEqual(['linux-x86_64']);
  // Windows runs only for a release: green on linux is enough, and a missing windows result is not a miss.
  const t = parseTargets(T2.replace('otp = "max"\nchannels = ["nightly", "release"]', 'otp = "max"\nchannels = ["release"]'));
  expect(nightlyTargets(t, t.test[0]!)).toEqual(['linux-x86_64']);
  const at = (m: Record<string, 'green' | 'red'>): Nightly => ({ runId: 7, outcomes: new Map([['cli/w.test.ts::w', new Map(Object.entries(m))]]) });
  expect(await linkedIssueProblems(t, lookup({ 'BT-1': DONE }).f, at({ 'linux-x86_64': 'green' }))).toEqual([]);
});

test('linked issues (BT-5736 rule 3): a Duplicate link always fails, naming the original, even when the original is open', async () => {
  const t = parseTargets(T);
  const dup = (of: string) => ({ stateType: 'duplicate', stateName: 'Duplicate', duplicateOf: of });
  let l = lookup({ 'BT-1': dup('BT-9'), 'BT-9': { stateType: 'unstarted' }, 'BT-2': { stateType: 'started' }, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual([
    'cli/a.test.ts::a: linked issue BT-1 is a Duplicate of BT-9 (unstarted); link the original, or the open Bug that keeps the test red, instead',
  ]);
  // A chain is followed to its end: the original is the last issue, here Done.
  l = lookup({ 'BT-1': dup('BT-8'), 'BT-8': dup('BT-9'), 'BT-9': DONE, 'BT-2': { stateType: 'started' }, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual([expect.stringContaining('linked issue BT-1 is a Duplicate of BT-9 (Done)')]);
});

test('linked issues (BT-5736 rule 3): a Canceled link always fails, even beside an open link', async () => {
  const t = parseTargets(T);
  const l = lookup({ 'BT-1': { stateType: 'canceled', stateName: 'Canceled' }, 'BT-2': { stateType: 'started' }, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, GREEN)).toEqual([
    'cli/a.test.ts::a: linked issue BT-1 is Canceled; link the open Bug that keeps the test red instead',
  ]);
});

test('linked issues (BT-5736 rule 4): when the latest nightly cannot be read, a Done link fails closed and says why', async () => {
  const t = parseTargets(T);
  const l = lookup({ 'BT-1': DONE, 'BT-2': DONE, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f, { error: 'no completed nightly Gate run' })).toEqual([
    'cli/a.test.ts::a: linked issue BT-1, BT-2 is Done, and the latest nightly could not be read (no completed nightly Gate run), so the test cannot be shown green; failing closed',
  ]);
});

const leg = (results: GateResult['results']): GateResult => ({
  target: 'linux-x86_64', otp: 'min', verdict: 'pass', blocking_failures: [], incubating_failures: [], advisory_failures: [],
  unlisted: [], blocking_not_run: [], errors: [], global_timeout: false, not_started: [], results,
});

test('linked issues: per target, a test is red if it failed on any leg there, green if it passed on every leg it ran there, absent if it never ran', () => {
  const win = (r: GateResult['results']): GateResult => ({ ...leg(r), target: 'windows-x86_64', otp: 'max' });
  const o = nightlyOutcomes([leg({ a: 'passed', b: 'failed', c: 'skipped', d: 'passed' }), { ...leg({ a: 'failed', b: 'passed', d: 'skipped' }), otp: 'max' }, win({ a: 'passed', d: 'skipped' })]);
  const plain = Object.fromEntries([...o].map(([id, m]) => [id, Object.fromEntries(m)]));
  expect(plain).toEqual({ a: { 'linux-x86_64': 'red', 'windows-x86_64': 'green' }, b: { 'linux-x86_64': 'red' }, d: { 'linux-x86_64': 'green' } });
});

test('linked issues: the latest completed nightly is read; anything unreadable fails closed', () => {
  const row = (databaseId: number, conclusion: string): NightlyRow => ({ databaseId, conclusion, attempt: 1 });
  const ok = [leg({ 'cli/a.test.ts::a': 'passed' })];
  // The newest night with results is read; an older one is not.
  let n = latestNightlyFrom(() => [row(3, 'failure'), row(2, 'success')], (r) => (r.databaseId === 3 ? ok : []));
  expect(n).toEqual({ runId: 3, outcomes: new Map([['cli/a.test.ts::a', new Map([['linux-x86_64', 'green']])]]) });
  // A `success` with no artifacts is a skipped night (graduation's rule): the one before is read.
  n = latestNightlyFrom(() => [row(3, 'success'), row(2, 'success')], (r) => (r.databaseId === 3 ? undefined : ok));
  expect(n).toEqual({ runId: 2, outcomes: new Map([['cli/a.test.ts::a', new Map([['linux-x86_64', 'green']])]]) });
  // A failed night with no result is not skipped: the check cannot see the latest results.
  expect(latestNightlyFrom(() => [row(3, 'failure'), row(2, 'success')], (r) => (r.databaseId === 3 ? undefined : ok))).toEqual({ error: 'nightly run 3 has no readable gate result' });
  // Every file failed the schema.
  expect(latestNightlyFrom(() => [row(3, 'success')], () => [])).toEqual({ error: 'nightly run 3 has no readable gate result' });
  // A fetch that fails (auth, network) never falls back to an older night.
  const boom = () => {
    throw new Error('HTTP 403\nmore');
  };
  expect(latestNightlyFrom(() => [row(3, 'success'), row(2, 'success')], (r) => (r.databaseId === 3 ? boom() : ok))).toEqual({ error: 'reading nightly run 3 failed: HTTP 403' });
  expect(latestNightlyFrom(boom, () => ok)).toEqual({ error: 'listing the nightly Gate runs failed: HTTP 403' });
  expect(latestNightlyFrom(() => [], () => ok)).toEqual({ error: 'no completed nightly Gate run' });
  expect(latestNightlyFrom(() => [1, 2, 3, 4, 5, 6].map((i) => row(i, 'success')), () => undefined)).toEqual({ error: 'none of the last 5 completed nightlies has a gate result' });
});

test('linked-issues.yml runs on main and on a schedule only, with LINEAR_API_KEY, never for a PR or a fork', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'linked-issues.yml'), 'utf8');
  const on = yml.slice(yml.indexOf('\non:\n'), yml.indexOf('\nconcurrency:'));
  expect(on).not.toMatch(/pull_request|workflow_run|issue_comment/);
  expect(yml).toMatch(/push:\n\s+branches: \[main\]/);
  expect(yml).toMatch(/schedule:/);
  expect(yml).toContain("if: github.ref == 'refs/heads/main'");
  expect(yml).toContain('LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}');
  expect(yml).toContain('scripts/governance/check-linked-issues.ts');
  expect(yml).toMatch(/^permissions:\n\s+contents: read\n/m);
  // BT-5736: it reads the latest nightly's gate results with its own token, and nothing more.
  // BT-5650: and their provenance records (the `Gate result` job's annotation), nothing more.
  expect(yml).toMatch(/^permissions:\n\s+contents: read\n\s+actions: read\n\s+# BT-5650: .*\n\s+checks: read\n\n/m);
  expect(yml).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
});

test('nightlies.ts reads the gate results as graduation does: trusted names, regular files, Zod-checked', () => {
  const g = readFileSync(join(ROOT, 'scripts', 'governance', 'nightlies.ts'), 'utf8');
  expect(g).toContain('if (!art.isDirectory() || !isGraduationArtifact(art.name, row.attempt)) continue;');
  expect(g).toContain('display_title');
  expect(g).toContain("r.event === 'repository_dispatch'");
  expect(g).toContain('const res = parseGateResultFile(readFileSync(f, ');
  expect(g).not.toMatch(/as GateResult\)/);
  expect(g).toContain('else if (e.isFile()) yield p;');
});

test('blocking-set.test.ts stays hermetic: no network, no Linear', () => {
  const src = readFileSync(join(ROOT, 'tests', 'harness', 'blocking-set.test.ts'), 'utf8');
  expect(src).not.toMatch(/fetch\(|LINEAR|linear|https?:\/\//);
});

test('CODEOWNERS owns the paths the tripwire now watches', () => {
  const patterns = readFileSync(join(ROOT, 'CODEOWNERS'), 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim().split(/\s+/)[0])
    .filter(Boolean);
  for (const p of ['/package.json', '/package-lock.json', '/fixtures/**', '/scripts/governance/**']) expect(patterns, p).toContain(p);
});

test('README "Governance" says what is enforced and what is advisory', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const gov = readme.slice(readme.indexOf('## Governance'), readme.indexOf('\n## ', readme.indexOf('## Governance') + 5));
  expect(gov).toContain('**Enforced**');
  expect(gov).toContain('**Advisory**');
  for (const s of ['test.fail', 'test.describe.fail', 'expect.soft', 'bot/graduation', 'bot/triage-links', 'linked-issues.yml', 'package*.json', 'fixtures/**']) expect(gov, s).toContain(s);
});

test('BT-6280: nightlies are found past the edge traffic, however many edge runs sit between them', () => {
  // Newest first: 40 edge runs per day between nightlies (~20 min cadence is 72/day; 40 is conservative),
  // 20 nights back. The old helper read the newest 200 rows, so it saw 5 nightlies at most.
  const rows: RunRow[] = [];
  let id = 1000;
  for (let day = 0; day < 20; day++) {
    for (let i = 0; i < 40; i++) rows.push({ databaseId: id--, displayTitle: `Gate · edge ${day}.${i}`, conclusion: 'success', event: 'repository_dispatch', attempt: 1 });
    rows.push({ databaseId: 5000 - day, displayTitle: `Gate · nightly 0.9.${day}`, conclusion: 'success', event: 'repository_dispatch', attempt: 1 });
    // Not nightlies: a manual run, a cancelled one, and a security-results run.
    rows.push({ databaseId: 9000 - day, displayTitle: `Gate · nightly manual ${day}`, conclusion: 'success', event: 'workflow_dispatch', attempt: 1 });
    rows.push({ databaseId: 8000 - day, displayTitle: `Gate · nightly 0.9.${day}`, conclusion: 'cancelled', event: 'repository_dispatch', attempt: 1 });
    rows.push({ databaseId: 7000 - day, displayTitle: 'Gate · security results', conclusion: 'success', event: 'repository_dispatch', attempt: 1 });
  }
  const perPage = 100;
  const pages: number[] = [];
  const found = collectNightlies((n) => (pages.push(n), rows.slice((n - 1) * perPage, n * perPage)), NIGHTLIES_WANTED, perPage);
  expect(found.map((r) => r.databaseId)).toEqual(Array.from({ length: NIGHTLIES_WANTED }, (_, d) => 5000 - d));
  expect(NIGHTLIES_WANTED).toBeGreaterThanOrEqual(15);
  // The fixed-window helper this replaced: the newest 200 rows hold only a few nightlies.
  expect(collectNightlies((n) => (n === 1 ? rows.slice(0, 200) : []), NIGHTLIES_WANTED, 200).length).toBeLessThan(10);
  // It stops paging when the runs run out.
  expect(collectNightlies((n) => (n === 1 ? rows.slice(0, 10) : (() => { throw new Error('read past the end'); })()), 99, perPage).length).toBe(0);
});
