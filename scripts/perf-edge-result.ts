// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// ci.yml's "Perf suite vs edge · result" (BT-5321): red unless every perf test listed for
// the linux leg ran and passed on edge, and wrote its record. A harness check before merge,
// never the gate. Reads the isolated job's artifacts AS DATA.
//
//   ARTIFACTS_DIR  where the perf-report-* artifacts were downloaded
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BENCHMARKS } from '../lib/bench.ts';
import { collectResults, type PlaywrightReport } from '../lib/gate-result.ts';
import { PERF_FILE, perfArtifactDir } from '../lib/perf-report.ts';
import { loadTargets } from '../lib/targets.ts';

// ci.yml runs one linux leg, so download-artifact extracted it into the root (perfArtifactDir).
const dir = perfArtifactDir(process.env.ARTIFACTS_DIR || 'perf-artifacts', { target: 'linux-x86_64', otp_role: 'min' }, 1);
const problems: string[] = [];
const known: string[] = [];
const redByBug = new Set<string>();
const reportPath = join(dir, 'report.json');
const results = existsSync(reportPath) ? collectResults(JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightReport) : [];
if (!existsSync(reportPath)) problems.push('no report.json: the perf job crashed or uploaded nothing');
for (const t of loadTargets().test.filter((x) => x.id.startsWith(`${PERF_FILE}::`))) {
  const r = results.find((x) => x.id === t.id);
  if (!r) problems.push(`did not run: ${t.id}`);
  else if (r.outcome !== 'passed') {
    // A red kept by a filed toolchain Bug (targets.toml `issues`) is known, as in the gate.
    if (t.issues.length) {
      known.push(`${r.outcome}: ${t.id} (${t.issues.join(', ')})`);
      redByBug.add(t.id);
    }
    else problems.push(`${r.outcome}${r.cls ? ` (${r.cls})` : ''}: ${t.id}`);
  }
}
for (const b of BENCHMARKS) {
  const t = loadTargets().test.find((x) => x.id.startsWith(`${PERF_FILE}::${b}: `));
  if (t && redByBug.has(t.id)) continue; // no record expected from a test red for a filed Bug
  if (!existsSync(join(dir, 'bench', `${b}.json`))) problems.push(`no record: bench/${b}.json`);
}
for (const k of known) console.log(`::warning title=perf vs edge (filed Bug)::${k}`);
for (const p of problems) console.log(`::error title=perf vs edge::${p.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
console.log(problems.length ? `${problems.length} problem(s)` : `${BENCHMARKS.length - redByBug.size} of ${BENCHMARKS.length} measurements ran and passed on edge` + (redByBug.size ? `; ${redByBug.size} red for a filed Bug` : ''));
process.exit(problems.length ? 1 : 0);
