// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The 14-day incubation ceiling, "a red incubating test links an open issue" and the per-candidate
// tally (BT-5718). Hermetic: no Linear, no git, no network.
import { expect, test } from '@playwright/test';
import { isGatedTarget } from '../../lib/bench.ts';
import { renderTally, tallyGate } from '../../lib/gate-tally.ts';
import type { GateResult } from '../../lib/gate-result.ts';
import { CEILING_STARTS, incubationProblems, INCUBATION_CEILING_DAYS, landedDates, reportOnlyByDesign, type IssueFact } from '../../lib/incubation.ts';
import { parseTargets } from '../../lib/targets.ts';

const TOML = `
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge"]
[targets.macos-arm64]
runner = "macos-15"
required = ["edge"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge"]
[[leg]]
target = "macos-arm64"
otp = "max"
channels = ["edge"]

[[test]]
id = "smoke/a.test.ts::plain"
status = "incubating"
targets = ["linux-x86_64"]
otp = ["min"]

[[test]]
id = "smoke/a.test.ts::linked"
status = "incubating"
targets = ["linux-x86_64"]
otp = ["min"]
issues = ["BT-1"]

[[test]]
id = "smoke/a.test.ts::solid"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
`;
const targets = parseTargets(TOML);
const at = (d: string) => new Date(`${d}T12:00:00Z`);
const open: IssueFact = { open: true };

test('the ceiling counts from when the test landed, never before the check did', () => {
  const day = (n: number) => new Date(Date.parse(`${CEILING_STARTS}T00:00:00Z`) + n * 86400000);
  const landed = new Map([['smoke/a.test.ts::plain', '2026-01-01'], ['smoke/a.test.ts::linked', '2026-01-01']]);
  const issues = new Map<string, IssueFact>([['BT-1', open]]);
  expect(incubationProblems({ targets, now: day(INCUBATION_CEILING_DAYS), landed, issues })).toEqual([]); // 14 days is not over
  const p = incubationProblems({ targets, now: day(INCUBATION_CEILING_DAYS + 1), landed, issues });
  expect(p).toHaveLength(1);
  expect(p[0]).toContain('smoke/a.test.ts::plain');
  expect(p[0]).toContain('graduate it or delete it');
});

test('a test that landed after the check is counted from its own date', () => {
  const landed = new Map([['smoke/a.test.ts::plain', '2027-03-01'], ['smoke/a.test.ts::linked', '2027-03-01']]);
  const issues = new Map<string, IssueFact>([['BT-1', open]]);
  expect(incubationProblems({ targets, now: at('2027-03-10'), landed, issues })).toEqual([]);
  expect(incubationProblems({ targets, now: at('2027-03-20'), landed, issues })).toHaveLength(1);
});

test('closing the linked issue starts the clock; an open one holds the test', () => {
  const landed = new Map([['smoke/a.test.ts::plain', '2026-01-01'], ['smoke/a.test.ts::linked', '2026-01-01']]);
  const closed = new Map<string, IssueFact>([['BT-1', { open: false, closedOn: '2027-03-10' }]]);
  const none = (extra: { now: Date; issues: Map<string, IssueFact> }) => incubationProblems({ targets, landed, ...extra }).filter((x) => x.startsWith('smoke/a.test.ts::linked'));
  expect(none({ now: at('2027-03-20'), issues: closed })).toEqual([]);
  expect(none({ now: at('2027-03-25'), issues: closed })).toHaveLength(1);
  expect(none({ now: at('2027-03-25'), issues: new Map([['BT-1', open]]) })).toEqual([]);
});

test('a red incubating test with no linked issue fails; an open link or a green run does not', () => {
  const landed = new Map<string, string>();
  const nightly = new Map([['smoke/a.test.ts::plain', new Map([['linux-x86_64', 'red' as const]])]]);
  const p = incubationProblems({ targets, now: at(CEILING_STARTS), landed, issues: new Map(), nightly });
  expect(p).toEqual(['smoke/a.test.ts::plain: red on linux-x86_64 in the latest nightly and links no issue; link the open Bug that keeps it red']);
  const green = new Map([['smoke/a.test.ts::plain', new Map([['linux-x86_64', 'green' as const]])]]);
  expect(incubationProblems({ targets, now: at(CEILING_STARTS), landed, issues: new Map(), nightly: green })).toEqual([]);
});

test('a red incubating test whose only link is closed or unresolvable fails (BT-5889)', () => {
  const landed = new Map<string, string>();
  const nightly = new Map([['smoke/a.test.ts::linked', new Map([['linux-x86_64', 'red' as const]])]]);
  const closed = new Map<string, IssueFact>([['BT-1', { open: false, closedOn: CEILING_STARTS }]]);
  expect(incubationProblems({ targets, now: at(CEILING_STARTS), landed, issues: closed, nightly })).toEqual([
    'smoke/a.test.ts::linked: red on linux-x86_64 in the latest nightly and links no open issue (BT-1 closed); link the open Bug that keeps it red',
  ]);
  const missing = incubationProblems({ targets, now: at(CEILING_STARTS), landed, issues: new Map(), nightly });
  expect(missing).toHaveLength(1);
  expect(missing[0]).toContain('BT-1 not found');
  // an open link still holds a red test
  expect(incubationProblems({ targets, now: at(CEILING_STARTS), landed, issues: new Map([['BT-1', open]]), nightly })).toEqual([]);
});

