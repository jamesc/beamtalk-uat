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
//   REQUIRE_PROVENANCE   `true` (gate.yml, BT-5650): read a leg report only when its sha256 is the one
//                 the leg's trusted step recorded (lib/provenance.ts). The current attempt's come from
//                 PROVENANCE (`toJSON(needs.gate.outputs)`, one `p<slot>` per leg); an earlier
//                 attempt's from that attempt's own record (the `uat-provenance` notice of its
//                 `Gate result` job, read with gh). An unrecorded report is not read: inconclusive.
//                 This job then records, in the same way, what it verified and what it uploads, with
//                 J9_PROVENANCE and PERF_PROVENANCE (the J9 and perf report jobs' gate-result files).
//                 fast-set.yml and pr-gate.yml leave it unset: their runs hold no third-party job.
//   PROVENANCE_RECORDS_FILE   test only: a JSON {attempt: record} used instead of the API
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
import { ghRecordsApi, ProvenanceEntry, ProvenanceRecord, readRecords, recordCommands, slotEntries, Trusted, digestTree, RECORD_JOB, type RecordsApi } from '../lib/provenance.ts';
import { parseReportArtifact } from '../lib/leg-reports.ts';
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

const matrix = JSON.parse(process.env.MATRIX || '{"include":[]}') as { include: Array<{ target: string; otp: number; otp_role: string; shard: number; shards?: number; grep?: string; slot?: number }> };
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
const warn = (m: string) => console.log(`::warning title=gate result::${m.replace(/[\r\n]+/g, ' ')}`);

// BT-5650: which leg reports are the legs' own.
const requireProvenance = process.env.REQUIRE_PROVENANCE === 'true';
const trusted = new Trusted();
const slotTrusted: ProvenanceEntry[] = [];
const untrusted: string[] = [];
if (requireProvenance) {
  const slots = slotEntries(process.env.PROVENANCE, warn);
  for (const leg of matrix.include) {
    if (leg.slot === undefined) continue;
    const e = slots.get(Number(leg.slot));
    if (!e) continue;
    // A slot vouches only for its own leg's report, whatever name it gives.
    const id = parseReportArtifact(e.artifact);
    if (!id || id.target !== leg.target || id.otp !== Number(leg.otp) || id.shard !== Number(leg.shard) || !(id.attempt >= 1 && id.attempt <= runAttempt)) {
      warn(`provenance output p${leg.slot} names ${e.artifact}, not a report of its leg; not used`);
      continue;
    }
    trusted.add(e);
    slotTrusted.push(e);
  }
  // An earlier attempt's reports: that attempt's own record (its re-run legs' outputs are gone).
  if (Number.isInteger(runAttempt) && runAttempt > 1) {
    const runId = Number(process.env.GITHUB_RUN_ID);
    let api: RecordsApi;
    if (process.env.PROVENANCE_RECORDS_FILE) {
      const recs = JSON.parse(readFileSync(process.env.PROVENANCE_RECORDS_FILE, 'utf8')) as Record<string, unknown>;
      api = {
        jobs(_run, attempt) {
          return recs[String(attempt)] === undefined ? [] : [{ id: attempt, name: RECORD_JOB, run_attempt: attempt }];
        },
        annotations(id) {
          const rec = recs[String(id)] as { run_attempt: number; entries: unknown[] };
          return [{ annotation_level: 'notice', title: 'uat-provenance', message: JSON.stringify({ ...rec, part: 0, parts: 1 }) }];
        },
      };
    } else api = ghRecordsApi(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat');
    try {
      const { trusted: earlier, missing } = readRecords(api, runId, runAttempt - 1);
      for (const e of earlier.entries()) trusted.add(e);
      for (const a of missing) warn(`attempt ${a} has no provenance record (its ${RECORD_JOB} job's uat-provenance notice); its reports are not read`);
    } catch (e) {
      untrusted.push(`the provenance records of attempts 1-${runAttempt - 1} could not be read (${(e as Error).message.split('\n')[0]}); their reports are not read`);
    }
  }
}

const legs = loadLegReports(process.env.REPORTS_DIR || 'reports', {
  planned,
  targets,
  runAttempt: Number.isInteger(runAttempt) ? runAttempt : undefined,
  dirs,
  exclude,
  warn,
  ...(requireProvenance ? { trusted, untrusted: (name: string) => untrusted.push(`${name}: not read: it is not the report its leg recorded`) } : {}),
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

// BT-5650: this attempt's record, as one notice on this job: the reports it read on the legs'
// outputs, the gate results it uploads, and the J9 and perf report jobs' (their own outputs).
if (requireProvenance && Number.isInteger(runAttempt)) {
  const entries: ProvenanceEntry[] = [...slotTrusted];
  if (process.env.RESULTS_OUT) entries.push(digestTree(process.env.RESULTS_OUT, `gate-result-verdict-${runAttempt}`, /^[^/]+\.json$/));
  for (const [env, artifact] of [['J9_PROVENANCE', 'gate-result-j9'], ['PERF_PROVENANCE', 'gate-result-perf']] as const) {
    const raw = process.env[env];
    if (!raw) continue;
    try {
      const e = ProvenanceEntry.parse(JSON.parse(raw));
      if (e.artifact === artifact) entries.push(e);
      else warn(`${env} names ${e.artifact}, not ${artifact}; not recorded`);
    } catch {
      warn(`${env} is not a provenance entry; not recorded`);
    }
  }
  // Several notices when it is large: the runner cuts one at 4096 characters (lib/provenance.ts).
  // A record that cannot be printed is no record: later readers trust nothing of this attempt.
  try {
    for (const c of recordCommands(ProvenanceRecord.parse({ run_attempt: runAttempt, entries }))) console.log(c);
  } catch (e) {
    warn(`no provenance record for this attempt: ${(e as Error).message.split('\n')[0]}`);
  }
}

const v = runVerdict({
  untrusted,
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
