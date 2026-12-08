// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5887: usage: no-reports.ts <conclusion> <jobs.json>
// Called by triage.yml when the run has no `report-*` artifact. Exit 0 (noop or triage as infra),
// exit 1 (a leg ran but left no report: loud).
import { readFileSync } from 'node:fs';
import { noReportsVerdict, type RunJob } from '../../lib/triage-input.ts';

const [conclusion = '', jobsFile = ''] = process.argv.slice(2);
const jobs = (JSON.parse(readFileSync(jobsFile, 'utf8')) as { jobs?: RunJob[] }).jobs ?? [];
const verdict = noReportsVerdict(conclusion, jobs);
if (verdict === 'loud') {
  console.error('::error::a leg job ran but the run has no report-* artifact');
  process.exit(1);
}
console.log(verdict === 'noop' ? 'no report artifacts: every leg skipped, nothing to triage' : 'no report artifacts on a failed run: triaged as infra');
