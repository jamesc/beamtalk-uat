// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The J9 report (ADR 0154 § 7): what the isolated `report` job computes from the J9
 * jobs' artifacts. Those jobs ran third-party code, so everything here is DATA: it is
 * parsed (JSON + Zod), never executed, and every string that reaches a job summary or
 * a workflow command is escaped.
 */
import type { MatrixLeg } from './resolve.ts';
import { CanaryRecord } from '../schemas/index.ts';
import { evaluateLeg, renderLeg, type GateResult, type PlaywrightReport } from './gate-result.ts';
import { gatesOn, type TargetsFile } from './targets.ts';

export const J9_FILE = 'journeys/j9-canaries.test.ts';
export const J9_CONSUMER_TAG = `${J9_FILE}::J9 canaries › latest tag › consumer: build and test`;

/** The artifact a J9 leg uploads. The report job finds each leg's output by this name. */
export function legArtifact(leg: Pick<MatrixLeg, 'target' | 'otp_role' | 'shard' | 'shards'>): string {
  return `j9-report-${leg.target}-otp${leg.otp_role}-${leg.shard}of${leg.shards}`;
}

/** What the report job found for one leg. Absent pieces are `undefined`, never guessed. */
export interface LegInput {
  leg: MatrixLeg;
  /** report.json text, or undefined when the leg uploaded none (crashed, cancelled, infra). */
  report?: string;
  /** j9/*.json file name -> text. */
  records: Record<string, string>;
}

export interface J9Report {
  /** `fail` iff a leg's gate result fails (a blocking red, an unlisted test, a missing leg...). */
  verdict: 'pass' | 'fail';
  /** Every leg produced a report: the run is a real observation of this edge. */
  complete: boolean;
  legs: GateResult[];
  records: CanaryRecord[];
  /** Latest-tag consumer reds, whatever the test's status: what would block a promotion once graduated. */
  blockingClass: string[];
  /** Red only under --warnings-as-errors, on the latest tag. */
  newWarnings: string[];
  /** Default-branch reds (either pass). */
  defaultBranch: string[];
  skipped: string[];
  summary: string;
  commands: string[];
}

