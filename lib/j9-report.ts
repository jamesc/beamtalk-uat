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
import { classify, describeFinding } from './canary.ts';
import { evaluateLeg, renderLeg, type GateResult, type PlaywrightReport } from './gate-result.ts';
import { mergeLegs } from './graduation.ts';
import { gatesOn, inIsolatedSuite, ISOLATED_SUITES, statusOn, type IsolatedSuite, type TargetsFile } from './targets.ts';
import { parsePlaywrightReport } from './untrusted.ts';

export const J9_FILE = ISOLATED_SUITES.j9.file;
export const J3_FILE = ISOLATED_SUITES.j3.file;
export const J9_CONSUMER_TAG = `${J9_FILE}::J9 canaries › latest tag › consumer: build and test`;

/** The suite an isolated leg runs (a matrix from before J3 has no `suite`: J9). */
export const legSuite = (leg: Pick<MatrixLeg, 'suite'>): IsolatedSuite => leg.suite ?? 'j9';

/**
 * The artifact an isolated leg uploads. The report job finds each leg's output by this
 * name; j9.yml builds the same one (`j9-report-` + `j3-` for a J3 leg + the rest).
 */
export function legArtifact(leg: Pick<MatrixLeg, 'target' | 'otp_role' | 'shard' | 'shards' | 'suite'>): string {
  const suite = legSuite(leg) === 'j9' ? '' : `${legSuite(leg)}-`;
  return `j9-report-${suite}${leg.target}-otp${leg.otp_role}-${leg.shard}of${leg.shards}`;
}

/** What the report job found for one leg. Absent pieces are `undefined`, never guessed. */
export interface LegInput {
  leg: MatrixLeg;
  /** report.json text, or undefined when the leg uploaded none (crashed, cancelled, infra). */
  report?: string;
  /** j9/*.json file name -> text. */
  records: Record<string, string>;
}

/** A record, and the leg (target, OTP role) it came from. */
export interface LegRecord {
  target: string;
  otp: 'min' | 'max';
  rec: CanaryRecord;
}

export interface J9Report {
  /**
   * `fail` iff a leg fails: a red or not-run J9 test that is BLOCKING on that leg, an
   * unlisted test, or an error on a leg where a J9 test is blocking (its result cannot be
   * trusted). Errors on a leg where every J9 test is incubating or advisory are reported
   * (and filed) but do not fail: third-party code must not block the gate any other way.
   */
  verdict: 'pass' | 'fail';
  /** Every leg reported, with no errors: the run is a full observation of this candidate. */
  complete: boolean;
  /** The suites (`J9`, `J3`) with a leg that reported nothing or reported errors. */
  incomplete: string[];
  legs: GateResult[];
  records: LegRecord[];
  /** Latest-tag consumer reds, whatever the test's status: what blocks a promotion once graduated. */
  blockingClass: string[];
  /** Red only under --warnings-as-errors, on the latest tag. */
  newWarnings: string[];
  /** Default-branch reds (either pass): a registry package's never block; a `[[j9.repo]]` package's follow its test's status. */
  defaultBranch: string[];
  /** Refs that could not be tested at all (clone failed, a guard fired). */
  untested: string[];
  skipped: string[];
  summary: string;
  commands: string[];
}

