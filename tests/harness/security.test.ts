// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The private security tests' public half (BT-5320, ADR 0154 § 7): targets.toml lists them by
// ID only, the `security-results` dispatch carries only pass/fail/skip per ID, and gate.yml reads
// it as data, starts the private run for release and nightly payloads, and runs nothing else for
// a results dispatch.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySecurityGraduations, findSecurityGraduations, type SecurityNight } from '../../lib/graduation.ts';
import { planHandshake } from '../../lib/handshake.ts';
import { combineResults, renderSecuritySummary, securityGate, securityVerdict } from '../../lib/security-results.ts';
import { findCandidateRun, findSecurityRecord, securityHistory, type GateRun, type GateRunsApi } from '../../lib/security-tie.ts';
import { loadTargets, parseTargets } from '../../lib/targets.ts';
import { SecurityResultsPayload } from '../../schemas/dispatch.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const gate = readFileSync(join(ROOT, '.github', 'workflows', 'gate.yml'), 'utf8');
const BASE = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
/** The candidate's commit, echoed by the private run (BT-5433). */
const SHA = '0123456789abcdef0123456789abcdef01234567';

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
  expect(t.length).toBe(24);
  for (const x of t) expect(Object.keys(x).sort(), x.id).toEqual(['category', 'id', 'issues', 'status']);
  expect(t.filter((x) => x.category === 'distribution').length).toBe(14);
  expect(t.filter((x) => x.category === 'leakage').length).toBe(10);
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
  expect(SecurityResultsPayload.safeParse({ run_id: 5, sha: SHA, results: { 'SEC-D01': 'pass', 'SEC-L02': 'fail', 'SEC-L03': 'skip' } }).success).toBe(true);
  for (const bad of [
    { run_id: 5, sha: SHA, results: {}, log: 'anything' },
    { run_id: 5, sha: SHA, results: { 'SEC-D01': 'x y z' } },
    { run_id: 5, sha: SHA, results: { 'cookie test': 'fail' } },
    { run_id: '5', sha: SHA, results: {} },
    { sha: SHA, results: {} },
  ]) expect(SecurityResultsPayload.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
});

const targets2 = () => withSecurity(entry('SEC-D01', 'distribution') + entry('SEC-L01', 'leakage').replace('incubating', 'blocking'));

test('verdict: an incubating red never fails it; a blocking red does; unlisted or missing IDs are contract errors', () => {
  expect(securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'fail', 'SEC-L01': 'pass' } }).ok).toBe(true);
  const red = securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'pass', 'SEC-L01': 'fail' } });
  expect(red.ok).toBe(false);
  expect(red.blockingReds).toEqual(['SEC-L01']);
  const extra = securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'pass', 'SEC-L01': 'pass', 'SEC-D02': 'pass' } });
  expect(extra.errors).toEqual(['SEC-D02: reported, but not listed in targets.toml [[security.test]]']);
  const missing = securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'pass' } });
  expect(missing.errors).toEqual(['SEC-L01: listed in targets.toml, but the run did not report it']);
  // A blocking test that did not run is not a pass; an incubating skip is fine.
  const skipped = securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'skip', 'SEC-L01': 'skip' } });
  expect(skipped.ok).toBe(false);
  expect(skipped.blockingReds).toEqual(['SEC-L01']);
  expect(securityVerdict(targets2(), { run_id: 1, sha: SHA, results: { 'SEC-D01': 'skip', 'SEC-L01': 'pass' } }).ok).toBe(true);
});

