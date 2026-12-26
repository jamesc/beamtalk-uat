// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// uat's half of the promotion handshake (ADR 0154 § 10 step 3, BT-5314): what a decided
// gate run sends back to jamesc/beamtalk, and the gate.yml wiring that sends it.

import { expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planHandshake, STATUS_CHANNELS } from '../../lib/handshake.ts';
import { buildJ9Matrix, buildMatrix, inputFromEvent, resolve } from '../../lib/resolve.ts';
import { loadTargets } from '../../lib/targets.ts';
import { UatGatePayload } from '../../schemas/index.ts';
import { FakeSource, sha } from './fake-source.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const gate = readFileSync(join(ROOT, '.github', 'workflows', 'gate.yml'), 'utf8');

/** One top-level job of gate.yml, as text (from `  <name>:` to the next job). */
function job(name: string): string {
  // Up to the next job, or the comment block that heads it.
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|\\n  #|$)`).exec(gate);
  expect(m, `gate.yml has a ${name} job`).not.toBeNull();
  return m![1]!;
}

const IDE = `ghcr.io/jamesc/beamtalk-ide@sha256:${'c'.repeat(64)}`;
const payload = (channel: string, extra: object = {}) => ({
  channel,
  version: channel === 'release' ? '0.7.0' : '0.7.0-nightly.20261130',
  tag: channel === 'release' ? 'v0.7.0' : channel,
  sha: '0123456789abcdef0123456789abcdef01234567',
  otp: { 'min-major': 27, 'max-major': 28 },
  assets: { 'beamtalk-0.7.0-linux-x86_64.tar.gz': 'a'.repeat(64), 'install.sh': 'b'.repeat(64) },
  ...extra,
});
/** The run concludes `success` exactly when the result is success (gate.yml's result job). */
const plan = (p: unknown, result: string, action = 'beamtalk-artifact', eventName = 'repository_dispatch', runConclusion = result === 'success' ? 'success' : 'failure') =>
  planHandshake({ eventName, action, payload: p, result, runId: 46453033284, runConclusion });

test('a release candidate: uat/release/<version> status and a uat-gate dispatch with exactly the seven fields', () => {
  const pl = plan(payload('release', { ide_image: IDE }), 'success');
  expect(pl.sha).toBe('0123456789abcdef0123456789abcdef01234567');
  expect(pl.status).toEqual({ context: 'uat/release/0.7.0', state: 'success', description: expect.stringContaining('passed') });
  expect(pl.dispatch?.event_type).toBe('uat-gate');
  expect(pl.dispatch?.client_payload).toEqual({
    tag: 'v0.7.0',
    sha: '0123456789abcdef0123456789abcdef01234567',
    version: '0.7.0',
    assets: { 'beamtalk-0.7.0-linux-x86_64.tar.gz': 'a'.repeat(64), 'install.sh': 'b'.repeat(64) },
    ide_image: IDE,
    result: 'success',
    run_id: 46453033284,
  });
  expect(Object.keys(pl.dispatch!.client_payload).sort()).toEqual(['assets', 'ide_image', 'result', 'run_id', 'sha', 'tag', 'version']);
});

test('ide_image is null when the payload omits it, so the key always exists', () => {
  const p = plan(payload('release'), 'failure').dispatch!.client_payload;
  expect(p.ide_image).toBeNull();
  expect('ide_image' in JSON.parse(JSON.stringify(p))).toBe(true);
});

test('failure and inconclusive are sent as such, with statuses failure and error', () => {
  expect(plan(payload('release'), 'failure')).toMatchObject({ status: { state: 'failure' }, dispatch: { client_payload: { result: 'failure' } } });
  expect(plan(payload('release'), 'inconclusive')).toMatchObject({ status: { state: 'error' }, dispatch: { client_payload: { result: 'inconclusive' } } });
});

test('a missing or garbled gate result is sent as inconclusive, never as success', () => {
  for (const r of ['', 'pass', 'SUCCESS', 'cancelled']) {
    const pl = plan(payload('release'), r);
    expect(pl.dispatch?.client_payload.result, r).toBe('inconclusive');
    expect(pl.status?.state, r).toBe('error');
  }
});

