// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7553: J8 (and J1) install with install.sh, which takes what a rolling release holds at that
// moment. When a new edge is published mid-test the leg's job ends `superseded`; when edge did not
// move, the same byte difference fails it. Hermetic: a stubbed release, the real classifier
// (lib/install.ts), targets.toml and gate-result script.

import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FailureClass } from '../../lib/classify.ts';
import { evaluateLeg, LegResultFile, runVerdict, type PlaywrightReport } from '../../lib/gate-result.ts';
import { sha256File } from '../../lib/hash.ts';
import { exe, RELEASES, supersededInstall } from '../../lib/install.ts';
import { loadTargets } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const LEG = { target: 'linux-x86_64', otp: 'min' } as const;
const NAME = 'beamtalk-edge-linux-x86_64.tar.gz';
const BINS = ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp'];

const blocking = (prefix: string): string => {
  const t = loadTargets().test.find((e) => e.id.startsWith(prefix));
  if (!t) throw new Error(`${prefix} is not in targets.toml`);
  return t.id;
};
const J8 = blocking('journeys/j8-upgrade.test.ts::J8:');
const OTHER = blocking('smoke/plumbing.test.ts::the installed bundle reports a version');

interface Red { id: string; cls?: FailureClass }

function report(reds: Red[], errors: string[] = []): PlaywrightReport {
  return {
    errors: errors.map((message) => ({ message })),
    suites: reds.map(({ id, cls }) => {
      const [file, title] = id.split('::') as [string, string];
      return { title: file, file, specs: [{ title, file, tests: [{ status: 'unexpected', annotations: cls ? [{ type: 'failure-class', description: cls }] : [] }] }] };
    }),
  };
}

/** scripts/governance/gate-result.ts on `r`, as a CI leg runs it. */
function gateResult(r: PlaywrightReport, channel = 'edge') {
  const dir = mkdtempSync(join(tmpdir(), 'btuat-leg-'));
  writeFileSync(join(dir, 'report.json'), JSON.stringify(r));
  const p = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/governance/gate-result.ts', join(dir, 'report.json'), join(dir, 'out.json')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, BEAMTALK_UAT_TARGET: LEG.target, BEAMTALK_UAT_OTP_ROLE: LEG.otp, BEAMTALK_UAT_CHANNEL: channel, BEAMTALK_UAT_COMPLETE: 'false', BEAMTALK_UAT_TEST_DIRS: '', BEAMTALK_UAT_ARTIFACT_DIR: '', GITHUB_STEP_SUMMARY: '' },
  });
  return { code: p.status, out: p.stdout + p.stderr, data: JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')) as Record<string, unknown> };
}

/** The class J8's step 3 gives when install.sh installed a build that is not the candidate. */
async function step3Class(edgeMoved: boolean): Promise<FailureClass | undefined> {
  const root = mkdtempSync(join(tmpdir(), 'btuat-j8-'));
  const build = async (label: string) => {
    const bin = join(root, label, 'beamtalk-edge', 'bin');
    mkdirSync(bin, { recursive: true });
    for (const b of BINS) writeFileSync(join(bin, exe(b)), `${b}:${label}`);
    const tgz = join(root, `${label}.tar.gz`);
    execFileSync('tar', ['-czf', tgz, '-C', join(root, label), 'beamtalk-edge']);
    return { tgz, sha: (await sha256File(tgz)).sha256 };
  };
  const candidate = await build('candidate');
  const newer = await build('newer');
  copyFileSync(candidate.tgz, join(root, NAME));
  const published = edgeMoved ? newer : candidate;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url === `${RELEASES}/download/edge/${NAME}.sha256`) return new Response(`${published.sha}  ${NAME}\n`);
    if (url === `${RELEASES}/download/edge/${NAME}`) return new Response(readFileSync(published.tgz));
    return new Response('', { status: 404 });
  }) as typeof fetch;
  try {
    const tmp = join(root, 'tmp');
    mkdirSync(tmp);
    // The installed bytes are the newer build's in both cases: only what edge holds now differs.
    const c = { manifest: {} as never, tag: 'edge', archive: join(root, NAME), archiveSha256: candidate.sha, installerUrl: '' };
    return (await supersededInstall(c, join(root, 'newer', 'beamtalk-edge'), tmp)) ? 'superseded' : undefined;
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('J8 on an edge that moved mid-test: the leg ends superseded and does not fail, and is not a pass (BT-7553)', async () => {
  const cls = await step3Class(true);
  expect(cls).toBe('superseded');
  const r = report([{ id: J8, cls }]);
  const g = gateResult(r);
  expect(g.code, g.out).toBe(0);
  expect(g.out).toContain('SUPERSEDED');
  expect(g.out).toContain('::notice title=superseded::');
  expect(g.out).not.toContain('::error');
  // The data keeps the red: no green for graduation, and a run with it is never a success.
  expect(g.data).toMatchObject({ verdict: 'fail', blocking_failures: [J8], results: { [J8]: 'failed' }, failure_classes: { [J8]: 'superseded' } });
  const leg = { target: LEG.target, otp_role: LEG.otp, shard: 1 };
  const result = LegResultFile.parse(JSON.parse(JSON.stringify(evaluateLeg(r, loadTargets(), LEG))));
  expect(runVerdict({ resolve: 'success', planned: [leg], found: [{ ...leg, attempt: 1, result }] }).result).toBe('inconclusive');
});

test('J8 with a byte difference on an edge that did not move: the leg fails (BT-7553)', async () => {
  const cls = await step3Class(false);
  expect(cls).toBeUndefined();
  const g = gateResult(report([{ id: J8, cls }]));
  expect(g.code, g.out).toBe(1);
  expect(g.out).toContain('::error title=blocking red::');
  expect(g.out).not.toContain('superseded');
});

test('a superseded red hides nothing else, and ends no leg of a release (BT-7553)', () => {
  const moved: Red = { id: J8, cls: 'superseded' };
  expect(gateResult(report([moved, { id: OTHER }])).code, 'another blocking red').toBe(1);
  expect(gateResult(report([moved, { id: OTHER, cls: 'infra' }])).code, 'an infra red is still re-run').toBe(1);
  expect(gateResult(report([moved, { id: 'smoke/plumbing.test.ts::nobody listed this' }])).code, 'an unlisted test').toBe(1);
  expect(gateResult(report([moved], ['worker crashed'])).code, 'a report error').toBe(1);
  expect(gateResult(report([moved], ['Timed out waiting 1500s for the test suite to run'])).code, 'a global timeout').toBe(1);
  expect(gateResult(report([moved]), 'release').code, 'a tagged release is final').toBe(1);
});
