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
import { benchmarksOfPart, PERF_FILE, perfArtifact } from '../lib/perf-report.ts';
import { loadTargets, PERF_PARTS } from '../lib/targets.ts';

// ci.yml runs the linux leg's three jobs (BT-5891: the twelve quick benchmarks, then each slow
// one alone), so download-artifact put each in its own directory.
const root = process.env.ARTIFACTS_DIR || 'perf-artifacts';
const dirOf = (part: (typeof PERF_PARTS)[number]) => join(root, perfArtifact({ target: 'linux-x86_64', otp_role: 'min', part }));
const problems: string[] = [];
const known: string[] = [];
const redByBug = new Set<string>();
const results: ReturnType<typeof collectResults> = [];
for (const part of PERF_PARTS) {
  const reportPath = join(dirOf(part), 'report.json');
  if (existsSync(reportPath)) results.push(...collectResults(JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightReport));
  else problems.push(`no report.json (${part}): the perf job crashed or uploaded nothing`);
}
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
  const part = PERF_PARTS.find((p) => benchmarksOfPart(p).includes(b))!;
  if (!existsSync(join(dirOf(part), 'bench', `${b}.json`))) problems.push(`no record: bench/${b}.json`);
}
for (const k of known) console.log(`::warning title=perf vs edge (filed Bug)::${k}`);
for (const p of problems) console.log(`::error title=perf vs edge::${p.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
console.log(problems.length ? `${problems.length} problem(s)` : `${BENCHMARKS.length - redByBug.size} of ${BENCHMARKS.length} measurements ran and passed on edge` + (redByBug.size ? `; ${redByBug.size} red for a filed Bug` : ''));
process.exit(problems.length ? 1 : 0);
