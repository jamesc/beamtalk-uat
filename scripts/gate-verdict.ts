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
//   BT-5766, recorded with the rest (REQUIRE_PROVENANCE):
//     PROVENANCE's `r<slot>` outputs   each leg's `report-*` triage files (test-results/report.json,
//                 gate-result.json), only for that leg's own artifact name; triage.yml reads them on it
//     J9_TRIAGE_PROVENANCE / PERF_TRIAGE_PROVENANCE   the J9 and perf report jobs' `report-j9-*` and
//                 `report-perf-*` triage files (a JSON list of entries, from their own outputs)
//     BUNDLE_ARTIFACT, MANIFEST_ARTIFACT, MANIFEST_SHA256   the resolve job's bundle and manifest
//                 artifact names and its sha256 of manifest.json (its outputs): what promote.yml reads
//   HANDSHAKE_OUT   set for a beamtalk-artifact dispatch: write <dir>/handshake.json (the trigger,
//                 HANDSHAKE_EVENT; the payload, HANDSHAKE_PAYLOAD; and the result) for handshake.yml,
//                 and record its sha256 as `handshake-input-<attempt>`. handshake.yml reads it only
//                 on that record (lib/provenance.ts verifiedHandshakeInput).
//
//   SECURITY_DISPATCH, SECURITY_HTTP   the security-dispatch job's outputs (BT-7006): how starting the
//                 private security run ended. Only for a beamtalk-artifact dispatch (HANDSHAKE_OUT)
//                 of a release (not started: `failure`) or a nightly (reported only).
//
// Writes `result` to GITHUB_OUTPUT (success, failure, inconclusive, or superseded / skipped
// when there is nothing to decide) and verdict.json, and exits 0: the workflow's next step
// fails the job unless the result is success, so the output is always set for the handshake.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { legResultArtifact, runVerdict } from '../lib/gate-result.ts';
import { securityDispatchFrom, securityNotStarted } from '../lib/security-results.ts';
import { renderTally, tallyGate } from '../lib/gate-tally.ts';
import { listedIds, loadLegReports, toFound, type MatrixLegIn } from '../lib/leg-reports.ts';
import { z } from 'zod';
import { ghRecordsApi, handshakeArtifact, HANDSHAKE_FILE, ProvenanceEntry, ProvenanceRecord, readRecords, recordCommands, sha256, slotEntries, Trusted, digestTree, RECORD_JOB, type RecordsApi } from '../lib/provenance.ts';
import { parseReportArtifact } from '../lib/leg-reports.ts';
import { TargetName } from '../schemas/index.ts';
import { channelFrom, GATED_PROJECTS, ISOLATED_SUITES, isolatedExclusions, loadTargets } from '../lib/targets.ts';

function output(k: string, v: string): void {
  writeOutput(k, v);
}
function summary(md: string): void {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

// BT-5650, BT-5766: which leg reports are the legs' own, and what this job records.
const requireProvenance = process.env.REQUIRE_PROVENANCE === 'true';
const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || NaN);
const warn = (m: string) => console.log(`::warning title=gate result::${m.replace(/[\r\n]+/g, ' ')}`);
/** What this attempt's record holds, besides the leg reports it read (added below). */
const recorded: ProvenanceEntry[] = [];

/**
 * BT-5766: write the handshake input (a beamtalk-artifact dispatch only), then print this attempt's
 * record (`entries` and the handshake input), then set the result. The record is printed last, so it
 * covers everything this job uploads.
 */
let finished = false;
/** Set for a candidate that owes security results: a release or nightly beamtalk-artifact dispatch. */
const channel = process.env.BEAMTALK_UAT_CHANNEL ?? '';
const security = process.env.HANDSHAKE_OUT && (channel === 'release' || channel === 'nightly') ? securityDispatchFrom(process.env.SECURITY_DISPATCH) : undefined;
const notStarted = security && securityNotStarted(security, process.env.SECURITY_HTTP);
/** The report's line on the security tests: plain about having no results (BT-7006). */
const securityLine = !security
  ? ''
  : process.env.RESOLVE !== 'success'
    ? '### Security tests\n**No security results:** their run is only asked for once resolve has verified the payload, and it did not.'
  : notStarted
    ? `### Security tests\n**No security results:** ${notStarted}.${channel === 'nightly' ? ' A nightly does not fail on this.' : ''}`
    : `### Security tests\nThe private run was started. Its results are not part of this report: the Handshake run reports them${channel === 'release' ? ', and sends `failure` to beamtalk while there are none' : ''}.`;