test('success is sent only for a run that concluded success; a cancelled run sends nothing', () => {
  const pl = plan(payload('release'), 'success', 'beamtalk-artifact', 'repository_dispatch', 'failure');
  expect(pl.dispatch?.client_payload.result).toBe('inconclusive');
  expect(pl.status?.state).toBe('error');
  expect(pl.note).toMatch(/concluded failure/);
  for (const c of ['cancelled', 'skipped', 'timed_out', '']) {
    expect(plan(payload('nightly'), 'inconclusive', 'beamtalk-artifact', 'repository_dispatch', c).skip, c).toBeTruthy();
  }
});

test('a malformed payload sends nothing and is reported as an error, not thrown', () => {
  const pl = plan({ ...payload('release'), sha: 'not-a-sha' }, 'failure');
  expect(pl.error).toMatch(/payload is malformed.*sha/);
  expect(pl.status).toBeUndefined();
  expect(pl.dispatch).toBeUndefined();
  expect(plan({ ...payload('release'), ide_image: null }, 'failure').error).toMatch(/ide_image/);
});

test('a nightly posts its status and sends no dispatch; edge leaves uat/edge to edge-hourly', () => {
  expect(STATUS_CHANNELS).toEqual(['release', 'nightly']);
  const n = plan(payload('nightly'), 'success');
  expect(n.status?.context).toBe('uat/nightly/0.7.0-nightly.20261130');
  expect(n.dispatch).toBeUndefined();
  expect(plan(payload('edge'), 'success').skip).toBeTruthy();
});

test('superseded and skipped runs, the legacy dispatch, manual and weekly runs send nothing', () => {
  expect(plan(payload('release'), 'superseded').skip).toBeTruthy();
  expect(plan(payload('nightly'), 'skipped').skip).toBeTruthy();
  expect(plan({ version: '0.7.0', tag: 'v0.7.0' }, 'success', 'beamtalk-release').skip).toBeTruthy();
  expect(plan({}, 'success', '', 'workflow_dispatch').skip).toBeTruthy();
  expect(plan({}, 'success', '', 'schedule').skip).toBeTruthy();
});

test('the uat-gate payload schema is strict: no extra keys, a real sha256 per asset', () => {
  const ok = plan(payload('release'), 'success').dispatch!.client_payload;
  expect(() => UatGatePayload.parse({ ...ok, extra: 1 })).toThrow();
  expect(() => UatGatePayload.parse({ ...ok, assets: { 'x.tar.gz': 'nope' } })).toThrow();
  expect(() => UatGatePayload.parse({ ...ok, result: 'pass' })).toThrow();
  expect(() => UatGatePayload.parse({ ...ok, run_id: '46453033284' })).toThrow();
  expect(plan(payload('release', { assets: { '../evil': 'a'.repeat(64) } }), 'success').error).toMatch(/assets.*Invalid key/);
});

test("a release candidate runs every [[leg]] of targets.toml (every target and OTP role) and J9, on the payload's assets", async () => {
  const targets = loadTargets();
  const files: Record<string, Buffer> = { 'install.sh': Buffer.from('#!/bin/sh\n') };
  for (const t of Object.keys(targets.targets)) {
    files[`beamtalk-0.7.0-${t}.${t.startsWith('windows') ? 'zip' : 'tar.gz'}`] = Buffer.from(`toolchain for ${t}`);
  }
  const src = new FakeSource({ 'v0.7.0': files }, 'v0.7.0');
  const assets = Object.fromEntries(Object.entries(files).map(([n, b]) => [n, sha(b)]));
  const dir = mkdtempSync(join(tmpdir(), 'uat-handshake-'));
  try {
    const m = await resolve(inputFromEvent({ eventName: 'repository_dispatch', eventAction: 'beamtalk-artifact', payload: payload('release', { assets }) }), src, dir);
    expect(Object.fromEntries(Object.entries(m.assets).map(([n, a]) => [n, a.sha256]))).toEqual(assets);
    const legs = buildMatrix(m, targets);
    const want = targets.leg.filter((l) => l.channels.includes('release')).flatMap((l) => Array.from({ length: l.shards }, (_, i) => `${l.target}/${l.otp}/${i + 1}`));
    expect(want.length).toBe(targets.leg.reduce((n, l) => n + l.shards, 0)); // every declared leg is a release leg
    expect(legs.map((l) => `${l.target}/${l.otp_role}/${l.shard}`).sort()).toEqual(want.sort());
    expect(buildJ9Matrix(m, 'release', targets).length).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gate.yml: the result job decides from every leg and J9, and is green only on success', () => {
  const r = job('result');
  // ...and perf (BT-5321): perf.yml's report verdict feeds the result like J9's.
  expect(r).toMatch(/needs: \[resolve, gate, j9-report, perf, security-dispatch\]/);
  expect(r).toContain('PERF_VERDICT: ${{ needs.perf.outputs.verdict }}');
  expect(r).toContain('PERF_REPORT: ${{ needs.perf.result }}');
  expect(r).toContain('if: always()');
  expect(r).toContain('npx tsx scripts/gate-verdict.ts');
  // BT-5716: the legs' raw reports, evaluated here; no leg's own gate result is read.
  expect(r).toContain('pattern: leg-report-*');
  expect(r).not.toContain('pattern: gate-result-');
  expect(r).toContain('result: ${{ steps.verdict.outputs.result }}');
  expect(r).toMatch(/success\|superseded\|skipped\)/);
  expect(r).not.toContain('secrets.');
});

