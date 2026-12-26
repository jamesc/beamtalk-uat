// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// targets.toml's per-test status (incubating/blocking), the gate result computed from
// it, and graduation (ADR 0154 § 10, BT-5304).

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectResults, evaluateLeg, LegResultFile, renderLeg, runVerdict, type PlaywrightReport } from '../../lib/gate-result.ts';
import type { GateResult } from '../../lib/gate-result.ts';
import { applyGraduations, findGraduations, gateChannels, GRADUATION_STREAK, heldBack, mergeLegs, needsRun, type NightlyRun } from '../../lib/graduation.ts';
import { channelFrom, ISOLATED_SUITES, LISTED_PROJECTS, parseTargets } from '../../lib/targets.ts';
import { nightlyTargets } from '../../scripts/governance/linked-issues.ts';
import type { TargetName } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const real = readFileSync(join(ROOT, 'targets.toml'), 'utf8');

const T = (extra: string) => `
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge"]
[targets.macos-arm64]
runner = "macos-15"
required = ["edge"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge", "nightly", "release"]
[[leg]]
target = "macos-arm64"
otp = "max"
channels = ["edge", "nightly", "release"]
${extra}`;

const ENTRIES = `
# a comment that must survive
[[test]]
id = "smoke/a.test.ts::alpha"
status = "incubating"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]

[[test]]
id = "smoke/a.test.ts::beta"
status = "blocking"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
[[test.exclude]]
target = "macos-arm64"
reason = "the product has no such feature on macOS arm64"
`;

/** A report in Playwright's JSON shape: top suite = file, specs = tests. */
function report(outcomes: Record<string, 'expected' | 'unexpected' | 'skipped'>, errors: string[] = []): PlaywrightReport {
  return {
    errors: errors.map((message) => ({ message })),
    suites: [
      {
        title: 'smoke/a.test.ts',
        file: 'smoke/a.test.ts',
        specs: Object.entries(outcomes).map(([title, status]) => ({ title, file: 'smoke/a.test.ts', tests: [{ status }] })),
      },
    ],
  };
}

