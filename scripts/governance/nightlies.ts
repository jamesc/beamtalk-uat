// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10, BT-5736). Reads the latest completed NIGHTLY gate run's
// `gate-result-*` artifacts with `gh`, for the linked-issues check (check-linked-issues.ts). It
// reads them exactly as the graduation bot does (graduate.ts nightlyHistory): the same runs, the
// same artifact names, the same schema.
// BT-5380: the artifacts are untrusted data. Only the names the trusted jobs upload are read
// (lib/graduation.ts isGraduationArtifact), only regular files, and each is Zod-checked
// (GateResultFile); anything else is skipped, so a forged or malformed file is never a green.
// BT-5650: and only a file whose sha256 the run's `Gate result` job recorded (lib/provenance.ts).
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateResult } from '../../lib/gate-result.ts';
import { isGraduationArtifact, parseGateResultFile } from '../../lib/graduation.ts';
import { latestNightlyFrom, type Nightly, type NightlyRow } from './linked-issues.ts';
import { ghRecordsApi, readRecords, type RecordsApi } from '../../lib/provenance.ts';

const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

export interface RunRow extends NightlyRow {
  displayTitle: string;
  event: string;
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
 */
export function completedNightlies(): RunRow[] {
  const rows = JSON.parse(
    // 200: each nightly and release also adds a `Gate · security results` run (BT-5320).
    gh(['run', 'list', '--workflow', 'gate.yml', '--status', 'completed', '--limit', '200', '--json', 'databaseId,displayTitle,conclusion,event,attempt']),
  ) as RunRow[];
  return rows.filter((r) => /^Gate · nightly\b/.test(r.displayTitle) && r.event === 'repository_dispatch' && ['success', 'failure'].includes(r.conclusion));
}

/**
 * One nightly's gate results, unmerged (one per result file): `undefined` when the run has no
 * `gate-result-*` artifacts at all, [] when it has some but none could be read.
 */
export function nightlyGateResults(row: NightlyRow, warn: (msg: string) => void = () => {}, records: RecordsApi = ghRecordsApi(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat')): GateResult[] | undefined {
  const dir = mkdtempSync(join(tmpdir(), `gate-${row.databaseId}-`));
  try {
    gh(['run', 'download', String(row.databaseId), '--pattern', 'gate-result-*', '--dir', dir]);
  } catch (e) {
    // A run with no artifact by that name is a skipped night; any other failure (auth, network)
    // is thrown, so the caller fails closed instead of reading an older night.
    if (/no valid artifacts found/i.test(String((e as { stderr?: unknown }).stderr ?? '') + String((e as Error).message ?? ''))) return undefined;
    throw e;
  }
  // BT-5650: what the run's own `Gate result` jobs recorded (an API error is thrown: fail closed).
  const { trusted, missing } = readRecords(records, row.databaseId, row.attempt);
  if (missing.length) warn(`run ${row.databaseId}: no provenance record for attempt(s) ${missing.join(', ')}; their gate results are not read`);
  // `gh run download --pattern` writes one directory per artifact, named for it.
  const parts: GateResult[] = [];
  for (const art of readdirSync(dir, { withFileTypes: true })) {
    if (!art.isDirectory() || !isGraduationArtifact(art.name, row.attempt)) continue;
    for (const f of walk(join(dir, art.name))) {
      if (!f.endsWith('.json')) continue;
      if (lstatSync(f).size > MAX_RESULT_BYTES) {
        warn(`run ${row.databaseId}: ${art.name}: a gate-result file is over ${MAX_RESULT_BYTES} bytes; not read`);
        continue;
      }
      if (!trusted.recorded(art.name, join(dir, art.name), f, MAX_RESULT_BYTES)) {
        warn(`run ${row.databaseId}: ${art.name}: a gate-result file is not one the run recorded; not read`);
        continue;
      }
      const res = parseGateResultFile(readFileSync(f, 'utf8'));
      if (res) parts.push(res);
      else warn(`run ${row.databaseId}: ${art.name}: a gate-result file does not match the schema; not read`);
    }
  }
  return parts;
}

/** The latest completed nightly Gate run, read with `gh` (linked-issues.ts latestNightlyFrom). */
export function latestNightly(warn: (msg: string) => void = () => {}): Nightly {
  return latestNightlyFrom(completedNightlies, (row) => nightlyGateResults(row, warn));
}
