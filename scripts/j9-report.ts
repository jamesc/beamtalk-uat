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
//   PROVENANCE     BT-5650: `toJSON(needs.j9.outputs)` of j9.yml, `{isolated, unisolated}`: each the
//                  `p<slot>` outputs of one canary job (lib/provenance.ts). A leg's files are read
//                  only when their sha256 is the one its own job recorded, and a Linux leg's only from
//                  the isolated job, which no macOS or Windows leg can write. Anything else is absent.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeOutput } from '../lib/gh-output.ts';
import { buildJ9Report, legArtifact, legSuite, statusFor, triageLegs, type LegInput } from '../lib/j9-report.ts';
import { loadTargets } from '../lib/targets.ts';
import { digestTree, isIsolatedTarget, slotEntries, TRIAGE_FILES, Trusted } from '../lib/provenance.ts';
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
      slot: z.number().int().min(0),
    }),
  ),
});

function output(k: string, v: string): void {
  writeOutput(k, v);
}

const matrix = Matrix.parse(JSON.parse(process.env.J9_MATRIX ?? '{"include":[]}'));
const artifacts = process.env.ARTIFACTS_DIR || 'j9-artifacts';
const out = process.env.OUT_DIR || 'j9-out';
mkdirSync(out, { recursive: true });

// BT-5650: the digests each leg's own job recorded. A Linux leg is vouched for only by the isolated
// job; an output naming another leg's artifact vouches for nothing.
const warn = (m: string) => console.log(`::warning title=J9 report::${m.replace(/[\r\n%]+/g, ' ')}`);
const provenance = (() => {
  try {
    const p = JSON.parse(process.env.PROVENANCE || '{}') as { isolated?: unknown; unisolated?: unknown };
    return { isolated: slotEntries(p.isolated as string | undefined, warn), unisolated: slotEntries(p.unisolated as string | undefined, warn) };
  } catch {
    warn('PROVENANCE is not JSON: no leg is verified');
    return { isolated: new Map(), unisolated: new Map() };
  }
})();
const trusted = new Trusted();
for (const leg of matrix.include) {
  const e = (isIsolatedTarget(leg.target) ? provenance.isolated : provenance.unisolated).get(leg.slot);
  if (e && e.artifact === legArtifact(leg)) trusted.add(e);
  else if (e) warn(`provenance output p${leg.slot} names ${e.artifact}, not ${legArtifact(leg)}; not used`);
  else warn(`${legArtifact(leg)}: no provenance from its job; its files are not read`);
}

const inputs: LegInput[] = matrix.include.map((leg) => {
  const name = legArtifact(leg);
  const dir = join(artifacts, name);
  const records: Record<string, string> = {};
  const recDir = join(dir, 'j9');
  if (existsSync(recDir) && lstatSync(recDir).isDirectory()) {
    for (const f of readdirSync(recDir)) {
      if (!/^[A-Za-z0-9_-]+-(tag|default)\.json$/.test(f)) continue;
      const text = trusted.read(name, dir, `j9/${f}`, MAX_FILE);
      if (text !== undefined) records[f] = text;
      else warn(`${name}: j9/${f} is not the file its leg recorded; not read`);
    }
  }
  const report = trusted.read(name, dir, 'report.json', MAX_FILE);
  if (report === undefined && existsSync(join(dir, 'report.json'))) warn(`${name}: report.json is not the file its leg recorded; not read`);
  return { leg, report, records };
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
// BT-5650: what this job uploads as `gate-result-j9`, for the gate's record (graduate.yml reads it).
output('provenance', JSON.stringify(digestTree(out, 'gate-result-j9', /^gate-result-j9-[^/]+\.json$/)));
// BT-5766: what this job uploads as `<triage dir>-<attempt>` (the report-j9-* triage files), for the
// gate's record: triage.yml reads a report-* bundle only on it.
{
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT || NaN);
  const triageDir = join(out, 'triage');
  const dirs = Number.isInteger(attempt) && existsSync(triageDir) ? readdirSync(triageDir).filter((d) => /^report-j9-[A-Za-z0-9_-]+$/.test(d)).sort() : [];
  output('triage_provenance', JSON.stringify(dirs.map((d) => digestTree(join(triageDir, d), `${d}-${attempt}`, TRIAGE_FILES))));
}
output('verdict', r.verdict);
output('complete', String(r.complete));
output('state', status.state);
output('description', status.description.replace(/[\r\n]/g, ' '));
