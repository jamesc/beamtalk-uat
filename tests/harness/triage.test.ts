// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Triage (ADR 0154 § 11, BT-5309): failure classes, fingerprints, idempotent Bug
// filing against a FAKE Linear client, dry-run on fixtures, and the workflow's wiring.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CLASS, annotateDownstream, FAILURE_CLASSES, annotateFailureClass, classify, normaliseError } from '../../lib/classify.ts';
import { TARGETS_TOML } from '../../lib/targets.ts';
import { asIncubating } from './incubating.ts';
import {
  bodyFor,
  commentFor,
  pendingCommentFor,
  dropCuredLegReds,
  legProblemReds,
  missingLegReds,
  titleFor,
  executeTriage,
  extractReds,
  linkIssues,
  markFlaky,
  planTriage,
  postAnalyses,
  runFailureRed,
  type DetailedReport,
  type LinearClient,
  type LinearIssue,
  type NewIssue,
  type Red,
  type RunContext,
} from '../../lib/triage.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const FIX = join(import.meta.dirname, 'fixtures', 'triage');
const TEST_ID = 'smoke/plumbing.test.ts::beamtalk new scaffolds a project that builds';
const targets = parseTargets(asIncubating(readFileSync(TARGETS_TOML, 'utf8'), TEST_ID));
const fixture = (dir: string, leg: string): DetailedReport => JSON.parse(readFileSync(join(FIX, dir, leg, 'test-results', 'report.json'), 'utf8'));
const LEG = { target: 'linux-x86_64', otp: 'min' } as const;

/** In-memory Linear: issues keyed by id, with open/closed state and comments. */
class FakeLinear implements LinearClient {
  issues: Array<LinearIssue & { title: string; description: string; labels: string[]; open: boolean; comments: string[] }> = [];
  calls = { create: 0, comment: 0 };
  async findOpenByToken(token: string) {
    return this.issues.find((i) => i.open && i.description.includes(token)) ?? null;
  }
  async createIssue(n: NewIssue) {
    this.calls.create++;
    const issue = { title: n.title, id: `id-${this.issues.length + 1}`, identifier: `BT-${9000 + this.issues.length}`, description: n.description, labels: n.labels, open: true, comments: [] as string[] };
    this.issues.push(issue);
    return issue;
  }
  async hasComment(id: string, token: string) {
    return this.issues.find((i) => i.id === id)!.comments.some((c) => c.includes(token));
  }
  async addComment(id: string, body: string) {
    this.calls.comment++;
    this.issues.find((i) => i.id === id)!.comments.push(body);
  }
}

const facts = { channel: 'edge', version: '0.9.1-edge.7', tag: 'edge', asset: 'beamtalk-linux-x86_64.tar.gz', sha256: 'a'.repeat(64) };
const ctx = (over: Partial<RunContext> = {}): RunContext => ({
  repo: 'jamesc/beamtalk-uat',
  runId: 100,
  attempt: 1,
  runUrl: 'https://github.com/jamesc/beamtalk-uat/actions/runs/100',
  releaseRepo: 'jamesc/beamtalk',
  toolchain: () => facts,
  ...over,
});
const redsOf = (dir: string, leg: string, attempt: number) => extractReds(fixture(dir, leg), targets, LEG, attempt);
const flagged = (reds: Red[]) => markFlaky(reds, () => false);
const attemptOne = () => redsOf('in', 'report-linux-x86_64-otp28-1-1', 1);

test('every red has one class: toolchain by default, a step can set it', () => {
  expect(DEFAULT_CLASS).toBe('toolchain');
  expect(FAILURE_CLASSES).toEqual(['toolchain', 'performance', 'security', 'downstream', 'docs', 'infra', 'superseded', 'harness']);
  expect(classify(undefined)).toBe('toolchain');
  expect(classify([{ type: 'issue', description: 'x' }])).toBe('toolchain');
  const info = { annotations: [] as Array<{ type: string; description?: string }> };
  annotateFailureClass(info, 'performance');
  expect(classify(info.annotations)).toBe('performance');
  annotateFailureClass(info, 'docs'); // the last mark wins
  expect(classify(info.annotations)).toBe('docs');
  // a typo is a harness bug, never silently `toolchain`
  expect(classify([{ type: 'failure-class', description: 'toolchian' }])).toBe('harness');
});

test('the first error line is normalised so one defect keeps one fingerprint', () => {
  const a = normaliseError('\u001b[31mError: build exited 101 after 4213ms in /tmp/uat-ab12cd34/proj\u001b[39m\nmore');
  const b = normaliseError('Error: build exited 7 after 9ms in /tmp/uat-ffee0011/other');
  expect(a).toBe(b);
  expect(a).toBe('Error: build exited N after Nms in <path>');
  expect(normaliseError('\n\n  first  \nsecond')).toBe('first');
  expect(normaliseError(undefined)).toBe('');
});

