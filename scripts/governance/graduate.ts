// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10). The graduation bot's brain.
//
//   tsx scripts/governance/graduate.ts [--dry-run]
//
// Reads the last completed NIGHTLY gate runs (their `gate-result-*` artifacts), and
// for every (test, target) that was green in GRADUATION_STREAK consecutive nightlies
// flips targets.toml to `blocking`. Prints the graduations; graduate.yml opens the PR.
// BT-5433: a `[[security.test]]` ID graduates the same way, counted by sha: each nightly's
// candidate sha (its handshake input) against the private results recorded for that sha
// (lib/security-tie.ts securityHistory). Every artifact is read as data and Zod-checked.
// It only ever makes the gate stricter. Demotion is weakening and is never done here.
// BT-5380: the artifacts are untrusted data. Only the names the trusted jobs upload are read
// (lib/graduation.ts isGraduationArtifact), only regular files, and each is Zod-checked
// (GateResultFile); anything else is skipped, so a forged or malformed file is never a green.
// BT-5650: a name is not provenance either. A file is read only when its sha256 is the one the run's
// `Gate result` job recorded for it (its `uat-provenance` notice, one per attempt, lib/provenance.ts);
// a run with no record has no green. Reading the records failing fails this job (closed).
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateResult } from '../../lib/gate-result.ts';
import { applyGraduations, applySecurityGraduations, findGraduations, findSecurityGraduations, GRADUATION_STREAK, isGraduationArtifact, mergeLegs, parseGateResultFile, type NightlyRun } from '../../lib/graduation.ts';
import { ghGateRunsApi, securityHistory } from '../../lib/security-tie.ts';
import { ghRecordsApi, readRecords } from '../../lib/provenance.ts';
import { TARGETS_TOML } from '../../lib/targets.ts';

const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const records = ghRecordsApi(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat');

interface RunRow {
  databaseId: number;
  displayTitle: string;
  conclusion: string;
  event: string;
  attempt: number;
}

/** Regular files only: a symlink is never followed. */
function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

/** The largest gate-result file read: one leg's results are a few hundred KiB at most. */
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

/**
 * Completed nightly runs, newest first. Only runs the nightly dispatch started count (a
 * manual re-run is not another night), and cancelled (superseded) runs are not nightlies.
 * A failed nightly that produced no result at all is a RED night: it breaks the streak.
 */
function nightlyHistory(limit: number): NightlyRun[] {
  const rows = JSON.parse(
    // 200: each nightly and release also adds a `Gate · security results` run (BT-5320).
    gh(['run', 'list', '--workflow', 'gate.yml', '--status', 'completed', '--limit', '200', '--json', 'databaseId,displayTitle,conclusion,event,attempt']),
  ) as RunRow[];
  const nightlies = rows.filter((r) => /^Gate · nightly\b/.test(r.displayTitle) && r.event === 'repository_dispatch' && ['success', 'failure'].includes(r.conclusion));
  const history: NightlyRun[] = [];
  for (const row of nightlies) {
    if (history.length >= limit) break;
    const dir = mkdtempSync(join(tmpdir(), `gate-${row.databaseId}-`));
    try {
      gh(['run', 'download', String(row.databaseId), '--pattern', 'gate-result-*', '--dir', dir]);
    } catch {
      // No artifacts. `success` is a skipped night (rolling release not published): not a
      // night. `failure` died before any leg reported: a red night that breaks the streak.
      if (row.conclusion === 'failure') history.push({ runId: row.databaseId, legs: [] });
      continue;
    }
    // BT-5650: what the run's own `Gate result` jobs recorded, every attempt.
    const { trusted, missing } = readRecords(records, row.databaseId, row.attempt);
    if (missing.length) console.log(`::warning title=graduation::run ${row.databaseId}: no provenance record for attempt(s) ${missing.join(', ')}; their gate results are not read`);
    // `gh run download --pattern` writes one directory per artifact, named for it.
    const parts: GateResult[] = [];
    for (const art of readdirSync(dir, { withFileTypes: true })) {
      if (!art.isDirectory() || !isGraduationArtifact(art.name, row.attempt)) continue;
      for (const f of walk(join(dir, art.name))) {
        if (!f.endsWith('.json') || lstatSync(f).size > MAX_RESULT_BYTES) continue;
        if (!trusted.recorded(art.name, join(dir, art.name), f, MAX_RESULT_BYTES)) {
          console.log(`::warning title=graduation::run ${row.databaseId}: ${art.name}: a gate-result file is not one the run recorded; not read`);
          continue;
        }
        const res = parseGateResultFile(readFileSync(f, 'utf8'));
        if (res) parts.push(res);
        else console.log(`::warning title=graduation::run ${row.databaseId}: ${art.name}: a gate-result file does not match the schema; not read`);
      }
    }
    if (parts.length === 0) {
      if (row.conclusion === 'failure') history.push({ runId: row.databaseId, legs: [] });
      continue;
    }
    history.push({ runId: row.databaseId, legs: mergeLegs(parts) });
  }
  return history;
}

const dry = process.argv.includes('--dry-run');
const text = readFileSync(TARGETS_TOML, 'utf8');
const history = nightlyHistory(GRADUATION_STREAK);
console.log(`nightly runs with results: ${history.length} (need ${GRADUATION_STREAK})`);
const grads = findGraduations(text, history);
// Security IDs (BT-5433): a pending newest night (results not in yet) does not count either way.
const nights = await securityHistory(ghGateRunsApi(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat'), GRADUATION_STREAK + 3);
console.log(`nightly runs for the security tests: ${nights.length}, ${nights.filter((n) => n.results).length} with results`);
const secGrads = findSecurityGraduations(text, nights);
if (grads.length === 0 && secGrads.length === 0) {
  console.log('nothing to graduate');
  process.exit(0);
}
for (const g of grads) console.log(`graduate: ${g.id} on ${g.target}`);
for (const id of secGrads) console.log(`graduate: ${id} (security)`);
if (!dry) writeFileSync(TARGETS_TOML, applySecurityGraduations(applyGraduations(text, grads), secGrads));