test('landedDates reads the first commit that added an id line', () => {
  const log = ['2026-11-01T10:00:00+00:00', '', '+id = "a::x"', '+status = "incubating"', '', '2026-11-05T10:00:00+00:00', '', '-id = "a::x"', '+id = "a::x"', '+id = "b::y"'].join('\n');
  expect(landedDates(log)).toEqual(new Map([['a::x', '2026-11-01'], ['b::y', '2026-11-05']]));
});

const leg = (target: 'linux-x86_64' | 'macos-arm64', results: GateResult['results']): GateResult => ({
  target, otp: 'min', verdict: 'pass', blocking_failures: [], incubating_failures: [], advisory_failures: [], unlisted: [], blocking_not_run: [], errors: [], global_timeout: false, not_started: [], results,
});

test('the tally counts blocking, incubating-green and incubating-red once per (test, target)', () => {
  const t = tallyGate(
    [
      leg('linux-x86_64', { 'smoke/a.test.ts::solid': 'passed', 'smoke/a.test.ts::plain': 'failed', 'smoke/a.test.ts::linked': 'passed' }),
      leg('linux-x86_64', { 'smoke/a.test.ts::plain': 'passed', 'smoke/a.test.ts::linked': 'skipped' }), // a red on any leg wins
    ],
    targets,
  );
  expect(t).toMatchObject({ blockingGreen: 1, blockingRed: 0, incubatingGreen: 1, incubatingRed: 1 });
  const md = renderTally(t);
  expect(md).toContain('| incubating | 1 | 1 |');
  expect(md).toContain('smoke/a.test.ts::plain on linux-x86_64 (no linked issue)');
});

test('the ceiling skips a perf test only where it is report-only by design (owner decision 2026-12-26, BT-7006)', () => {
  const perf = (over: string) =>
    parseTargets(
      TOML.split('[[test]]')[0]!
        .replace('[targets.macos-arm64]', '[targets.windows-x86_64]\nrunner = "windows-2022"\nrequired = []\n[targets.macos-x86_64]\nrunner = "macos-15-intel"\nrequired = []\n[targets.macos-arm64]') +
        `[[test]]\nid = "bench/perf.test.ts::a benchmark"\ntargets = ["linux-x86_64", "macos-arm64", "macos-x86_64", "windows-x86_64"]\notp = ["min", "max"]\n${over}\n`,
    );
  const now = new Date(Date.parse(`${CEILING_STARTS}T00:00:00Z`) + (INCUBATION_CEILING_DAYS + 1) * 86400000);
  const over = (t: ReturnType<typeof parseTargets>, nightly?: Parameters<typeof incubationProblems>[0]['nightly']) => incubationProblems({ targets: t, now, landed: new Map(), issues: new Map(), nightly });
  const graduated = perf('status = "incubating"\nstatus_by_target = { linux-x86_64 = "blocking", macos-arm64 = "blocking" }');
  expect(over(graduated)).toEqual([]);
  // Still incubating on a target that gates: over the ceiling there.
  expect(over(perf('status = "incubating"\nstatus_by_target = { linux-x86_64 = "blocking" }')).join()).toContain('over the 14-day ceiling');
  // Another test incubating on the same two targets is over it: the exemption is perf's.
  const other = { ...graduated, test: graduated.test.map((e) => ({ ...e, id: 'smoke/a.test.ts::not perf' })) };
  expect(over(other).join()).toContain('smoke/a.test.ts::not perf: incubating for');
  // The exemption is of the clock only: a red there still needs its open Bug.
  expect(over(graduated, new Map([['bench/perf.test.ts::a benchmark', new Map([['windows-x86_64', 'red' as const]])]])).join()).toContain('red on windows-x86_64');
  // It follows the perf gate's own list of targets, not one of its own.
  const t = graduated.test[0]!;
  for (const x of t.targets) expect(reportOnlyByDesign(t, x), x).toBe(!isGatedTarget(x));
});

test('the ceiling does not count a target the test is excluded on, and still counts every one it runs on (BT-7006)', () => {
  const now = new Date(Date.parse(`${CEILING_STARTS}T00:00:00Z`) + (INCUBATION_CEILING_DAYS + 1) * 86400000);
  const over = (entry: string) => {
    const targets = parseTargets(`${TOML.split('[[test]]')[0]!}[[test]]\nid = "smoke/a.test.ts::x"\nstatus = "incubating"\ntargets = ["linux-x86_64", "macos-arm64"]\notp = ["min", "max"]\n${entry}`);
    return incubationProblems({ targets, now, landed: new Map(), issues: new Map() }).length;
  };
  const exclude = (target: string, otp = '') => `[[test.exclude]]\ntarget = "${target}"\n${otp}reason = "no build there"\n`;
  const graduated = 'status_by_target = { linux-x86_64 = "blocking" }\n';
  // Blocking wherever it runs: nothing is left to graduate.
  expect(over(graduated + exclude('macos-arm64'))).toBe(0);
  // Not excluded, or only on one OTP role: it still runs there, so it still counts.
  expect(over(graduated)).toBe(1);
  expect(over(graduated + exclude('macos-arm64', 'otp = "min"\n'))).toBe(1);
  // Incubating where it does run: the exclusion elsewhere does not hide it.
  expect(over(exclude('macos-arm64'))).toBe(1);
  // Excluded everywhere: it never runs, so it stays flagged.
  expect(over(exclude('linux-x86_64') + exclude('macos-arm64'))).toBe(1);
});
