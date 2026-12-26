// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The "UAT status" issue (lib/status-page.ts, scripts/status-page.ts, status.yml): what it reads,
// what it refuses to read, and what it never prints (BT-5380: artifacts are untrusted data).

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GateResult } from '../../lib/gate-result.ts';
import { findGraduations, GRADUATION_STREAK, type NightlyRun } from '../../lib/graduation.ts';
import {
  age,
  cell,
  code,
  gatherStatus,
  greenStreaks,
  incubatingReds,
  pickStatusIssue,
  renderStatusPage,
  shownResult,
  STATUS_BOT,
  STATUS_MARKER,
  type ArtifactFile,
  type StatusApi,
  type StatusArtifact,
  type StatusRun,
} from '../../lib/status-page.ts';
import { parseTargets } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');

const TOML = `
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge"]
[targets.windows-x86_64]
runner = "windows-2022"
required = ["nightly"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge", "nightly", "release"]
[[leg]]
target = "linux-x86_64"
otp = "max"
channels = ["nightly", "release"]
[[leg]]
target = "windows-x86_64"
otp = "max"
channels = ["nightly", "release"]
shards = 2
[[test]]
id = "smoke/a.test.ts::alpha"
status = "blocking"
targets = ["linux-x86_64", "windows-x86_64"]
otp = ["min", "max"]
[[test]]
id = "smoke/b.test.ts::beta"
status = "incubating"
targets = ["linux-x86_64", "windows-x86_64"]
otp = ["min", "max"]
issues = ["BT-101"]
[[test]]
id = "smoke/c.test.ts::gamma"
status = "incubating"
targets = ["linux-x86_64"]
otp = ["min"]
[[test]]
id = "journeys/j9.test.ts::adv"
status = "advisory"
advisory = "ADR 0154 § 10: never blocks"
targets = ["linux-x86_64"]
otp = ["min"]
`;
const targets = parseTargets(TOML);

