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
// It only ever makes the gate stricter. Demotion is weakening and is never done here.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateResult } from '../../lib/gate-result.ts';
import { applyGraduations, findGraduations, GRADUATION_STREAK, mergeLegs, type NightlyRun } from '../../lib/graduation.ts';
import { TARGETS_TOML } from '../../lib/targets.ts';

const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

interface RunRow {
  databaseId: number;
  displayTitle: string;
  conclusion: string;
}

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

/** Completed nightly runs, newest first. Cancelled (superseded) runs are not nightlies. */
function nightlyHistory(limit: number): NightlyRun[] {
  const rows = JSON.parse(
    gh(['run', 'list', '--workflow', 'gate.yml', '--status', 'completed', '--limit', '100', '--json', 'databaseId,displayTitle,conclusion']),
  ) as RunRow[];
  const nightlies = rows.filter((r) => /^Gate · nightly\b/.test(r.displayTitle) && ['success', 'failure'].includes(r.conclusion));
  const history: NightlyRun[] = [];
  for (const row of nightlies) {
    if (history.length >= limit) break;
    const dir = mkdtempSync(join(tmpdir(), `gate-${row.databaseId}-`));
    try {
      gh(['run', 'download', String(row.databaseId), '--pattern', 'gate-result-*', '--dir', dir]);
    } catch {
      continue; // no artifacts: the run tested nothing (skipped, or died in resolve)
    }
    const parts: GateResult[] = [];
    for (const f of walk(dir)) if (f.endsWith('.json')) parts.push(JSON.parse(readFileSync(f, 'utf8')) as GateResult);
    if (parts.length === 0) continue;
    history.push({ runId: row.databaseId, legs: mergeLegs(parts) });
  }
  return history;
}

const dry = process.argv.includes('--dry-run');
const text = readFileSync(TARGETS_TOML, 'utf8');
const history = nightlyHistory(GRADUATION_STREAK);
console.log(`nightly runs with results: ${history.length} (need ${GRADUATION_STREAK})`);
const grads = findGraduations(text, history);
if (grads.length === 0) {
  console.log('nothing to graduate');
  process.exit(0);
}
for (const g of grads) console.log(`graduate: ${g.id} on ${g.target}`);
if (!dry) writeFileSync(TARGETS_TOML, applyGraduations(text, grads));
