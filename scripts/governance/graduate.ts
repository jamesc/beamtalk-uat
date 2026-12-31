// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10). The graduation bot's brain.
//
//   tsx scripts/governance/graduate.ts [--dry-run] [--body <file>]
//
// The full list goes to the log and the job summary; `--body` writes the counts for the PR
// description, which GitHub caps at 65536 characters.
//
// Reads the completed edge, nightly and release gate runs (their `gate-result-*` artifacts), and
// for every (test, target) that meets the bar (BT-5718, owner decision 2026-12-02: the last
// GRADUATION_STREAK runs on that target all green, at least one a release candidate, no open linked
// issue, no flaky result) flips targets.toml to `blocking`. Prints the graduations; graduate.yml opens the PR.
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
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateResult } from '../../lib/gate-result.ts';
import { applyGraduations, applySecurityGraduations, findGraduations, findSecurityGraduations, gateChannels, GRADUATION_STREAK, graduationBody, graduationList, heldBack, isGraduationArtifact, mergeLegs, needsRun, parseGateResultFile, type IssueStates, type NightlyRun, type RunChannel } from '../../lib/graduation.ts';
import { ghGateRunsApi, securityHistory } from '../../lib/security-tie.ts';
import { ghRecordsApi, readRecords } from '../../lib/provenance.ts';
import { loadTargets, statusOn, TARGETS_TOML, type TargetsFile } from '../../lib/targets.ts';
import { issueLookup, missingToken } from './issue-lookup.ts';
import { CLOSED } from './linked-issues.ts';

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

/** Runs listed: GitHub's most for a filtered list, about three weeks of runs (an edge run every 20 minutes). */
const LISTED_RUNS = 1000;

/**
 * Runs downloaded at most, so that a target that never gets `limit` runs of its own cannot make
 * this job read the whole list and time out. Only older runs are lost, so reaching it can hold a
 * test back but never graduate one.
 */
const MAX_DOWNLOADS = 150;

/**
 * Completed gate runs (edge, nightly, release), newest first, until every (test, target) has read
 * `limit` runs of its own (BT-7006, lib/graduation.ts needsRun): older edge runs are not
 * downloaded once the targets they run have theirs, and the nightlies and releases before them
 * still are. Only runs a `beamtalk-artifact` dispatch started count (a manual run is
 * not a candidate), and cancelled (superseded) runs are not candidates. A failed run that produced no
 * result at all is a RED run: it breaks the streak of every target.
 */
function gateHistory(limit: number, targets: TargetsFile): NightlyRun[] {
  const rows = JSON.parse(
    gh(['run', 'list', '--workflow', 'gate.yml', '--status', 'completed', '--limit', String(LISTED_RUNS), '--json', 'databaseId,displayTitle,conclusion,event,attempt']),
  ) as RunRow[];
  const nightlies = rows.filter((r) => /^Gate · (nightly|edge|release)\b/.test(r.displayTitle) && r.event === 'repository_dispatch' && ['success', 'failure'].includes(r.conclusion));
  const history: NightlyRun[] = [];
  let downloads = 0;
  for (const row of nightlies) {
    const channel = /^Gate · (nightly|edge|release)\b/.exec(row.displayTitle)![1] as RunChannel;
    if (!needsRun(targets, history, channel, limit)) continue;
    if (++downloads > MAX_DOWNLOADS) {
      console.log(`::warning title=graduation::stopped after ${MAX_DOWNLOADS} runs; a (test, target) with fewer than ${limit} of its own among them is held back`);
      break;
    }
    const dir = mkdtempSync(join(tmpdir(), `gate-${row.databaseId}-`));
    try {
      gh(['run', 'download', String(row.databaseId), '--pattern', 'gate-result-*', '--dir', dir]);
    } catch (e) {
      // Any other failure (auth, network) fails this job: a run must not drop out of the count unseen.
      // The wording is gh's own (scripts/governance/nightlies.ts relies on it too); if gh changes it, this job goes red.
      if (!/no valid artifacts found/i.test(String((e as { stderr?: unknown }).stderr ?? '') + String((e as Error).message ?? ''))) throw e;
      // No artifacts. `success` is a skipped night (rolling release not published): not a
      // night. `failure` died before any leg reported: a red night that breaks the streak.
      if (row.conclusion === 'failure') history.push({ runId: row.databaseId, channel, legs: [] });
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
      if (row.conclusion === 'failure') history.push({ runId: row.databaseId, channel, legs: [] });
      continue;
    }
    history.push({ runId: row.databaseId, channel, legs: mergeLegs(parts) });
  }
  return history;
}

/** Linked issues' states, each read where it lives (issue-lookup.ts). One whose token is missing stays unknown, so its test is held (fails closed). */
async function issueStates(ids: string[]): Promise<IssueStates> {
  const states = new Map<string, 'open' | 'closed'>();
  const lookup = issueLookup(process.env);
  const missing = new Set<string>();
  for (const id of ids) {
    const token = missingToken(id, process.env);
    if (token) {
      missing.add(token);
      continue;
    }
    const s = await lookup(id);
    if (s) states.set(id, CLOSED.has(s.stateType) ? 'closed' : 'open');
  }
  for (const token of missing) console.log(`::warning title=graduation::${token} is not set; tests that link an issue it reads are held back`);
  return states;
}

const dry = process.argv.includes('--dry-run');
const text = readFileSync(TARGETS_TOML, 'utf8');
const targets = loadTargets();
const history = gateHistory(GRADUATION_STREAK, targets);
console.log(`gate runs with results: ${history.length} (${history.filter((r) => r.channel === 'release').length} release candidates); need ${GRADUATION_STREAK} per target, one a release candidate`);
const linked = [...new Set(targets.test.filter((t) => t.status !== 'advisory').flatMap((t) => t.issues))];
const states = await issueStates(linked);
const grads = findGraduations(text, history, states);
// What holds the tests back, so a run with nothing to graduate still says which runs are missing.
const held = new Map<string, number>();
for (const e of targets.test) {
  if (e.status === 'advisory') continue;
  for (const t of e.targets) {
    if (statusOn(e, t) === 'blocking' || grads.some((g) => g.id === e.id && g.target === t)) continue;
    const why = heldBack(e, t, history, states, GRADUATION_STREAK, gateChannels(targets, e, t));
    if (!why) continue;
    const kind = why.startsWith('linked issue') ? 'an open (or unknown) linked issue' : /^\d+ of \d+ runs/.test(why) ? `fewer than ${GRADUATION_STREAK} runs on the target` : why.startsWith('no release-candidate run has') ? 'having no leg in a release-candidate run' : why.startsWith('no release') ? 'no release-candidate run in its last 10' : 'a run in its last 10 where the test was not green';
    held.set(kind, (held.get(kind) ?? 0) + 1);
  }
}
for (const [kind, n] of [...held].sort((x, y) => y[1] - x[1])) console.log(`held back: ${n} (test, target) pairs by ${kind}`);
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
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, graduationList(grads, secGrads));
const bodyAt = process.argv.indexOf('--body');
if (bodyAt >= 0) writeFileSync(process.argv[bodyAt + 1]!, graduationBody(grads, secGrads));
if (!dry) writeFileSync(TARGETS_TOML, applySecurityGraduations(applyGraduations(text, grads), secGrads));
