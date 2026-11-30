// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Guards on gate.yml's wiring: the properties ADR 0154 § 3 requires are easy to
// lose in a YAML edit and invisible until a release run.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAST_GREP } from '../../lib/resolve.ts';
import { GATED_PROJECTS, PERF_PROJECT, PROMOTION_PROJECT } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const wf = (name: string) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');
const yml = wf('gate.yml');
const projectArgs = GATED_PROJECTS.map((p) => `--project=${p}`).join(' ');

test('accepts only the beamtalk-artifact dispatch type (the legacy beamtalk-release path is gone, BT-5335)', () => {
  expect(yml).toMatch(/repository_dispatch:\s*\n\s*types:\s*\[beamtalk-artifact\]/);
  expect(yml).not.toContain('beamtalk-release');
});

test('rolling channels cancel the older run; a release run is never cancelled', () => {
  const group = /group:\s*>-\s*([\s\S]*?)\n\s*cancel-in-progress:\s*>-\s*([\s\S]*?)\n\npermissions:/.exec(yml);
  expect(group, 'concurrency block').not.toBeNull();
  const [, groupExpr, cancelExpr] = group!;
  expect(groupExpr).toContain("'edge'");
  expect(groupExpr).toContain("'nightly'");
  // A release gets its own group per run, so a pending release run is never replaced.
  expect(groupExpr).toContain("format('release-{0}', github.run_id)");
  expect(cancelExpr).toContain("== 'edge'");
  expect(cancelExpr).toContain("== 'nightly'");
  expect(cancelExpr).not.toContain('release');
});

test('every leg installs from the run artifact, and superseded cancels the run', () => {
  expect(yml).toContain('actions/download-artifact');
  expect(yml).toContain('BEAMTALK_UAT_ARTIFACT_DIR');
  expect(yml).toContain('gh run cancel');
  expect(yml).toContain("needs.resolve.outputs.superseded != 'true'");
});

test('runners are the pinned images of ADR § 3 (no floating labels)', () => {
  expect(yml).not.toMatch(/runs-on:.*-latest/);
  const toml = readFileSync(join(import.meta.dirname, '..', '..', 'targets.toml'), 'utf8');
  for (const r of ['ubuntu-24.04', 'macos-15"', 'macos-15-intel', 'windows-2022']) expect(toml).toContain(r);
  expect(toml).not.toMatch(/-latest/);
});

// ── Gated projects and the fast set (BT-5311) ──────────────────────────────

test('the gate, the fast set and `npm run uat` run every gated project', () => {
  expect(yml).toContain(projectArgs);
  expect(wf('fast-set.yml')).toContain(projectArgs);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts.uat).toContain(projectArgs);
  expect(pkg.scripts['uat:local']).toContain(projectArgs);
  // ...and the Playwright config has no other project besides the hermetic `harness` and
  // post-promotion.yml's `promotion` (BT-5314), which no gate leg runs.
  const config = readFileSync(join(ROOT, 'playwright.config.ts'), 'utf8');
  const projects = [...config.matchAll(/^\s{6}name: '([^']+)'/gm)].map((m) => m[1]).sort();
  // ...and perf.yml's `bench` (BT-5321), which no gate leg runs either.
  expect(projects).toEqual(['harness', PROMOTION_PROJECT, PERF_PROJECT, ...GATED_PROJECTS].sort());
  for (const f of ['gate.yml', 'fast-set.yml', 'j9.yml']) expect(wf(f), f).not.toContain(`--project=${PROMOTION_PROJECT}`);
  for (const f of ['gate.yml', 'fast-set.yml', 'j9.yml', 'ci.yml', 'post-promotion.yml', 'edge-hourly.yml']) expect(wf(f), f).not.toContain(`--project=${PERF_PROJECT}`);
  for (const s of Object.values(pkg.scripts)) expect(s).not.toContain(`--project=${PROMOTION_PROJECT}`);
});

test('fast-set.yml: download once, superseded cancels, shards install from the artifact, targets.toml decides', () => {
  const fs = wf('fast-set.yml');
  expect(fs).toMatch(/on:\s*\n\s*workflow_call:/);
  expect(fs).toContain('FAST_TARGET: ${{ inputs.target }}');
  expect(fs).toContain('actions/download-artifact');
  expect(fs).toContain('BEAMTALK_UAT_ARTIFACT_DIR');
  expect(fs).toContain('gh run cancel');
  expect(fs).toContain('--grep "${{ matrix.grep }}"');
  expect(fs).toContain('--shard="${{ matrix.shard }}/${{ matrix.shards }}"');
  expect(fs).toContain('scripts/governance/gate-result.ts');
  // A grepped, sharded subset must never claim to be the whole project.
  expect(fs).toContain("BEAMTALK_UAT_COMPLETE: 'false'");
  expect(fs).not.toMatch(/runs-on:.*-latest/);
  // Reds reach triage: the gate's report artifact name, and triage listens to both callers.
  expect(fs).toContain('name: report-${{ matrix.target }}-otp${{ matrix.otp }}-${{ matrix.shard }}-${{ github.run_attempt }}');
  const triage = wf('triage.yml');
  for (const caller of ['edge-fast.yml', 'edge-hourly-macos.yml']) {
    const name = /^name:\s*(.+)$/m.exec(wf(caller))![1]!.trim();
    expect(triage, `triage.yml listens to ${name}`).toMatch(new RegExp(`workflows:\\s*\\[[^\\]]*${name.replace(/[()]/g, '\\$&')}`));
  }
});

test('edge-fast: every edge publish, linux min-major, 2 shards, superseded runs cancelled', () => {
  const ef = wf('edge-fast.yml');
  expect(ef).toMatch(/repository_dispatch:\s*\n\s*types:\s*\[beamtalk-artifact\]/);
  expect(ef).toContain("github.event.client_payload.channel == 'edge'");
  expect(ef).toMatch(/cancel-in-progress:\s*true/);
  expect(ef).toContain('uses: ./.github/workflows/fast-set.yml');
  expect(ef).toMatch(/target:\s*linux-x86_64\s*\n\s*otp_role:\s*min\s*\n\s*shards:\s*2\b/);
  expect(FAST_GREP).toBe('@fast');
});

test('edge-hourly macOS fast set: hourly, only if edge moved, macos-arm64 max-major, 2 shards', () => {
  const eh = wf('edge-hourly-macos.yml');
  expect(eh).toMatch(/cron:\s*'\d{1,2} \* \* \* \*'/);
  expect(eh).toContain('uses: ./.github/workflows/fast-set.yml');
  expect(eh).toMatch(/target:\s*macos-arm64\s*\n\s*otp_role:\s*max\s*\n\s*shards:\s*2\b/);
  expect(eh).toMatch(/selector:\s*edge/);
  expect(eh).toMatch(/once_per_build:\s*true/);
  // An in-flight run is never cancelled: it would not record its build as run.
  expect(eh).toMatch(/cancel-in-progress:\s*false/);
});

test('every workflow that runs the journeys project excludes the third-party tests (@thirdparty: J9, J3; ADR 0154 § 7)', () => {
  for (const f of ['gate.yml', 'fast-set.yml', 'ci.yml']) {
    const lines = wf(f).split('\n').map((l, i, a) => (l.trimEnd().endsWith('\\') ? l + a[i + 1] : l));
    for (const l of lines.filter((x) => /playwright test/.test(x) || /args=\(/.test(x))) {
      if (/--project=journeys/.test(l)) expect(l, `${f}: ${l.trim()}`).toContain('--grep-invert @thirdparty');
    }
  }
});
