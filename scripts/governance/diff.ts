// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). Git plumbing and the report text for the tripwire.
// BT-5715: it diffs every path (the rules decide what is watched) against the merge base.
import { execFileSync } from 'node:child_process';
import { analyze, BENCH_FILE, parseDiff, TARGETS_FILE, TRIAGE_FILE, type FileChange, type Violation } from './rules.ts';
import { botKind, botProblems, targetsChanges, targetsViolations, type BotKind, type TargetsChange } from './targets-diff.ts';

const git = (repo: string, args: string[]): string =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export function show(repo: string, rev: string, path: string): string | undefined {
  try {
    return git(repo, ['show', `${rev}:${path}`]);
  } catch {
    return undefined; // absent at that revision
  }
}

/** The `git diff --unified=0` of a head over a base (their merge base), every path (BT-5715). */
function diffOf(repo: string, base: string, head: string): FileChange[] {
  return parseDiff(git(repo, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--unified=0', '--find-renames', `${base}...${head}`]));
}

/** The merge base the diff above is taken against: what the PR actually changes. */
const mergeBase = (repo: string, base: string, head: string): string => git(repo, ['merge-base', base, head]).trim();

function analyzeChanges(repo: string, base: string, head: string, changes: FileChange[], targets: TargetsChange[]): Violation[] {
  const mb = mergeBase(repo, base, head);
  return analyze({
    changes,
    benchBase: show(repo, mb, BENCH_FILE),
    benchHead: show(repo, head, BENCH_FILE),
    triageBase: show(repo, mb, TRIAGE_FILE),
    triageHead: show(repo, head, TRIAGE_FILE),
    baseText: (file) => show(repo, mb, file),
    targetsViolations: targetsViolations(targets),
  });
}

/** The semantic changes to targets.toml between the merge base and the head. */
function targetsBetween(repo: string, base: string, head: string): TargetsChange[] {
  const mb = mergeBase(repo, base, head);
  return targetsChanges(show(repo, mb, TARGETS_FILE), show(repo, head, TARGETS_FILE));
}

/** The violations a head introduces over a base, computed from a real git repo. */
export function violationsBetween(repo: string, base: string, head: string): Violation[] {
  return analyzeChanges(repo, base, head, diffOf(repo, base, head), targetsBetween(repo, base, head));
}

export interface PrCheck {
  /** Weakenings: they pass only with the owner's APPROVED review of the head SHA. */
  violations: Violation[];
  /** A bot PR (by its head branch) that is not what its bot may open: fails, approval or not. */
  bot?: { kind: BotKind; problems: string[] };
}

/** Everything the Governance check decides for a PR whose head branch is `headRef`. */
export function checkPr(repo: string, base: string, head: string, headRef: string): PrCheck {
  const changes = diffOf(repo, base, head);
  const targets = targetsBetween(repo, base, head);
  const out: PrCheck = { violations: analyzeChanges(repo, base, head, changes, targets) };
  const kind = botKind(headRef);
  if (kind) {
    const files = [...new Set(changes.flatMap((c) => [c.oldFile, c.file]))];
    out.bot = { kind, problems: botProblems(kind, files, targets) };
  }
  return out;
}

export function report(violations: Violation[], owner: string, approved: boolean, bot?: PrCheck['bot']): string {
  const lines = violations.map((v) => `- **${v.rule}** \`${v.file}\`: \`${v.text.trim()}\``);
  const out = [`### Governance tripwire`];
  if (bot) {
    out.push(
      '',
      bot.problems.length
        ? `**This is a ${bot.kind} bot PR, and it is not one** (BT-5715). Owner approval does not waive this; open an ordinary PR instead:`
        : `This is a ${bot.kind} bot PR, and its diff is only what that bot may make (BT-5715).`,
      ...bot.problems.map((p) => `- ${p}`),
      '',
    );
  }
  if (lines.length) {
    out.push(
      ...lines,
      '',
      approved
        ? `Owner @${owner} has approved this head SHA, so the tripwire passes.`
        : `This needs an APPROVED review from @${owner} (a user, not an App) on the head SHA. ` +
          `If the change is a legitimate relaxation, the owner must ask for it (CLAUDE.md rule 2).`,
    );
  }
  return out.join('\n');
}