function finish(result: string, entries: ProvenanceEntry[]): void {
  // Once: a second record would make the attempt's notices unreadable (lib/provenance.ts readRecord).
  if (finished) throw new Error('the verdict was already recorded');
  finished = true;
  const out = process.env.HANDSHAKE_OUT;
  if (out) {
    mkdirSync(out, { recursive: true });
    let payload: unknown = null;
    try {
      payload = JSON.parse(process.env.HANDSHAKE_PAYLOAD || 'null');
    } catch {
      warn('HANDSHAKE_PAYLOAD is not JSON; the handshake input carries none (handshake.yml then sends nothing and fails)');
    }
    const text = `${JSON.stringify({ event_name: process.env.HANDSHAKE_EVENT ?? '', action: 'beamtalk-artifact', result, payload, ...(security ? { security_dispatch: security } : {}) }, null, 2)}\n`;
    writeFileSync(join(out, HANDSHAKE_FILE), text);
    console.log(text);
    if (Number.isInteger(runAttempt)) entries.push(ProvenanceEntry.parse({ artifact: handshakeArtifact(runAttempt), files: { [HANDSHAKE_FILE]: sha256(text) } }));
  }
  // Several notices when it is large: the runner cuts one at 4096 characters (lib/provenance.ts).
  // A record that cannot be printed is no record: later readers trust nothing of this attempt.
  if (requireProvenance && Number.isInteger(runAttempt)) {
    try {
      for (const c of recordCommands(ProvenanceRecord.parse({ run_attempt: runAttempt, entries }))) console.log(c);
    } catch (e) {
      warn(`no provenance record for this attempt: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  output('result', result);
}

/** One entry from a trusted job's output, only when it names an artifact `ok` accepts. */
function entriesFrom(env: string, ok: (artifact: string) => boolean): ProvenanceEntry[] {
  const raw = process.env[env];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = z.array(ProvenanceEntry).max(64).parse(Array.isArray(parsed) ? parsed : [parsed]);
    return list.filter((e) => ok(e.artifact) || (warn(`${env} names ${e.artifact}; not recorded`), false));
  } catch {
    warn(`${env} is not a list of provenance entries; not recorded`);
    return [];
  }
}
const upTo = (re: RegExp) => (artifact: string) => {
  const m = re.exec(artifact);
  return !!m && Number.isInteger(runAttempt) && Number(m[1]) >= 1 && Number(m[1]) <= runAttempt;
};

// The resolve job's bundle and manifest (its outputs): what promote.yml reads, recorded so it can
// one day check the manifest it downloads against this job's record (README § Provenance).
const pin = process.env.MANIFEST_SHA256 ?? '';
if (requireProvenance && /^[0-9a-f]{64}$/.test(pin)) {
  for (const env of ['BUNDLE_ARTIFACT', 'MANIFEST_ARTIFACT'] as const) {
    const name = process.env[env] ?? '';
    if (/^beamtalk-(artifact|manifest)-\d+-\d+$/.test(name)) recorded.push({ artifact: name, files: { 'manifest.json': pin } });
    else if (name) warn(`${env} ${JSON.stringify(name)} is not a resolve artifact name; not recorded`);
  }
}

if (process.env.SUPERSEDED === 'true' || process.env.SKIPPED === 'true') {
  const r = process.env.SUPERSEDED === 'true' ? 'superseded' : 'skipped';
  summary(r === 'superseded' ? 'superseded: the release moved on; this run is cancelled and files nothing' : 'skipped: the rolling release is not published yet');
  finish(r, recorded);
  process.exit(0);
}

// BT-5766: whatever goes wrong below, this attempt still gets a record and a vouched handshake input,
// with the result `inconclusive` (never `success`): handshake.yml then sends what it sent before
// for a missing result, and a re-run still finds this attempt's record.
try {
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
  const channel = channelFrom(process.env.BEAMTALK_UAT_CHANNEL);
  const exclude = Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`).concat(isolatedExclusions(targets));
  // BT-5380: no leg uploads a report for an attempt this run has not reached (runAttempt, above).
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
    // BT-5766: each leg's `report-*` triage files (its `r<slot>` output), for its own name only.
    const reports = slotEntries(process.env.PROVENANCE, warn, 'r');
    for (const leg of matrix.include) {
      if (leg.slot === undefined) continue;
      const e = reports.get(Number(leg.slot));
      if (!e) continue;
      const m = /^report-(.+)-otp(\d+)-(\d+)-(\d+)$/.exec(e.artifact);
      if (!m || m[1] !== leg.target || Number(m[2]) !== Number(leg.otp) || Number(m[3]) !== Number(leg.shard) || !(Number(m[4]) >= 1 && Number(m[4]) <= runAttempt)) {
        warn(`provenance output r${leg.slot} names ${e.artifact}, not the report bundle of its leg; not recorded`);
        continue;
      }
      recorded.push(e);
    }
    recorded.push(...entriesFrom('J9_TRIAGE_PROVENANCE', upTo(/^report-j9-[a-z0-9_]+(?:-[a-z0-9_]+)*-(\d+)$/)));
    recorded.push(...entriesFrom('PERF_TRIAGE_PROVENANCE', upTo(/^report-perf-[a-z0-9_]+(?:-[a-z0-9_]+)*-(\d+)$/)));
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
    channel,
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
  // BT-5766: with the triage inputs, the resolve artifacts and the handshake input (`finish`).
  const entries: ProvenanceEntry[] = [];
  if (requireProvenance && Number.isInteger(runAttempt)) {
    entries.push(...slotTrusted);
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
    entries.push(...recorded);
  }

  const v = runVerdict({
    untrusted,
    securityNotStarted: channel === 'release' ? notStarted : undefined,
    resolve: process.env.RESOLVE || 'unknown',
    // BT-5428, BT-5716: the same scope the legs run (J9/J3 and the isolated tests run elsewhere).
    completeness: { targets, dirs, exclude, listed, channel },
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
      '',
      ...(securityLine ? [securityLine, ''] : []),
      // BT-5718: an incubating red never fails the gate; the tally keeps it visible at promotion time.
      renderTally(tallyGate(legs.flatMap((e) => (e.result ? [e.result] : [])), targets)),
    ].join('\n'),
  );
  finish(v.result, entries);
} catch (e) {
  if (finished) throw e;
  console.log(`::error title=gate result::the verdict could not be decided: ${(e as Error).message.split('\n')[0]!.replace(/[\r\n]+/g, ' ')}`);
  summary('## Gate result: INCONCLUSIVE\nThe verdict could not be decided (see the error above); a missing verdict is never a pass.');
  finish('inconclusive', recorded);
}