test('gate.yml hands the result to handshake.yml as data; only the legacy report job holds the beamtalk token', () => {
  const r = job('result');
  expect(r).toContain('name: handshake-input-${{ github.run_attempt }}');
  expect(r).toContain("if: always() && github.event_name == 'repository_dispatch' && github.event.action == 'beamtalk-artifact'");
  expect(r).toContain('RESULT: ${{ steps.verdict.outputs.result }}');
  expect(gate).not.toMatch(/\n  handshake:\n/);
  // Only the legacy `report` job (the old `uat-gate` status, kept until promote.yml reads the
  // dispatch) holds the beamtalk token, and its post cannot turn a passed run red.
  for (const j of ['resolve', 'gate', 'j9', 'j9-report', 'result']) expect(job(j), j).not.toContain('BEAMTALK_STATUS_TOKEN');
  expect(job('report')).toMatch(/- name: Post the commit status on the beamtalk tag\n\s+continue-on-error: true/);
  expect(job('report')).toContain('needs: [resolve, result]');
  // No secret ever reaches a job that ran third-party code (ADR § 7).
  expect(job('j9')).not.toContain('secrets');
});

test('handshake.yml: after the Gate run completes, main only, one token by name, status never blocks the dispatch', () => {
  const h = readFileSync(join(ROOT, '.github', 'workflows', 'handshake.yml'), 'utf8');
  expect(h).toMatch(/workflow_run:\n\s+workflows: \[Gate\]\n\s+types: \[completed\]/);
  expect(h).toContain("github.event.workflow_run.event == 'repository_dispatch'");
  expect(h).toContain("github.event.workflow_run.head_branch == 'main'");
  expect(h).toContain('github.event.workflow_run.head_repository.full_name == github.repository');
  // A cancelled run (superseded, a newer nightly) sends nothing.
  expect(h).toContain(`contains(fromJSON('["success","failure"]'), github.event.workflow_run.conclusion)`);
  // The newest input at or before the completed attempt (a re-run may not re-run `result`):
  // lib/handshake.ts findHandshakeAttempt, over every page (tested above).
  expect(h).toContain('--name "handshake-input-${FOUND_ATTEMPT}"');
  expect(h).toContain('RUN_CONCLUSION: ${{ github.event.workflow_run.conclusion }}');
  expect(h).toMatch(/^permissions: \{\}$/m);
  // BT-5716: a short-lived token of the gate's GitHub App when it is configured, else the one
  // token, BEAMTALK_STATUS_TOKEN (owner decision), for the status and the dispatch.
  expect(new Set([...h.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))).toEqual(new Set(['GITHUB_TOKEN', 'BEAMTALK_STATUS_TOKEN', 'BEAMTALK_GATE_APP_KEY']));
  expect(h).toContain('gh api -X POST repos/jamesc/beamtalk/dispatches --input handshake/dispatch.json');
  expect(h).toContain('BEAMTALK_STATUS_TOKEN is not set; not posting');
  expect(h).toContain('BEAMTALK_STATUS_TOKEN is not set; not sending uat-gate');
  expect(h).toContain('token lacks Contents: write on jamesc/beamtalk');
  // Display only: the status step cannot fail the job, so it cannot hold back a promotion.
  expect(/- name: Post uat\/<channel>\/<version>[^\n]*\n\s+if: [^\n]+\n\s+continue-on-error: true/.test(h)).toBe(true);
  // The legacy `uat-gate` commit status stays with gate.yml's `report` job until promote.yml reads the dispatch.
  expect(h).not.toContain('context="uat-gate"');
});

