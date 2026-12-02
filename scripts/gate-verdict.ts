// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The gate's result for a whole run (gate.yml `result` job; ADR 0154 § 10, BT-5314):
// evaluates every leg's raw Playwright report and the J9 and perf report verdicts, and decides
// success | failure | inconclusive (lib/gate-result.ts runVerdict). Only blocking tests count.
//
// BT-5716: this job, not the leg, evaluates each leg. A leg runs the candidate toolchain, so
// whatever it computed about itself (its gate-result.json, the targets.toml and code it read)
// could have been rewritten before it was written. Here the legs' `report-*` artifacts are read
// as data (lib/leg-reports.ts), against this job's own checkout. Every attempt is read: a red
// on any attempt fails the run (a re-run cannot launder it). A grepped leg's expected tests
// are listed from this checkout (`playwright test --list`); a leg that ran no tests is a red.
//
//   REPORTS_DIR   where the legs' `report-*` artifacts were downloaded (one directory each)
//   RESULTS_OUT   where to write this attempt's evaluated leg results (`gate-result-*` files,
//                 uploaded for graduate.yml and the linked-issues check); unset: not written
//   MATRIX        the resolve job's leg matrix ({"include": [...]})
//   GREP_INVERT   the legs' --grep-invert (default @thirdparty), for the expected lists
//   LISTED_FILE   test only: a JSON {grep: [ids]} used instead of `playwright test --list`
//   RESOLVE       needs.resolve.result
//   SUPERSEDED / SKIPPED   the resolve job's outputs
//   J9 / J9_REPORT / J9_VERDICT   whether the run had J9 legs, the report job's result, its verdict
//   PERF / PERF_REPORT / PERF_VERDICT   whether the run had perf legs, perf.yml's result, its report's verdict
//
// Writes `result` to GITHUB_OUTPUT (success, failure, inconclusive, or superseded / skipped
// when there is nothing to decide) and verdict.json, and exits 0: the workflow's next step
// fails the job unless the result is success, so the output is always set for the handshake.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { legResultArtifact, runVerdict } from '../lib/gate-result.ts';
import { listedIds, loadLegReports, toFound, type MatrixLegIn } from '../lib/leg-reports.ts';
import { TargetName } from '../schemas/index.ts';
import { GATED_PROJECTS, ISOLATED_SUITES, isolatedExclusions, loadTargets } from '../lib/targets.ts';

function output(k: string, v: string): void {
  writeOutput(k, v);
}
function summary(md: string): void {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

if (process.env.SUPERSEDED === 'true' || process.env.SKIPPED === 'true') {
  const r = process.env.SUPERSEDED === 'true' ? 'superseded' : 'skipped';
  summary(r === 'superseded' ? 'superseded: the release moved on; this run is cancelled and files nothing' : 'skipped: the rolling release is not published yet');
  output('result', r);
  process.exit(0);
}

const matrix = JSON.parse(process.env.MATRIX || '{"include":[]}') as { include: Array<{ target: string; otp: number; otp_role: string; shard: number; shards?: number; grep?: string }> };
const planned: MatrixLegIn[] = matrix.include.map((l) => ({
  target: TargetName.parse(l.target),
  otp: Number(l.otp),
  otp_role: l.otp_role === 'max' ? 'max' : 'min',
  shard: Number(l.shard),
  shards: Number(l.shards ?? 1),
  grep: l.grep ?? '',
}));

// Loaded here, not at the top: a superseded or skipped run needs nothing from targets.toml.
const targets = loadTargets();
const dirs = [...GATED_PROJECTS];
const exclude = Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`).concat(isolatedExclusions(targets));
// BT-5380: no leg uploads a report for an attempt this run has not reached.
const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || NaN);
const legs = loadLegReports(process.env.REPORTS_DIR || 'reports', {
  planned,
  targets,
  runAttempt: Number.isInteger(runAttempt) ? runAttempt : undefined,
  dirs,
  exclude,
  warn: (m) => console.log(`::warning title=gate result::${m.replace(/[\r\n]+/g, ' ')}`),
});

// The expected tests of every grepped leg, from THIS checkout (BT-5716).
function listFor(grep: string): string[] {
  const root = join(import.meta.dirname, '..');
  const args = [join(root, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', '--reporter=json', ...GATED_PROJECTS.map((p) => `--project=${p}`), '--grep', grep, '--grep-invert', process.env.GREP_INVERT || '@thirdparty'];
  return listedIds(execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
}
const greps = [...new Set(planned.map((l) => l.grep ?? '').filter(Boolean))];
const listed: Record<string, string[]> = {};
if (process.env.LISTED_FILE) Object.assign(listed, JSON.parse(readFileSync(process.env.LISTED_FILE, 'utf8')) as Record<string, string[]>);
else for (const g of greps) listed[g] = listFor(g);

// This attempt's evaluated leg results, for graduate.yml and the linked-issues check.
if (process.env.RESULTS_OUT) {
  mkdirSync(process.env.RESULTS_OUT, { recursive: true });
  for (const e of legs) {
    if (!e.result || (Number.isInteger(runAttempt) && e.attempt !== runAttempt)) continue;
    writeFileSync(join(process.env.RESULTS_OUT, `${legResultArtifact(e.leg, e.attempt)}.json`), JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, ...e.result }, null, 2));
  }
}

const v = runVerdict({
  resolve: process.env.RESOLVE || 'unknown',
  // BT-5428, BT-5716: the same scope the legs run (J9/J3 and the isolated tests run elsewhere).
  completeness: { targets, dirs, exclude, listed },
  planned,
  found: toFound(legs),
  j9: process.env.J9 === 'true' ? { job: process.env.J9_REPORT || 'unknown', verdict: process.env.J9_VERDICT || '' } : undefined,
  perf: process.env.PERF === 'true' ? { job: process.env.PERF_REPORT || 'unknown', verdict: process.env.PERF_VERDICT || '' } : undefined,
});
writeFileSync('verdict.json', JSON.stringify({ ...v, attempts: legs.map((e) => ({ leg: legResultArtifact(e.leg, e.attempt), ran: e.ran ?? null, malformed: e.result === null })) }, null, 2));
const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").slice(0, 500);
const attempts = [...new Set(legs.map((e) => e.attempt))].sort((a, b) => a - b);
summary(
  [
    `## Gate result: ${v.result.toUpperCase()}`,
    `${planned.length} leg(s) planned; ${legs.length} leg report(s) read from attempt(s) ${attempts.join(', ') || '(none)'}. Every attempt counts: a blocking red on any attempt fails the run. Only blocking tests count; incubating and advisory reds never fail the gate, and an infra-only red makes it inconclusive.`,
    ...v.failures.map((f) => `- ❌ ${md(f)}`),
    ...v.inconclusive.map((f) => `- ⚠️ ${md(f)}`),
  ].join('\n'),
);
output('result', v.result);
