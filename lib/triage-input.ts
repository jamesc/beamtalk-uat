// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * triage's input, read as data (BT-5717): the `report-*` artifacts of a gate run. They were written
 * by jobs that ran the candidate toolchain (and, for J9, third-party code), so every file is a
 * regular file, size-capped and schema-checked before triage reads a field of it.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TargetName } from '../schemas/index.ts';
import type { DetailedReport, ToolchainFacts } from './triage.ts';
import type { Trusted } from './provenance.ts';
import { parsePlaywrightReport } from './untrusted.ts';

/**
 * A leg's gate-result.json, as data (BT-5717): the fields triage reads, typed. It was written by a
 * job that ran the candidate (or third-party code), so it is parsed like every other artifact.
 */
export const LegFile = z.object({
  target: TargetName,
  otp: z.enum(['min', 'max']),
  blocking_not_run: z.array(z.string().max(1000)).max(5000).optional(),
  results: z.record(z.string().max(1000), z.enum(['passed', 'failed', 'skipped'])),
  toolchain: z
    .object({
      channel: z.string().max(20),
      version: z.string().max(100),
      tag: z.string().max(100),
      sha: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
      asset: z.string().max(200).optional(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .optional(),
});
export type LegFile = z.infer<typeof LegFile> & { toolchain?: ToolchainFacts };
export interface LoadedLeg {
  name: string;
  attempt: number;
  leg: LegFile;
  report: DetailedReport;
}

/** The largest leg file read. */
const MAX_LEG_BYTES = 64 * 1024 * 1024;

/**
 * `report-<target>-otp<major>-<shard>-<attempt>` directories from `gh run download`. Each file is
 * read as data: a regular file, size-capped, and schema-checked (BT-5717). One that does not
 * match is not silently dropped: it is reported back as `bad`, and filed as a harness red.
 */
/**
 * BT-5766: the workflows whose `report-*` artifacts triage reads by name. Their runs hold no job that
 * runs third-party code as the runner user (tests/harness/provenance-followup.test.ts pins it: no
 * j9.yml or perf.yml call, every leg `--grep-invert @thirdparty`, or, for edge-hourly, only Linux
 * legs, whose third-party code runs as the tokenless `uat-thirdparty`). Any other workflow (the
 * Gate, an unknown or unreadable name) is read only on its runs' `uat-provenance` records.
 */
export const BY_NAME_WORKFLOWS: readonly string[] = ['Edge fast', 'Edge hourly (macOS fast set)', 'Post-promotion', 'Edge hourly (J9)'];

/** Whether triage must read a run of `workflow` on its provenance records (fail closed: yes unless listed). */
export const triageNeedsProvenance = (workflow: string): boolean => !BY_NAME_WORKFLOWS.includes(workflow);

/** The reason a `report-*` bundle that no record vouches for is not read (a malformed-leg red). */
export const UNRECORDED = 'not the files its producer recorded (no uat-provenance record of the run vouches for them); not read';

/**
 * The `report-*` artifacts under `dir`. With `trusted` (BT-5766), a bundle's two files are read only
 * when their sha256s are the ones a trusted step recorded for that artifact name; any other bundle is
 * `bad` (never a leg), so a forged one cannot file a Bug or comment on one.
 */
export function loadLegs(dir: string, trusted?: Trusted): { legs: LoadedLeg[]; bad: Array<{ name: string; attempt: number; reason: string }> } {
  const legs: LoadedLeg[] = [];
  const bad: Array<{ name: string; attempt: number; reason: string }> = [];
  if (!existsSync(dir)) return { legs, bad };
  for (const name of readdirSync(dir)) {
    const m = /^report-.+-(\d+)$/.exec(name);
    if (!m) continue;
    const results = join(dir, name, 'test-results');
    const gate = join(results, 'gate-result.json');
    const report = join(results, 'report.json');
    if (!existsSync(gate) || !existsSync(report)) continue;
    try {
      for (const f of [gate, report]) {
        const st = lstatSync(f);
        if (!st.isFile()) throw new Error(`${f.slice(dir.length + 1)} is not a regular file`);
        if (st.size > MAX_LEG_BYTES) throw new Error(`${f.slice(dir.length + 1)} is over ${MAX_LEG_BYTES} bytes`);
      }
      const read = (rel: string, abs: string) => (trusted ? trusted.read(name, join(dir, name), rel, MAX_LEG_BYTES) : readFileSync(abs, 'utf8'));
      const gateText = read('test-results/gate-result.json', gate);
      const reportText = read('test-results/report.json', report);
      if (gateText === undefined || reportText === undefined) throw new Error(UNRECORDED);
      const parsed = LegFile.safeParse(JSON.parse(gateText));
      if (!parsed.success) throw new Error(`gate-result.json does not match the schema (${parsed.error.issues[0]?.path.join('.') || '(root)'}: ${parsed.error.issues[0]?.code})`);
      legs.push({ name, attempt: Number(m[1]), leg: parsed.data as LegFile, report: parsePlaywrightReport(reportText) as DetailedReport });
    } catch (e) {
      bad.push({ name, attempt: Number(m[1]), reason: (e as Error).message.split('\n')[0]!.slice(0, 300) });
    }
  }
  return { legs, bad };
}

/** gh's wording when a run has no artifact matching the pattern (it has changed between versions). */
export const NO_ARTIFACTS_MESSAGE = /no (valid )?artifacts?( found)?/i;

/** Jobs that only resolve, sum up or report: a success of one of them proves no leg ran. */
const BOOKKEEPING_JOB = /resolve|result|report|summary/i;

export interface RunJob {
  name: string;
  conclusion: string | null;
}

/**
 * BT-5887: what a run with no `report-*` artifact at all means.
 * - `noop`: the run succeeded and no leg job did (edge had not moved, every leg skipped): nothing
 *   to triage.
 * - `loud`: a leg job succeeded or failed yet left no report. That is a harness or infra fault and
 *   must stay a red, never be swallowed.
 * - `triage`: the run failed with no reports; triage files it as `infra` (a run that died early).
 */
export function noReportsVerdict(conclusion: string, jobs: readonly RunJob[]): 'noop' | 'loud' | 'triage' {
  if (conclusion !== 'success') return 'triage';
  const ranLeg = jobs.some((j) => j.conclusion !== null && j.conclusion !== 'skipped' && !BOOKKEEPING_JOB.test(j.name));
  return ranLeg ? 'loud' : 'noop';
}