test('a re-run of failed jobs installs from the run artifact resolve made (its attempt, not the re-run\'s)', () => {
  // `gh run rerun --failed` (triage.yml, `infra`) does not re-run a green resolve, so the
  // artifact keeps resolve's attempt in its name; legs must not rebuild it from theirs.
  // edge-hourly.yml downloads it for its J6 leg (BT-5322); j9.yml gets it as an input (below).
  for (const [f, downloadsHere] of [['gate.yml', true], ['fast-set.yml', true], ['edge-hourly.yml', true], ['post-promotion.yml', true]] as const) {
    const y = readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
    expect(y, `${f}: resolve outputs the artifact name`).toContain('      artifact: beamtalk-artifact-${{ github.run_id }}-${{ github.run_attempt }}\n');
    const downloads = y.split(/\n(?=\s+- (?:name|uses):)/).filter((b) => b.includes('actions/download-artifact') && /beamtalk-artifact|outputs\.artifact/.test(b));
    expect(downloads.length > 0, `${f}: downloads the run artifact itself`).toBe(downloadsHere);
    for (const b of downloads) expect(b, f).toContain('name: ${{ needs.resolve.outputs.artifact }}');
  }
  for (const f of ['gate.yml', 'edge-hourly.yml']) {
    const y = readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
    expect(y, `${f}: j9.yml gets resolve's artifact`).toMatch(/uses: \.\/\.github\/workflows\/j9\.yml\n\s+with:\n(?:\s+.*\n)*?\s+artifact: \$\{\{ needs\.resolve\.outputs\.artifact \}\}/);
  }
});

// ── BT-5385: the handshake-input lookup must not miss its input past page 1 ──

test('findHandshakeAttempt pages past the first 100 artifacts, and fails loudly on a runaway listing', async () => {
  const { findHandshakeAttempt } = await import('../../lib/handshake.ts');
  const filler = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ name: `report-${from + i}`, expired: false }));
  const pages: Array<Array<{ name: string; expired: boolean }>> = [
    filler(100, 0),
    filler(100, 100),
    [...filler(10, 200), { name: 'handshake-input-1', expired: false }, { name: 'handshake-input-2', expired: false }, { name: 'handshake-input-3', expired: false }],
  ];
  const seen: number[] = [];
  const fetchPage = async (page: number) => {
    seen.push(page);
    return pages[page - 1] ?? [];
  };
  // Attempt 2 completed: the newest input at or before it, found on page 3.
  expect(await findHandshakeAttempt(fetchPage, 2)).toBe(2);
  expect(seen).toEqual([1, 2, 3]);
  // An expired artifact and a later attempt's input are ignored; no input at all is `undefined`.
  expect(await findHandshakeAttempt(async (p) => (p === 1 ? [{ name: 'handshake-input-1', expired: true }, { name: 'handshake-input-5', expired: false }] : []), 2)).toBeUndefined();
  // A listing that never ends is an error, not "nothing to send".
  await expect(findHandshakeAttempt(async () => filler(100, 0), 1)).rejects.toThrow(/more than/);
});

test('handshake.yml looks its input up through the paginating script, not one page of 100', () => {
  const h = readFileSync(join(ROOT, '.github', 'workflows', 'handshake.yml'), 'utf8');
  expect(h).toContain('npx tsx scripts/handshake-lookup.ts');
  expect(h).not.toContain('artifacts?per_page=100"');
});

test('the legacy report job reads the verdict output and maps every value explicitly', () => {
  const r = job('report');
  expect(r).toContain('GATE_RESULT: ${{ needs.result.outputs.result }}');
  expect(r).not.toContain('needs.result.result');
  for (const v of ['success)', 'failure)', 'inconclusive)', 'superseded|skipped)']) expect(r).toContain(v);
});

test('ci.yml gate-edge runs the whole suite, so it says so (BEAMTALK_UAT_COMPLETE)', () => {
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const g = ci.slice(ci.indexOf('\n  gate-edge:'));
  expect(g).toContain("BEAMTALK_UAT_COMPLETE: 'true'");
  // ...and scopes "did not run" to the projects it runs, as gate.yml does.
  expect(g).toContain('BEAMTALK_UAT_TEST_DIRS: smoke,cli,journeys,editors');
  expect(g).not.toMatch(/--shard|--grep(?!-invert @thirdparty)/);
});
