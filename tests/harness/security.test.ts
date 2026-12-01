// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The private security tests' public half (BT-5320, ADR 0154 § 7): targets.toml lists them by
// ID only, the `security-results` dispatch carries only pass/fail/skip per ID, and gate.yml reads
// it as data, starts the private run for release and nightly payloads, and runs nothing else for
// a results dispatch.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderSecuritySummary, securityVerdict } from '../../lib/security-results.ts';
import { loadTargets, parseTargets } from '../../lib/targets.ts';
import { SecurityResultsPayload } from '../../schemas/dispatch.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const gate = readFileSync(join(ROOT, '.github', 'workflows', 'gate.yml'), 'utf8');
const BASE = readFileSync(join(ROOT, 'targets.toml'), 'utf8');

/** One top-level job of gate.yml, as text. */
function job(name: string): string {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|\\n  #|$)`).exec(gate);
  expect(m, `gate.yml has a ${name} job`).not.toBeNull();
  return m![1]!;
}

const withSecurity = (entries: string) => parseTargets(BASE.replace(/\n\[\[security\.test\]\][\s\S]*$/, '\n') + entries);
const entry = (id: string, category: string, extra = '') => `\n[[security.test]]\nid = "${id}"\ncategory = "${category}"\nstatus = "incubating"\n${extra}`;

test('targets.toml lists the security tests by ID only', () => {
  const t = loadTargets().security.test;
  expect(t.length).toBe(18);
  for (const x of t) expect(Object.keys(x).sort(), x.id).toEqual(['category', 'id', 'issues', 'status']);
  expect(t.filter((x) => x.category === 'distribution').length).toBe(10);
  expect(t.filter((x) => x.category === 'leakage').length).toBe(8);
});

test('a security entry refuses any detail: a title, notes, a bad ID, a mismatched category, a duplicate', () => {
  expect(() => withSecurity(entry('SEC-D01', 'distribution'))).not.toThrow();
  expect(() => withSecurity(entry('SEC-D01', 'distribution', 'notes = ["x"]\n'))).toThrow();
  expect(() => withSecurity(entry('SEC-D01', 'distribution', 'title = "x"\n'))).toThrow();
  expect(() => withSecurity(entry('cookie-check', 'distribution'))).toThrow();
  expect(() => withSecurity(entry('SEC-D01', 'leakage'))).toThrow(/category must be distribution/);
  expect(() => withSecurity(entry('SEC-L01', 'leakage') + entry('SEC-L01', 'leakage'))).toThrow(/duplicate security test id/);
  expect(() => withSecurity(entry('SEC-D01', 'distribution', 'status_by_target = {}\n'))).toThrow();
});

test('the results payload is exactly {run_id, results: pass|fail|skip per ID}', () => {
  expect(SecurityResultsPayload.safeParse({ run_id: 5, results: { 'SEC-D01': 'pass', 'SEC-L02': 'fail', 'SEC-L03': 'skip' } }).success).toBe(true);
  for (const bad of [
    { run_id: 5, results: {}, log: 'anything' },
    { run_id: 5, results: { 'SEC-D01': 'x y z' } },
    { run_id: 5, results: { 'cookie test': 'fail' } },
    { run_id: '5', results: {} },
    { results: {} },
  ]) expect(SecurityResultsPayload.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
});

const targets2 = () => withSecurity(entry('SEC-D01', 'distribution') + entry('SEC-L01', 'leakage').replace('incubating', 'blocking'));

test('verdict: an incubating red never fails it; a blocking red does; unlisted or missing IDs are contract errors', () => {
  expect(securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'fail', 'SEC-L01': 'pass' } }).ok).toBe(true);
  const red = securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'pass', 'SEC-L01': 'fail' } });
  expect(red.ok).toBe(false);
  expect(red.blockingReds).toEqual(['SEC-L01']);
  const extra = securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'pass', 'SEC-L01': 'pass', 'SEC-D02': 'pass' } });
  expect(extra.errors).toEqual(['SEC-D02: reported, but not listed in targets.toml [[security.test]]']);
  const missing = securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'pass' } });
  expect(missing.errors).toEqual(['SEC-L01: listed in targets.toml, but the run did not report it']);
  // A blocking test that did not run is not a pass; an incubating skip is fine.
  const skipped = securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'skip', 'SEC-L01': 'skip' } });
  expect(skipped.ok).toBe(false);
  expect(skipped.blockingReds).toEqual(['SEC-L01']);
  expect(securityVerdict(targets2(), { run_id: 1, results: { 'SEC-D01': 'skip', 'SEC-L01': 'pass' } }).ok).toBe(true);
});

