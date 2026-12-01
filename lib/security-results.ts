// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The private security run's results, as the public gate sees them (BT-5320, ADR 0154 § 7).
 *
 * jamesc/beamtalk-uat-security runs distribution-security and secret-leakage tests privately and
 * sends back ONLY `{run_id, results: {SEC-xNN: pass|fail|skip}}` (`security-results`,
 * schemas/dispatch.ts). gate.yml's `security-results` job checks it against the IDs in
 * targets.toml (`[[security.test]]`): a `blocking` test that did not pass fails THAT job; an
 * `incubating` red is recorded and never fails it. The results arrive in their own Gate run, after
 * the candidate's run, and carry no version: they do not gate the promotion handshake (CLAUDE.md
 * "Security tests (private)"). Details of a red are never here: the private repository files them
 * in Linear.
 */
import type { SecurityResultsPayload } from '../schemas/dispatch.ts';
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
export function renderSecuritySummary(v: SecurityVerdict, runId: number): string {
  const lines = [
    `## Security results (private run ${runId})`,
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
