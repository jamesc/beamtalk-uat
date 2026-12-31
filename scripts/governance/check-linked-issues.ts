// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (BT-5715, BT-5736). Runs linked-issues.ts against the tracker of each issue
// (issue-lookup.ts: Linear for `BT-n`, GitHub for `owner/repo#n`, BT-7559) and the latest completed
// nightly Gate run's `gate-result-*` artifacts (read with the workflow's own token).
//
//   LINEAR_API_KEY=... GH_TOKEN=... [SECURITY_ISSUES_TOKEN=...] tsx scripts/governance/check-linked-issues.ts
//
// Run by linked-issues.yml on main and on a schedule, never for a pull request.
import { appendFileSync } from 'node:fs';
import { loadTargets } from '../../lib/targets.ts';
import { issueTracker } from '../../lib/issue-tracker.ts';
import { issueLookup, skipsWithoutKey } from './issue-lookup.ts';
import { linkedEntries, linkedIssueProblems } from './linked-issues.ts';
import { latestNightly } from './nightlies.ts';

const skip = skipsWithoutKey(issueTracker(), process.env);
if (skip) {
  console.log(`::warning title=linked issues::${skip}; the linked issues were not checked`);
  process.exit(0);
}
const lookup = issueLookup(process.env);
const targets = loadTargets();
const nightly = latestNightly((m) => console.log(`::warning title=linked issues::${m}`));
console.log('error' in nightly ? `latest nightly: could not be read (${nightly.error})` : `latest nightly: run ${nightly.runId}, ${nightly.outcomes.size} tests ran`);
const problems = await linkedIssueProblems(
  targets,
  async (id) => {
    const s = await lookup(id);
    return s ? { stateType: s.stateType, stateName: s.stateName, duplicateOf: s.duplicateOf } : null;
  },
  nightly,
);
const checked = linkedEntries(targets).length;
const source = 'error' in nightly ? `the latest nightly could not be read: ${nightly.error}` : `latest nightly: run ${nightly.runId}`;
const text = problems.length
  ? ['### Linked issues of incubating tests', '', `(${source})`, '', ...problems.map((p) => `- ${p}`)].join('\n')
  : `### Linked issues of incubating tests\n\nAll ${checked} incubating entries with links hold (${source}).`;
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
for (const p of problems) console.log(`::error title=linked issue::${p}`);
process.exit(problems.length ? 1 : 0);
