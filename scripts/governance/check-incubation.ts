// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 10, BT-5718). The 14-day ceiling on incubation and "a red incubating
// test links an open issue" (lib/incubation.ts), run by linked-issues.yml on main and daily next to
// the linked-issues check. Linear is not reachable from a pull request's checks (no secrets for a
// PR or a fork), so, like that check, it runs on main and on a schedule, not in the PR's Governance job.
//
//   LINEAR_API_KEY=... GH_TOKEN=... [SECURITY_ISSUES_TOKEN=...] tsx scripts/governance/check-incubation.ts
//
// Needs the full git history of targets.toml (the date each test landed).
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { incubationProblems, landedDates, type IssueFact } from '../../lib/incubation.ts';
import { loadTargets, TARGETS_TOML } from '../../lib/targets.ts';
import { issueTracker } from '../../lib/issue-tracker.ts';
import { issueLookup, skipsWithoutKey } from './issue-lookup.ts';
import { CLOSED } from './linked-issues.ts';
import { latestNightly } from './nightlies.ts';

const skip = skipsWithoutKey(issueTracker(), process.env);
if (skip) {
  console.log(`::warning title=incubation::${skip}; the incubation ceiling was not checked`);
  process.exit(0);
}
const lookup = issueLookup(process.env);
const targets = loadTargets();
const landed = landedDates(execFileSync('git', ['log', '-p', '--reverse', '--format=%cI', '--', TARGETS_TOML], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 }));
const names = [...new Set([...targets.test.flatMap((t) => t.issues), ...targets.security.test.flatMap((t) => t.issues)])];
const issues = new Map<string, IssueFact>();
for (const n of names) {
  const s = await lookup(n);
  if (!s) continue;
  const closed = CLOSED.has(s.stateType);
  issues.set(n, closed ? { open: false, closedOn: s.issue.completedAt?.slice(0, 10) } : { open: true });
}
const nightly = latestNightly((m) => console.log(`::warning title=incubation::${m}`));
const problems = incubationProblems({ targets, now: new Date(), landed, issues, nightly: 'error' in nightly ? undefined : nightly.outcomes });
// Fail closed: with no readable nightly the "a red test links an open issue" half did not run.
if ('error' in nightly) problems.push(`the latest nightly could not be read (${nightly.error}), so "a red incubating test links an open issue" was not checked; failing closed`);
const text = problems.length ? ['### Incubation ceiling', '', ...problems.map((p) => `- ${p}`)].join('\n') : '### Incubation ceiling\n\nEvery incubating test is within the ceiling and every red one links an open issue.';
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
for (const p of problems) console.log(`::error title=incubation::${p}`);
process.exit(problems.length ? 1 : 0);