const MAX_REPORT = 32 * 1024 * 1024;
const md = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[`|]/g, "'").replace(/</g, '&lt;').slice(0, 400);
const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** `[target] package@ref (commit): beamtalk build: file:line: message` for one red pass. */
const finding = (lr: LegRecord, pass: 'consumer' | 'werror') => `[${lr.target}] ${describeFinding(lr.rec, pass)}`;

export function buildJ9Report(inputs: LegInput[], targets: TargetsFile): J9Report {
  const legs: GateResult[] = [];
  const records: LegRecord[] = [];
  let complete = true;
  const incomplete = new Set<string>();
  for (const input of inputs) {
    const identity = { target: input.leg.target, otp: input.leg.otp_role };
    // A leg runs one suite (J9, J3 or the isolated adversarial tests): its tests are the ones
    // that must have run here.
    const suite = legSuite(input.leg);
    const here = targets.test.filter((t) => inIsolatedSuite(t, suite) && gatesOn(t, identity.target, identity.otp));
    const blockingHere = here.filter((t) => statusOn(t, identity.target) === 'blocking');
    let report: PlaywrightReport = { suites: [], errors: [] };
    const errors: string[] = [];
    if (input.report === undefined) {
      errors.push(`${input.leg.name}: no report.json (the leg crashed, was cancelled or uploaded nothing)`);
    } else if (input.report.length > MAX_REPORT) {
      errors.push(`${input.leg.name}: report.json is larger than ${MAX_REPORT} bytes`);
    } else {
      try {
        report = parsePlaywrightReport(input.report);
      } catch (e) {
        errors.push(`${input.leg.name}: ${(e as Error).message}`);
      }
    }
    const res = evaluateLeg(report, targets, identity);
    // Every test of the leg's suite that gates on it must have run on it: one that did not (a
    // rename, the global timeout, a crash before it started) is not a green.
    for (const t of here) {
      if (t.id in res.results) continue;
      if (statusOn(t, identity.target) === 'blocking') {
        if (!res.blocking_not_run.includes(t.id)) res.blocking_not_run.push(t.id);
      } else if (input.report !== undefined) {
        errors.push(`${input.leg.name}: ${t.id} did not run`);
      }
    }
    for (const [name, text] of Object.entries(input.records).sort(([a], [b]) => (a < b ? -1 : 1))) {
      try {
        records.push({ ...identity, rec: CanaryRecord.parse(JSON.parse(text)) });
      } catch (e) {
        errors.push(`${input.leg.name}: record ${name} is malformed: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    res.errors.push(...errors);
    if (res.errors.length) {
      complete = false;
      incomplete.add(legSuite(input.leg).toUpperCase());
    }
    const gating = res.blocking_failures.length || res.blocking_not_run.length || res.unlisted.length || (res.errors.length && blockingHere.length);
    res.verdict = gating ? 'fail' : 'pass';
    legs.push(res);
  }

  const blockingClass: string[] = [];
  const newWarnings: string[] = [];
  const defaultBranch: string[] = [];
  const untested: string[] = [];
  const skipped: string[] = [];
  for (const lr of records) {
    const r = lr.rec;
    if (r.skipped) {
      skipped.push(`[${lr.target}] ${r.package}@${r.refName}: ${r.skipped}`);
      continue;
    }
    if (r.error) {
      untested.push(`[${lr.target}] ${r.package}@${r.refName}: ${r.error}`);
      continue;
    }
    const { consumerRed, werrorOnly } = classify(r);
    if (r.ref === 'tag') {
      if (consumerRed) blockingClass.push(finding(lr, 'consumer'));
      if (werrorOnly) newWarnings.push(finding(lr, 'werror'));
    } else {
      if (consumerRed) defaultBranch.push(finding(lr, 'consumer'));
      if (werrorOnly) defaultBranch.push(finding(lr, 'werror'));
    }
  }

  const verdict = legs.some((l) => l.verdict === 'fail') ? 'fail' : 'pass';
  const ok = (p?: { ok: boolean; noTests?: boolean }) => (p === undefined ? '–' : p.ok ? (p.noTests ? '✅ (no tests)' : '✅') : '❌');
  const rows = records.map(({ target, rec: r }) => {
    const first = !r.consumer?.ok ? r.consumer?.first : r.werror?.ok === false ? r.werror.first : undefined;
    const note = r.skipped ?? r.error ?? (first ? `${first.file ?? ''}${first.line ? `:${first.line}` : ''} ${first.message}` : '');
    const state = (p?: { ok: boolean; noTests?: boolean }) => (r.skipped ? 'skipped' : r.error ? 'not tested' : ok(p));
    return `| ${target} | ${md(r.package)} | ${r.ref === 'tag' ? `tag ${md(r.refName)}` : 'default branch'} | ${r.commit ? `\`${r.commit.slice(0, 12)}\`` : '–'} | ${state(r.consumer)} | ${state(r.werror)} | ${md(note)} |`;
  });
  const legParts = legs.map((l) => renderLeg(l));
  const first = records[0]?.rec;
  const summary = [
    `## J9 downstream canaries (and J3): ${verdict.toUpperCase()}${complete ? '' : ' (incomplete: a leg reported nothing or reported errors)'}`,
    '',
    `- blocking-class (latest tag, build/test): **${blockingClass.length}**`,
    `- new warnings (latest tag, only under --warnings-as-errors; never blocking): **${newWarnings.length}**`,
    `- default branch (never blocking for a registry package; a [[j9.repo]] package blocks once its test graduates): **${defaultBranch.length}**`,
    `- could not be tested: **${untested.length}**`,
    `- skipped (min-beamtalk): **${skipped.length}**`,
    '',
    ...legParts.map((p) => p.summary),
    '',
    '| target | package | ref | commit | build + test | --warnings-as-errors | first diagnostic / note |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    ...(first?.indexCommit ? ['', `Registry index at \`${first.indexCommit}\`; toolchain \`${md(first.toolchain)}\`.`] : []),
  ].join('\n');
  const commands = [
    ...legParts.flatMap((p) => p.commands),
    ...legs.flatMap((l) => l.errors.map((e) => `::${l.verdict === 'fail' ? 'error' : 'warning'} title=J9 report::${cmd(e)}`)),
    ...blockingClass.map((f) => `::warning title=J9 blocking-class red::${cmd(f)}`),
    ...newWarnings.map((f) => `::warning title=J9 new warning::${cmd(f)}`),
    ...defaultBranch.map((f) => `::warning title=J9 default-branch red::${cmd(f)}`),
    ...untested.map((f) => `::warning title=J9 not tested::${cmd(f)}`),
    ...skipped.map((s) => `::notice title=J9 skipped::${cmd(s)}`),
  ];
  return { verdict, complete, incomplete: [...incomplete].sort().reverse(), legs, records, blockingClass, newWarnings, defaultBranch, untested, skipped, summary, commands };
}

