// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The J9 report job's entry point (report.yml, ADR 0154 § 7). Reads the J9 legs'
// artifacts AS DATA (never executes anything from them), computes each leg's gate result
// from targets.toml, writes the job summary and the gate-result files the graduation bot
// reads, and sets outputs for the status / gate result.
//
//   J9_MATRIX      the j9 matrix the resolve job built ({"include": [...]}); trusted
//   ARTIFACTS_DIR  where the j9-report-* artifacts (J9 and J3 legs) were downloaded (one dir per artifact)
//   OUT_DIR        where to write gate-result-j9-*.json, j9-report.json and triage/report-j9-*
//   BEAMTALK_UAT_CHANNEL / _VERSION_LABEL / _TAG  what was tested (for the Bugs triage files)
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeOutput } from '../lib/gh-output.ts';
import { buildJ9Report, legArtifact, legSuite, statusFor, triageLegs, type LegInput } from '../lib/j9-report.ts';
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
      grep: z.string(),
      shard: z.number().int().min(1),
      shards: z.number().int().min(1),
      name: z.string(),
      suite: z.enum(['j9', 'j3', 'adv']).optional(),
      project: z.string().optional(),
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

const matrix = Matrix.parse(JSON.parse(process.env.J9_MATRIX ?? '{"include":[]}'));
const artifacts = process.env.ARTIFACTS_DIR || 'j9-artifacts';
const out = process.env.OUT_DIR || 'j9-out';
mkdirSync(out, { recursive: true });

const inputs: LegInput[] = matrix.include.map((leg) => {
  const dir = join(artifacts, legArtifact(leg));
  const records: Record<string, string> = {};
  const recDir = join(dir, 'j9');
  if (existsSync(recDir) && lstatSync(recDir).isDirectory()) {
    for (const f of readdirSync(recDir)) {
      if (!/^[A-Za-z0-9_-]+-(tag|default)\.json$/.test(f)) continue;
      const text = readData(join(recDir, f));
      if (text !== undefined) records[f] = text;
    }
  }
  return { leg, report: readData(join(dir, 'report.json')), records };
});

const r = buildJ9Report(inputs, loadTargets());
r.legs.forEach((leg, i) => {
  const m = matrix.include[i]!;
  writeFileSync(join(out, `gate-result-j9-${legSuite(m) === 'j9' ? '' : `${legSuite(m)}-`}${m.target}-otp${m.otp_role}-${m.shard}.json`), JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, ...leg }, null, 2));
});
writeFileSync(
  join(out, 'j9-report.json'),
  JSON.stringify({ verdict: r.verdict, complete: r.complete, blockingClass: r.blockingClass, newWarnings: r.newWarnings, defaultBranch: r.defaultBranch, untested: r.untested, skipped: r.skipped, records: r.records }, null, 2),
);
// Triage input (triage.yml reads `report-*` artifacts): one directory per target.
for (const t of triageLegs(inputs, r, { channel: process.env.BEAMTALK_UAT_CHANNEL || null, version: process.env.BEAMTALK_UAT_VERSION_LABEL || undefined, tag: process.env.BEAMTALK_UAT_TAG || undefined, sha: process.env.BEAMTALK_UAT_SHA || undefined })) {
  const dir = join(out, 'triage', t.dir, 'test-results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify(t.report));
  writeFileSync(join(dir, 'gate-result.json'), JSON.stringify(t.gate, null, 2));
  output(`triage_${t.target.replace(/-/g, '_')}`, t.dir);
}
console.log(r.summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.summary}\n`);
for (const c of r.commands) console.log(c);
const status = statusFor(r);
output('verdict', r.verdict);
output('complete', String(r.complete));
output('state', status.state);
output('description', status.description.replace(/[\r\n]/g, ' '));