test('a red is extracted with its step, class, status and a stable fingerprint', () => {
  const [red, ...rest] = attemptOne();
  expect(rest).toEqual([]);
  expect(red).toMatchObject({ layer: 'smoke', test: TEST_ID, step: 'run build', cls: 'toolchain', status: 'incubating', target: 'linux-x86_64', otp: 'min' });
  expect(red!.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  // same defect, different volatile digits/paths: same fingerprint
  const again = attemptOne()[0]!;
  expect(again.fingerprint).toBe(red!.fingerprint);
  // another target or OTP leg is another fingerprint
  const mac = extractReds(fixture('in', 'report-linux-x86_64-otp28-1-1'), targets, { target: 'macos-arm64', otp: 'min' }, 1)[0]!;
  const max = extractReds(fixture('in', 'report-linux-x86_64-otp28-1-1'), targets, { target: 'linux-x86_64', otp: 'max' }, 1)[0]!;
  expect(new Set([red!.fingerprint, mac.fingerprint, max.fingerprint]).size).toBe(3);
});

// BT-5754: a step's caught error (a perf baseline that failed to set up) stays in the report, but
// the error filed is the one that made the test red.
const CLUSTER = 'bench/perf.test.ts::cluster.send: 1000 sync sends to an actor on another node';
const perfReport = (result: object): DetailedReport => ({
  suites: [{ file: 'bench/perf.test.ts', title: 'bench/perf.test.ts', specs: [{ title: 'cluster.send: 1000 sync sends to an actor on another node', tests: [{ status: 'unexpected', results: [result] }] }] }],
});
const BASELINE_ERR = 'Error: baseline: rpc "Bench nodeName" on B: exit 1\nClass \'Bench\' is not loaded in this workspace';
const CANDIDATE_ERR = 'Error: candidate: rpc "Bench clusterSend" exited 1\nString does not understand \'asSymbol\'';
const MEASURE = 'cluster.send: 2 warmup + 5 measured runs, interleaved';

test('the error filed is the one that failed the test, not an earlier caught step error (BT-5754)', () => {
  const report = perfReport({
    status: 'failed',
    error: { message: CANDIDATE_ERR },
    errors: [{ message: CANDIDATE_ERR }],
    steps: [
      { title: 'cluster.send: set up the candidate (0.6.0)' },
      // caught by runBenchmark: only the baseline is dropped
      { title: 'cluster.send: set up the baseline (beamtalk 0.5.0)', error: { message: BASELINE_ERR } },
      { title: MEASURE, error: { message: CANDIDATE_ERR } },
      { title: 'cluster.send: tear down the candidate' },
    ],
  });
  const [red, ...rest] = extractReds(report, targets, LEG, 1);
  expect(rest).toEqual([]);
  expect(red).toMatchObject({ test: CLUSTER, step: MEASURE, errorRaw: 'Error: candidate: rpc "Bench clusterSend" exited 1', error: normaliseError(CANDIDATE_ERR) });
  // the fingerprint is the candidate step's: the same as a report where the baseline never failed
  const alone = extractReds(perfReport({ status: 'failed', error: { message: CANDIDATE_ERR }, steps: [{ title: MEASURE, error: { message: CANDIDATE_ERR } }] }), targets, LEG, 1)[0]!;
  expect(red!.fingerprint).toBe(alone.fingerprint);
  expect(red!.detail).toContain('asSymbol');
  expect(red!.detail).not.toContain('Bench nodeName');
  // the caught error is context in the Bug body, never the first error line
  expect(red!.caught).toEqual([{ step: 'cluster.send: set up the baseline (beamtalk 0.5.0)', line: 'Error: baseline: rpc "Bench nodeName" on B: exit 1' }]);
  const body = bodyFor({ ...red!, flaky: false }, ctx(), 'file');
  expect(body).toMatch(/First error line:\n\n```\nError: candidate: rpc "Bench clusterSend" exited 1\n```/);
  expect(body).toContain('Other steps that failed in this test (context only: not the failure filed here):\n- step `cluster.send: set up the baseline (beamtalk 0.5.0)`: `Error: baseline: rpc "Bench nodeName" on B: exit 1`');
  expect(titleFor({ ...red!, flaky: false }, 'file')).toContain('Bench clusterSend');
  expect(alone.caught).toBeUndefined();
  expect(bodyFor({ ...alone, flaky: false }, ctx(), 'file')).not.toContain('Other steps that failed');
});

test('the failure is matched through nesting and ANSI; with no matching step it is the test\'s own error (BT-5754)', () => {
  const nested = perfReport({
    status: 'failed',
    error: { message: `\u001b[31m${CANDIDATE_ERR}\u001b[39m` },
    steps: [
      { title: 'setup', error: { message: BASELINE_ERR }, steps: [{ title: 'setup inner', error: { message: BASELINE_ERR } }] },
      { title: 'measure', error: { message: CANDIDATE_ERR }, steps: [{ title: 'measure inner', error: { message: CANDIDATE_ERR } }] },
    ],
  });
  expect(extractReds(nested, targets, LEG, 1)[0]).toMatchObject({ step: 'measure inner', caught: [{ step: 'setup inner' }] });
  // a test timeout (Playwright puts it on the test, not on the running step) after a caught baseline
  const timeout = perfReport({
    status: 'timedOut',
    error: { message: '\u001b[31mTest timeout of 1000ms exceeded.\u001b[39m' },
    errors: [{ message: '\u001b[31mTest timeout of 1000ms exceeded.\u001b[39m' }],
    steps: [{ title: 'cluster.send: set up the baseline (beamtalk 0.5.0)', error: { message: BASELINE_ERR } }, { title: MEASURE }],
  });
  expect(extractReds(timeout, targets, LEG, 1)[0]).toMatchObject({ step: '', errorRaw: 'Test timeout of 1000ms exceeded.', caught: [{ step: 'cluster.send: set up the baseline (beamtalk 0.5.0)' }] });
  // the same first line is not enough: a caught step's generic assertion is not the test's
  const generic = perfReport({
    status: 'failed',
    error: { message: 'Error: expect(received).toBe(expected)\nExpected: 2\nReceived: 1' },
    steps: [{ title: 'caught', error: { message: 'Error: expect(received).toBe(expected)\nExpected: 0\nReceived: 1' } }],
  });
  expect(extractReds(generic, targets, LEG, 1)[0]).toMatchObject({ step: '', caught: [{ step: 'caught' }] });
  // several steps with the test's one error: the last (a caught attempt comes first)
  const retry = perfReport({ status: 'failed', error: { message: 'Error: same' }, errors: [{ message: 'Error: same' }], steps: [{ title: 'attempt 1', error: { message: 'Error: same' } }, { title: 'attempt 2', error: { message: 'Error: same' } }] });
  expect(extractReds(retry, targets, LEG, 1)[0]).toMatchObject({ step: 'attempt 2', caught: [{ step: 'attempt 1' }] });
  // soft assertions (several test errors; the test's error is the first): the first
  const soft = perfReport({ status: 'failed', error: { message: 'Error: same' }, errors: [{ message: 'Error: same' }, { message: 'Error: same' }], steps: [{ title: 'linux', error: { message: 'Error: same' } }, { title: 'mac', error: { message: 'Error: same' } }] });
  expect(extractReds(soft, targets, LEG, 1)[0]).toMatchObject({ step: 'linux', caught: [{ step: 'mac' }] });
  // a step that caught a child's error and then failed itself is the failure; the child is context
  const outer = perfReport({ status: 'failed', error: { message: 'Error: real' }, steps: [{ title: 'build', error: { message: 'Error: real' }, steps: [{ title: 'try fast path', error: { message: 'Error: caught' } }] }] });
  expect(extractReds(outer, targets, LEG, 1)[0]).toMatchObject({ step: 'build', errorRaw: 'Error: real', caught: [{ step: 'try fast path', line: 'Error: caught' }] });
  // a non-Error throw (Playwright records a value, no message) still names its step
  const value = perfReport({ status: 'failed', error: { value: "'boom'" }, errors: [{ message: "'boom'" }], steps: [{ title: 'only', error: { value: "'boom'" } }] });
  const v = extractReds(value, targets, LEG, 1)[0]!;
  expect(v).toMatchObject({ step: 'only', errorRaw: "'boom'" });
  expect(v.caught).toBeUndefined();
  // (that is Playwright's real shape: `error` and the step carry `value`, `errors[]` a message);
  // with no message anywhere, the value is filed, and a caught non-Error keeps its value as context
  const bareValue = perfReport({ status: 'failed', error: { value: "'boom'" }, steps: [{ title: 'caught', error: { value: '{ code: 7 }' } }, { title: 'only', error: { value: "'boom'" } }] });
  expect(extractReds(bareValue, targets, LEG, 1)[0]).toMatchObject({ step: 'only', errorRaw: "'boom'", caught: [{ step: 'caught', line: '{ code: 7 }' }] });
  // the test has no error of its own: the first failing step, as before
  const bare = perfReport({ status: 'failed', steps: [{ title: 'a', error: { message: 'Error: one' } }, { title: 'b', error: { message: 'Error: two' } }] });
  expect(extractReds(bare, targets, LEG, 1)[0]).toMatchObject({ step: 'a', errorRaw: 'Error: one', caught: [{ step: 'b', line: 'Error: two' }] });
  // a caught step's title is one capped line in the body (J9 titles carry registry names)
  const loud = perfReport({ status: 'failed', error: { message: 'Error: x' }, steps: [{ title: `pkg\n# injected ${'y'.repeat(400)}`, error: { message: 'Error: caught' } }] });
  const caught = extractReds(loud, targets, LEG, 1)[0]!.caught![0]!;
  expect(caught.step).not.toContain('\n');
  expect(caught.step.length).toBeLessThanOrEqual(200);
});

test('single-error fingerprints are unchanged by BT-5754 (the same values on the code before it)', () => {
  expect(attemptOne()[0]!).toMatchObject({ step: 'run build', fingerprint: '43ae1e84eb714bdd' });
  expect(attemptOne()[0]!.caught).toBeUndefined();
  // The triage fixture's earlier shape: an inner step's error that its parent step caught (the
  // parent has none), then the test's own assertion failing outside every step. Before BT-5754 it
  // was filed as the caught step; now it is the test's own error, the caught step as context.
  const old = fixture('in', 'report-linux-x86_64-otp28-1-1');
  const result = old.suites![0]!.specs![0]!.tests![0]!.results![0]!;
  result.steps = [{ title: 'beamtalk build', steps: [{ title: 'run build', error: { message: 'Error: beamtalk build exited 101 after 4213ms in /tmp/uat-ab12cd34/proj\nstack...' } }] }];
  expect(extractReds(old, targets, LEG, 1)[0]).toMatchObject({
    step: '',
    errorRaw: 'Error: expect(received).toBe(expected)',
    caught: [{ step: 'run build', line: 'Error: beamtalk build exited 101 after 4213ms in /tmp/uat-ab12cd34/proj' }],
  });
  const mk = (res: object): DetailedReport => ({
    suites: [{ file: 'smoke/plumbing.test.ts', title: 'smoke/plumbing.test.ts', specs: [{ title: 'beamtalk new scaffolds a project that builds', tests: [{ status: 'unexpected', results: [res] }] }] }],
  });
  expect(extractReds(mk({ status: 'failed', error: { message: 'Error: boom 42' } }), targets, LEG, 1)[0]!.fingerprint).toBe('c5a7f91a0fab0311');
  const chain = { status: 'failed', error: { message: 'Error: boom 42' }, steps: [{ title: 'outer', error: { message: 'Error: boom 42' }, steps: [{ title: 'inner', error: { message: 'Error: boom 42' } }] }] };
  expect(extractReds(mk(chain), targets, LEG, 1)[0]).toMatchObject({ step: 'inner', fingerprint: '12fb0fadf6d0878e' });
});

// A test id, a step title and a first error line come from the report (some test ids quote a
// command in backticks; J9 step titles carry registry names; the error line is the toolchain's
// output): none may break the Bug's markdown.
test('a test id, a step title and the first error line cannot break out of the Bug body or comments (BT-5754 follow-up)', () => {
  const base = attemptOne()[0]!;
  const test = 'bench/perf.test.ts::repl.startup: from `beamtalk repl` to the first prompt';
  const step = `pkg \`x\`\n# injected heading\n${'y'.repeat(400)}`;
  const errorRaw = 'Error: see ```js boom``` and ````four```` and `one`';
  const red = { ...base, test, step, errorRaw, flaky: false };
  const issue = { id: 'i', identifier: 'BT-1' };
  const texts = {
    body: bodyFor(red, ctx(), 'file'),
    comment: commentFor(red, ctx(), { kind: 'comment', issue, via: 'test', regressedFrom: [] }),
    pending: pendingCommentFor(red, ctx(), { issue, from: 'BT-1', reason: 'fix commit unknown' }),
  };
  for (const [name, text] of Object.entries(texts)) {
    const lines = text.split('\n');
    // the test id and the step are each one code span on one line; the step is capped
    expect(lines.filter((l) => l.includes('injected')), name).toHaveLength(1);
    const testLine = lines.find((l) => l.startsWith('- Test:'))!;
    expect(testLine, name).toMatch(/^- Test: `bench\/perf\.test\.ts::repl\.startup: from 'beamtalk repl' to the first prompt`, step `pkg 'x' # injected heading y+`/);
    expect(testLine.split('`'), name).toHaveLength(5);
    expect(testLine.length, name).toBeLessThan(400);
  }
  // the first error line cannot end its ``` block early: a 3+ backtick run is shown as quotes
  const lines = texts.body.split('\n');
  const at = lines.indexOf('First error line:');
  expect(lines.slice(at + 2, at + 5)).toEqual(['```', "Error: see '''js boom''' and ''''four'''' and `one`", '```']);
  expect(lines[at + 6]).toBe('Repro:');
  // an empty step title is named, not an empty span
  expect(bodyFor({ ...red, step: ' \n ' }, ctx(), 'file')).toContain(', step `(untitled)`');
  // an ordinary red renders exactly as before
  const plain = bodyFor({ ...base, flaky: false }, ctx(), 'file').split('\n');
  expect(plain.find((l) => l.startsWith('- Test:'))).toBe(`- Test: \`${base.test}\`, step \`run build\``);
  const i = plain.indexOf('First error line:');
  expect(plain.slice(i + 2, i + 5)).toEqual(['```', base.errorRaw, '```']);
});

test('a green leg yields no reds; a report error is infra; an unlisted test is a harness red', () => {
  expect(redsOf('in-flaky', 'report-linux-x86_64-otp28-1-2', 2)).toEqual([]);
  const withError: DetailedReport = { suites: [], errors: [{ message: 'Worker process crashed' }] };
  expect(extractReds(withError, targets, LEG, 1)).toMatchObject([{ cls: 'infra', status: 'leg' }]);
  const unlisted = fixture('in', 'report-linux-x86_64-otp28-1-1');
  unlisted.suites![0]!.specs![0]!.title = 'a brand new test';
  expect(extractReds(unlisted, targets, LEG, 1)).toMatchObject([{ cls: 'harness', status: 'unlisted' }]);
});

test('a global timeout is a harness red (a leg budget), never infra: a re-run would hit the same wall (BT-5424)', () => {
  const timeout: DetailedReport = { suites: [], errors: [{ message: 'Timed out waiting 1500s for the test suite to run' }] };
  const reds = extractReds(timeout, targets, LEG, 1);
  expect(reds).toMatchObject([{ cls: 'harness', status: 'leg' }]);
  expect(planTriage(reds.map((r) => ({ ...r, flaky: false })), { attempt: 1 }).map((x) => x.kind)).toEqual(['file']);
});

test('plan: superseded files nothing; infra re-runs once then notifies; the rest files', () => {
  const base = attemptOne()[0]!;
  const as = (cls: Red['cls'], flaky = false) => ({ ...base, cls, flaky, fingerprint: `${cls}${flaky}`.padEnd(16, '0') });
  const kinds = (reds: ReturnType<typeof as>[], attempt: number) => planTriage(reds, { attempt }).map((a) => a.kind);
  expect(kinds([as('superseded')], 1)).toEqual(['skip']);
  expect(kinds([as('infra')], 1)).toEqual(['rerun']);
  expect(kinds([as('infra')], 2)).toEqual(['notify']);
  expect(kinds([as('infra', true)], 2)).toEqual(['skip']); // it passed on the re-run
  expect(kinds([as('toolchain'), as('performance'), as('downstream'), as('docs'), as('security'), as('harness')], 1)).toEqual(Array(6).fill('file'));
});

test('filing is idempotent by fingerprint: re-running triage creates no second Bug', async () => {
  const linear = new FakeLinear();
  const actions = planTriage(flagged(attemptOne()), ctx());
  const first = await executeTriage(actions, ctx(), linear);
  expect(first.map((o) => o.kind)).toEqual(['created']);
  // the same run again (a re-run of triage.yml)
  const again = await executeTriage(actions, ctx(), linear);
  expect(again.map((o) => o.kind)).toEqual(['noop']);
  // the same defect on the next night: one comment on the same Bug, not a new Bug
  const next = await executeTriage(actions, ctx({ runId: 101 }), linear);
  expect(next.map((o) => o.kind)).toEqual(['commented']);
  expect(await executeTriage(actions, ctx({ runId: 101 }), linear)).toMatchObject([{ kind: 'noop' }]);
  expect(linear.calls).toEqual({ create: 1, comment: 1 });
  expect(linear.issues).toHaveLength(1);
});

test('a closed Bug does not absorb a regression: the fingerprint opens a new one', async () => {
  const linear = new FakeLinear();
  const actions = planTriage(flagged(attemptOne()), ctx());
  await executeTriage(actions, ctx(), linear);
  linear.issues[0]!.open = false;
  expect((await executeTriage(actions, ctx({ runId: 200 }), linear)).map((o) => o.kind)).toEqual(['created']);
  expect(linear.issues).toHaveLength(2);
});

test('the Bug carries labels, version, sha256, repro line and the public artifact link', async () => {
  const linear = new FakeLinear();
  await executeTriage(planTriage(flagged(attemptOne()), ctx()), ctx(), linear);
  const [bug] = linear.issues;
  expect(bug!.labels).toEqual(['Bug', 'cli', 'M', 'agent-ready']);
  for (const want of [
    'Surfaced by beamtalk-uat',
    'uat-fp-' + attemptOne()[0]!.fingerprint,
    '0.9.1-edge.7',
    'a'.repeat(64),
    "BEAMTALK_UAT_VERSION=edge npm run uat -- 'tests/smoke/plumbing.test.ts' -g 'beamtalk new scaffolds a project that builds'",
    'https://github.com/jamesc/beamtalk/releases/download/edge/beamtalk-linux-x86_64.tar.gz',
    'actions/runs/100',
  ]) expect(bug!.description).toContain(want);
});

test('a security red never links the artifact or repeats the log', () => {
  const red = { ...attemptOne()[0]!, cls: 'security' as const, flaky: false };
  const body = bodyFor(red, ctx(), 'file');
  expect(body).not.toContain('releases/download');
  expect(body).not.toContain('First error line');
  expect(body).toContain('Details withheld');
});

test('a security red names neither the test nor the error in its title, and leaves no log for the agent', () => {
  const red = { ...attemptOne()[0]!, cls: 'security' as const, flaky: false };
  expect(titleFor(red, 'file')).toBe('[uat][security] red on linux-x86_64 OTP min');
  expect(titleFor(red, 'file')).not.toContain(red.errorRaw);
  const out = mkdtempSync(join(tmpdir(), 'triage-'));
  const sec = mkdtempSync(join(tmpdir(), 'triage-in-'));
  const leg = join(sec, 'report-linux-x86_64-otp28-1-1', 'test-results');
  mkdirSync(leg, { recursive: true });
  const report = fixture('in', 'report-linux-x86_64-otp28-1-1');
  report.suites![0]!.specs![0]!.tests![0]!.annotations = [{ type: 'failure-class', description: 'security' }];
  writeFileSync(join(leg, 'report.json'), JSON.stringify(report));
  copyFileSync(join(FIX, 'in', 'report-linux-x86_64-otp28-1-1', 'test-results', 'gate-result.json'), join(leg, 'gate-result.json'));
  execFileSync('npx', ['tsx', 'scripts/triage/run.ts', '--dir', sec, '--run-id', '7', '--attempt', '1', '--dry-run', '--out', out], { cwd: ROOT, env: { ...process.env, LINEAR_API_KEY: '' }, encoding: 'utf8', shell: process.platform === 'win32' });
  expect(existsSync(join(out, 'reds', `${red.fingerprint}.md`))).toBe(false);
});

test('a re-run that cured an infra red does not notify the owner; a leg with no report is infra', () => {
  const crashed = runFailureRed(1);
  const again = { ...crashed, attempt: 2 };
  expect(dropCuredLegReds([crashed], () => true)).toEqual([]); // attempt 2 re-ran the leg, green
  expect(dropCuredLegReds([crashed, again], (r) => r.attempt < 2)).toEqual([crashed, again]); // red again
  expect(dropCuredLegReds([crashed], () => false)).toEqual([crashed]); // not re-run
  expect(planTriage(markFlaky([crashed, again], () => false), { attempt: 2 }).map((a) => a.kind)).toEqual(['notify']);
  const jobs = [
    { name: 'Resolve and download once', conclusion: 'success' },
    { name: 'linux-x86_64 · OTP 28', conclusion: 'success' },
    { name: 'macos-arm64 · OTP 28', conclusion: 'timed_out' },
    { name: 'windows-x86_64 · OTP 28', conclusion: 'failure' },
    { name: 'Gate result', conclusion: 'failure' },
  ];
  const missing = missingLegReds(jobs, ['report-windows-x86_64-otp28-1-2'], 2);
  expect(missing).toMatchObject([{ cls: 'infra', status: 'leg', target: 'macos-arm64' }]);
  expect(missing[0]!.error).toContain('timed_out without a report');
});

test('a fast-set leg (a reusable workflow job, `<caller> / <leg>`) that left no report is a red too', () => {
  const jobs = [
    { name: 'fast / Resolve and download once', conclusion: 'success' },
    { name: 'fast / linux-x86_64 · OTP 28 · 1/2', conclusion: 'success' },
    { name: 'fast / linux-x86_64 · OTP 28 · 2/2', conclusion: 'timed_out' },
    { name: 'fast / Fast set result', conclusion: 'failure' },
  ];
  const missing = missingLegReds(jobs, ['report-linux-x86_64-otp28-1-1'], 1);
  expect(missing).toMatchObject([{ cls: 'infra', status: 'leg', target: 'linux-x86_64' }]);
  expect(missing[0]!.error).toContain('timed_out without a report');
  expect(missingLegReds(jobs, ['report-linux-x86_64-otp28-1-1', 'report-linux-x86_64-otp28-2-1'], 1)).toEqual([]);
});

test('a blocking test that did not run is a red, not silence', () => {
  const [r] = legProblemReds({ ...LEG, blocking_not_run: [TEST_ID] }, 1);
  expect(r).toMatchObject({ cls: 'harness', test: TEST_ID, status: 'blocking' });
});

test('one Linear failure does not stop the other reds', async () => {
  const linear = new FakeLinear();
  const real = linear.createIssue.bind(linear);
  let n = 0;
  linear.createIssue = async (i) => {
    if (n++ === 0) throw new Error('label "Infra" does not exist');
    return real(i);
  };
  const [a] = attemptOne();
  const b = { ...a!, fingerprint: 'f'.repeat(16) };
  const out = await executeTriage(planTriage(flagged([a!, b]), ctx()), ctx(), linear);
  expect(out.map((o) => o.kind)).toEqual(['error', 'created']);
});

test('linkIssues tolerates aligned ids and trailing comments, and stays inside its block', () => {
  const text = `[[test]]\nid    = "a/x.test.ts::one" # see BT-1\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n\n# the next block\n[[test]]\nid = "a/x.test.ts::two"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n`;
  const out = linkIssues(text, [{ id: 'a/x.test.ts::one', issue: 'BT-7' }]);
  expect(out).toContain('otp = ["min"]\nissues = ["BT-7"]\n\n# the next block');
});

test('red then green on a rerun of the same run is filed as flaky', async () => {
  const first = redsOf('in-flaky', 'report-linux-x86_64-otp28-1-1', 1);
  const passedLater = (r: Red) => r.attempt < 2 && r.test === TEST_ID; // attempt 2 passed it (see the fixture)
  const reds = markFlaky(first, passedLater);
  expect(reds[0]!.flaky).toBe(true);
  const linear = new FakeLinear();
  await executeTriage(planTriage(reds, ctx({ attempt: 2 })), ctx({ attempt: 2 }), linear);
  expect(linear.issues[0]!.labels).toContain('flaky');
  expect(linear.issues[0]!.title).toContain('[flaky]');
});

test('infra files nothing in BT: one re-run, then one issue in this repo for the owner', async () => {
  const red = { ...runFailureRed(2), flaky: false };
  const linear = new FakeLinear();
  const gh = new FakeLinear();
  const trackers = (repo: string) => (repo === 'jamesc/beamtalk-uat' ? gh : null);
  const go = (attempt: number) => executeTriage(planTriage([red], ctx({ attempt })), ctx({ attempt }), linear, trackers);
  expect((await go(1)).map((o) => o.kind)).toEqual(['rerun']);
  expect(gh.issues).toHaveLength(0);
  await go(2);
  await go(2);
  expect(linear.issues).toHaveLength(0);
  expect(gh.issues).toHaveLength(1);
  expect(gh.issues[0]!.labels).toEqual(['uat-triage', 'infra']);
});

test('a downstream annotation names the package repo; a malformed one is ignored', () => {
  const info = { annotations: [] as Array<{ type: string; description?: string }> };
  annotateDownstream(info, 'acme/pkg');
  const report = fixture('in', 'report-linux-x86_64-otp28-1-1');
  report.suites![0]!.specs![0]!.tests![0]!.annotations = info.annotations;
  expect(extractReds(report, targets, LEG, 1)[0]).toMatchObject({ cls: 'downstream', repo: 'acme/pkg' });
  report.suites![0]!.specs![0]!.tests![0]!.annotations = [{ type: 'failure-class', description: 'downstream' }, { type: 'downstream-repo', description: 'not a repo' }];
  expect(extractReds(report, targets, LEG, 1)[0]!.repo).toBeUndefined();
});

test('ADR § 11 routing: harness -> this repo, downstream -> the package repo + a BT Bug, performance/docs labels', async () => {
  const base = attemptOne()[0]!;
  const mk = (cls: Red['cls'], fp: string, repo?: string) => ({ ...base, cls, repo, fingerprint: fp.padEnd(16, '0'), flaky: false });
  const linear = new FakeLinear();
  const repos = new Map<string, FakeLinear>();
  const trackers = (repo: string) => (repos.get(repo) ?? repos.set(repo, new FakeLinear()).get(repo)!);
  const reds = [mk('harness', 'a'), mk('downstream', 'b', 'acme/pkg'), mk('performance', 'c'), mk('docs', 'd'), mk('security', 'e')];
  await executeTriage(planTriage(reds, ctx()), ctx(), linear, trackers);
  expect(repos.get('jamesc/beamtalk-uat')!.issues).toHaveLength(1); // harness
  expect(repos.get('acme/pkg')!.issues).toHaveLength(1); // downstream
  const bt = linear.issues;
  expect(bt).toHaveLength(4); // downstream's BT Bug + performance + docs + security
  expect(bt.find((i) => i.description.includes('uat-fp-b'))!.description).toContain('Related: package issue');
  expect(bt.find((i) => i.description.includes('uat-fp-c'))!.labels).toContain('performance');
  expect(bt.find((i) => i.description.includes('uat-fp-d'))!.labels).toContain('docs');
  expect(bt.find((i) => i.description.includes('uat-fp-d'))!.labels).not.toContain('cli');
  // the security Bug's title is generic
  expect(bt.find((i) => i.description.includes('uat-fp-e'))!.title).toBe('[uat][security] red on linux-x86_64 OTP min');
  // again: nothing new anywhere
  await executeTriage(planTriage(reds, ctx()), ctx(), linear, trackers);
  expect(bt).toHaveLength(4);
  expect(repos.get('acme/pkg')!.issues).toHaveLength(1);
  // no token for the package repo: the BT Bug says so instead of dropping the red
  const lone = new FakeLinear();
  await executeTriage(planTriage([mk('downstream', 'f', 'acme/pkg')], ctx()), ctx(), lone, () => null);
  expect(lone.issues[0]!.description).toContain('package issue NOT filed in acme/pkg');
});

test('dry-run reads and writes nothing', async () => {
  const outcomes = await executeTriage(planTriage(flagged(attemptOne()), ctx()), ctx(), null);
  expect(outcomes).toMatchObject([{ kind: 'skipped', reason: expect.stringContaining('dry-run') }]);
});

test('the CLI dry-runs the fixtures (and without LINEAR_API_KEY it is a dry run)', () => {
  const out = mkdtempSync(join(tmpdir(), 'triage-'));
  const env = { ...process.env, LINEAR_API_KEY: '' };
  const text = execFileSync('npx', ['tsx', 'scripts/triage/run.ts', '--dir', join(FIX, 'in'), '--run-id', '7', '--attempt', '1', '--out', out], { cwd: ROOT, env, encoding: 'utf8', shell: process.platform === 'win32' });
  expect(text).toContain('LINEAR_API_KEY is not set');
  expect(text).toMatch(/skipped [0-9a-f]{16} \(toolchain\): dry-run: would file a Bug/);
  // the flaky pair: red on attempt 1 and green on attempt 2 is reported as such, still dry
  const flaky = execFileSync('npx', ['tsx', 'scripts/triage/run.ts', '--dir', join(FIX, 'in-flaky'), '--run-id', '7', '--attempt', '2', '--dry-run', '--out', out], { cwd: ROOT, env, encoding: 'utf8', shell: process.platform === 'win32' });
  expect(flaky).toMatch(/dry-run: would file a Bug/);
  // BT-5717: the agent's input is data (one entry per red), not markdown files
  const input = JSON.parse(readFileSync(join(out, 'analysis-input.json'), 'utf8')) as Array<{ fingerprint: string; detail: string }>;
  expect(input.map((r) => r.fingerprint)).toContain(attemptOne()[0]!.fingerprint);
});

test('incubating Bugs are linked from targets.toml, keeping comments, once', () => {
  const text = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
  const linked = linkIssues(text, [{ id: TEST_ID, issue: 'BT-9001' }]);
  expect(loadTargetsText(linked).find((t) => t.id === TEST_ID)!.issues).toEqual(['BT-9001']);
  expect(linked).toContain('# Targets, runners');
  const twice = linkIssues(linked, [{ id: TEST_ID, issue: 'BT-9001' }, { id: TEST_ID, issue: 'BT-9002' }]);
  expect(loadTargetsText(twice).find((t) => t.id === TEST_ID)!.issues).toEqual(['BT-9001', 'BT-9002']);
  expect(linkIssues(twice, [{ id: TEST_ID, issue: 'BT-9001' }])).toBe(twice);
  expect(() => linkIssues(text, [{ id: 'smoke/nope.test.ts::x', issue: 'BT-1' }])).toThrow(/no \[\[test\]\] block/);
});
import { parseTargets } from '../../lib/targets.ts';
const loadTargetsText = (t: string) => parseTargets(t).test;

test('analysis notes reach a GitHub-filed Bug (harness / owner) as well as a Linear one', async () => {
  const linear = new FakeLinear();
  const gh = new FakeLinear();
  const harness = { ...attemptOne()[0]!, cls: 'harness' as const, flaky: false };
  await executeTriage(planTriage([harness], ctx()), ctx(), linear, () => gh);
  expect(linear.issues).toHaveLength(0);
  expect(gh.issues).toHaveLength(1);
  const notes = [{ fingerprint: harness.fingerprint, text: 'looks like a typo in the test' }];
  expect(await postAnalyses([linear, gh], notes, 5)).toEqual([{ fingerprint: harness.fingerprint, posted: true }]);
  expect(gh.issues[0]!.comments).toHaveLength(1);
  expect(await postAnalyses([linear, gh], notes, 5)).toEqual([{ fingerprint: harness.fingerprint, posted: false }]);
});

test('a package issue filed after the BT Bug corrects its stale "NOT filed" note', async () => {
  const red = { ...attemptOne()[0]!, cls: 'downstream' as const, repo: 'acme/pkg', flaky: false };
  const linear = new FakeLinear();
  await executeTriage(planTriage([red], ctx()), ctx(), linear, () => null); // no token yet
  expect(linear.issues[0]!.description).toContain('NOT filed');
  const pkg = new FakeLinear();
  await executeTriage(planTriage([red], ctx({ runId: 101 })), ctx({ runId: 101 }), linear, () => pkg);
  expect(linear.issues).toHaveLength(1);
  expect(linear.issues[0]!.comments.join('\n')).toContain('Related: package issue');
  // once, and never a false "NOT filed" claim on a later run
  await executeTriage(planTriage([red], ctx({ runId: 102 })), ctx({ runId: 102 }), linear, () => pkg);
  await executeTriage(planTriage([red], ctx({ runId: 103 })), ctx({ runId: 103 }), linear, () => null);
  const all = linear.issues[0]!.comments.join('\n');
  expect(all.match(/Related: package issue/g)).toHaveLength(1);
  expect(all).not.toContain('Related: package issue NOT filed');
});

test('the link job pushes with a lease and retries, so concurrent runs lose no links', () => {
  expect(code).toContain('--force-with-lease=');
  expect(code).not.toMatch(/git push --force "/);
  expect(code).toContain('for try in 1 2 3 4 5');
  // every try starts from the base commit, never from a failed try's own commit
  expect(code).toContain('base=$(git rev-parse HEAD)');
  expect(code).toContain('git checkout -q --detach "$base"');
});

test('an outage of one tracker does not cost the other notes', async () => {
  const linear = new FakeLinear();
  const down: LinearClient = {
    findOpenByToken: async () => { throw new Error('HTTP 502'); },
    createIssue: linear.createIssue.bind(linear),
    hasComment: linear.hasComment.bind(linear),
    addComment: linear.addComment.bind(linear),
  };
  const red = { ...attemptOne()[0]!, flaky: false };
  await executeTriage(planTriage([red], ctx()), ctx(), linear);
  const notes = [{ fingerprint: red.fingerprint, text: 'x' }];
  expect(await postAnalyses([down, linear], notes, 9)).toEqual([{ fingerprint: red.fingerprint, posted: true }]);
});

test('GitHub-filed incubating Bugs are not put in links.json', () => {
  expect(readFileSync(join(ROOT, 'scripts', 'triage', 'run.ts'), 'utf8')).toContain('/^BT-\\d+$/.test(o.issue.identifier)');
});

test('analysis notes are posted once per run on the open Bug only', async () => {
  const linear = new FakeLinear();
  await executeTriage(planTriage(flagged(attemptOne()), ctx()), ctx(), linear);
  const fp = attemptOne()[0]!.fingerprint;
  const notes = [{ fingerprint: fp, text: 'x'.repeat(10_000) }, { fingerprint: '0'.repeat(16), text: 'no bug' }];
  expect(await postAnalyses(linear, notes, 100)).toEqual([{ fingerprint: fp, posted: true }, { fingerprint: '0'.repeat(16), posted: false }]);
  expect(await postAnalyses(linear, notes, 100)).toEqual([{ fingerprint: fp, posted: false }, { fingerprint: '0'.repeat(16), posted: false }]);
  expect(linear.issues[0]!.comments[0]!.length).toBeLessThan(6300);
});

// ── the workflow's wiring (the secrets rule is easy to lose in a YAML edit) ──
const yml = readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8');
const code = yml.replace(/^\s*#.*$/gm, '');

test('triage.yml never runs for a PR or a fork, and only on main', () => {
  expect(code).not.toMatch(/^\s*pull_request(_target)?:/m);
  expect(code).toContain("github.event.workflow_run.head_branch == 'main'");
  expect(code).toContain('github.event.workflow_run.head_repository.full_name == github.repository');
  expect(code).toContain("github.event.workflow_run.event != 'pull_request'");
  expect(code).toContain("github.ref == 'refs/heads/main'");
});

test('a dispatch is validated as a main, non-PR run of this repo before any secret is used', () => {
  expect(yml).toContain('Validate the run (dispatch)');
  expect(yml.indexOf('Validate the run (dispatch)')).toBeLessThan(yml.indexOf('secrets.LINEAR_API_KEY'));
  expect(code).toContain('.head_repository.full_name, .head_branch, .event');
  // BT-5717: no job holds an OIDC token any more (the agent passes its job's own, permissionless, token).
  expect(code).not.toContain('id-token: write');
});

test('triage.yml reads the secrets by name, only in step env, and the agent sees no Linear key', () => {
  for (const [secret, uses] of [['LINEAR_API_KEY', 2], ['CLAUDE_CODE_OAUTH_TOKEN', 2], ['DOWNSTREAM_TOKEN', 1]] as const) {
    expect(code.split(`secrets.${secret}`).length - 1, secret).toBe(uses);
  }
  const agent = /- name: Agent[\s\S]*?(?=\n      - name:)/.exec(code)![0];
  expect(agent).not.toContain('LINEAR');
  // BT-5717: the prompt (built by lib/triage-analysis.ts, which labels the logs UNTRUSTED DATA)
  // comes in as data; the agent has no Read, no shell and no network.
  expect(agent).toContain('prompt: ${{ fromJSON(steps.prompt.outputs.prompt) }}');
  expect(agent).toMatch(/--disallowedTools "Bash,[^"]*\bRead\b[^"]*WebFetch,WebSearch/);
  expect(readFileSync(join(ROOT, 'lib', 'triage-analysis.ts'), 'utf8')).toContain('UNTRUSTED DATA');
  // no job-level or workflow-level env carries a secret
  expect(code).not.toMatch(/^env:[\s\S]*?secrets\./m);
  expect(/jobs:[\s\S]*?steps:/.exec(code)![0]).not.toMatch(/\n    env:[^\n]*\n(?:\s+\w+:.*\n)*?\s+\w+: \$\{\{ secrets\.(LINEAR|CLAUDE)/);
});

test('every failure class the issue names is documented in the workflow header', () => {
  for (const c of FAILURE_CLASSES) expect(yml).toContain(c);
});

test('an advisory red (J9 new warning / default branch) is filed, says it never blocks, and is linked like an incubating one', () => {
  const adv = { ...targets, test: targets.test.map((t) => (t.id === TEST_ID ? { ...t, status: 'advisory' as const, advisory: 'ADR 0154 § 10: never blocks' } : t)) };
  const [red] = extractReds(fixture('in', 'report-linux-x86_64-otp28-1-1'), adv, LEG, 1);
  expect(red).toMatchObject({ test: TEST_ID, status: 'advisory' });
  const body = bodyFor({ ...red!, flaky: false }, ctx(), 'file');
  expect(body).toContain('This test is `advisory`');
  expect(body).toContain('never blocks');
  const run = readFileSync(join(ROOT, 'scripts', 'triage', 'run.ts'), 'utf8');
  expect(run).toMatch(/o\.red\.status === 'incubating' \|\| o\.red\.status === 'advisory'/);
});
