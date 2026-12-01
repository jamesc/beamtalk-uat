// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). Git plumbing and the report text for the tripwire.
import { execFileSync } from 'node:child_process';
import { analyze, BENCH_FILE, parseDiff, TRIAGE_FILE, WATCHED, type Violation } from './rules.ts';

const git = (repo: string, args: string[]): string =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export function show(repo: string, rev: string, path: string): string | undefined {
  try {
    return git(repo, ['show', `${rev}:${path}`]);
  } catch {
    return undefined; // absent at that revision
  }
}

/** The violations a head introduces over a base, computed from a real git repo. */
export function violationsBetween(repo: string, base: string, head: string): Violation[] {
  const diff = git(repo, ['-c', 'core.quotepath=false', 'diff', '--no-color', '--unified=0', '--find-renames', `${base}...${head}`, '--', ...WATCHED]);
  return analyze({
    changes: parseDiff(diff),
    benchBase: show(repo, base, BENCH_FILE),
    benchHead: show(repo, head, BENCH_FILE),
    triageBase: show(repo, base, TRIAGE_FILE),
    triageHead: show(repo, head, TRIAGE_FILE),
  });
}

export function report(violations: Violation[], owner: string, approved: boolean): string {
  const lines = violations.map((v) => `- **${v.rule}** \`${v.file}\`: \`${v.text.trim()}\``);
  return [
    `### Governance tripwire`,
    ...lines,
    '',
    approved
      ? `Owner @${owner} has approved this head SHA, so the tripwire passes.`
      : `This needs an APPROVED review from @${owner} (a user, not an App) on the head SHA. ` +
        `If the change is a legitimate relaxation, the owner must ask for it (CLAUDE.md rule 2).`,
  ].join('\n');
}