/** The commit status a J9 report posts (edge-hourly): what would block, plus the counts. */
export function statusFor(r: J9Report): { state: 'success' | 'failure' | 'error'; description: string } {
  const state = r.verdict === 'fail' || r.blockingClass.length ? 'failure' : !r.complete ? 'error' : 'success';
  const description =
    `J9: ${r.blockingClass.length} blocking-class, ${r.newWarnings.length} new-warning, ${r.defaultBranch.length} default-branch` +
    (r.untested.length ? `, ${r.untested.length} not tested` : '') +
    (r.skipped.length ? `, ${r.skipped.length} skipped` : '') +
    (r.complete ? '' : `; incomplete (${r.incomplete.join(', ') || 'J9'})`);
  return { state, description: description.slice(0, 140) };
}

/**
 * What triage.yml (BT-5309) reads for J9: one `report-j9-<target>-otp<role>-<attempt>`
 * directory per target, shaped like a gate leg's (`test-results/report.json` +
 * `test-results/gate-result.json`). The shards of a target are merged. The report is
 * re-serialised from parsed JSON (never copied as bytes), and the gate result is the one
 * this trusted job computed, not anything the J9 job wrote.
 */
export function triageLegs(
  inputs: LegInput[],
  r: J9Report,
  facts: { channel: string | null; version?: string; tag?: string; sha?: string },
): Array<{ dir: string; target: string; report: PlaywrightReport; gate: GateResult & { channel: string | null; toolchain: object } }> {
  const byTarget = new Map<string, { report: PlaywrightReport; legs: GateResult[] }>();
  inputs.forEach((input, i) => {
    const key = `${input.leg.target}|${input.leg.otp_role}`;
    const cur = byTarget.get(key) ?? { report: { suites: [], errors: [] }, legs: [] };
    if (input.report !== undefined) {
      try {
        const rep = parsePlaywrightReport(input.report);
        cur.report.suites!.push(...(rep.suites ?? []));
        cur.report.errors!.push(...(rep.errors ?? []));
      } catch {
        // already an error on the leg's gate result
      }
    }
    cur.legs.push(r.legs[i]!);
    byTarget.set(key, cur);
  });
  return [...byTarget.entries()].map(([key, v]) => {
    const [target, otp] = key.split('|') as [string, 'min' | 'max'];
    const [gate] = mergeLegs(v.legs);
    return {
      dir: `report-j9-${target}-otp${otp}`,
      target,
      report: v.report,
      gate: { ...gate!, channel: facts.channel, toolchain: { channel: facts.channel ?? undefined, version: facts.version, tag: facts.tag, ...(facts.sha ? { sha: facts.sha } : {}) } },
    };
  });
}
