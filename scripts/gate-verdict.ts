// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The gate's result for a whole run (gate.yml `result` job; ADR 0154 § 10, BT-5314):
// reads every leg's gate-result artifact and the J9 report's verdict, and decides
// success | failure | inconclusive (lib/gate-result.ts runVerdict). Only blocking tests count.
//
//   RESULTS_DIR   where `gate-result-*` artifacts were downloaded (one directory each)
//   MATRIX        the resolve job's leg matrix ({"include": [...]})
//   RESOLVE       needs.resolve.result
//   SUPERSEDED / SKIPPED   the resolve job's outputs
//   J9 / J9_REPORT / J9_VERDICT   whether the run had J9 legs, the report job's result, its verdict
//   PERF / PERF_REPORT / PERF_VERDICT   whether the run had perf legs, perf.yml's result, its report's verdict
//
// Writes `result` to GITHUB_OUTPUT (success, failure, inconclusive, or superseded / skipped
// when there is nothing to decide) and verdict.json, and exits 0: the workflow's next step
// fails the job unless the result is success, so the output is always set for the handshake.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { LegResultFile, parseLegResultArtifact, runVerdict, type PlannedLeg, type RunInputs } from '../lib/gate-result.ts';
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

const matrix = JSON.parse(process.env.MATRIX || '{"include":[]}') as { include: Array<{ target: string; otp_role: string; shard: number; shards?: number; grep?: string }> };
const planned: PlannedLeg[] = matrix.include.map((l) => ({
  target: TargetName.parse(l.target),
  otp_role: l.otp_role === 'max' ? 'max' : 'min',
  shard: Number(l.shard),
  shards: Number(l.shards ?? 1),
  grep: l.grep ?? '',
}));

const dir = process.env.RESULTS_DIR || 'gate-results';
const found: RunInputs['found'] = [];
// BT-5380: no leg uploads a result for an attempt this run has not reached. One named for a later
// attempt was uploaded by something else (a job running third-party code holds the run's Actions
// token); the newest-attempt rule must never pick it.
const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || NaN);
for (const name of existsSync(dir) ? readdirSync(dir) : []) {
  const id = parseLegResultArtifact(name);
  if (!id) continue;
  if (Number.isInteger(runAttempt) && id.attempt > runAttempt) {
    console.log(`::warning title=gate result::${name}: attempt ${id.attempt} is after this run's attempt ${runAttempt}; not read`);
    continue;
  }
  const file = join(dir, name, 'gate-result.json');
  let result: RunInputs['found'][number]['result'] = null;
  try {
    result = LegResultFile.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    console.log(`::warning title=gate result::${name}: ${(e as Error).message.split('\n')[0]}`);
  }
  found.push({ ...id, result });
}

// Loaded here, not at the top: a superseded or skipped run needs nothing from targets.toml.
const targets = loadTargets();
const v = runVerdict({
  resolve: process.env.RESOLVE || 'unknown',
  // BT-5428: the same scope gate-result.ts uses per leg (J9/J3 and the isolated tests run elsewhere).
  completeness: { targets, dirs: [...GATED_PROJECTS], exclude: Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`).concat(isolatedExclusions(targets)) },
  planned,
  found,
  j9: process.env.J9 === 'true' ? { job: process.env.J9_REPORT || 'unknown', verdict: process.env.J9_VERDICT || '' } : undefined,
  perf: process.env.PERF === 'true' ? { job: process.env.PERF_REPORT || 'unknown', verdict: process.env.PERF_VERDICT || '' } : undefined,
});
writeFileSync('verdict.json', JSON.stringify(v, null, 2));
const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").slice(0, 500);
summary(
  [
    `## Gate result: ${v.result.toUpperCase()}`,
    `${planned.length} leg(s) planned, ${found.length} result artifact(s) found. Only blocking tests count; incubating and advisory reds never fail the gate, and an infra-only red makes it inconclusive.`,
    ...v.failures.map((f) => `- ❌ ${md(f)}`),
    ...v.inconclusive.map((f) => `- ⚠️ ${md(f)}`),
  ].join('\n'),
);
output('result', v.result);