test('the summary shows ID, category, status and outcome only', () => {
  const s = renderSecuritySummary(securityVerdict(targets2(), { run_id: 9, sha: SHA, results: { 'SEC-D01': 'fail', 'SEC-L01': 'pass' } }), 9);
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
  expect(run({ run_id: 3, sha: SHA, results: { ...all, 'SEC-L07': 'fail' } }).code).toBe(0);
  expect(run({ run_id: 3, sha: SHA, results: { 'SEC-D01': 'pass' } }).code).toBe(1);
  for (const payload of [
    { run_id: 3, sha: SHA, results: { 'SEC-D01': 'DETAIL-XYZ' } },
    { run_id: 3, sha: SHA, results: { 'SEC-D01 DETAIL-XYZ': 'fail' } },
    { run_id: 3, sha: SHA, results: {}, 'DETAIL-XYZ': 1 },
    { run_id: 'DETAIL-XYZ', sha: SHA, results: {} },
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
  // BT-5433: its one upload is the record the script rebuilt from the PARSED payload, nothing else.
  expect([...r.matchAll(/upload-artifact/g)].length).toBe(1);
  expect(r).toContain('RECORD_DIR: security-record');
  expect(r).toMatch(/uses: actions\/upload-artifact@[0-9a-f]{40} # v7[.\d]*\n\s+with:\n\s+name: security-results\n\s+path: security-record\/security-results.json\n/);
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

// ─── BT-5433: the results are tied to their candidate by its sha ───────────────────────────────

test('the results payload carries the candidate sha: required, a git sha, nothing else added', () => {
  expect(SecurityResultsPayload.safeParse({ run_id: 5, sha: SHA, results: {} }).success).toBe(true);
  expect(SecurityResultsPayload.safeParse({ run_id: 5, sha: 'abc1234', results: {} }).success).toBe(true);
  for (const bad of [
    { run_id: 5, results: { 'SEC-D01': 'pass' } }, // the old shape: no sha, nothing to tie it to
    { run_id: 5, sha: 'DETAIL XYZ', results: {} },
    { run_id: 5, sha: SHA.toUpperCase(), results: {} },
    { run_id: 5, sha: 'abc', results: {} },
    { run_id: 5, sha: 1234567, results: {} },
    { run_id: 5, sha: SHA, version: '0.7.0', results: {} },
  ]) expect(SecurityResultsPayload.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
});

test('scripts/security-results.ts records exactly {run_id, sha, results} from the parsed payload, and nothing for a bad one', () => {
  const all = Object.fromEntries(loadTargets().security.test.map((t) => [t.id, 'pass']));
  const dir = mkdtempSync(join(tmpdir(), 'sec-record-'));
  const run = (payload: unknown) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--import', 'tsx', 'scripts/security-results.ts'], { cwd: ROOT, env: { ...process.env, PAYLOAD_JSON: JSON.stringify(payload), GITHUB_STEP_SUMMARY: '', RECORD_DIR: dir }, encoding: 'utf8' }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };
  try {
    // A blocking-free red still records (the handshake and graduation need the reds too).
    const ok = run({ results: { ...all, 'SEC-L07': 'fail' }, sha: SHA, run_id: 3 });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`## Security results for ${SHA} (private run 3)`);
    const rec = readFileSync(join(dir, 'security-results.json'), 'utf8');
    expect(Object.keys(JSON.parse(rec))).toEqual(['run_id', 'sha', 'results']);
    expect(JSON.parse(rec)).toEqual({ run_id: 3, sha: SHA, results: { ...all, 'SEC-L07': 'fail' } });
    rmSync(join(dir, 'security-results.json'));
    for (const payload of [{ run_id: 3, results: all }, { run_id: 3, sha: 'DETAIL-XYZ', results: all }, { run_id: 3, sha: SHA, results: all, 'DETAIL-XYZ': 1 }]) {
      const bad = run(payload);
      expect(bad.code, JSON.stringify(payload)).toBe(1);
      expect(bad.out).not.toContain('DETAIL-XYZ');
      expect(() => readFileSync(join(dir, 'security-results.json')), JSON.stringify(payload)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const blocking = () => withSecurity(entry('SEC-D01', 'distribution') + entry('SEC-L01', 'leakage').replace('incubating', 'blocking'));
const incubatingOnly = () => withSecurity(entry('SEC-D01', 'distribution') + entry('SEC-L01', 'leakage'));
const rec = (results: Record<string, 'pass' | 'fail' | 'skip'>, sha = SHA) => ({ run_id: 7, sha, results });

test('securityGate: gates only once a test is blocking; absent or another sha is inconclusive, a red is failure', () => {
  expect(securityGate(incubatingOnly(), undefined, SHA).gating).toBe(false);
  expect(securityGate(incubatingOnly(), rec({ 'SEC-D01': 'fail', 'SEC-L01': 'fail' }), SHA).gating).toBe(false);
  expect(securityGate(blocking(), undefined, SHA)).toMatchObject({ gating: true, result: 'inconclusive' });
  expect(securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'pass' }, 'f'.repeat(40)), SHA)).toMatchObject({ gating: true, result: 'inconclusive' });
  expect(securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'fail' }), SHA)).toMatchObject({ result: 'failure' });
  expect(securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'skip' }), SHA)).toMatchObject({ result: 'failure' });
  expect(securityGate(blocking(), rec({ 'SEC-D01': 'pass' }), SHA)).toMatchObject({ result: 'failure' }); // a blocking ID not reported
  expect(securityGate(blocking(), rec({ 'SEC-D01': 'fail', 'SEC-L01': 'pass' }), SHA)).toMatchObject({ gating: true, result: 'success' });
  const g = (result: 'success' | 'failure' | 'inconclusive') => ({ gating: true, result, why: '' });
  expect(combineResults('success', g('success'))).toBe('success');
  expect(combineResults('success', g('inconclusive'))).toBe('inconclusive');
  expect(combineResults('inconclusive', g('failure'))).toBe('failure');
  expect(combineResults('failure', g('success'))).toBe('failure');
  expect(combineResults('success', { gating: false, why: '' })).toBe('success');
});

const candidate = (channel = 'release', sha = SHA) => ({
  channel,
  version: '0.7.0',
  tag: 'v0.7.0',
  sha,
  otp: { 'min-major': 27, 'max-major': 28 },
  assets: { 'install.sh': 'b'.repeat(64) },
});

test('the release handshake folds the security verdict in: a success without results is inconclusive', () => {
  const plan = (p: unknown, result: string, security?: ReturnType<typeof securityGate>) =>
    planHandshake({ eventName: 'repository_dispatch', action: 'beamtalk-artifact', payload: p, result, runId: 11, runConclusion: result === 'success' ? 'success' : 'failure', security });
  const absent = plan(candidate(), 'success', securityGate(blocking(), undefined, SHA));
  expect(absent.dispatch?.client_payload.result).toBe('inconclusive');
  expect(absent.status?.state).toBe('error');
  expect(absent.note).toMatch(/no security results/);
  expect(plan(candidate(), 'success', securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'fail' }), SHA)).dispatch?.client_payload.result).toBe('failure');
  expect(plan(candidate(), 'success', securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'pass' }), SHA)).dispatch?.client_payload.result).toBe('success');
  expect(plan(candidate(), 'failure', securityGate(blocking(), rec({ 'SEC-D01': 'pass', 'SEC-L01': 'pass' }), SHA)).dispatch?.client_payload.result).toBe('failure');
  // While every security test is incubating nothing changes.
  expect(plan(candidate(), 'success', securityGate(incubatingOnly(), undefined, SHA)).dispatch?.client_payload.result).toBe('success');
  // A nightly is never promoted: its status is the gate's alone.
  expect(plan(candidate('nightly'), 'success', securityGate(blocking(), undefined, SHA)).status?.state).toBe('success');
});

