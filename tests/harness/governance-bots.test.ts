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
import { linkedIssueProblems, type LinkedIssue } from '../../scripts/governance/linked-issues.ts';
import { BOT_BRANCHES, botKind } from '../../scripts/governance/targets-diff.ts';
import { applyGraduations, applySecurityGraduations } from '../../lib/graduation.ts';
import { parseTargets, statusOn } from '../../lib/targets.ts';
import { linkIssues } from '../../lib/triage.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const REAL = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
const real = parseTargets(REAL);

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

/** Incubating tests of the real file: one with no links, one already linked, one with a [[test.exclude]]. */
const incubating = real.test.filter((t) => t.status === 'incubating' && Object.keys(t.status_by_target).length === 0 && !t.blocking_set);
const unlinked = incubating.find((t) => t.issues.length === 0)!;
const linked = incubating.find((t) => t.issues.length > 0)!;
const excluded = real.test.find((t) => t.exclude.length > 0 && t.status === 'incubating')!;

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
  const secId = real.security.test.find((t) => t.status === 'incubating')?.id;
  const head = secId ? applySecurityGraduations(applyGraduations(one, linked.targets.map((target) => ({ id: linked.id, target }))), [secId]) : all;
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

test('linked issues: an open link holds; a missing one, or every link closed, is a problem; blocking tests are not checked', async () => {
  const t = parseTargets(T);
  const open = { stateType: 'started' };
  const done = { stateType: 'completed', stateName: 'Done' };
  let l = lookup({ 'BT-1': done, 'BT-2': open, 'BT-4': open });
  expect(await linkedIssueProblems(t, l.f)).toEqual([]);
  expect(l.asked).not.toContain('BT-3'); // blocking: its links are history, not a hold
  l = lookup({ 'BT-1': done, 'BT-2': { stateType: 'canceled', stateName: 'Canceled' }, 'BT-4': open });
  expect(await linkedIssueProblems(t, l.f)).toEqual([
    'cli/a.test.ts::a: every linked issue is closed (BT-1: Done, BT-2: Canceled); graduate the test or link the open Bug that keeps it red',
  ]);
  l = lookup({ 'BT-1': open, 'BT-4': open });
  expect(await linkedIssueProblems(t, l.f)).toEqual(['cli/a.test.ts::a: linked issue BT-2 does not exist']);
  l = lookup({ 'BT-1': open, 'BT-2': open, 'BT-4': done });
  expect(await linkedIssueProblems(t, l.f)).toEqual([expect.stringMatching(/^SEC-L01: every linked issue is closed/)]);
});

test('linked issues: a Duplicate is followed to its original', async () => {
  const t = parseTargets(T);
  const dup = (of: string) => ({ stateType: 'duplicate', stateName: 'Duplicate', duplicateOf: of });
  let l = lookup({ 'BT-1': dup('BT-9'), 'BT-9': { stateType: 'unstarted' }, 'BT-2': { stateType: 'completed' }, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f)).toEqual([]);
  l = lookup({ 'BT-1': dup('BT-9'), 'BT-9': { stateType: 'completed', stateName: 'Done' }, 'BT-2': { stateType: 'completed', stateName: 'Done' }, 'BT-4': { stateType: 'backlog' } });
  expect(await linkedIssueProblems(t, l.f)).toEqual([expect.stringContaining('BT-1: duplicate of BT-9 (Done)')]);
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
});

test('blocking-set.test.ts stays hermetic: no network, no Linear', () => {
  const src = readFileSync(join(ROOT, 'tests', 'harness', 'blocking-set.test.ts'), 'utf8');
  expect(src).not.toMatch(/fetch\(|LINEAR|linear|https?:\/\//);
});

// ── The Claude review cannot be skipped into a pass; status files get the full model ──

const REVIEW = readFileSync(join(ROOT, '.github', 'workflows', 'claude-review.yml'), 'utf8');

test('claude-review.yml: the job has no `if:`, so it is never skipped; drafts and forks fail it', () => {
  const job = REVIEW.slice(REVIEW.indexOf('  review:'), REVIEW.indexOf('    steps:'));
  expect(job).not.toMatch(/^\s+if:/m);
  expect(REVIEW).not.toMatch(/user\.login\s*==/);
  const first = REVIEW.slice(REVIEW.indexOf('    steps:'), REVIEW.indexOf('actions/checkout'));
  expect(first).toContain('Refuse a PR the review cannot run for');
  expect(first).toMatch(/DRAFT" = "true" \]; then[\s\S]*?exit 1/);
  expect(first).toMatch(/HEAD_REPO" != "\$GITHUB_REPOSITORY" \]; then[\s\S]*?exit 1/);
});

test('claude-review.yml: a PR touching a status, threshold or other owner-gated file never gets the smaller model', () => {
  const ere = (name: string) => new RegExp(/(?:^|\n)\s*NAME='([^']+)'/.source.replace('NAME', name)).exec(REVIEW)![1]!;
  const config = new RegExp(ere('config_re'));
  const governed = new RegExp(ere('governed_re'));
  const small = (files: string[]) => files.every((f) => config.test(f)) && !files.some((f) => governed.test(f));
  for (const f of ['targets.toml', 'bench/thresholds.toml', 'package.json', 'package-lock.json', '.github/workflows/gate.yml', 'schemas/x.json', 'fixtures/a/beamtalk.toml']) {
    expect(small([f]), f).toBe(false);
    expect(small(['tsconfig.json', f]), f).toBe(false);
  }
  expect(small(['tsconfig.json'])).toBe(true); // an ungoverned config-only PR may still use it
  expect(REVIEW).toContain("governed_re='");
  expect(REVIEW).toMatch(/grep -qE "\$\{governed_re\}"/);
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
  for (const s of ['test.fail', 'test.describe.fail', 'expect.soft', 'bot/graduation', 'bot/triage-links', 'linked-issues.yml', 'package*.json', 'fixtures/**', 'never skipped']) expect(gov, s).toContain(s);
});
