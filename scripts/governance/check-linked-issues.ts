// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (BT-5715). Runs linked-issues.ts against Linear.
//
//   LINEAR_API_KEY=... tsx scripts/governance/check-linked-issues.ts
//
// Run by linked-issues.yml on main and on a schedule, never for a pull request.
import { appendFileSync } from 'node:fs';
import { loadTargets } from '../../lib/targets.ts';
import { linearClient } from '../triage/linear.ts';
import { linkedEntries, linkedIssueProblems } from './linked-issues.ts';

const key = process.env.LINEAR_API_KEY;
if (!key) {
  console.log('::warning title=linked issues::LINEAR_API_KEY is not set; the linked issues were not checked');
  process.exit(0);
}
const linear = linearClient(key);
const targets = loadTargets();
const problems = await linkedIssueProblems(targets, async (id) => {
  const s = await linear.getIssue!(id);
  return s ? { stateType: s.stateType, stateName: s.stateName, duplicateOf: s.duplicateOf } : null;
});
const checked = linkedEntries(targets).length;
const text = problems.length
  ? ['### Linked issues of incubating tests', '', ...problems.map((p) => `- ${p}`)].join('\n')
  : `### Linked issues of incubating tests\n\nAll ${checked} incubating entries with links have an open linked issue.`;
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
for (const p of problems) console.log(`::error title=linked issue::${p}`);
process.exit(problems.length ? 1 : 0);