const T = (id: number) => new Date(Date.UTC(2026, 11, 1) + id * 60_000).toISOString();
/** A fake Gate runs API: runs newest first, artifacts per run, JSON per (run, artifact). */
function fakeApi(runs: (Partial<GateRun> & { id: number; display_title: string; files?: Record<string, unknown>; expired?: string[] })[]): GateRunsApi & { reads: string[] } {
  const reads: string[] = [];
  // created_at follows the id: a higher id is a newer run.
  const full: GateRun[] = runs.map((r) => ({ event: 'repository_dispatch', head_branch: 'main', conclusion: 'success', run_attempt: 1, created_at: T(r.id), ...r }));
  return {
    reads,
    async runs(page) {
      return page === 1 ? full : [];
    },
    async artifacts(id, page) {
      const r = runs.find((x) => x.id === id)!;
      return page === 1 ? Object.keys(r.files ?? {}).map((name) => ({ name, expired: r.expired?.includes(name) ?? false })) : [];
    },
    async readJson(id, artifact) {
      reads.push(`${id}/${artifact}`);
      return runs.find((x) => x.id === id)!.files![artifact];
    },
    // BT-5766: the real one reads it only on its attempt's record (tests/harness/provenance-followup.test.ts).
    async readHandshakeInput(id, attempt) {
      reads.push(`${id}/handshake-input-${attempt}`);
      return runs.find((x) => x.id === id)!.files![`handshake-input-${attempt}`];
    },
  };
}
const secRun = (id: number, record: unknown, extra: Partial<GateRun> = {}) => ({ id, display_title: 'Gate · security results · ', files: { 'security-results': record }, ...extra });
const gateRun = (id: number, title: string, payload: unknown, result = 'success', extra: Partial<GateRun> = {}) => ({ id, display_title: title, files: { 'handshake-input-1': { event_name: 'repository_dispatch', action: 'beamtalk-artifact', result, payload } }, ...extra });

