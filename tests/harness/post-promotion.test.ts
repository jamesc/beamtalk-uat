// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Post-promotion (ADR 0154 § 10, BT-5314): J1 unflagged on every target after beamtalk
// promotes a release, a red filed at priority 2.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { binariesNamed, latestRelease, promoted, RELEASES_API, UNFLAGGED_INSTALLER } from '../../lib/install.ts';
import { buildPostPromotionMatrix } from '../../lib/resolve.ts';
import { loadTargets, parseTargets } from '../../lib/targets.ts';
import { fileRed, priorityFor, type LinearClient, type NewIssue, type Red, type RunContext } from '../../lib/triage.ts';
import type { Manifest } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const wf = (name: string) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');

function manifest(targets: string[]): Manifest {
  const assets: Manifest['assets'] = {};
  const toolchains: Manifest['toolchains'] = {};
  for (const t of targets) {
    const n = `beamtalk-0.7.0-${t}.${t.startsWith('windows') ? 'zip' : 'tar.gz'}`;
    assets[n] = { sha256: 'a'.repeat(64), size: 1 };
    (toolchains as Record<string, string>)[t] = n;
  }
  return { schemaVersion: 1, source: 'selector', channel: 'release', version: '0.7.0', tag: 'v0.7.0', otp: { 'min-major': 27, 'max-major': 28 }, assets, toolchains, unverified: [] };
}

test('one J1 leg per target, on its first release leg\'s OTP role, unsharded and ungrepped', () => {
  const targets = loadTargets();
  const all = Object.keys(targets.targets);
  const legs = buildPostPromotionMatrix(manifest(all), targets);
  expect(legs.map((l) => l.target).sort()).toEqual([...all].sort());
  for (const l of legs) {
    const first = targets.leg.find((x) => x.target === l.target && x.channels.includes('release'))!;
    expect(l, l.target).toMatchObject({ otp_role: first.otp, otp: first.otp === 'min' ? 27 : 28, grep: '', shard: 1, shards: 1, runner: targets.targets[l.target]!.runner });
    // The name triage.yml's missing-leg detection parses: `<target> · OTP <major>`.
    expect(l.name).toBe(`${l.target} · OTP ${l.otp}`);
  }
  // A promoted release without every required target's archive is an error, not a smaller run.
  expect(() => buildPostPromotionMatrix(manifest(['linux-x86_64']), targets)).toThrow(/requires a/);
});

test('a target with no release leg is a targets.toml error', () => {
  const t = parseTargets(`
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = []
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge"]
`);
  expect(() => buildPostPromotionMatrix(manifest(['linux-x86_64']), t)).toThrow(/no release \[\[leg\]\]/);
});

