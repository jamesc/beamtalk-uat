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
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`).exec(gate);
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
const plan = (p: object, result: string, action = 'beamtalk-artifact', eventName = 'repository_dispatch') =>
  planHandshake({ eventName, action, payload: p, result, runId: 46453033284 });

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
  expect(() => plan(payload('release', { assets: { '../evil': 'a'.repeat(64) } }), 'success')).toThrow();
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
  expect(r).toMatch(/needs: \[resolve, gate, j9-report\]/);
  expect(r).toContain('if: always()');
  expect(r).toContain('npx tsx scripts/gate-verdict.ts');
  expect(r).toContain('pattern: gate-result-*-otp*');
  expect(r).toContain('result: ${{ steps.verdict.outputs.result }}');
  expect(r).toMatch(/success\|superseded\|skipped\)/);
  expect(r).not.toContain('secrets.');
});

test('gate.yml: the handshake job reads its one token by name, only for beamtalk-artifact, and skips without it', () => {
  const h = job('handshake');
  expect(h).toMatch(/needs: \[resolve, result\]/);
  expect(h).toContain("if: always() && github.event_name == 'repository_dispatch' && github.event.action == 'beamtalk-artifact'");
  expect(h).toMatch(/permissions:\n\s+contents: read\n/);
  expect(h).toContain('RESULT: ${{ needs.result.outputs.result }}');
  // Owner decision: one token, BEAMTALK_STATUS_TOKEN, for the status and the dispatch.
  expect(new Set([...h.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))).toEqual(new Set(['BEAMTALK_STATUS_TOKEN']));
  expect(h).toContain('gh api -X POST repos/jamesc/beamtalk/dispatches --input handshake/dispatch.json');
  expect(h).toContain('BEAMTALK_STATUS_TOKEN is not set; not posting');
  expect(h).toContain('BEAMTALK_STATUS_TOKEN is not set; not sending uat-gate');
  expect(h).toContain('token lacks Contents: write on jamesc/beamtalk');
  // A failed (display-only) status post must not stop the dispatch.
  expect(h).toContain("if: always() && steps.plan.outputs.dispatch == 'true'");
  // The legacy `uat-gate` commit status stays with uat.yml until promote.yml reads the dispatch.
  expect(h).not.toContain('context="uat-gate"');
  // No secret ever reaches a job that ran third-party code (ADR § 7).
  expect(job('j9')).not.toContain('secrets');
});
