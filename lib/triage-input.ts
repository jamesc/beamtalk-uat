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
export function loadLegs(dir: string): { legs: LoadedLeg[]; bad: Array<{ name: string; attempt: number; reason: string }> } {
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
      const parsed = LegFile.safeParse(JSON.parse(readFileSync(gate, 'utf8')));
      if (!parsed.success) throw new Error(`gate-result.json does not match the schema (${parsed.error.issues[0]?.path.join('.') || '(root)'}: ${parsed.error.issues[0]?.code})`);
      legs.push({ name, attempt: Number(m[1]), leg: parsed.data as LegFile, report: parsePlaywrightReport(readFileSync(report, 'utf8')) as DetailedReport });
    } catch (e) {
      bad.push({ name, attempt: Number(m[1]), reason: (e as Error).message.split('\n')[0]!.slice(0, 300) });
    }
  }
  return { legs, bad };
}