test('the summary shows ID, category, status and outcome only', () => {
  const s = renderSecuritySummary(securityVerdict(targets2(), { run_id: 9, results: { 'SEC-D01': 'fail', 'SEC-L01': 'pass' } }), 9);
  expect(s).toContain('| SEC-D01 | distribution | incubating | fail |');
  expect(s).toContain('| SEC-L01 | leakage | blocking | pass |');
});

test('scripts/security-results.ts: green for an incubating red, red for a contract error, never echoes a bad payload', () => {
  const all = Object.fromEntries(loadTargets().security.test.map((t) => [t.id, 'pass']));
  const run = (payload: unknown) => {
    try {
      // node itself, not `npx` (npx.cmd on Windows: execFileSync cannot start it without a shell)
      return { code: 0, out: execFileSync(process.execPath, ['--import', 'tsx', 'scripts/security-results.ts'], { cwd: ROOT, env: { ...process.env, PAYLOAD_JSON: JSON.stringify(payload), GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };
  expect(run({ run_id: 3, results: { ...all, 'SEC-L07': 'fail' } }).code).toBe(0);
  expect(run({ run_id: 3, results: { 'SEC-D01': 'pass' } }).code).toBe(1);
  for (const payload of [
    { run_id: 3, results: { 'SEC-D01': 'DETAIL-XYZ' } },
    { run_id: 3, results: { 'SEC-D01 DETAIL-XYZ': 'fail' } },
    { run_id: 3, results: {}, 'DETAIL-XYZ': 1 },
    { run_id: 'DETAIL-XYZ', results: {} },
  ]) {
    const bad = run(payload);
    expect(bad.code, JSON.stringify(payload)).toBe(1);
    expect(bad.out, JSON.stringify(payload)).not.toContain('DETAIL-XYZ');
  }
});

test('gate.yml: a security-results dispatch runs only its own job, as data, with no secret', () => {
  expect(gate).toContain("if: github.event.action != 'security-results'");
  expect(job('result')).toContain("if: always() && github.event.action != 'security-results'");
  expect(job('report')).toContain("github.event.action == 'beamtalk-artifact'");
  const r = job('security-results');
  expect(r).toContain("if: github.event_name == 'repository_dispatch' && github.event.action == 'security-results'");
  expect(r).toContain('PAYLOAD_JSON: ${{ toJSON(github.event.client_payload) }}');
  expect(r).toContain('npx tsx scripts/security-results.ts');
  expect(r).not.toContain('secrets.');
  expect(r).not.toMatch(/upload-artifact/);
  // Titled apart, so graduate.yml and triage.yml never take it for a release or nightly run, and
  // nothing from its (not yet validated) payload is in the public title.
  expect(gate).toContain("(github.event.action == 'security-results' && 'security results')");
  const runName = /^run-name: (.*)$/m.exec(gate)![1]!;
  expect(runName).not.toContain('run_id');
  expect(runName).toContain("(github.event.action != 'security-results' && (github.event.client_payload.version || github.event.client_payload.tag)) || ''");
  const triage = readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8');
  expect(triage).toContain("!startsWith(github.event.workflow_run.display_title, 'Gate · security results')");
  // ...and a manual triage of such a run is refused too.
  expect(triage).toContain('"Gate · security results"*) echo "::error::run $RUN_ID is a security results run');
});

test('gate.yml starts the private run for verified release and nightly payloads only, with one token by name', () => {
  const d = job('security-dispatch');
  expect(d).toContain('needs: resolve');
  expect(d).toContain("needs.resolve.result == 'success' && needs.resolve.outputs.superseded != 'true' && needs.resolve.outputs.skipped != 'true'");
  expect(d).toContain("(needs.resolve.outputs.channel == 'release' || needs.resolve.outputs.channel == 'nightly')");
  expect(d).toContain('permissions: {}');
  expect([...d.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])).toEqual(['UAT_SECURITY_DISPATCH_TOKEN']);
  expect(d).toContain('gh api repos/jamesc/beamtalk-uat-security/dispatches --input security-dispatch.json');
  expect(d).toMatch(/if \[ -z "\$\{GH_TOKEN:-\}" \]; then[\s\S]*?exit 0/);
  // It can never change this run's result: continue-on-error on the JOB (a timeout, too).
  expect(d).toMatch(/\n    continue-on-error: true\n/);
  expect(job('result')).not.toContain('security-dispatch');
});
