// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The private security run's results, as the public gate sees them (BT-5320, ADR 0154 § 7).
 *
 * jamesc/beamtalk-uat-security runs distribution-security and secret-leakage tests privately and
 * sends back ONLY `{run_id, sha, results: {SEC-xNN: pass|fail|skip}}` (`security-results`,
 * schemas/dispatch.ts). gate.yml's `security-results` job checks it against the IDs in
 * targets.toml (`[[security.test]]`): a `blocking` test that did not pass fails THAT job; an
 * `incubating` red is recorded and never fails it. The job records the validated payload (the
 * `security-results` artifact) so the results can be tied to their candidate by its `sha`
 * (BT-5433): the release handshake folds the candidate's security verdict into `uat-gate` once
 * any security test is `blocking` (`securityGate`, lib/security-tie.ts), and graduate.yml counts
 * green nightlies per ID by sha. Details of a red are never here: the private repository files
 * them in Linear.
 */
import type { SecurityResultsPayload } from '../schemas/dispatch.ts';
import type { RunResult } from './gate-result.ts';
import type { TargetsFile } from './targets.ts';

export interface SecurityRow {
  id: string;
  category: string;
  status: 'incubating' | 'blocking';
  outcome: 'pass' | 'fail' | 'skip';
}

export interface SecurityVerdict {
  rows: SecurityRow[];
  /** Contract errors: an ID targets.toml does not list, or a listed ID the run did not report. */
  errors: string[];
  /** Blocking tests that failed. */
  blockingReds: string[];
  ok: boolean;
}

export function securityVerdict(targets: TargetsFile, payload: SecurityResultsPayload): SecurityVerdict {
  const listed = new Map(targets.security.test.map((t) => [t.id, t]));
  const errors: string[] = [];
  for (const id of Object.keys(payload.results)) if (!listed.has(id)) errors.push(`${id}: reported, but not listed in targets.toml [[security.test]]`);
  const rows: SecurityRow[] = [];
  for (const t of [...listed.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const outcome = payload.results[t.id];
    if (!outcome) {
      errors.push(`${t.id}: listed in targets.toml, but the run did not report it`);
      continue;
    }
    rows.push({ id: t.id, category: t.category, status: t.status, outcome });
  }
  // A blocking test that did not run is not a pass (CLAUDE.md: skipped or absent is a failure).
  const blockingReds = rows.filter((r) => r.status === 'blocking' && r.outcome !== 'pass').map((r) => r.id);
  return { rows, errors, blockingReds, ok: errors.length === 0 && blockingReds.length === 0 };
}

/** The job summary: ID, category, status, outcome. Nothing else is known here, by design. */
export function renderSecuritySummary(v: SecurityVerdict, runId: number, sha?: string): string {
  const lines = [
    `## Security results${sha ? ` for ${sha}` : ''} (private run ${runId})`,
    '',
    'Only pass, fail or skip per test ID is reported here (ADR 0154 § 7). Details are private.',
    '',
    '| Test | Category | Status | Outcome |',
    '| --- | --- | --- | --- |',
    ...v.rows.map((r) => `| ${r.id} | ${r.category} | ${r.status} | ${r.outcome} |`),
  ];
  if (v.errors.length) lines.push('', '**Contract errors**', '', ...v.errors.map((e) => `- ${e}`));
  if (v.blockingReds.length) lines.push('', `**Blocking reds:** ${v.blockingReds.join(', ')}`);
  return lines.join('\n') + '\n';
}

/** The security half of a release candidate's result (BT-5433). */
export interface SecurityGate {
  /** False while every security test is `incubating`: the results then never gate a release. */
  gating: boolean;
  result?: RunResult;
  why: string;
}

/**
 * The candidate's security verdict, for the release handshake. It gates only once a security test
 * is `blocking`. Then: results for another commit, or none at all, are `inconclusive` (never
 * `success`); a contract error or a blocking test that did not pass is `failure`.
 */
export function securityGate(targets: TargetsFile, record: SecurityResultsPayload | undefined, sha: string): SecurityGate {
  if (!targets.security.test.some((t) => t.status === 'blocking')) return { gating: false, why: 'no security test is blocking' };
  if (!record || record.sha !== sha) return { gating: true, result: 'inconclusive', why: `no security results for ${sha} yet` };
  // Only what a gate result counts: a blocking test that did not pass or was not reported, and
  // an ID targets.toml does not list (an unlisted test fails a gate run too). An incubating test
  // the private run does not report yet never holds back a release.
  const v = securityVerdict(targets, record);
  const blockingMissing = targets.security.test.filter((t) => t.status === 'blocking' && !(t.id in record.results)).map((t) => t.id);
  const unlisted = Object.keys(record.results).filter((id) => !targets.security.test.some((t) => t.id === id));
  if (v.blockingReds.length || blockingMissing.length || unlisted.length) {
    return { gating: true, result: 'failure', why: `the security results for ${sha} (private run ${record.run_id}) are red: ${v.blockingReds.length} blocking red(s), ${blockingMissing.length} blocking test(s) not reported, ${unlisted.length} unlisted ID(s)` };
  }
  return { gating: true, result: 'success', why: `every blocking security test passed for ${sha} (private run ${record.run_id})` };
}

/** The candidate's result with its security verdict folded in: failure, then inconclusive, win. */
export function combineResults(gate: RunResult, security: SecurityGate): RunResult {
  if (!security.gating || !security.result) return gate;
  if (gate === 'failure' || security.result === 'failure') return 'failure';
  if (gate === 'inconclusive' || security.result === 'inconclusive') return 'inconclusive';
  return 'success';
}