test('findSecurityRecord: the newest recorded results for the sha; foreign, malformed, expired, cancelled or off-main runs never count', async () => {
  const OTHER = 'f'.repeat(40);
  const api = fakeApi([
    secRun(10, rec({ 'SEC-D01': 'pass' }, OTHER)),
    secRun(9, { run_id: 7, sha: SHA, results: { 'SEC-D01': 'pass' }, log: 'x' }), // not the contract
    secRun(8, rec({ 'SEC-D01': 'pass' }), { conclusion: 'cancelled' }),
    secRun(7, rec({ 'SEC-D01': 'pass' }), { head_branch: 'evil' }),
    secRun(6, rec({ 'SEC-D01': 'pass' }), { event: 'workflow_dispatch' }),
    { ...secRun(5, rec({ 'SEC-D01': 'pass' })), expired: ['security-results'] },
    { ...secRun(4, rec({ 'SEC-D01': 'pass' })), display_title: 'Gate · release · 0.7.0' },
    secRun(3, rec({ 'SEC-D01': 'fail' }), { conclusion: 'failure' }),
    secRun(2, rec({ 'SEC-D01': 'pass' })),
  ]);
  const found = await findSecurityRecord(api, SHA, T(1));
  expect(found).toEqual({ runId: 3, createdAt: T(3), record: rec({ 'SEC-D01': 'fail' }) });
  expect(api.reads).toEqual(['10/security-results', '9/security-results', '3/security-results']);
  expect(await findSecurityRecord(api, 'a'.repeat(40), T(1))).toBeUndefined();
  // Results recorded before the candidate's run was created are another bundle's (a nightly on
  // the same commit): never this candidate's.
  expect(await findSecurityRecord(api, SHA, T(4))).toBeUndefined();
  expect((await findSecurityRecord(api, SHA, T(3)))?.runId).toBe(3);
});

test('findCandidateRun: the newest decided release run whose payload has the sha, never a nightly', async () => {
  const api = fakeApi([
    gateRun(20, 'Gate · nightly · 0.7.0-nightly.1', { ...candidate('nightly') }),
    gateRun(19, 'Gate · release · 0.7.1', candidate('release', 'e'.repeat(40))),
    gateRun(18, 'Gate · release · 0.7.0', candidate(), 'success', { conclusion: 'cancelled' }),
    gateRun(17, 'Gate · release · 0.7.0', { ...candidate(), assets: {} }), // malformed payload
    gateRun(16, 'Gate · release · 0.7.0', candidate(), 'failure', { conclusion: 'failure' }),
    gateRun(15, 'Gate · release · 0.7.0', candidate()),
  ]);
  const c = await findCandidateRun(api, SHA, T(30));
  expect(c?.runId).toBe(16);
  expect(c?.createdAt).toBe(T(16));
  expect(c?.conclusion).toBe('failure');
  expect(c?.input.result).toBe('failure');
  expect(await findCandidateRun(api, 'a'.repeat(40), T(30))).toBeUndefined();
  // A candidate created after the results did not ask for them.
  expect((await findCandidateRun(api, SHA, T(15)))?.runId).toBe(15);
  expect(await findCandidateRun(api, SHA, T(14))).toBeUndefined();
});

