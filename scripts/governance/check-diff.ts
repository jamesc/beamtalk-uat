// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). The `governance.yml` tripwire.
//
//   tsx scripts/governance/check-diff.ts [--repo <dir>]
//
// Reads the pull_request / pull_request_review event from GITHUB_EVENT_PATH, diffs
// tests/** and lib/** against the base, and fails when the diff weakens the suite
// unless the owner (the `*` rule of CODEOWNERS) has APPROVED the head SHA as a User.
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { report, show, violationsBetween } from './diff.ts';
import { ownerApproved, ownerFromCodeowners, type Review } from './rules.ts';

async function fetchReviews(repo: string, pr: number, token: string): Promise<Review[]> {
  const out: Review[] = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (!res.ok) throw new Error(`reviews API: ${res.status} ${await res.text()}`);
    const batch = (await res.json()) as Review[];
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const repo = resolve(argv[argv.indexOf('--repo') + 1] ?? '.');
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8')) as {
    pull_request: { number: number; head: { sha: string }; base: { sha: string } };
  };
  const { number, head, base } = event.pull_request;
  const violations = violationsBetween(repo, base.sha, head.sha);
  if (violations.length === 0) {
    console.log('governance: no tripwire fired');
    return;
  }
  // The owner comes from the BASE's CODEOWNERS: a PR must not pick its own approver.
  // (Only the very first PR that introduces CODEOWNERS has no base copy.)
  const codeowners = show(repo, base.sha, 'CODEOWNERS') ?? readFileSync(join(repo, 'CODEOWNERS'), 'utf8');
  const owner = ownerFromCodeowners(codeowners);
  const reviews = await fetchReviews(process.env.GITHUB_REPOSITORY!, number, process.env.GH_TOKEN!);
  const approved = ownerApproved(reviews, owner, head.sha);
  const text = report(violations, owner, approved);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (!approved) {
    console.log(`::error title=governance::${violations.length} tripwire(s) fired; waiting for an APPROVED review from ${owner} on ${head.sha.slice(0, 7)}`);
    process.exit(1);
  }
}

await main();
