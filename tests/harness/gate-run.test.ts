// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The gate's result for a whole run (ADR 0154 § 10, BT-5314): only blocking tests count;
// incubating and advisory reds never fail it; an `infra` or `superseded` red, a leg with
// no result or a report error make it `inconclusive`, never `failure` and never `success`.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  evaluateLeg,
  legResultArtifact,
  LegResultFile,
  parseLegResultArtifact,
  renderLeg,
  runVerdict,
  type PlannedLeg,
  type PlaywrightReport,
  type RunInputs,
} from '../../lib/gate-result.ts';
import { parseTargets } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');

const targets = parseTargets(`
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["release"]
[targets.macos-arm64]
runner = "macos-15"
required = ["release"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["release"]
[[leg]]
target = "macos-arm64"
otp = "max"
channels = ["release"]
[[test]]
id = "cli/a.test.ts::blocking one"
status = "blocking"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
[[test]]
id = "cli/a.test.ts::incubating one"
status = "incubating"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
[[test]]
id = "cli/a.test.ts::advisory one"
status = "advisory"
advisory = "a test the ADR says must never block, for this fixture"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
`);

type Status = 'expected' | 'unexpected' | 'skipped';
/** A Playwright JSON report of cli/a.test.ts; `cls` adds a failure-class annotation. */
function report(o: Partial<Record<'blocking one' | 'incubating one' | 'advisory one', Status>>, cls: Record<string, string> = {}, errors: string[] = []): PlaywrightReport {
  const all = { 'blocking one': 'expected', 'incubating one': 'expected', 'advisory one': 'expected', ...o } as Record<string, Status>;
  return {
    errors: errors.map((message) => ({ message })),
    suites: [
      {
        title: 'cli/a.test.ts',
        file: 'cli/a.test.ts',
        specs: Object.entries(all).map(([title, status]) => ({
          title,
          file: 'cli/a.test.ts',
          tests: [{ status, annotations: cls[title] ? [{ type: 'failure-class', description: cls[title] }] : [] }],
        })),
      },
    ],
  };
}

const LINUX: PlannedLeg = { target: 'linux-x86_64', otp_role: 'min', shard: 1 };
const MAC: PlannedLeg = { target: 'macos-arm64', otp_role: 'max', shard: 1 };

/** The leg's gate-result.json as gate.yml writes it (a JSON round trip), read back as the verdict reads it. */
function leg(p: PlannedLeg, r: PlaywrightReport, attempt = 1): RunInputs['found'][number] {
  const res = evaluateLeg(r, targets, { target: p.target, otp: p.otp_role }, { complete: true });
  return { ...p, attempt, result: LegResultFile.parse(JSON.parse(JSON.stringify(res))) };
}

const run = (found: RunInputs['found'], extra: Partial<RunInputs> = {}) =>
  runVerdict({ resolve: 'success', planned: [LINUX, MAC], found, ...extra });

test('a leg records the failure class of each red; an infra blocking red still fails the LEG', () => {
  const r = evaluateLeg(report({ 'blocking one': 'unexpected', 'incubating one': 'unexpected' }, { 'blocking one': 'infra' }), targets, { target: 'linux-x86_64', otp: 'min' });
  expect(r.failure_classes).toEqual({ 'cli/a.test.ts::blocking one': 'infra', 'cli/a.test.ts::incubating one': 'toolchain' });
  // The leg job stays red (triage re-runs it); only the RUN's result treats infra as inconclusive.
  expect(r.verdict).toBe('fail');
});

test('every leg green is a success', () => {
  expect(run([leg(LINUX, report({})), leg(MAC, report({}))])).toEqual({ result: 'success', failures: [], inconclusive: [] });
});

test('incubating and advisory reds never fail the gate', () => {
  const v = run([leg(LINUX, report({ 'incubating one': 'unexpected', 'advisory one': 'unexpected' })), leg(MAC, report({ 'incubating one': 'unexpected' }))]);
  expect(v.result).toBe('success');
});

test('a blocking red fails the gate, whatever class a toolchain-side failure carries', () => {
  for (const cls of [undefined, 'toolchain', 'performance', 'docs', 'security', 'downstream', 'harness', 'not-a-class']) {
    const v = run([leg(LINUX, report({ 'blocking one': 'unexpected' }, cls ? { 'blocking one': cls } : {})), leg(MAC, report({}))]);
    expect(v.result, String(cls)).toBe('failure');
    expect(v.failures.join('\n')).toContain('cli/a.test.ts::blocking one');
  }
});

test('an infra or superseded blocking red never fails the gate, and never passes it either (inconclusive)', () => {
  for (const cls of ['infra', 'superseded']) {
    const v = run([leg(LINUX, report({ 'blocking one': 'unexpected' }, { 'blocking one': cls })), leg(MAC, report({}))]);
    expect(v.result, cls).toBe('inconclusive');
    expect(v.failures).toEqual([]);
  }
});

test('one toolchain blocking red decides fail even when another leg is inconclusive', () => {
  const v = run([leg(LINUX, report({ 'blocking one': 'unexpected' })), leg(MAC, report({ 'blocking one': 'unexpected' }, { 'blocking one': 'infra' }))]);
  expect(v.result).toBe('failure');
  expect(v.inconclusive).toHaveLength(1);
});

test('a skipped blocking test fails the gate', () => {
  expect(run([leg(LINUX, report({ 'blocking one': 'skipped' })), leg(MAC, report({}))]).result).toBe('failure');
});