const leg = (target: GateResult['target'], otp: GateResult['otp'], over: Partial<GateResult> = {}): GateResult => ({
  target,
  otp,
  verdict: 'pass',
  blocking_failures: [],
  incubating_failures: [],
  advisory_failures: [],
  unlisted: [],
  blocking_not_run: [],
  errors: [],
  global_timeout: false,
  not_started: [],
  results: {},
  ...over,
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const payload = (channel: string, version = '0.7.0') => ({
  channel,
  version,
  tag: channel === 'release' ? `v${version}` : channel,
  sha: SHA,
  otp: { 'min-major': 27, 'max-major': 28 },
  assets: { 'install.sh': 'b'.repeat(64) },
});
const handshake = (channel: string, result: string, version?: string) => JSON.stringify({ event_name: 'repository_dispatch', action: 'beamtalk-artifact', result, payload: payload(channel, version) });

interface FakeRun extends StatusRun {
  files: Record<string, ArtifactFile[]>;
}
const run = (id: number, title: string, conclusion: string, files: Record<string, ArtifactFile[]>, attempt = 1): FakeRun => ({
  id,
  display_title: title,
  event: 'repository_dispatch',
  head_branch: 'main',
  conclusion,
  run_attempt: attempt,
  created_at: `2026-12-0${Math.min(9, Math.max(1, Math.floor(id / 10)))}T00:00:00Z`,
  files,
});
const json = (r: GateResult | string): ArtifactFile[] => [{ path: 'gate-result.json', text: typeof r === 'string' ? r : JSON.stringify(r) }];
const hsFile = (s: string): ArtifactFile[] => [{ path: 'handshake.json', text: s }];

class FakeApi implements StatusApi {
  read: string[] = [];
  constructor(private runs: FakeRun[]) {}
  async gateRuns(page: number) {
    return page === 1 ? this.runs : [];
  }
  async artifacts(runId: number) {
    const r = this.runs.find((x) => x.id === runId)!;
    return Object.keys(r.files).map((name, i): StatusArtifact => ({ id: runId * 1000 + i, name, size_in_bytes: 100 }));
  }
  async readArtifact(a: StatusArtifact) {
    const r = this.runs.find((x) => x.id === Math.floor(a.id / 1000))!;
    this.read.push(`${r.id}:${a.name}`);
    return r.files[a.name]!;
  }
  async latestRun() {
    return { id: 77, conclusion: 'failure', created_at: '2026-12-02T09:00:00Z' };
  }
}

/** The `result` job's verdict artifact (BT-5716): one file per leg of that attempt, named for the leg. */
const verdictArt = (files: Record<string, GateResult | string>): ArtifactFile[] =>
  Object.entries(files).map(([name, r]) => ({ path: `${name}.json`, text: typeof r === 'string' ? r : JSON.stringify(r) }));

test('gatherStatus: the newest decided run per channel, read only from the verdict artifacts of reached attempts', async () => {
  const api = new FakeApi([
    // cancelled (superseded) and skipped runs are not shown
    run(90, 'Gate · nightly · 0.8.0-nightly.9', 'cancelled', {}),
    run(89, 'Gate · edge · 0.8.0-edge.9', 'success', { 'handshake-input-1': hsFile(handshake('edge', 'skipped')) }),
    run(88, 'Gate · weekly · ', 'failure', {}),
    run(80, 'Gate · edge · 0.8.0-edge.8', 'failure', {
      'handshake-input-1': hsFile(handshake('edge', 'failure', '0.8.0-edge.8')),
      'gate-result-verdict-1': verdictArt({ 'gate-result-linux-x86_64-otpmin-1-1': leg('linux-x86_64', 'min', { blocking_failures: ['smoke/a.test.ts::alpha'] }) }),
    }),
    run(70, 'Gate · nightly · 0.8.0-nightly.7', 'failure', {
      'handshake-input-2': hsFile(handshake('nightly', 'failure', '0.8.0-nightly.7')),
      // attempt 1: linux min had a blocking red; attempt 2 re-ran only that leg, green. Every
      // attempt counts (BT-5716): the cell stays red, as the run's verdict does.
      'gate-result-verdict-1': verdictArt({
        'gate-result-linux-x86_64-otpmin-1-1': leg('linux-x86_64', 'min', { blocking_failures: ['smoke/a.test.ts::alpha'], incubating_failures: ['smoke/b.test.ts::beta'] }),
        'gate-result-linux-x86_64-otpmax-1-1': leg('linux-x86_64', 'max'),
        // a file whose target is not its name's is dropped; so is one failing the schema
        'gate-result-windows-x86_64-otpmax-1-1': leg('linux-x86_64', 'max', { blocking_failures: ['smoke/a.test.ts::alpha'] }),
        'gate-result-windows-x86_64-otpmax-2-1': '{"target":"windows-x86_64"}',
        // a file not named for a leg, or for an attempt the run never reached, is dropped
        'evil': leg('linux-x86_64', 'max', { blocking_failures: ['smoke/a.test.ts::alpha'] }),
        'gate-result-linux-x86_64-otpmax-1-9': leg('linux-x86_64', 'max', { blocking_failures: ['smoke/a.test.ts::alpha'] }),
      }),
      'gate-result-verdict-2': verdictArt({ 'gate-result-linux-x86_64-otpmin-1-2': leg('linux-x86_64', 'min', { incubating_failures: ['smoke/c.test.ts::gamma'] }) }),
      // a verdict for an attempt the run never reached is not read
      'gate-result-verdict-3': verdictArt({ 'gate-result-linux-x86_64-otpmax-1-3': leg('linux-x86_64', 'max', { blocking_failures: ['smoke/a.test.ts::alpha'] }) }),
      // the legs' raw reports and any other name are never read
      'leg-report-linux-x86_64-otpmin-1-1': json(leg('linux-x86_64', 'min', { blocking_failures: ['smoke/a.test.ts::alpha'] })),
      'gate-result-evil': json(leg('linux-x86_64', 'min', { blocking_failures: ['smoke/a.test.ts::alpha'] })),
    }, 2),
    run(60, 'Gate · release · 0.7.0', 'success', { 'handshake-input-1': hsFile(handshake('release', 'success')) }),
    run(50, 'Gate · nightly · 0.8.0-nightly.5', 'failure', {}),
  ]);
  const data = await gatherStatus(api, targets, 'jamesc/beamtalk-uat', new Date('2026-12-09T12:00:00Z'));
  expect(data.channels.edge).toMatchObject({ runId: 80, result: 'failure', version: '0.8.0-edge.8', sha: SHA });
  expect(data.channels.nightly).toMatchObject({ runId: 70, result: 'failure' });
  expect(data.channels.release).toMatchObject({ runId: 60, result: 'success', version: '0.7.0' });
  expect(data.channels.release!.legs).toBeUndefined();
  const n = new Map(data.channels.nightly!.legs!.map((l) => [`${l.target}/${l.otp}`, l]));
  expect([...n.keys()].sort()).toEqual(['linux-x86_64/max', 'linux-x86_64/min']);
  expect(n.get('linux-x86_64/min')!.blocking_failures).toEqual(['smoke/a.test.ts::alpha']);
  expect(n.get('linux-x86_64/min')!.incubating_failures.sort()).toEqual(['smoke/b.test.ts::beta', 'smoke/c.test.ts::gamma']);
  expect(n.get('linux-x86_64/max')!.blocking_failures).toEqual([]);
  expect(cell(n.get('linux-x86_64/min'), new Set(targets.test.map((t) => t.id)))).toBe('❌ 1 · 2 inc');
  expect(api.read).toEqual(expect.arrayContaining(['70:gate-result-verdict-1', '70:gate-result-verdict-2']));
  for (const name of ['gate-result-verdict-3', 'leg-report-linux-x86_64-otpmin-1-1', 'gate-result-evil']) expect(api.read).not.toContain(`70:${name}`);
  // graduate.yml's counting: a nightly with results, and a red night with none
  expect(data.history.map((h) => h.runId)).toEqual([70, 50]);
  expect(data.history[1]!.legs).toEqual([]);
  expect(data.linkedIssues).toEqual({ runId: 77, conclusion: 'failure', createdAt: '2026-12-02T09:00:00Z' });
});

test('gatherStatus: a run from before BT-5716 is still read from its legs\' own gate-result artifacts', async () => {
  const api = new FakeApi([
    run(70, 'Gate · nightly · 0.8.0-nightly.7', 'success', {
      'handshake-input-1': hsFile(handshake('nightly', 'success', '0.8.0-nightly.7')),
      'gate-result-linux-x86_64-otpmin-1-1': json(leg('linux-x86_64', 'min', { incubating_failures: ['smoke/b.test.ts::beta'] })),
      // an attempt the run never reached is not read
      'gate-result-linux-x86_64-otpmax-1-2': json(leg('linux-x86_64', 'max', { blocking_failures: ['smoke/a.test.ts::alpha'] })),
    }),
  ]);
  const data = await gatherStatus(api, targets, 'jamesc/beamtalk-uat', new Date('2026-12-09T12:00:00Z'));
  expect(data.channels.nightly!.legs!.map((l) => `${l.target}/${l.otp}`)).toEqual(['linux-x86_64/min']);
  expect(api.read).not.toContain('70:gate-result-linux-x86_64-otpmax-1-2');
});

test('gatherStatus: a payload whose channel is not its title is not shown; a malformed handshake is `unknown`', async () => {
  const api = new FakeApi([
    run(30, 'Gate · release · 0.9.0', 'success', { 'handshake-input-1': hsFile(handshake('nightly', 'success')) }),
    run(20, 'Gate · release · 0.8.0', 'failure', {
      'handshake-input-1': hsFile('{"not":"a handshake"}'),
      'gate-result-verdict-1': verdictArt({ 'gate-result-linux-x86_64-otpmin-1-1': leg('linux-x86_64', 'min') }),
    }),
  ]);
  const data = await gatherStatus(api, targets, 'jamesc/beamtalk-uat', new Date('2026-12-09T12:00:00Z'));
  expect(data.channels.release).toMatchObject({ runId: 20, result: 'unknown' });
  expect(data.channels.release!.version).toBeUndefined();
});

// The Claude review on #103: a release row must show what handshake.yml SENDS, which folds the
// candidate's security results in once a security test is blocking (BT-5433), not the raw gate verdict.
test('gatherStatus: a release row folds in the security results for its sha, as the handshake does', async () => {
  const withSec = (status: string) => parseTargets(`${TOML}\n[[security.test]]\nid = "SEC-D01"\ncategory = "distribution"\nstatus = "${status}"\n`);
  const sec = (id: number, results: Record<string, string>, sha = SHA) =>
    run(id, 'Gate · security results · ', 'success', { 'security-results': [{ path: 'security-results.json', text: JSON.stringify({ run_id: 9, sha, results }) }] });
  const candidate = run(60, 'Gate · release · 0.7.0', 'success', { 'handshake-input-1': hsFile(handshake('release', 'success')) });
  const release = async (targetsFile: ReturnType<typeof parseTargets>, runs: FakeRun[]) =>
    (await gatherStatus(new FakeApi(runs), targetsFile, 'jamesc/beamtalk-uat', new Date('2026-12-09T12:00:00Z'))).channels.release!.result;
  // no results for the sha is a failure whatever the tests' status; an incubating red is none (BT-7006)
  expect(await release(withSec('incubating'), [candidate])).toBe('failure');
  expect(await release(withSec('incubating'), [sec(65, { 'SEC-D01': 'fail' }), candidate])).toBe('success');
  expect(await release(withSec('blocking'), [candidate])).toBe('failure');
  expect(await release(withSec('blocking'), [sec(65, { 'SEC-D01': 'pass' }, 'f'.repeat(40)), candidate])).toBe('failure');
  // results recorded BEFORE the candidate's run are another bundle's
  expect(await release(withSec('blocking'), [candidate, sec(55, { 'SEC-D01': 'pass' })])).toBe('failure');
  // the newest results for the sha decide
  expect(await release(withSec('blocking'), [sec(66, { 'SEC-D01': 'fail' }), sec(65, { 'SEC-D01': 'pass' }), candidate])).toBe('failure');
  expect(await release(withSec('blocking'), [sec(65, { 'SEC-D01': 'pass' }), candidate])).toBe('success');
  // a red gate stays red
  const red = run(60, 'Gate · release · 0.7.0', 'failure', { 'handshake-input-1': hsFile(handshake('release', 'failure')) });
  expect(await release(withSec('blocking'), [sec(65, { 'SEC-D01': 'pass' }), red])).toBe('failure');
});

test('the page says plainly when the security tests did not run; a nightly does not fail on it (BT-7006)', async () => {
  const t = parseTargets(`${TOML}\n[[security.test]]\nid = "SEC-D01"\ncategory = "distribution"\nstatus = "incubating"\n`);
  const nightly = run(60, 'Gate · nightly · 0.7.0', 'success', { 'handshake-input-1': hsFile(handshake('nightly', 'success')) });
  const ran = run(65, 'Gate · security results · ', 'success', { 'security-results': [{ path: 'security-results.json', text: JSON.stringify({ run_id: 9, sha: SHA, results: { 'SEC-D01': 'fail' } }) }] });
  const data = (runs: FakeRun[]) => gatherStatus(new FakeApi(runs), t, 'jamesc/beamtalk-uat', new Date('2026-12-09T12:00:00Z'));
  const without = await data([nightly]);
  expect(without.channels.nightly).toMatchObject({ result: 'success', security: 'not run' });
  expect(renderStatusPage(t, without)).toContain('**No security results** for the latest nightly');
  const withResults = await data([ran, nightly]);
  expect(withResults.channels.nightly).toMatchObject({ result: 'success', security: 'ran' });
  expect(renderStatusPage(t, withResults)).not.toContain('No security results');
});

test('shownResult mirrors the handshake: success only for a run that concluded success', () => {
  expect(shownResult('success', 'success')).toBe('success');
  expect(shownResult('success', 'failure')).toBe('inconclusive');
  expect(shownResult('failure', 'failure')).toBe('failure');
  expect(shownResult('inconclusive', 'failure')).toBe('inconclusive');
  expect(shownResult('weird', 'success')).toBe('unknown');
  expect(shownResult(undefined, 'success')).toBe('unknown');
});

test('the page never prints error lines, unlisted ids or unlisted incubating ids, and escapes what it prints', () => {
  const evilId = 'smoke/x.test.ts::@jamesc [click](https://evil.example) <img src=x>';
  const nightly = [
    leg('linux-x86_64', 'min', {
      incubating_failures: ['smoke/b.test.ts::beta', evilId],
      blocking_failures: ['smoke/a.test.ts::alpha'],
      unlisted: [evilId],
      errors: ['ERROR-LINE: @jamesc see https://evil.example'],
    }),
    leg('windows-x86_64', 'max', { incubating_failures: ['smoke/b.test.ts::beta'] }),
  ];
  const body = renderStatusPage(targets, {
    repo: 'jamesc/beamtalk-uat',
    generatedAt: '2026-12-09T12:00:00.123Z',
    channels: {
      nightly: { channel: 'nightly', runId: 70, createdAt: '2026-12-09T09:00:00Z', result: 'failure', version: '0.8.0-nightly.7', sha: SHA, legs: nightly },
      edge: { channel: 'edge', runId: 80, createdAt: '2026-12-09T11:30:00Z', result: 'success', version: '`@x [y](z)`', sha: 'not-a-sha', legs: [] },
    },
    history: [],
    linkedIssues: { runId: 77, conclusion: 'success', createdAt: '2026-12-08T12:00:00Z' },
  });
  expect(body.startsWith(STATUS_MARKER)).toBe(true);
  expect(body).not.toContain('ERROR-LINE');
  expect(body).not.toContain('evil.example');
  expect(body).not.toContain('@jamesc');
  expect(body).not.toContain('<img');
  // the edge payload's version and sha are not plain: shown as `?` and `—`
  expect(body).toMatch(/\| edge \| ✅ success \(\[run\]\(https:\/\/github\.com\/jamesc\/beamtalk-uat\/actions\/runs\/80\)\) \| \? \| — \| 30m ago \|/);
  expect(body).toContain(`| nightly | ❌ failure ([run](https://github.com/jamesc/beamtalk-uat/actions/runs/70)) | \`0.8.0-nightly.7\` | [\`0123456\`](https://github.com/jamesc/beamtalk/commit/${SHA}) | 3h ago |`);
  expect(body).toContain('| release | — | — | — | none found |');
  // the nightly grid: blocking red + unlisted on linux min, 1 listed incubating red; windows max green with one
  expect(body).toContain('| linux-x86_64 | ❌ 2 · 1 inc | ⬜ |');
  expect(body).toContain('| windows-x86_64 | — | ✅ · 1 inc |');
  expect(body).toContain('- `smoke/b.test.ts::beta` — linux-x86_64, windows-x86_64 · [BT-101](https://linear.app/beamtalk/issue/BT-101)');
  expect(body).toContain('**1** blocking · **2** incubating · **1** advisory');
  expect(body).toContain('✅ success ([run](https://github.com/jamesc/beamtalk-uat/actions/runs/77), 24h ago)');
  expect(body).toContain('_Last updated 2026-12-09T12:00:00Z');
});

test('cell: blocking result, then the count of listed incubating reds', () => {
  const listed = new Set(['smoke/b.test.ts::beta']);
  expect(cell(undefined, listed)).toBe('⬜');
  expect(cell(leg('linux-x86_64', 'min'), listed)).toBe('✅');
  expect(cell(leg('linux-x86_64', 'min', { errors: ['x'] }), listed)).toBe('⚠️');
  expect(cell(leg('linux-x86_64', 'min', { global_timeout: true, incubating_failures: ['smoke/b.test.ts::beta', 'nope'] }), listed)).toBe('❌ 1 · 1 inc');
});

test('greenStreaks agrees with graduation: a full streak is exactly what findGraduations graduates', () => {
  const green = (over: Record<string, 'passed' | 'failed' | 'skipped'>): NightlyRun['legs'] => [
    leg('linux-x86_64', 'min', { results: { 'smoke/b.test.ts::beta': 'passed', 'smoke/c.test.ts::gamma': 'passed', ...over } }),
    leg('windows-x86_64', 'max', { results: { 'smoke/b.test.ts::beta': 'passed' } }),
  ];
  const history: NightlyRun[] = Array.from({ length: GRADUATION_STREAK }, (_, i) => ({ runId: 100 - i, channel: i === 4 ? ('release' as const) : ('nightly' as const), legs: green(i === 3 ? { 'smoke/c.test.ts::gamma': 'failed' } : {}) }));
  const s = greenStreaks(targets, history);
  expect(s).toEqual([
    { id: 'smoke/b.test.ts::beta', target: 'linux-x86_64', streak: 10 },
    { id: 'smoke/b.test.ts::beta', target: 'windows-x86_64', streak: 10 },
    { id: 'smoke/c.test.ts::gamma', target: 'linux-x86_64', streak: 3 },
  ]);
  const grads = findGraduations(TOML, history, new Map([['BT-101', 'closed' as const]])); // beta links BT-101: the bar needs it closed (BT-5718)
  expect(grads.map((g) => `${g.id}@${g.target}`).sort()).toEqual(s.filter((x) => x.streak === GRADUATION_STREAK).map((x) => `${x.id}@${x.target}`));
  // a red night with no results breaks every streak
  expect(greenStreaks(targets, [{ runId: 1, legs: [] }, ...history])).toEqual([]);
});

test('incubatingReds lists only ids in targets.toml', () => {
  const reds = incubatingReds(targets, [leg('windows-x86_64', 'max', { incubating_failures: ['smoke/b.test.ts::beta', 'smoke/zzz.test.ts::forged'] })]);
  expect([...reds]).toEqual([['smoke/b.test.ts::beta', ['windows-x86_64']]]);
});

test('the streak list says it counts nightlies only and marks tests that link an issue (BT-5889)', () => {
  const history: NightlyRun[] = [{ runId: 1, channel: 'nightly', legs: [leg('windows-x86_64', 'max', { results: { 'smoke/b.test.ts::beta': 'passed' } })] }];
  const data = { repo: 'jamesc/beamtalk-uat', generatedAt: '2026-12-09T12:00:00Z', channels: {}, history, linkedIssues: undefined } as unknown as Parameters<typeof renderStatusPage>[1];
  const body = renderStatusPage(targets, data);
  expect(body).toContain('Nightlies only: graduation also needs a release-candidate run');
  expect(body).toMatch(/- \*\*1\/10\*\* windows-x86_64 · `smoke\/b\.test\.ts::beta` · linked/);
});

test('code spans and ages', () => {
  expect(code('a`b\nc')).toBe("`a'b c`");
  expect(age('2026-12-09T11:59:30Z', '2026-12-09T12:00:00Z')).toBe('just now');
  expect(age('2026-12-07T12:00:00Z', '2026-12-09T12:00:00Z')).toBe('2d ago');
  expect(age('garbage', '2026-12-09T12:00:00Z')).toBe('?');
});

test('pickStatusIssue: only an open issue the bot wrote, with the marker, never a PR', () => {
  const body = `${STATUS_MARKER}\n# UAT status`;
  expect(
    pickStatusIssue([
      { number: 9, body, user: { login: 'someone' } },
      { number: 3, body: 'no marker', user: { login: STATUS_BOT } },
      { number: 2, body, user: { login: STATUS_BOT }, pull_request: {} },
      { number: 7, body, user: { login: STATUS_BOT } },
      { number: 5, body, user: { login: STATUS_BOT } },
    ]),
  ).toBe(5);
  expect(pickStatusIssue([])).toBeUndefined();
});

test('the page renders against the real targets.toml', () => {
  const real = parseTargets(readFileSync(join(ROOT, 'targets.toml'), 'utf8'));
  const body = renderStatusPage(real, { repo: 'jamesc/beamtalk-uat', generatedAt: '2026-12-09T12:00:00Z', channels: {}, history: [] });
  expect(body).toContain('## Tests in targets.toml');
  expect(body.length).toBeLessThan(65536);
});

test('status.yml: main only, the run token alone, read-only but for issues, no third-party code', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'status.yml'), 'utf8');
  const code = yml.replace(/^\s*#.*$/gm, '');
  expect(code).toMatch(/workflow_run:\n\s+workflows: \[Gate\]\n\s+types: \[completed\]/);
  expect(code).toContain('workflow_dispatch:');
  expect(code).toMatch(/schedule:\n\s+- cron: /);
  expect(code).toMatch(/^permissions: \{\}$/m);
  const perms = /\n    permissions:\n((?: {6}\S.*\n)+)/.exec(code)![1]!.trim().split('\n').map((l) => l.trim()).sort();
  // BT-5650: checks: read, for the gate runs' provenance records (lib/provenance.ts).
  expect(perms).toEqual(['actions: read', 'checks: read', 'contents: read', 'issues: write']);
  expect(code).not.toMatch(/secrets\./);
  expect(code).toContain("github.ref == 'refs/heads/main'");
  expect(code).not.toMatch(/playwright test|upload-artifact|download-artifact|actions\/cache/);
  // scripts/status-page.ts talks to GitHub through `gh api` (REST) only
  const script = readFileSync(join(ROOT, 'scripts', 'status-page.ts'), 'utf8');
  for (const m of script.matchAll(/execFileSync\('gh', \[([^\]]*)/g)) expect(m[1]).toMatch(/^'api'/);
  expect(script).not.toMatch(/'run', '(download|list)'/);
});