test('securityHistory: each nightly with ITS OWN private results, by sha and time; skipped nights are not nights, unreadable ones are red', async () => {
  const s = (n: number) => n.toString(16).padStart(40, '0');
  const api = fakeApi([
    gateRun(60, 'Gate · nightly · n4', candidate('nightly', s(4))), // results not in yet
    secRun(58, rec({ 'SEC-D01': 'pass' }, s(3))), // a private re-run for night 55: its first word counts
    secRun(56, rec({ 'SEC-D01': 'fail' }, s(3))),
    gateRun(55, 'Gate · nightly · n3b', candidate('nightly', s(3))), // the same commit as night 52
    secRun(53, rec({ 'SEC-D01': 'pass' }, s(3))),
    gateRun(52, 'Gate · nightly · n3a', candidate('nightly', s(3))),
    gateRun(51, 'Gate · nightly · skip', candidate('nightly', s(9)), 'skipped'),
    { id: 50, display_title: 'Gate · nightly · died', conclusion: 'failure' },
    secRun(47, rec({ 'SEC-D01': 'pass' }, s(1))),
    secRun(45, rec({ 'SEC-D01': 'pass' }, s(1))), // before night 46: not its own
    gateRun(46, 'Gate · nightly · n1', candidate('nightly', s(1))),
  ]);
  expect(await securityHistory(api, 10)).toEqual([
    { runId: 60, sha: s(4), results: undefined },
    // Two nights on one commit never share a private run, and a later pass never hides a fail.
    { runId: 55, sha: s(3), results: { 'SEC-D01': 'fail' } },
    { runId: 52, sha: s(3), results: { 'SEC-D01': 'pass' } },
    { runId: 50 },
    { runId: 46, sha: s(1), results: { 'SEC-D01': 'pass' } },
  ]);
});

test('securityHistory: a skipped night does not cut short the window of the night before it', async () => {
  const s = (n: number) => n.toString(16).padStart(40, '0');
  const api = fakeApi([
    gateRun(30, 'Gate · nightly · a', candidate('nightly', s(2))),
    secRun(25, rec({ 'SEC-D01': 'pass' }, s(1))), // night 10's slow private run, after the skipped night
    gateRun(20, 'Gate · nightly · skip', candidate('nightly', s(9)), 'skipped'),
    gateRun(10, 'Gate · nightly · b', candidate('nightly', s(1))),
  ]);
  expect(await securityHistory(api, 10)).toEqual([
    { runId: 30, sha: s(2), results: undefined },
    { runId: 10, sha: s(1), results: { 'SEC-D01': 'pass' } },
  ]);
});

test('securityGate counts what a gate result counts: an incubating test not reported yet never fails a release', () => {
  expect(securityGate(blocking(), rec({ 'SEC-L01': 'pass' }), SHA)).toMatchObject({ result: 'success' }); // SEC-D01 is incubating
  expect(securityGate(blocking(), rec({ 'SEC-L01': 'pass', 'SEC-D01': 'pass', 'SEC-D09': 'pass' }), SHA)).toMatchObject({ result: 'failure' }); // unlisted
});

test('a security graduation keeps the rest of the status line', () => {
  const text = BASE.replace(/(id = "SEC-D02"\ncategory = "distribution"\n)status = "incubating"/, '$1status = "incubating" # kept');
  expect(text).toContain('status = "incubating" # kept');
  expect(applySecurityGraduations(text, ['SEC-D02'])).toContain('status = "blocking" # kept');
});