test('a planned leg with no result, or a report error, is inconclusive', () => {
  expect(run([leg(LINUX, report({}))]).result).toBe('inconclusive');
  expect(run([leg(LINUX, report({}, {}, ['worker crashed'])), leg(MAC, report({}))]).result).toBe('inconclusive');
});

const GLOBAL_TIMEOUT = '\u001b[31mTimed out waiting 1500s for the test suite to run\u001b[39m';

/** What Playwright writes when globalTimeout stops a run: the test never started (no results). */
function timedOut(notStarted: Array<'blocking one' | 'incubating one' | 'advisory one'>): PlaywrightReport {
  const r = report({}, {}, [GLOBAL_TIMEOUT]);
  for (const spec of r.suites![0]!.specs!) {
    if (notStarted.includes(spec.title as 'blocking one')) spec.tests![0] = { status: 'skipped', results: [] } as never;
  }
  return r;
}

test('a leg that hit its global timeout with tests not run is a loud FAILURE, not inconclusive (BT-5424)', () => {
  // Only an incubating test never started, so no blocking test is "skipped": before BT-5424
  // this was an `infra` report error, i.e. inconclusive, and coverage went missing quietly.
  const res = evaluateLeg(timedOut(['incubating one']), targets, { target: 'linux-x86_64', otp: 'min' });
  expect(res.verdict).toBe('fail');
  expect(res.global_timeout).toBe(true);
  expect(res.not_started).toEqual(['cli/a.test.ts::incubating one']);
  const v = run([leg(LINUX, timedOut(['incubating one'])), leg(MAC, report({}))]);
  expect(v.result).toBe('failure');
  expect(v.failures.join('\n')).toMatch(/global timeout.*1 test did not run.*incubating one/s);
  // The summary names it as an error annotation.
  expect(renderLeg(res).commands.join('\n')).toMatch(/::error title=global timeout/);
});

test('a test interrupted by the timeout (only `interrupted` results) counts as not run', () => {
  const r = timedOut([]);
  r.suites![0]!.specs![1]!.tests![0] = { status: 'skipped', results: [{ status: 'interrupted' }] } as never;
  expect(evaluateLeg(r, targets, { target: 'linux-x86_64', otp: 'min' }).not_started).toEqual(['cli/a.test.ts::incubating one']);
});

test('a global timeout fails the gate even when every test that started passed', () => {
  expect(run([leg(LINUX, timedOut([])), leg(MAC, report({}))]).result).toBe('failure');
});

test('a result written before BT-5424 (no global_timeout field) reads as not timed out', () => {
  const old = LegResultFile.parse({ target: 'linux-x86_64', otp: 'min', blocking_failures: [], blocking_not_run: [], unlisted: [], errors: [] });
  expect(old.global_timeout).toBe(false);
  expect(old.not_started).toEqual([]);
});

test('a malformed or mislabelled leg result, or a failed resolve, fails the gate', () => {
  expect(run([{ ...LINUX, attempt: 1, result: null }, leg(MAC, report({}))]).result).toBe('failure');
  const swapped = { ...leg(MAC, report({})), ...LINUX };
  expect(run([swapped, leg(MAC, report({}))]).result).toBe('failure');
  expect(run([leg(LINUX, report({})), leg(MAC, report({}))], { resolve: 'failure' }).result).toBe('failure');
});

test('the newest attempt of a leg counts (a re-run of an infra red can succeed)', () => {
  const red = leg(LINUX, report({ 'blocking one': 'unexpected' }, { 'blocking one': 'infra' }), 1);
  const green = leg(LINUX, report({}), 2);
  expect(run([green, red, leg(MAC, report({}))]).result).toBe('success');
  const toolchainRed = leg(LINUX, report({ 'blocking one': 'unexpected' }), 2);
  expect(run([red, toolchainRed, leg(MAC, report({}))]).result).toBe('failure');
});

test('J9: a blocking canary red fails; a report that did not finish is inconclusive; a J9 pass succeeds', () => {
  const legs = [leg(LINUX, report({})), leg(MAC, report({}))];
  expect(run(legs, { j9: { job: 'success', verdict: 'fail' } }).result).toBe('failure');
  expect(run(legs, { j9: { job: 'failure', verdict: '' } }).result).toBe('inconclusive');
  expect(run(legs, { j9: { job: 'success', verdict: 'pass' } }).result).toBe('success');
});

test('leg artifact names round-trip, and gate.yml uploads under that name', () => {
  expect(parseLegResultArtifact(legResultArtifact(MAC, 3))).toEqual({ ...MAC, attempt: 3 });
  expect(parseLegResultArtifact('gate-result-j9')).toBeNull();
  expect(parseLegResultArtifact('gate-result-linux-x86_64-otpmin-1-2-extra')).toBeNull();
  const gate = readFileSync(join(ROOT, '.github', 'workflows', 'gate.yml'), 'utf8');
  expect(gate).toContain('name: gate-result-${{ matrix.target }}-otp${{ matrix.otp_role }}-${{ matrix.shard }}-${{ github.run_attempt }}');
});

test('a gate result written before BT-5314 (no failure classes) reads as toolchain reds', () => {
  const old = { target: 'linux-x86_64', otp: 'min', verdict: 'fail', blocking_failures: ['cli/a.test.ts::blocking one'], blocking_not_run: [], unlisted: [], errors: [], results: {} };
  const v = run([{ ...LINUX, attempt: 1, result: LegResultFile.parse(old) }, leg(MAC, report({}))]);
  expect(v.result).toBe('failure');
});
