// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). The `governance.yml` tripwire.
//
//   tsx scripts/governance/check-diff.ts [--repo <dir>]
//
// Reads the pull_request / pull_request_review event from GITHUB_EVENT_PATH, diffs the PR
// against its merge base, and fails when the diff weakens the suite (rules.ts, and
// targets-diff.ts for targets.toml) unless the owner (the `*` rule of CODEOWNERS) has APPROVED
// the head SHA as a User. BT-5715: a bot PR (head branch `bot/graduation` or
// `bot/triage-links`) whose diff is anything but its bot's own kind of change fails outright.
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkPr, report, show } from './diff.ts';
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
    pull_request: { number: number; head: { sha: string; ref: string }; base: { sha: string } };
  };
  const { number, head, base } = event.pull_request;
  const { violations, bot } = checkPr(repo, base.sha, head.sha, head.ref);
  const botFailed = (bot?.problems.length ?? 0) > 0;
  if (violations.length === 0 && !botFailed) {
    console.log(bot ? `governance: a ${bot.kind} bot PR with only its own kind of change; no tripwire fired` : 'governance: no tripwire fired');
    return;
  }
  // The owner comes from the BASE's CODEOWNERS: a PR must not pick its own approver.
  // (Only the very first PR that introduces CODEOWNERS has no base copy.)
  const codeowners = show(repo, base.sha, 'CODEOWNERS') ?? readFileSync(join(repo, 'CODEOWNERS'), 'utf8');
  const owner = ownerFromCodeowners(codeowners);
  const reviews = violations.length ? await fetchReviews(process.env.GITHUB_REPOSITORY!, number, process.env.GH_TOKEN!) : [];
  const approved = violations.length > 0 && ownerApproved(reviews, owner, head.sha);
  const text = report(violations, owner, approved, bot);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (botFailed) {
    console.log(`::error title=governance::a ${bot!.kind} bot PR may only ${bot!.kind === 'graduation' ? 'raise statuses' : 'add issue links'} in targets.toml (${bot!.problems.length} problem(s))`);
    process.exit(1);
  }
  if (!approved) {
    console.log(`::error title=governance::${violations.length} tripwire(s) fired; waiting for an APPROVED review from ${owner} on ${head.sha.slice(0, 7)}`);
    process.exit(1);
  }
}

await main();
