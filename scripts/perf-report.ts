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
//   PROVENANCE_ISOLATED / PROVENANCE_UNISOLATED   BT-5650: `toJSON(needs.<job>.outputs)` of the
//                  isolated (Linux) and unisolated perf jobs, one `p<slot>` per leg (lib/provenance.ts).
//                  A leg's files are read only when their sha256 is the one its own job recorded, and
//                  a Linux leg's only from the isolated job. Anything else is absent.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeOutput } from '../lib/gh-output.ts';
import { BENCHMARKS, loadThresholds } from '../lib/bench.ts';
import { buildPerfReport, mergePerfParts, perfArtifact, perfArtifactDir, perfTriageLegs, type PerfLegInput } from '../lib/perf-report.ts';
import { digestTree, isIsolatedTarget, slotEntries, TRIAGE_FILES, Trusted } from '../lib/provenance.ts';
import { loadTargets, PERF_PARTS, type PerfPart } from '../lib/targets.ts';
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
      slot: z.number().int().min(0),
      // BT-5891: which benchmarks the job measured; absent on a matrix from before the split.
      part: z.enum(PERF_PARTS as [PerfPart, ...PerfPart[]]).optional(),
    }),
  ),
});

function output(k: string, v: string): void {
  writeOutput(k, v);
}

const matrix = Matrix.parse(JSON.parse(process.env.PERF_MATRIX ?? '{"include":[]}'));
const artifacts = process.env.ARTIFACTS_DIR || 'perf-artifacts';
const out = process.env.OUT_DIR || 'perf-out';
mkdirSync(out, { recursive: true });

// BT-5650: the digests each leg's own job recorded; a Linux leg is vouched for only by the isolated job.
const warn = (m: string) => console.log(`::warning title=perf report::${m.replace(/[\r\n%]+/g, ' ')}`);
const isolated = slotEntries(process.env.PROVENANCE_ISOLATED, warn);
const unisolated = slotEntries(process.env.PROVENANCE_UNISOLATED, warn);
const trusted = new Trusted();
for (const leg of matrix.include) {
  const e = (isIsolatedTarget(leg.target) ? isolated : unisolated).get(leg.slot);
  if (e && e.artifact === perfArtifact(leg)) trusted.add(e);
  else if (e) warn(`provenance output p${leg.slot} names ${e.artifact}, not ${perfArtifact(leg)}; not used`);
  else warn(`${perfArtifact(leg)}: no provenance from its job; its files are not read`);
}
const readData = (leg: (typeof matrix.include)[number], dir: string, rel: string): string | undefined => {
  const text = trusted.read(perfArtifact(leg), dir, rel, MAX_FILE);
  if (text === undefined && existsSync(join(dir, ...rel.split('/')))) warn(`${perfArtifact(leg)}: ${rel} is not the file its leg recorded; not read`);
  return text;
};

const inputs: PerfLegInput[] = matrix.include.map((leg) => {
  const dir = perfArtifactDir(artifacts, leg, matrix.include.length);
  const records: Record<string, string> = {};
  const recDir = join(dir, 'bench');
  if (existsSync(recDir) && lstatSync(recDir).isDirectory()) {
    for (const f of readdirSync(recDir)) {
      // Only the 14 benchmarks' records, by name: nothing else from the artifact is read.
      if (!(BENCHMARKS as readonly string[]).some((b) => `${b}.json` === f)) continue;
      const text = readData(leg, dir, `bench/${f}`);
      if (text !== undefined) records[f] = text;
    }
  }
  return { leg, report: readData(leg, dir, 'report.json'), records };
});

// BT-5891: a leg's benchmarks may have run in several jobs; the report judges one leg per (target, OTP).
const merged = mergePerfParts(inputs);
const r = buildPerfReport(merged, loadTargets(), loadThresholds());
r.legs.forEach((leg, i) => {
  const m = merged[i]!.leg;
  writeFileSync(join(out, `gate-result-perf-${m.target}-otp${m.otp_role}.json`), JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, ...leg }, null, 2));
});
writeFileSync(
  join(out, 'perf-report.json'),
  JSON.stringify({ verdict: r.verdict, complete: r.complete, breaches: r.breaches, rows: r.rows.map((x) => ({ ...x.record, problems: x.problems })) }, null, 2),
);
for (const t of perfTriageLegs(merged, r, { channel: process.env.BEAMTALK_UAT_CHANNEL || null, version: process.env.BEAMTALK_UAT_VERSION_LABEL || undefined, tag: process.env.BEAMTALK_UAT_TAG || undefined, sha: process.env.BEAMTALK_UAT_SHA || undefined })) {
  const dir = join(out, 'triage', t.dir, 'test-results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify(t.report));
  writeFileSync(join(dir, 'gate-result.json'), JSON.stringify(t.gate, null, 2));
  output(`triage_${t.gate.target.replace(/-/g, '_')}`, t.dir);
}
console.log(r.summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.summary}\n`);
for (const c of r.commands) console.log(c);
// BT-5650: what this job uploads as `gate-result-perf`, for the gate's record (graduate.yml reads it).
output('provenance', JSON.stringify(digestTree(out, 'gate-result-perf', /^gate-result-perf-[^/]+\.json$/)));
// BT-5766: what this job uploads as `<triage dir>-<attempt>` (the report-perf-* triage files), for the
// gate's record: triage.yml reads a report-* bundle only on it.
{
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT || NaN);
  const triageDir = join(out, 'triage');
  const dirs = Number.isInteger(attempt) && existsSync(triageDir) ? readdirSync(triageDir).filter((d) => /^report-perf-[A-Za-z0-9_-]+$/.test(d)).sort() : [];
  output('triage_provenance', JSON.stringify(dirs.map((d) => digestTree(join(triageDir, d), `${d}-${attempt}`, TRIAGE_FILES))));
}
output('verdict', r.verdict);
output('complete', String(r.complete));
