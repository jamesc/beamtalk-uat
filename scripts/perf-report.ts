// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The perf report job's entry point (perf.yml `report`, BT-5321). Reads the isolated perf
// legs' artifacts AS DATA (never executes anything from them), recomputes every benchmark's
// statistics and gate from the raw samples against this checkout's bench/thresholds.toml,
// computes each leg's gate result from targets.toml, and writes the job summary, the
// gate-result files the graduation bot reads, and triage's report-perf-* directories.
//
//   PERF_MATRIX    the perf matrix the resolve job built ({"include": [...]}); trusted
//   ARTIFACTS_DIR  where the perf-report-* artifacts were downloaded (one dir per artifact)
//   OUT_DIR        where to write gate-result-perf-*.json, perf-report.json and triage/report-perf-*
//   BEAMTALK_UAT_CHANNEL / _VERSION_LABEL / _TAG  what was tested (for the Bugs triage files)
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeOutput } from '../lib/gh-output.ts';
import { BENCHMARKS, loadThresholds } from '../lib/bench.ts';
import { buildPerfReport, perfArtifactDir, perfTriageLegs, type PerfLegInput } from '../lib/perf-report.ts';
import { loadTargets } from '../lib/targets.ts';
import { TargetName } from '../schemas/index.ts';

const MAX_FILE = 32 * 1024 * 1024;
const Matrix = z.object({
  include: z.array(
    z.object({
      target: TargetName,
      runner: z.string(),
      otp: z.number().int(),
      otp_role: z.enum(['min', 'max']),
      grep: z.literal('@perf'),
      shard: z.literal(1),
      shards: z.literal(1),
      name: z.string(),
      suite: z.literal('perf'),
    }),
  ),
});

/** A regular file's text (no symlinks, bounded), or undefined. */
function readData(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const st = lstatSync(path);
  if (!st.isFile() || st.size > MAX_FILE) return undefined;
  return readFileSync(path, 'utf8');
}

function output(k: string, v: string): void {
  writeOutput(k, v);
}

const matrix = Matrix.parse(JSON.parse(process.env.PERF_MATRIX ?? '{"include":[]}'));
const artifacts = process.env.ARTIFACTS_DIR || 'perf-artifacts';
const out = process.env.OUT_DIR || 'perf-out';
mkdirSync(out, { recursive: true });

const inputs: PerfLegInput[] = matrix.include.map((leg) => {
  const dir = perfArtifactDir(artifacts, leg, matrix.include.length);
  const records: Record<string, string> = {};
  const recDir = join(dir, 'bench');
  if (existsSync(recDir) && lstatSync(recDir).isDirectory()) {
    for (const f of readdirSync(recDir)) {
      // Only the 14 benchmarks' records, by name: nothing else from the artifact is read.
      if (!(BENCHMARKS as readonly string[]).some((b) => `${b}.json` === f)) continue;
      const text = readData(join(recDir, f));
      if (text !== undefined) records[f] = text;
    }
  }
  return { leg, report: readData(join(dir, 'report.json')), records };
});

const r = buildPerfReport(inputs, loadTargets(), loadThresholds());
r.legs.forEach((leg, i) => {
  const m = matrix.include[i]!;
  writeFileSync(join(out, `gate-result-perf-${m.target}-otp${m.otp_role}.json`), JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, ...leg }, null, 2));
});
writeFileSync(
  join(out, 'perf-report.json'),
  JSON.stringify({ verdict: r.verdict, complete: r.complete, breaches: r.breaches, rows: r.rows.map((x) => ({ ...x.record, problems: x.problems })) }, null, 2),
);
for (const t of perfTriageLegs(inputs, r, { channel: process.env.BEAMTALK_UAT_CHANNEL || null, version: process.env.BEAMTALK_UAT_VERSION_LABEL || undefined, tag: process.env.BEAMTALK_UAT_TAG || undefined, sha: process.env.BEAMTALK_UAT_SHA || undefined })) {
  const dir = join(out, 'triage', t.dir, 'test-results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify(t.report));
  writeFileSync(join(dir, 'gate-result.json'), JSON.stringify(t.gate, null, 2));
  output(`triage_${t.gate.target.replace(/-/g, '_')}`, t.dir);
}
console.log(r.summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.summary}\n`);
for (const c of r.commands) console.log(c);
output('verdict', r.verdict);
output('complete', String(r.complete));
