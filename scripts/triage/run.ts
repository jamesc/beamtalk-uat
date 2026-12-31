// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// triage.yml's brain (ADR 0154 § 11, BT-5309): file the reds of a gate run as Linear
// Bugs, once per fingerprint.
//
//   tsx scripts/triage/run.ts --dir <downloaded report-* artifacts> --run-id N --attempt N
//        [--workflow <the run's workflow name>: BT-5766, read the bundles on the run's records]
//        [--conclusion failure|success] [--out triage-out] [--priority 1-4] [--dry-run] [--targets targets.toml]
//   tsx scripts/triage/run.ts --post-analysis <analysis.json> --input <analysis-input.json> --run-id N
//        (BT-5717: the agent's notes as validated data, re-validated here; see lib/triage-analysis.ts)
//
// With the switch at `github` (lib/issue-tracker.ts, BT-7559) the Bugs are issues on GitHub:
// trackers.ts says which token files where.
//
// Live only when LINEAR_API_KEY is set and --dry-run is not: without the secret it
// prints what it would do and exits 0 ("no-ops cleanly when absent"). A fork or PR
// run never has the secret. A dry run prints the decision for each red (BT-5449): file,
// comment on BT-n, or skip. With the key it reads Linear to decide; without it, it cannot
// see open Bugs, so a test's linked issue is assumed open ("state not checked").
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../../lib/gh-output.ts';
import { loadTargets, parseTargets } from '../../lib/targets.ts';
import {
  countCarried,
  executeTriage,
  extractReds,
  linksFor,
  markFlaky,
  planTriage,
  publicOutcome,
  postAnalyses,
  dropCuredLegReds,
  legProblemReds,
  missingLegReds,
  runFailureRed,
  skipsAnalysis,
  uniqueByFingerprint,
  type JobRow,
  type Leg,
  type Outcome,
  type Red,
  type RunContext,
  type ToolchainFacts,
  malformedLegRed,
} from '../../lib/triage.ts';
import { AnalysisInputs, AnalysisNotes, askedFingerprints, validateNotes, type AnalysisInput } from '../../lib/triage-analysis.ts';
import { loadLegs, triageNeedsProvenance } from '../../lib/triage-input.ts';
import { ghRecordsApi, readRecords, type Trusted } from '../../lib/provenance.ts';
import { issueTracker } from '../../lib/issue-tracker.ts';
import { commitLookup } from './github.ts';
import { SECURITY_REPO } from '../../lib/issue-ref.ts';
import { RELEASE_REPO, trackersFor } from './trackers.ts';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

/** `--priority N`: the Linear priority floor for this run's new Bugs (1 urgent .. 4 low). */
function priorityArg(): number | undefined {
  const v = arg('priority');
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 4) throw new Error(`--priority must be 1..4, got ${JSON.stringify(v)}`);
  return n;
}