const MAX_REPORT = 32 * 1024 * 1024;
const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[`|]/g, "'").replace(/</g, '&lt;').slice(0, 400);
const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** `package@ref (commit): file:line: message` for one red pass of a record. */
function finding(r: CanaryRecord, pass: 'consumer' | 'werror'): string {
  const d = r[pass]?.first;
  const where = d?.file ? `${d.file}${d.line ? `:${d.line}` : ''}` : '(no file)';
  return `${r.package}@${r.refName}${r.commit ? ` (${r.commit.slice(0, 12)})` : ''}: ${pass === 'werror' ? '--warnings-as-errors ' : ''}${d?.command ?? 'build'}: ${where}: ${d?.message ?? 'failed'}`;
}

export function buildJ9Report(inputs: LegInput[], targets: TargetsFile): J9Report {
  const j9Tests = targets.test.filter((t) => t.id.startsWith(`${J9_FILE}::`));
  const legs: GateResult[] = [];
  const records: CanaryRecord[] = [];
  let complete = true;
  for (const input of inputs) {
    const identity = { target: input.leg.target, otp: input.leg.otp_role };
    let report: PlaywrightReport = { suites: [], errors: [] };
    const errors: string[] = [];
    if (input.report === undefined) {
      complete = false;
      errors.push(`${input.leg.name}: no report.json (the leg crashed, was cancelled or uploaded nothing)`);
    } else if (input.report.length > MAX_REPORT) {
      errors.push(`${input.leg.name}: report.json is larger than ${MAX_REPORT} bytes`);
    } else {
      try {
        report = JSON.parse(input.report) as PlaywrightReport;
      } catch (e) {
        errors.push(`${input.leg.name}: report.json is not JSON (${(e as Error).message})`);
      }
    }
    const res = evaluateLeg(report, targets, identity);
    res.errors.push(...errors);
    // Every J9 test that gates on this leg must have run on it: one that silently did not
    // (a rename, a crash before it started) is not a green.
    for (const t of j9Tests) {
      if (input.report !== undefined && gatesOn(t, identity.target, identity.otp) && !(t.id in res.results)) {
        res.errors.push(`${input.leg.name}: ${t.id} did not run`);
      }
    }
    for (const [name, text] of Object.entries(input.records).sort(([a], [b]) => (a < b ? -1 : 1))) {
      try {
        records.push(CanaryRecord.parse(JSON.parse(text)));
      } catch (e) {
        res.errors.push(`${input.leg.name}: record ${name} is malformed: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    if (res.errors.length) res.verdict = 'fail';
    legs.push(res);
  }

  const blockingClass: string[] = [];
  const newWarnings: string[] = [];
  const defaultBranch: string[] = [];
  const skipped: string[] = [];
  for (const r of records) {
    if (r.skipped) {
      skipped.push(`${r.package}@${r.refName}: ${r.skipped}`);
      continue;
    }
    const consumerRed = r.consumer && !r.consumer.ok;
    const werrorOnly = r.werror && !r.werror.ok && r.consumer?.ok;
    if (r.ref === 'tag') {
      if (consumerRed) blockingClass.push(finding(r, 'consumer'));
      if (werrorOnly) newWarnings.push(finding(r, 'werror'));
    } else {
      if (consumerRed) defaultBranch.push(finding(r, 'consumer'));
      if (werrorOnly) defaultBranch.push(finding(r, 'werror'));
    }
  }

  const verdict = legs.some((l) => l.verdict === 'fail') ? 'fail' : 'pass';
  const ok = (p?: { ok: boolean; noTests?: boolean }) => (p === undefined ? '–' : p.ok ? (p.noTests ? '✅ (no tests)' : '✅') : '❌');
  const rows = records.map((r) => {
    const first = (!r.consumer?.ok ? r.consumer?.first : r.werror?.ok === false ? r.werror.first : undefined);
    const note = r.skipped ?? (first ? `${first.file ?? ''}${first.line ? `:${first.line}` : ''} ${first.message}` : '');
    return `| ${md(r.package)} | ${r.ref === 'tag' ? `tag ${md(r.refName)}` : 'default branch'} | ${r.commit ? `\`${r.commit.slice(0, 12)}\`` : '–'} | ${r.skipped ? 'skipped' : ok(r.consumer)} | ${r.skipped ? 'skipped' : ok(r.werror)} | ${md(note)} |`;
  });
  const legParts = legs.map(renderLeg);
  const summary = [
    `## J9 downstream canaries: ${verdict.toUpperCase()}${complete ? '' : ' (incomplete: a leg reported nothing)'}`,
    '',
    `- blocking-class (latest tag, build/test): **${blockingClass.length}**`,
    `- new warnings (latest tag, only under --warnings-as-errors; never blocking): **${newWarnings.length}**`,
    `- default branch (never blocking): **${defaultBranch.length}**`,
    `- skipped (min-beamtalk): **${skipped.length}**`,
    '',
    ...legParts.map((p) => p.summary),
    '',
    '| package | ref | commit | build + test | --warnings-as-errors | first diagnostic / note |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    ...(records[0]?.indexCommit ? ['', `Registry index at \`${records[0].indexCommit}\`; toolchain \`${md(records[0].toolchain)}\`.`] : []),
  ].join('\n');
  const commands = [
    ...legParts.flatMap((p) => p.commands),
    ...legs.flatMap((l) => l.errors.map((e) => `::error title=J9 report::${cmd(e)}`)),
    ...blockingClass.map((f) => `::warning title=J9 blocking-class red::${cmd(f)}`),
    ...newWarnings.map((f) => `::warning title=J9 new warning::${cmd(f)}`),
    ...defaultBranch.map((f) => `::warning title=J9 default-branch red::${cmd(f)}`),
    ...skipped.map((s) => `::notice title=J9 skipped::${cmd(s)}`),
  ];
  return { verdict, complete, legs, records, blockingClass, newWarnings, defaultBranch, skipped, summary, commands };
}

/** The commit status a J9 report posts (edge-hourly): what would block, plus the counts. */
export function statusFor(r: J9Report): { state: 'success' | 'failure' | 'error'; description: string } {
  const state = !r.complete ? 'error' : r.verdict === 'fail' || r.blockingClass.length ? 'failure' : 'success';
  const description =
    `J9: ${r.blockingClass.length} blocking-class, ${r.newWarnings.length} new-warning, ${r.defaultBranch.length} default-branch` +
    (r.skipped.length ? `, ${r.skipped.length} skipped` : '') +
    (r.complete ? '' : '; incomplete');
  return { state, description: description.slice(0, 140) };
}
