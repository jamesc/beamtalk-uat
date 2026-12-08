// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5887: a green run with no `report-*` artifact (edge had not moved, every leg skipped) is a
// no-op for triage, not a red. A run whose legs ran but left no report stays loud.

import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { noReportsVerdict } from '../../lib/triage-input.ts';

const ROOT = join(import.meta.dirname, '..', '..');

/** The `run:` script of the "Download the run's reports" step, as the workflow has it. */
function downloadScript(): string {
  const lines = readFileSync(join(ROOT, '.github', 'workflows', 'triage.yml'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.includes("name: Download the run's reports"));
  const run = lines.findIndex((l, i) => i > start && /^\s+run: \|$/.test(l));
  const body: string[] = [];
  for (let i = run + 1; i < lines.length && (lines[i]!.trim() === '' || /^ {10}/.test(lines[i]!)); i++) body.push(lines[i]!.slice(10));
  return body.join('\n');
}

const SKIPPED = [
  { name: 'Resolve edge (download once) and check it moved', conclusion: 'success' },
  { name: 'Report', conclusion: 'skipped' },
  { name: 'J9', conclusion: 'skipped' },
];
const RAN = [...SKIPPED.slice(0, 1), { name: 'J9 / linux-x86_64', conclusion: 'success' }];

/** Run the step with a fake `gh`: download says `downloadErr` (exit 1), the run is `conclusion` with `jobs`. */
function runStep(conclusion: string, jobs: unknown[], downloadErr: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'triage-nr-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
case "$*" in
  *"run download"*) echo "${downloadErr}" >&2; exit 1 ;;
  *"--json jobs"*) cat fixture-jobs.json ;;
  *"--json attempt"*) echo 1 ;;
  *"--json conclusion"*) echo ${conclusion} ;;
  *"--json workflowName"*) echo "Edge hourly (J9)" ;;
esac
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    writeFileSync(join(dir, "fixture-jobs.json"), JSON.stringify({ jobs }));
    writeFileSync(join(dir, 'env'), '');
    // `npx tsx scripts/...` from the temp cwd: run the repo's tsx on the repo's script instead.
    const posix = ROOT.replaceAll('\\', '/');
    const script = downloadScript().replaceAll('npx tsx scripts/triage/no-reports.ts', `tsx "${posix}/scripts/triage/no-reports.ts"`);
    const r = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: [bin, join(ROOT, 'node_modules', '.bin'), process.env.PATH].join(delimiter), RUN_ID: '1', GITHUB_REPOSITORY: 'o/r', GITHUB_ENV: join(dir, 'env') },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a green run whose legs were all skipped is a no-op (gh: "no valid artifacts found to download")', () => {
  const r = runStep('success', SKIPPED, 'no valid artifacts found to download');
  expect(r.status, r.out).toBe(0);
});

test('a green run where a leg ran but left no report stays loud', () => {
  const r = runStep('success', RAN, 'no valid artifacts found to download');
  expect(r.status, r.out).toBe(1);
});

test('a failed run with no reports still goes on to triage (as infra)', () => {
  const r = runStep('failure', RAN, 'no valid artifacts found to download');
  expect(r.status, r.out).toBe(0);
});

test('any other download failure is still an error', () => {
  const r = runStep('success', SKIPPED, 'HTTP 500: server error');
  expect(r.status, r.out).toBe(1);
});

test('noReportsVerdict', () => {
  expect(noReportsVerdict('success', SKIPPED)).toBe('noop');
  expect(noReportsVerdict('success', RAN)).toBe('loud');
  expect(noReportsVerdict('failure', RAN)).toBe('triage');
});