test('releases/latest comes from the API: its tag and its assets, with a token when there is one', async () => {
  const seen: Array<{ url: string; auth?: string }> = [];
  const fake = (status: number, body: unknown) =>
    (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  const rel = await latestRelease('t0k', fake(200, { tag_name: 'v0.7.0', assets: [{ name: 'beamtalk-0.7.0-windows-x86_64.zip', browser_download_url: 'https://x/z.zip' }, { name: 7 }] }));
  expect(rel).toEqual({ tag: 'v0.7.0', assets: [{ name: 'beamtalk-0.7.0-windows-x86_64.zip', url: 'https://x/z.zip' }] });
  expect(seen[0]).toEqual({ url: `${RELEASES_API}/latest`, auth: 'Bearer t0k' });
  await latestRelease(undefined, fake(200, { tag_name: 'v0.7.0' }));
  expect(seen[1]?.auth).toBeUndefined();
  await expect(latestRelease(undefined, fake(404, {}))).rejects.toThrow(/404/);
  await expect(latestRelease(undefined, fake(200, { assets: [] }))).rejects.toThrow(/no tag_name/);
  // The documented unflagged command (docs/beamtalk-installation.md).
  expect(UNFLAGGED_INSTALLER).toBe('https://beamtalk.dev/install.sh');
});

test('the promoted tag and version must be given; the installed beamtalk is found under any bin/', () => {
  const saved = { t: process.env.BEAMTALK_UAT_PROMOTED_TAG, v: process.env.BEAMTALK_UAT_PROMOTED_VERSION };
  try {
    delete process.env.BEAMTALK_UAT_PROMOTED_TAG;
    process.env.BEAMTALK_UAT_PROMOTED_VERSION = '0.7.0';
    expect(() => promoted()).toThrow(/BEAMTALK_UAT_PROMOTED_TAG/);
    process.env.BEAMTALK_UAT_PROMOTED_TAG = 'v0.7.0';
    expect(promoted()).toEqual({ tag: 'v0.7.0', version: '0.7.0' });
  } finally {
    for (const [k, v] of [['BEAMTALK_UAT_PROMOTED_TAG', saved.t], ['BEAMTALK_UAT_PROMOTED_VERSION', saved.v]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  expect(binariesNamed(['.beamtalk/bin/beamtalk', '.beamtalk/bin/beamtalk-lsp', '.cache/beamtalk', 'x/beamtalk/README'], 'beamtalk')).toEqual(['.beamtalk/bin/beamtalk']);
});

test('a post-promotion run files its Bugs at priority 2; other runs keep 3, security keeps 2', async () => {
  expect(priorityFor({ cls: 'toolchain' }, {})).toBe(3);
  expect(priorityFor({ cls: 'security' }, {})).toBe(2);
  expect(priorityFor({ cls: 'toolchain' }, { priority: 2 })).toBe(2);
  expect(priorityFor({ cls: 'security' }, { priority: 3 })).toBe(2);
  const created: NewIssue[] = [];
  const linear: LinearClient = {
    findOpenByToken: async () => null,
    createIssue: async (n) => (created.push(n), { id: 'x', identifier: 'BT-1' }),
    hasComment: async () => false,
    addComment: async () => {},
  };
  const red = { fingerprint: '0123456789abcdef', layer: 'promotion', test: 'promotion/j1-unflagged.test.ts::J1 unflagged: x', step: '', error: 'e', errorRaw: 'e', detail: '', cls: 'toolchain', status: 'incubating', target: 'linux-x86_64', otp: 'min', attempt: 1, flaky: false } satisfies Red & { flaky: boolean };
  const ctx: RunContext = { repo: 'jamesc/beamtalk-uat', runId: 1, attempt: 1, runUrl: 'u', releaseRepo: 'jamesc/beamtalk', toolchain: () => null, priority: 2 };
  await fileRed(linear, red, ctx, 'file');
  expect(created[0]?.priority).toBe(2);
});

test('post-promotion.yml: dispatched by promote.yml, every target, the promotion project only, no secrets', () => {
  const y = wf('post-promotion.yml');
  expect(y).toMatch(/^name: Post-promotion$/m);
  expect(y).toMatch(/repository_dispatch:\n\s+types: \[beamtalk-promoted\]/);
  expect(y).toContain("POST_PROMOTION: 'true'");
  expect(y).toContain('npx playwright test --project=promotion --trace off');
  expect(y).toContain('BEAMTALK_UAT_TEST_DIRS: promotion');
  // The interface promote.yml (BT-5315) sends, and the same inputs by hand.
  for (const k of ['tag', 'version', 'sha']) expect(y).toMatch(new RegExp(`\\n      ${k}:\\n        description:`));
  expect(y).toContain('BEAMTALK_UAT_PROMOTED_TAG: ${{ needs.resolve.outputs.tag }}');
  expect(y).toContain('BEAMTALK_UAT_PROMOTED_VERSION: ${{ needs.resolve.outputs.promoted_version }}');
  // The tag is validated before resolve uses it, and reaches shells only through env.
  expect(y).toContain('^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$');
  expect(y).not.toMatch(/run:[^\n]*\$\{\{\s*(github\.event|inputs)/);
  expect([...y.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]).every((s) => s === 'GITHUB_TOKEN')).toBe(true);
  // The report artifact is named like a gate leg's, so triage.yml reads it the same way.
  expect(y).toContain('name: report-${{ matrix.target }}-otp${{ matrix.otp }}-${{ matrix.shard }}-${{ github.run_attempt }}');
  // Any red fails the leg, whatever the test's targets.toml status.
  expect(y).toContain('Fail the leg on any red');
});

test('triage.yml watches Post-promotion and files its reds at priority 2', () => {
  const y = wf('triage.yml');
  expect(y).toMatch(/workflows: \[[^\]]*\bPost-promotion,[^\]]*\]/);
  expect(y).toContain('if [ "$workflow" = "Post-promotion" ]; then echo "PRIORITY=2"');
  expect(y).toContain('${PRIORITY:+--priority "$PRIORITY"}');
});