test('graduation: 10 consecutive green nightlies by sha make a security test blocking; pending newest nights wait', () => {
  const text = BASE;
  const ids = loadTargets().security.test.filter((t) => t.status === 'incubating').map((t) => t.id);
  const green = (i: number): SecurityNight => ({ runId: i, sha: i.toString(16).padStart(40, '0'), results: Object.fromEntries(ids.map((id) => [id, 'pass'])) });
  const ten = Array.from({ length: 10 }, (_, i) => green(100 - i));
  expect(findSecurityGraduations(text, ten).sort()).toEqual([...ids].sort());
  expect(findSecurityGraduations(text, ten.slice(0, 9))).toEqual([]);
  // The newest night's results have not arrived: pending, not red; but then only 9 count.
  expect(findSecurityGraduations(text, [{ runId: 200, sha: 'a'.repeat(40) }, ...ten.slice(0, 9)])).toEqual([]);
  expect(findSecurityGraduations(text, [{ runId: 200, sha: 'a'.repeat(40) }, ...ten]).length).toBe(ids.length);
  // A night without results behind newer ones that have them, a red night, a fail or a skip breaks it.
  const broken = (n: SecurityNight) => findSecurityGraduations(text, [...ten.slice(0, 4), n, ...ten.slice(4, 9)]);
  expect(broken({ runId: 1, sha: 'b'.repeat(40) })).toEqual([]);
  expect(broken({ runId: 1 })).toEqual([]);
  const one = ids[0]!;
  expect(broken({ ...green(1), results: { ...green(1).results, [one]: 'fail' } })).not.toContain(one);
  expect(broken({ ...green(1), results: { ...green(1).results, [one]: 'skip' } })).not.toContain(one);
  const out = applySecurityGraduations(text, ['SEC-D02']);
  expect(parseTargets(out).security.test.find((t) => t.id === 'SEC-D02')!.status).toBe('blocking');
  expect(parseTargets(out).security.test.filter((t) => t.status === 'blocking').map((t) => t.id)).toEqual(['SEC-D02']);
  expect(out.split('\n').length).toBe(text.split('\n').length);
  expect(() => applySecurityGraduations(text, ['SEC-D99'])).toThrow(/no \[\[security.test\]\] block/);
});

test('graduate.ts counts the security tests by sha; handshake.yml ties the results before it plans', () => {
  const g = readFileSync(join(ROOT, 'scripts', 'governance', 'graduate.ts'), 'utf8');
  expect(g).toContain('findSecurityGraduations(text, nights)');
  expect(g).toContain('applySecurityGraduations(applyGraduations(text, grads), secGrads)');
  const h = readFileSync(join(ROOT, '.github', 'workflows', 'handshake.yml'), 'utf8');
  const tie = h.indexOf('- name: Tie the security results to the candidate');
  expect(tie).toBeGreaterThan(h.indexOf('- name: Download the run\'s handshake input'));
  expect(tie).toBeLessThan(h.indexOf('- name: Plan the status and the dispatch'));
  expect(h).toContain('run: npx tsx scripts/handshake-security.ts');
  expect(h).toContain("if: steps.tie.outputs.found == 'true'");
  expect(h).toContain('SECURITY_RECORD: handshake-in/security.json');
  expect(h).toContain('RUN_CREATED_AT: ${{ github.event.workflow_run.created_at }}');
  const tieScript = readFileSync(join(ROOT, 'scripts', 'handshake-security.ts'), 'utf8');
  // No API call while nothing gates; the candidate's run bounds which results are its own.
  expect(tieScript.indexOf('} else if (!gating) {')).toBeLessThan(tieScript.indexOf('await readSecurityRecord(api, runId)'));
  expect(tieScript).toContain('findSecurityRecord(api, payload.data.sha, runCreatedAt)');
  expect(tieScript).toContain('findSecurityRecord(api, record.sha, candidate.createdAt)');
  expect(h).toContain('CANDIDATE_RUN_ID: ${{ steps.tie.outputs.run_id }}');
  expect(h).toContain('CANDIDATE_CONCLUSION: ${{ steps.tie.outputs.conclusion }}');
  expect(h).toContain('actions/runs/${{ steps.plan.outputs.run_id }}');
  // Still only the beamtalk token (or the gate App's key that mints a narrower one, BT-5716), and
  // nothing from the private repository.
  expect(new Set([...h.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))).toEqual(new Set(['GITHUB_TOKEN', 'BEAMTALK_STATUS_TOKEN', 'BEAMTALK_GATE_APP_KEY']));
  const sh = readFileSync(join(ROOT, 'scripts', 'handshake.ts'), 'utf8');
  expect(sh).toContain('securityGate(loadTargets(), record, payload.data.sha)');
  expect(sh).toContain('SecurityResultsPayload.parse(');
});
