// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The run verdict's inputs, read as DATA from the legs' raw reports (BT-5716).
 *
 * A gate leg runs the candidate toolchain, as the runner user (which has sudo), in the job's
 * workspace. Whatever that job computes about itself (its gate-result.json, a targets.toml it
 * read, the scripts that read it) the candidate could have rewritten first. So the verdict job
 * does not read any of it: it downloads each leg's `report-*` artifact, parses the Playwright
 * report it holds with a schema (lib/untrusted.ts), and evaluates it itself, in a fresh job, with
 * the targets.toml and code of its own checkout. The report is still what the leg observed (the
 * tests ran there), but nothing the leg wrote decides which tests count or how.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TargetName, type Channel } from '../schemas/index.ts';
import { collectResults, evaluateLeg, LegResultFile, type GateResult, type PlannedLeg, type PlaywrightReport, type RunInputs } from './gate-result.ts';
import { parsePlaywrightReport } from './untrusted.ts';
import type { Trusted } from './provenance.ts';
import type { TargetsFile } from './targets.ts';

/** A leg of the run's matrix, as resolve planned it (gate.yml, fast-set.yml, pr-gate.yml). */
export interface MatrixLegIn extends PlannedLeg {
  /** The OTP major the leg ran: the report artifact is named for it. */
  otp: number;
}

/**
 * The small artifact a leg uploads for the verdict: its report.json alone, named
 * `leg-report-<target>-otp<major>-<shard>-<attempt>` (`uat-leg-report-...` in pr-gate.yml, whose
 * names must not clash with its caller's).
 */
const REPORT = /^(?:uat-)?leg-report-(linux-x86_64|macos-arm64|macos-x86_64|windows-x86_64)-otp(\d+)-(\d+)-(\d+)$/;

export function parseReportArtifact(name: string): { target: TargetName; otp: number; shard: number; attempt: number } | null {
  const m = REPORT.exec(name);
  if (!m) return null;
  return { target: TargetName.parse(m[1]), otp: Number(m[2]), shard: Number(m[3]), attempt: Number(m[4]) };
}

/** The largest report.json read: a whole leg's report is a few MiB. */
export const MAX_REPORT_BYTES = 64 * 1024 * 1024;

/** One leg's evaluated result for one attempt, ready for the verdict and the graduation artifact. */
export interface EvaluatedLeg {
  leg: MatrixLegIn;
  attempt: number;
  /** The evaluated result; null when the report did not parse (a red, never a pass). */
  result: GateResult | null;
  /** How many tests the report holds at all. */
  ran?: number;
  /** Why it is null, or a note. */
  note?: string;
}

export interface LoadOptions {
  planned: MatrixLegIn[];
  targets: TargetsFile;
  /** The run's attempt: a report named for a later attempt was not uploaded by this run's legs. */
  runAttempt?: number;
  /** The test directories the legs ran and the id prefixes they never run (as gate-result.ts). */
  dirs?: string[];
  exclude?: string[];
  /** The run's channel (evaluateLeg's `channel`). */
  channel?: Channel;
  warn?: (m: string) => void;
  /**
   * BT-5650: when set, a report is read only if its sha256 is the one the leg's trusted step
   * recorded for that artifact (lib/provenance.ts). Any other is not read, and its artifact name is
   * passed to `untrusted`: a file a third-party job uploaded under the leg's name is never its result.
   */
  trusted?: Trusted;
  untrusted?: (artifact: string, attempt: number) => void;
}

/**
 * Evaluate every leg report under `dir` (one directory per downloaded artifact). A report for no
 * planned leg, or for a later attempt than the run's, is not read. An artifact with no report.json
 * is not a result (the leg crashed before Playwright wrote one: `no gate result`, inconclusive);
 * one whose report.json is not a regular file, too large, not JSON or not a Playwright report is
 * a malformed result (a red).
 */
export function loadLegReports(dir: string, o: LoadOptions): EvaluatedLeg[] {
  const warn = o.warn ?? (() => {});
  const out: EvaluatedLeg[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const id = parseReportArtifact(name);
    if (!id) continue;
    if (o.runAttempt !== undefined && Number.isInteger(o.runAttempt) && id.attempt > o.runAttempt) {
      warn(`${name}: attempt ${id.attempt} is after this run's attempt ${o.runAttempt}; not read`);
      continue;
    }
    const leg = o.planned.find((l) => l.target === id.target && l.otp === id.otp && l.shard === id.shard);
    if (!leg) {
      warn(`${name}: no planned leg ran ${id.target} OTP ${id.otp} shard ${id.shard}; not read`);
      continue;
    }
    const file = join(dir, name, 'report.json');
    if (!existsSync(file)) {
      warn(`${name}: no report.json (the leg stopped before Playwright reported)`);
      continue;
    }
    let text: string | undefined;
    if (o.trusted) {
      text = o.trusted.read(name, join(dir, name), 'report.json', MAX_REPORT_BYTES);
      if (text === undefined) {
        warn(`${name}: its report.json is not the one the leg recorded (no trusted provenance); not read`);
        o.untrusted?.(name, id.attempt);
        continue;
      }
    }
    let report: PlaywrightReport;
    try {
      const st = lstatSync(file);
      if (!st.isFile()) throw new Error('report.json is not a regular file');
      if (st.size > MAX_REPORT_BYTES) throw new Error(`report.json is over ${MAX_REPORT_BYTES} bytes`);
      report = parsePlaywrightReport(text ?? readFileSync(file, 'utf8'));
    } catch (e) {
      const note = (e as Error).message.split('\n')[0]!;
      warn(`${name}: ${note}`);
      out.push({ leg, attempt: id.attempt, result: null, note });
      continue;
    }
    const result = evaluateLeg(report, o.targets, { target: leg.target, otp: leg.otp_role }, {
      complete: (leg.grep ?? '') === '' && (leg.shards ?? 1) === 1,
      dirs: o.dirs,
      exclude: o.exclude,
      channel: o.channel,
    });
    out.push({ leg, attempt: id.attempt, result, ran: collectResults(report).length });
  }
  return out;
}

/** The verdict's `found` from evaluated legs (a JSON round trip, read back as the verdict reads it). */
export function toFound(legs: EvaluatedLeg[]): RunInputs['found'] {
  return legs.map((e) => ({
    target: e.leg.target,
    otp_role: e.leg.otp_role,
    shard: e.leg.shard,
    shards: e.leg.shards,
    grep: e.leg.grep,
    attempt: e.attempt,
    result: e.result ? LegResultFile.parse(JSON.parse(JSON.stringify(e.result))) : null,
    ...(e.ran === undefined ? {} : { ran: e.ran }),
  }));
}

/** `playwright test --list --reporter=json` output, as the ids it lists. */
export function listedIds(listJson: string): string[] {
  return [...new Set(collectResults(parsePlaywrightReport(listJson)).map((r) => r.id))].sort();
}