/** `f`, tried up to `times` times, 5 s apart; the last error is thrown. */
function withRetry<T>(f: () => T, times: number): T {
  for (let i = 1; ; i++) {
    try {
      return f();
    } catch (e) {
      if (i >= times) throw e;
      console.log(`::warning title=triage::reading the run's provenance records failed (${(e as Error).message.split('\n')[0]}); retrying`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    }
  }
}

function line(o: Outcome): string {
  switch (o.kind) {
    case 'created':
      return `created ${o.issue.identifier} for ${o.red.fingerprint} (${o.red.cls}): ${o.red.cls === 'security' ? 'details withheld' : o.red.test} on ${o.red.target}/${o.red.otp}`;
    case 'commented':
      return `commented on ${o.issue.identifier} for ${o.red.fingerprint}`;
    case 'noop':
      return `already recorded on ${o.issue.identifier} for ${o.red.fingerprint}`;
    case 'skipped':
      return `skipped ${o.red.fingerprint} (${o.red.cls}): ${o.reason}`;
    case 'error':
      return `ERROR for ${o.red.fingerprint}: ${o.message}`;
    case 'rerun':
      return `infra: re-run the failed jobs once (${o.reds.length} red)`;
  }
}

async function main(): Promise<void> {
  const tracker = issueTracker();
  const repo = process.env.GITHUB_REPOSITORY ?? 'jamesc/beamtalk-uat';
  const trackers = trackersFor(tracker, repo, process.env);
  const runId = Number(arg('run-id') ?? process.env.GITHUB_RUN_ID ?? 0);

  if (arg('post-analysis')) {
    if (trackers.dryBecause) return void console.log(`::notice title=triage::${trackers.dryBecause}; analysis not posted`);
    // BT-5717: the notes arrive as data from the analysis job. Re-validated here (shape, the
    // fingerprints triage asked about, the class allowlist, caps, the secret scan) before any is
    // posted: what the agent wrote is never trusted because another job checked it.
    const file = arg('post-analysis')!;
    const input = AnalysisInputs.parse(JSON.parse(readFileSync(arg('input') ?? 'analysis-input.json', 'utf8')));
    const raw = existsSync(file) ? AnalysisNotes.parse(JSON.parse(readFileSync(file, 'utf8'))) : [];
    const v = validateNotes(raw.map((n) => ({ file, value: n })), askedFingerprints(input));
    if (v.secret) {
      console.log('::error title=triage analysis::a note holds a secret-shaped string; nothing is posted');
      process.exitCode = 1;
      return;
    }
    for (const d of v.dropped) console.log(`::warning title=triage analysis::not posted: ${d.reason}`);
    // At `github` a note goes to a public issue. One that suspects a security problem doesn't (BT-7559).
    const held = v.notes.filter((n) => tracker === 'github' && n.class === 'security').length;
    if (held) console.log(`::error title=triage analysis::${held} note(s) held back; a person has to look at the new Bugs of this run`);
    if (held) process.exitCode = 1;
    const notes = v.notes.filter((n) => tracker !== 'github' || n.class !== 'security').map((n) => ({ fingerprint: n.fingerprint, text: `Suggested class: \`${n.class}\` (advice only)\n\n${n.note}` }));
    const own = trackers.github(repo);
    for (const r of await postAnalyses([trackers.main, ...(own ? [own] : [])], notes, runId)) console.log(`${r.posted ? 'posted' : 'not posted'}: ${r.fingerprint}`);
    return;
  }

  const dry = flag('dry-run') || trackers.dryBecause !== undefined;
  if (!flag('dry-run') && trackers.dryBecause) console.log(`::notice title=triage::${trackers.dryBecause}; dry run only (nothing is filed)`);
  const out = arg('out') ?? 'triage-out';
  const attempt = Number(arg('attempt') ?? process.env.GITHUB_RUN_ATTEMPT ?? 1);
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;

  // BT-5766: a run of a workflow that holds a job running third-party code as the runner user (the
  // Gate) is read only on its records: a `report-*` bundle no record vouches for is a malformed leg.
  // triage.yml always passes --workflow (an unknown or empty name requires the records); without it
  // (a local --dry-run over downloaded artifacts) the bundles are read by name.
  const workflow = arg('workflow');
  let trusted: Trusted | undefined;
  if (workflow !== undefined && triageNeedsProvenance(workflow)) {
    // A transient API error is retried; one that persists fails the step (a red triage run, never
    // the run's reds read by name).
    const { trusted: t, missing } = withRetry(() => readRecords(ghRecordsApi(repo), runId, attempt), 3);
    for (const a of missing) console.log(`::warning title=triage::attempt ${a} of run ${runId} has no provenance record; its report bundles are not read`);
    trusted = t;
  }
  const { legs, bad } = loadLegs(arg('dir') ?? 'triage-in', trusted);
  const targets = arg('targets') ? parseTargets(readFileSync(arg('targets')!, 'utf8')) : loadTargets();
  const latest = Math.max(attempt, ...legs.map((l) => l.attempt));
  let reds: Red[] = legs.flatMap((l) => [...extractReds(l.report, targets, l.leg, l.attempt), ...legProblemReds({ ...l.leg, blocking_not_run: l.leg.blocking_not_run }, l.attempt)]);
  // A leg artifact that is not what a leg writes is never silently dropped (BT-5717).
  for (const b of bad) {
    console.log(`::warning title=triage::${b.name}: ${b.reason.replace(/[\r\n]+/g, ' ')}`);
    reds.push(malformedLegRed(b.name, b.attempt, b.reason));
  }
  const jobsFile = arg('jobs');
  if (jobsFile && existsSync(jobsFile)) {
    const jobs = (JSON.parse(readFileSync(jobsFile, 'utf8')) as { jobs: JobRow[] }).jobs;
    reds.push(...missingLegReds(jobs, legs.map((l) => l.name), latest));
  }
  if (legs.length === 0 && reds.length === 0 && arg('conclusion') === 'failure') reds = [runFailureRed(latest)];
  const reran = (r: Red) => legs.some((l) => l.attempt > r.attempt && l.leg.target === r.target && l.leg.otp === r.otp);
  reds = uniqueByFingerprint(dropCuredLegReds(reds, reran));

  const passedLater = (r: Red): boolean =>
    legs.some((l) => l.attempt > r.attempt && l.leg.target === r.target && l.leg.otp === r.otp && l.leg.results[r.test] === 'passed');
  const flagged = markFlaky(reds, passedLater);

  const facts = new Map<string, ToolchainFacts>();
  // Per target, newest attempt wins; a target with no facts is `unknown`, never another target's.
  for (const l of [...legs].sort((a, b) => a.attempt - b.attempt)) if (l.leg.toolchain) facts.set(l.leg.target, l.leg.toolchain);
  const ctx: RunContext = {
    repo,
    runId,
    attempt: latest,
    conclusion: arg('conclusion'),
    runUrl,
    releaseRepo: RELEASE_REPO,
    tracker,
    securityRepo: SECURITY_REPO,
    toolchain: (t) => facts.get(t) ?? null,
    // --priority 2: triage.yml passes it for a Post-promotion run (BT-5314).
    priority: priorityArg(),
    // BT-5599: a Done linked issue is a regression only if its fix is in the candidate. Read
    // with the job's GITHUB_TOKEN (jamesc/beamtalk is public), never a new secret.
    commits: commitLookup(process.env.GH_TOKEN || undefined),
  };

  const actions = planTriage(flagged, ctx);
  const outcomes = await executeTriage(actions, ctx, trackers.main, trackers.github, { dryRun: dry });

  mkdirSync(out, { recursive: true });
  const lines = outcomes.map(line);
  console.log(lines.length ? lines.join('\n') : 'no reds: nothing to triage');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Triage${dry ? ' (dry run)' : ''}\n${lines.map((l) => `- ${l}`).join('\n') || '- no reds'}\n`);

  // For the analysis agent (BT-5717): one entry per red, as data; the log text is UNTRUSTED and
  // the analysis job puts it in the prompt delimited and labelled so (lib/triage-analysis.ts).
  // A red absorbed by a linked or same-test Bug gets no note: the analysis is posted on the
  // Bug by the red's fingerprint, which that Bug does not carry (BT-5449). An exact repeat does.
  const landedOnExisting = new Set(outcomes.filter(skipsAnalysis).map((o) => (o as { red: Red }).red.fingerprint));
  const analysisInput: AnalysisInput[] = [];
  for (const a of actions) {
    if (a.kind !== 'file' && a.kind !== 'notify') continue;
    if (landedOnExisting.has(a.red.fingerprint)) continue;
    if (a.red.cls === 'security') continue; // no log leaves the run for a security red
    if (analysisInput.some((x) => x.fingerprint === a.red.fingerprint)) continue;
    analysisInput.push({ fingerprint: a.red.fingerprint, test: a.red.test.slice(0, 500), target: a.red.target, otp: a.red.otp, step: a.red.step.slice(0, 500), detail: a.red.detail.slice(0, 3000) });
  }
  writeFileSync(join(out, 'analysis-input.json'), JSON.stringify(AnalysisInputs.parse(analysisInput.slice(0, 50)), null, 2));
  // Incubating and advisory reds that now have a Bug: linked from targets.toml by a bot PR.
  // linksFor (BT-5449) drops an issue the test already lists and a Duplicate or Canceled one.
  // At `github` (BT-7559) that is an issue of the product, or the number of a private security one.
  const linkable = tracker === 'github' ? [RELEASE_REPO, SECURITY_REPO] : [];
  const links = linksFor(
    outcomes
      .filter((o): o is Extract<Outcome, { kind: 'created' | 'commented' | 'noop' }> => o.kind === 'created' || o.kind === 'commented' || o.kind === 'noop')
      .filter((o) => o.red.status === 'incubating' || o.red.status === 'advisory')
      .filter((o) => /^BT-\d+$/.test(o.issue.identifier) || linkable.some((r) => o.issue.identifier.startsWith(`${r}#`))), // other GitHub-filed Bugs are not linked from targets.toml
    targets,
    linkable,
  );
  writeFileSync(join(out, 'links.json'), JSON.stringify(links, null, 2));
  writeFileSync(join(out, 'outcomes.json'), JSON.stringify(outcomes.map(publicOutcome), null, 2));
  const rerun = outcomes.some((o) => o.kind === 'rerun');
  writeFileSync(join(out, 'rerun'), String(rerun));
  const failed = outcomes.filter((o) => o.kind === 'error');
  writeOutput('rerun', String(rerun));
  writeOutput('links', String(links.length));
  writeOutput('created', String(outcomes.filter((o) => o.kind === 'created').length));
  // BT-5810: Bugs an earlier attempt of this run created, still without an analysis note.
  let carried = 0;
  try {
    if (!dry) carried = await countCarried(outcomes, actions, trackers.main, runId, tracker === 'github' ? RELEASE_REPO : undefined);
  } catch (e) {
    console.log(`::warning title=triage::could not count carried reds (${(e as Error).message}); analysing`);
    carried = 1; // fails toward analysing; postAnalyses posts once per run anyway
  }
  writeOutput('carried', String(carried));
  if (failed.length) process.exitCode = 1; // after every output is written
}

main().catch((e) => {
  console.error(`::error::triage failed: ${(e as Error).message}`);
  process.exit(1);
});