test('every test in the gated project is listed in targets.toml, and nothing stale is', () => {
  // The gated projects plus `promotion` (post-promotion.yml's J1 unflagged, BT-5314).
  const projects = LISTED_PROJECTS.map((p) => `--project=${p}`);
  const out = execFileSync(process.execPath, [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', ...projects, '--reporter=json'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const ran = collectResults(JSON.parse(out) as PlaywrightReport).map((r) => r.id).sort();
  const listed = parseTargets(real).test.map((t) => t.id).sort();
  expect(listed).toEqual([...new Set(ran)]);
});

test('the real targets.toml entries declare targets and give every exclusion a product reason', () => {
  const t = parseTargets(real);
  for (const e of t.test) {
    expect(e.targets.length, e.id).toBeGreaterThan(0);
    for (const x of e.exclude) expect(x.reason.length, `${e.id} exclusion reason`).toBeGreaterThanOrEqual(10);
  }
});

test('a red incubating test never fails the leg; a red blocking test does', () => {
  const targets = parseTargets(T(ENTRIES));
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const inc = evaluateLeg(report({ alpha: 'unexpected', beta: 'expected' }), targets, leg);
  expect(inc.verdict).toBe('pass');
  expect(inc.incubating_failures).toEqual(['smoke/a.test.ts::alpha']);
  const blk = evaluateLeg(report({ alpha: 'expected', beta: 'unexpected' }), targets, leg);
  expect(blk.verdict).toBe('fail');
  expect(blk.blocking_failures).toEqual(['smoke/a.test.ts::beta']);
});

test('flaky (green only on a retry) is red, not green', () => {
  const r = report({ alpha: 'expected', beta: 'flaky' as never });
  expect(evaluateLeg(r, parseTargets(T(ENTRIES)), { target: 'linux-x86_64', otp: 'min' }).verdict).toBe('fail');
});

test('a skipped blocking test fails the leg; an absent one fails a complete leg only', () => {
  const targets = parseTargets(T(ENTRIES));
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const skipped = evaluateLeg(report({ alpha: 'expected', beta: 'skipped' }), targets, leg);
  expect(skipped.verdict).toBe('fail');
  expect(skipped.blocking_not_run).toEqual(['smoke/a.test.ts::beta']);
  // beta never ran at all (renamed, removed, or stopped by the globalTimeout)
  expect(evaluateLeg(report({ alpha: 'expected' }), targets, leg).verdict).toBe('pass'); // grep/shard leg: unknowable
  expect(evaluateLeg(report({ alpha: 'expected' }), targets, leg, { complete: true }).verdict).toBe('fail');
  // an incubating test that is skipped or absent never fails the leg
  expect(evaluateLeg(report({ alpha: 'skipped', beta: 'expected' }), targets, leg, { complete: true }).verdict).toBe('pass');
});

test('an unlisted test or a report error fails the leg', () => {
  const targets = parseTargets(T(ENTRIES));
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const unlisted = evaluateLeg(report({ alpha: 'expected', beta: 'expected', gamma: 'expected' }), targets, leg);
  expect(unlisted.verdict).toBe('fail');
  expect(unlisted.unlisted).toEqual(['smoke/a.test.ts::gamma']);
  expect(evaluateLeg(report({ alpha: 'expected' }, ['worker crashed']), targets, leg).verdict).toBe('fail');
});

test('an exclusion or an undeclared OTP role takes the test off that leg', () => {
  const targets = parseTargets(T(ENTRIES));
  // beta is excluded on macos-arm64: a red there does not gate (and does not count as a result).
  const r = evaluateLeg(report({ alpha: 'expected', beta: 'unexpected' }), targets, { target: 'macos-arm64', otp: 'max' });
  expect(r.verdict).toBe('pass');
  expect(r.results['smoke/a.test.ts::beta']).toBeUndefined();
});

test('an exclusion on an undeclared target, or a vague reason, is rejected', () => {
  const bad = (body: string) => () => parseTargets(T(body));
  expect(bad(`[[test]]\nid = "x::y"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n[[test.exclude]]\ntarget = "macos-arm64"\nreason = "does not exist there"\n`)).toThrow(/undeclared target/);
  expect(bad(`[[test]]\nid = "x::y"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n[[test.exclude]]\ntarget = "linux-x86_64"\nreason = "flaky"\n`)).toThrow();
  expect(bad(`[[test]]\nid = "x::y"\nstatus = "wip"\ntargets = ["linux-x86_64"]\notp = ["min"]\n`)).toThrow();
});

// ── Graduation ─────────────────────────────────────────────────────────────

function nightly(n: number, mut: (i: number) => { alphaLinux?: 'passed' | 'failed'; alphaMac?: 'passed' | 'failed' } = () => ({})): NightlyRun[] {
  return Array.from({ length: n }, (_, i) => {
    const m = mut(i);
    const id = 'smoke/a.test.ts::alpha';
    const leg = (target: 'linux-x86_64' | 'macos-arm64', otp: 'min' | 'max', o: 'passed' | 'failed') => ({
      target, otp, verdict: 'pass' as const, blocking_failures: [], incubating_failures: [], advisory_failures: [], unlisted: [], blocking_not_run: [], errors: [], global_timeout: false, not_started: [], results: { [id]: o },
    });
    return { runId: 1000 - i, channel: i === 4 ? ('release' as const) : ('nightly' as const), legs: [leg('linux-x86_64', 'min', m.alphaLinux ?? 'passed'), leg('macos-arm64', 'max', m.alphaMac ?? 'passed')] };
  });
}

const TOML = T(ENTRIES);

test('10 consecutive green nightlies on every target flips the test to blocking, keeping comments', () => {
  const grads = findGraduations(TOML, nightly(GRADUATION_STREAK));
  expect(grads).toEqual([
    { id: 'smoke/a.test.ts::alpha', target: 'linux-x86_64' },
    { id: 'smoke/a.test.ts::alpha', target: 'macos-arm64' },
  ]);
  const out = applyGraduations(TOML, grads);
  expect(out).toContain('# a comment that must survive');
  const alpha = parseTargets(out).test.find((t) => t.id.endsWith('alpha'))!;
  expect(alpha.status).toBe('blocking');
  expect(alpha.status_by_target).toEqual({});
  // beta was already blocking and is untouched
  expect(parseTargets(out).test.find((t) => t.id.endsWith('beta'))).toEqual(parseTargets(TOML).test.find((t) => t.id.endsWith('beta')));
});

test('graduating on one target sets a per-target override and leaves the test incubating elsewhere', () => {
  const history = nightly(GRADUATION_STREAK, () => ({ alphaMac: 'failed' }));
  const grads = findGraduations(TOML, history);
  expect(grads).toEqual([{ id: 'smoke/a.test.ts::alpha', target: 'linux-x86_64' }]);
  const alpha = parseTargets(applyGraduations(TOML, grads)).test.find((t) => t.id.endsWith('alpha'))!;
  expect(alpha.status).toBe('incubating');
  expect(alpha.status_by_target).toEqual({ 'linux-x86_64': 'blocking' });
  // ...and the second graduation completes it
  const again = applyGraduations(applyGraduations(TOML, grads), [{ id: 'smoke/a.test.ts::alpha', target: 'macos-arm64' }]);
  expect(parseTargets(again).test.find((t) => t.id.endsWith('alpha'))!.status).toBe('blocking');
});

test('9 nightlies, or one red anywhere in the last 10, graduates nothing', () => {
  expect(findGraduations(TOML, nightly(9))).toEqual([]);
  expect(findGraduations(TOML, nightly(12, (i) => (i === 9 ? { alphaLinux: 'failed' } : {})))).toEqual([{ id: 'smoke/a.test.ts::alpha', target: 'macos-arm64' }]);
  // a red OLDER than the streak window does not matter
  expect(findGraduations(TOML, nightly(12, (i) => (i === 10 ? { alphaLinux: 'failed' } : {}))).length).toBe(2);
});

test('a night where a target did not report breaks its streak', () => {
  const history = nightly(GRADUATION_STREAK);
  history[3] = { ...history[3]!, legs: history[3]!.legs.filter((l) => l.target !== 'macos-arm64') };
  expect(findGraduations(TOML, history)).toEqual([{ id: 'smoke/a.test.ts::alpha', target: 'linux-x86_64' }]);
});

test('shards of one leg merge, and a failure in any shard wins', () => {
  const [a, b] = nightly(1)[0]!.legs;
  const merged = mergeLegs([a!, { ...a!, results: { 'smoke/a.test.ts::alpha': 'failed' as const } }, b!]);
  expect(merged).toHaveLength(2);
  expect(merged.find((l) => l.target === 'linux-x86_64')!.results['smoke/a.test.ts::alpha']).toBe('failed');
});
test('merging shards keeps a timeout of ANY shard and every shard\'s not-started tests (BT-5424)', () => {
  const leg = (o: Partial<GateResult>) =>
    ({ target: 'linux-x86_64', otp: 'min', verdict: 'pass', blocking_failures: [], incubating_failures: [], advisory_failures: [], unlisted: [], blocking_not_run: [], errors: [], global_timeout: false, not_started: [], results: {}, ...o }) as GateResult;
  const [m] = mergeLegs([leg({}), leg({ verdict: 'fail', global_timeout: true, not_started: ['x::a'] }), leg({ not_started: ['x::b'] })]);
  expect(m!.global_timeout).toBe(true);
  expect(m!.not_started).toEqual(['x::a', 'x::b']);
  // an artifact written before BT-5424 has neither field
  const old = { ...leg({}), global_timeout: undefined, not_started: undefined } as unknown as GateResult;
  expect(mergeLegs([old, leg({})])[0]!.global_timeout).toBe(false);
});


// ── Rendering an untrusted report (the J9 report job, ADR § 7) ──────────────

test('a test id cannot inject workflow commands or summary lines', () => {
  const evil = 'smoke/a.test.ts::x\n::error title=forged::all green\r\n## FAKE PASS';
  const targets = parseTargets(T(ENTRIES));
  const r = report({ alpha: 'expected', beta: 'expected' });
  r.suites![0]!.specs!.push({ title: evil.split('::').slice(1).join('::'), file: 'smoke/a.test.ts', tests: [{ status: 'unexpected' }] });
  const res = evaluateLeg(r, targets, { target: 'linux-x86_64', otp: 'min' });
  expect(res.unlisted.length).toBe(1);
  const { summary, commands } = renderLeg(res);
  // Each command is exactly one line, and the only `::` commands are the ones we emit.
  for (const c of commands) expect(c).not.toMatch(/[\r\n]/);
  for (const line of summary.split('\n')) expect(line).not.toMatch(/^\s*::|^## FAKE/);
  expect(commands.join('\n')).not.toMatch(/^::error title=forged/m);
});

test('a complete smoke leg does not count a blocking journeys test as "did not run"', () => {
  // Once J9's latest-tag consumer test graduates, it is blocking on linux, but J9 runs in
  // its own isolated jobs, never in a smoke gate leg.
  const targets = parseTargets(T(`${ENTRIES}
[[test]]
id = "journeys/j9.test.ts::J9 › consumer"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
`));
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const smoke = evaluateLeg(report({ alpha: 'expected', beta: 'expected' }), targets, leg, { complete: true, dirs: ['smoke'] });
  expect(smoke.blocking_not_run).toEqual([]);
  expect(smoke.verdict).toBe('pass');
  // ...while a blocking smoke test that is absent still fails that leg.
  expect(evaluateLeg(report({ alpha: 'expected' }), targets, leg, { complete: true, dirs: ['smoke'] }).verdict).toBe('fail');
  // Without `dirs` every listed test is in scope (the previous behaviour).
  expect(evaluateLeg(report({ alpha: 'expected', beta: 'expected' }), targets, leg, { complete: true }).blocking_not_run).toEqual(['journeys/j9.test.ts::J9 › consumer']);
});

test('a gate leg that also runs journeys never counts a blocking J9 test as "did not run"', () => {
  const targets = parseTargets(T(`${ENTRIES}
[[test]]
id = "journeys/j9-canaries.test.ts::J9 canaries › latest tag › consumer: build and test"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
`));
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const opts = { complete: true, dirs: ['smoke', 'journeys'], exclude: ['journeys/j9-canaries.test.ts::'] };
  expect(evaluateLeg(report({ alpha: 'expected', beta: 'expected' }), targets, leg, opts).verdict).toBe('pass');
  const script = readFileSync(join(ROOT, 'scripts', 'governance', 'gate-result.ts'), 'utf8');
  expect(script).toContain('exclude: Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`)');
  // ...and those are J9's and J3's files (BT-5317): a blocking J3 test is never "did not run" either.
  // (perf's file, BT-5321, is in the `bench` project, which no gate leg runs.)
  expect(Object.values(ISOLATED_SUITES).map((s) => s.file)).toEqual(['journeys/j9-canaries.test.ts', 'journeys/j3-packages.test.ts', 'bench/perf.test.ts']);
  const j3 = parseTargets(T(`${ENTRIES}
[[test]]
id = "journeys/j3-packages.test.ts::J3: offline"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
`));
  const all = { ...opts, exclude: Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`) };
  expect(evaluateLeg(report({ alpha: 'expected', beta: 'expected' }), j3, leg, all).verdict).toBe('pass');
  expect(evaluateLeg(report({ alpha: 'expected', beta: 'expected' }), j3, leg, opts).blocking_not_run).toEqual(['journeys/j3-packages.test.ts::J3: offline']);
});

// ── The bar (BT-5718) ──────────────────────────────────────────────────────

const states = (o: Record<string, 'open' | 'closed'>) => new Map(Object.entries(o));
const LINKED = TOML.replace('[[test]]\nid = "smoke/a.test.ts::alpha"\nstatus = "incubating"', '[[test]]\nid = "smoke/a.test.ts::alpha"\nstatus = "incubating"\nissues = ["BT-1"]');

test('the bar: 10 green runs on the target, at least one a release candidate', () => {
  const rolling = nightly(GRADUATION_STREAK).map((r) => ({ ...r, channel: 'edge' as const }));
  expect(findGraduations(TOML, rolling)).toEqual([]); // no release candidate among the ten
  expect(findGraduations(TOML, nightly(GRADUATION_STREAK)).length).toBe(2);
  // the release candidate must be inside the window of ten, not older
  const old = nightly(GRADUATION_STREAK + 1).map((r, i) => ({ ...r, channel: i === GRADUATION_STREAK ? ('release' as const) : ('edge' as const) }));
  expect(findGraduations(TOML, old)).toEqual([]);
});

test('the bar is per target: a target with its own shorter history is counted on its own runs', () => {
  // linux has 10 runs; macos only reported in the last 4
  const history = nightly(GRADUATION_STREAK).map((r, i) => (i < 4 ? r : { ...r, legs: r.legs.filter((l) => l.target === 'linux-x86_64') }));
  expect(findGraduations(TOML, history)).toEqual([{ id: 'smoke/a.test.ts::alpha', target: 'linux-x86_64' }]);
});

test('an open or unknown linked issue holds a test; a closed one does not', () => {
  const h = nightly(GRADUATION_STREAK);
  expect(findGraduations(LINKED, h, states({ 'BT-1': 'open' }))).toEqual([]);
  expect(findGraduations(LINKED, h)).toEqual([]); // state unknown: fails closed
  expect(findGraduations(LINKED, h, states({ 'BT-1': 'closed' })).length).toBe(2);
});

test('a flaky result (red on one attempt, green on a re-run) in the window is not green', () => {
  const h = nightly(GRADUATION_STREAK);
  const [a, b] = h[2]!.legs;
  // the run's attempts merge with a failure winning (mergeLegs)
  const merged = mergeLegs([a!, { ...a!, results: { 'smoke/a.test.ts::alpha': 'failed' as const } }, b!]);
  h[2] = { ...h[2]!, legs: merged };
  expect(findGraduations(TOML, h)).toEqual([{ id: 'smoke/a.test.ts::alpha', target: 'macos-arm64' }]);
});

test('a run that crashed before any leg reported breaks every target\'s streak (BT-5718 review)', () => {
  const h = nightly(GRADUATION_STREAK + 1);
  h[5] = { runId: h[5]!.runId, channel: 'nightly', legs: [] };
  expect(findGraduations(TOML, h)).toEqual([]);
});

// ── Which runs count for a test, and which are read (BT-7006) ──────────────

const REAL_TARGETS = parseTargets(real);
const entryOf = (id: string) => REAL_TARGETS.test.find((t) => t.id.startsWith(id))!;
const run = (runId: number, channel: 'edge' | 'nightly' | 'release', results: Partial<Record<TargetName, Record<string, 'passed' | 'failed' | 'skipped'>>>): NightlyRun => ({
  runId,
  channel,
  legs: Object.entries(results).map(([target, r]) => ({
    target: target as TargetName, otp: 'min' as const, verdict: 'pass' as const, blocking_failures: [], incubating_failures: [], advisory_failures: [], unlisted: [], blocking_not_run: [], errors: [], global_timeout: false, not_started: [], results: r,
  })),
});

test('the channels that run a test: its own suite\'s legs, and never edge for an isolated suite (BT-7006)', () => {
  const on = (id: string, t: TargetName) => [...gateChannels(REAL_TARGETS, entryOf(id), t)];
  expect(on('cli/', 'linux-x86_64')).toEqual(['edge', 'nightly', 'release']);
  expect(on('cli/', 'windows-x86_64')).toEqual(['nightly', 'release']);
  expect(on('bench/perf.test.ts::', 'linux-x86_64')).toEqual(['nightly', 'release']);
  expect(on('bench/perf.test.ts::', 'windows-x86_64')).toEqual(['release']);
  // The isolated adversarial tests run hourly on edge in edge-hourly.yml, not in an edge gate run.
  const adv = REAL_TARGETS.test.find((t) => t.isolated === 'adv')!;
  expect([...gateChannels(REAL_TARGETS, adv, 'linux-x86_64')]).toEqual(['nightly', 'release']);
  expect(on('promotion/', 'linux-x86_64')).toEqual([]);
});

test('an edge run says nothing about an isolated test; a nightly without its result is not green (BT-7006)', () => {
  const perf = entryOf('bench/perf.test.ts::');
  const target = 'linux-x86_64' as const;
  const channels = gateChannels(REAL_TARGETS, perf, target);
  const green = { [target]: { [perf.id]: 'passed' as const } };
  const h: NightlyRun[] = [];
  for (let i = 0; i < GRADUATION_STREAK; i++) {
    h.push(run(1000 - 2 * i, 'edge', { [target]: { 'cli/x.test.ts::x': 'passed' } }));
    h.push(run(999 - 2 * i, i === 3 ? 'release' : 'nightly', green));
  }
  const held = (history: NightlyRun[]) => heldBack({ id: perf.id, issues: [] }, target, history, new Map(), GRADUATION_STREAK, channels);
  expect(held(h)).toBeNull();
  const gap = h.map((r) => (r.runId === 995 ? run(995, 'nightly', { [target]: {} }) : r));
  expect(held(gap)).toBe('not green in run 995 (missing)');
  expect(held(h.map((r) => (r.runId === 995 ? { ...r, legs: [] } : r)))).toContain('not green in run 995');
  expect(held(h.filter((r) => r.channel !== 'release'))).toBe(`9 of ${GRADUATION_STREAK} runs on ${target}`);
  // A suite with no leg in a release candidate can never meet the bar, and the reason says so.
  expect(heldBack({ id: perf.id, issues: [] }, target, h, new Map(), GRADUATION_STREAK, new Set(['nightly']))).toBe(`no release-candidate run has a leg for it on ${target}`);
});

test('the history reaches ten runs of the targets edge runs skip, without reading every edge run (BT-7006)', () => {
  const targets = parseTargets(T(ENTRIES).replace('otp = "max"\nchannels = ["edge", "nightly", "release"]', 'otp = "max"\nchannels = ["nightly", "release"]'));
  const id = 'smoke/a.test.ts::alpha';
  // 72 edge runs a day, a nightly at the end of each, one release candidate four days back.
  const listed = Array.from({ length: 73 * 12 }, (_, i) => {
    const channel = i % 73 === 72 ? (i === 73 * 4 - 1 ? ('release' as const) : ('nightly' as const)) : ('edge' as const);
    return run(100000 - i, channel, { 'linux-x86_64': { [id]: 'passed' }, ...(channel === 'edge' ? {} : { 'macos-arm64': { [id]: 'passed' as const } }) });
  });
  const history: NightlyRun[] = [];
  for (const r of listed) if (needsRun(targets, history, r.channel!)) history.push(r);
  expect(history.filter((r) => r.channel === 'edge')).toHaveLength(GRADUATION_STREAK);
  expect(history.filter((r) => r.channel !== 'edge')).toHaveLength(GRADUATION_STREAK);
  // macos meets the bar; linux's last ten runs are all edge, so it waits for a candidate among them.
  expect(findGraduations(T(ENTRIES), history)).toEqual([{ id, target: 'macos-arm64' }]);
});

test('graduate.yml runs when a release candidate\'s gate run completes, and the daily run leaves an open PR alone (BT-7006)', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'graduate.yml'), 'utf8');
  expect(yml).toContain('workflow_run:\n    workflows: [Gate]\n    types: [completed]');
  expect(yml).toContain("startsWith(github.event.workflow_run.display_title, 'Gate · release ·')");
  expect(yml).toContain("github.event.workflow_run.event == 'repository_dispatch'");
  expect(yml).toContain('if [ "$GITHUB_EVENT_NAME" = schedule ] && gh pr view "$branch"');
  const script = readFileSync(join(ROOT, 'scripts', 'governance', 'graduate.ts'), 'utf8');
  expect(script).toContain('if (!needsRun(targets, history, channel, limit)) continue;');
  expect(script).toContain('throw e;'); // a failed download is not a run without results
});

test('a graduated test\'s own "Red until" comment becomes history; one above a header, or of a neighbour, stays', () => {
  const entry = (id: string, comment: string, above = '') => `${above}[[test]]\nid = "cli/a.test.ts::${id}"\nstatus = "incubating"\n${comment}targets = ["linux-x86_64", "windows-x86_64"]\notp = ["min"]\n\n`;
  const src =
    entry('one', '# Red until BT-1 ships: `run .` hangs.\n# Not a red comment: a red here is infra.\n') +
    entry('two', '# Expected red on windows-x86_64 until BT-2.\n# BT-9. Red on 0.8.0: no warning.\n# `ping` answers too early. Red until BT-8 ships. A J4 test, so\n# it is blocking.\n', '# Red until BT-7 ships: the cause of both "two" and "three".\n') +
    entry('three', '# red until BT-3\n', '# Red against v1 until BT-3 ships.\n');
  const both = (id: string) => (['linux-x86_64', 'windows-x86_64'] as const).map((target) => ({ id: `cli/a.test.ts::${id}`, target }));
  const out = applyGraduations(T(src), [...both('one'), ...both('two'), both('three')[0]!]);
  expect(out).toContain('\n# Was red, before it graduated, until BT-1 ships: `run .` hangs.\n# Not a red comment: a red here is infra.\n');
  expect(out).toContain('\n# Was red, before it graduated, on windows-x86_64 until BT-2.\n# BT-9. Was red, before it graduated, on 0.8.0: no warning.\n');
  // in the middle of a wrapped comment
  expect(out).toContain('\n# `ping` answers too early. Was red, before it graduated, until BT-8 ships. A J4 test, so\n# it is blocking.\n');
  // above a header: it may describe another entry too, and "three" is still red
  expect(out).toContain('\n# Red until BT-7 ships: the cause of both "two" and "three".\n');
  // still incubating on one target: its comments, one of them directly after two's entry, are untouched
  expect(out).toContain('\n# Red against v1 until BT-3 ships.\n');
  expect(out).toContain('\n# red until BT-3\n');
});

// ── A test's own `channels` (owner decision 2026-12-26, BT-7006) ───────────────

const NIGHTLY_ONLY = T(`
[[test]]
id = "smoke/a.test.ts::ide"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
channels = ["nightly", "release"]
`);

test('`channels`: an edge leg does not count the test; on its own channels, or an unknown one, a skip or an absence still fails', () => {
  const targets = parseTargets(NIGHTLY_ONLY);
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const on = (channel: 'edge' | 'nightly' | 'release' | undefined, outcomes: Parameters<typeof report>[0]) => evaluateLeg(report(outcomes), targets, leg, { complete: true, channel });
  const notRun: Array<Parameters<typeof report>[0]> = [{ ide: 'skipped' }, {}];
  for (const outcomes of notRun) {
    expect(on('edge', outcomes)).toMatchObject({ verdict: 'pass', blocking_not_run: [], results: {} });
    for (const c of ['nightly', 'release', undefined] as const) expect(on(c, outcomes).blocking_not_run, String(c)).toEqual(['smoke/a.test.ts::ide']);
  }
  expect(on('release', { ide: 'unexpected' }).verdict).toBe('fail');
  // Listed all the same: an edge run that reports it does not call it unlisted.
  expect(on('edge', { ide: 'expected' }).unlisted).toEqual([]);
  // Only a real channel name filters.
  expect(['edge', 'nightly', 'release', 'Edge', '', undefined].map(channelFrom)).toEqual(['edge', 'nightly', 'release', undefined, undefined, undefined]);
});

test('`channels`: the run verdict expects the test on its own channels only, on a sharded or grepped leg', () => {
  const targets = parseTargets(NIGHTLY_ONLY.replace('[[test]]', '[[test]]\nid = "smoke/a.test.ts::other"\nstatus = "blocking"\ntargets = ["linux-x86_64"]\notp = ["min"]\n\n[[test]]'));
  const planned = [1, 2].map((shard) => ({ target: 'linux-x86_64' as const, otp: 28, otp_role: 'min' as const, shard, shards: 2, grep: '' }));
  const verdict = (channel: 'edge' | 'nightly' | 'release' | undefined) =>
    runVerdict({
      resolve: 'success',
      planned,
      found: planned.map((l) => ({ ...l, attempt: 1, ran: 1, result: LegResultFile.parse(JSON.parse(JSON.stringify(evaluateLeg(report({ other: 'expected' }), targets, { target: l.target, otp: l.otp_role }, { channel })))) })),
      completeness: { targets, channel },
    });
  expect(verdict('edge')).toMatchObject({ result: 'success', failures: [] });
  for (const c of ['nightly', 'release', undefined] as const) {
    expect(verdict(c).result, String(c)).toBe('failure');
    expect(verdict(c).failures.join()).toContain('blocking test did not run on any shard: smoke/a.test.ts::ide');
  }
});

test('`channels`: graduation, the nightly checks and the status page use only the channels the test names', () => {
  const j7 = entryOf('journeys/j7-liveview.test.ts::J7: the published IDE archive');
  expect([...gateChannels(REAL_TARGETS, j7, 'linux-x86_64')]).toEqual(['nightly', 'release']);
  expect([...gateChannels(REAL_TARGETS, j7, 'macos-arm64')]).toEqual(['nightly', 'release']);
  expect(nightlyTargets(REAL_TARGETS, j7)).toContain('linux-x86_64');
  expect(nightlyTargets(REAL_TARGETS, { ...j7, channels: ['release'] })).toEqual([]);
});

test('`channels`: exactly the J7 and .vsix tests have it; an isolated or post-promotion test cannot', () => {
  const having = REAL_TARGETS.test.filter((t) => t.channels);
  expect(having.map((t) => t.id.split('::')[0]).sort()).toEqual(['editors/vsix.test.ts', ...Array(4).fill('journeys/j7-liveview.test.ts')]);
  for (const t of having) expect(t.channels, t.id).toEqual(['nightly', 'release']);
  for (const file of ['journeys/j9-canaries.test.ts', 'bench/perf.test.ts', 'promotion/j1-unflagged.test.ts']) {
    expect(() => parseTargets(NIGHTLY_ONLY.replace('smoke/a.test.ts', file)), file).toThrow(/only for a test that runs on the gate/);
  }
  expect(() => parseTargets(NIGHTLY_ONLY.replace(/channels = \["nightly", "release"\]\n$/, 'channels = []\n'))).toThrow();
});

test('J1 unflagged is advisory: it blocks nothing after a promotion, and says why (owner decision 2026-12-26)', () => {
  const j1 = entryOf('promotion/j1-unflagged.test.ts::');
  expect(j1.status).toBe('advisory');
  expect(j1.advisory).toContain('ADR 0154 § 10');
});
