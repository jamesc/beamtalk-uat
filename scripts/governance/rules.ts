// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). The governance tripwire's rules, as pure functions.
//
// This is a TRIPWIRE, not proof: a determined refactor can evade it. It and the Claude
// review are the enforced gate (CODEOWNERS is advisory). The rules below are
// deliberately line-based and cheap so that a plain weakening shows up.

/** Directories the tripwire watches. */
export const WATCHED = ['tests', 'lib'] as const;
export const BENCH_FILE = 'lib/bench.ts';
/**
 * BT-5630: triage's filing policy. Its top-level UPPER_SNAKE constants decide whether a red
 * is filed (UNKNOWN_FIX_GRACE_DAYS, MAX_DUPLICATE_HOPS, CLOSED_STATES, ...), so a change to
 * one needs the owner, like a change to the perf method in lib/bench.ts.
 */
export const TRIAGE_FILE = 'lib/triage.ts';

export type Rule = 'deleted-assertion' | 'deleted-test-or-step' | 'added-skip-fixme-only' | 'changed-bench-constant' | 'changed-triage-constant';

export interface Violation {
  rule: Rule;
  file: string;
  /** The offending line (or the constant's name for `changed-bench-constant` / `changed-triage-constant`). */
  text: string;
}

export interface FileChange {
  file: string;
  removed: string[];
  added: string[];
}

/** Parse `git diff --unified=0` output into per-file removed/added lines. */
export function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let cur: FileChange | undefined;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    // Git quotes a path with a tab, quote, backslash or control character.
    const head = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
    if (head) {
      cur = { file: head[2]!, removed: [], added: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) {
      // A changed line before any file header would be silently dropped: fail closed.
      if (/^@@ /.test(line)) throw new Error('unparseable diff: hunk before a file header');
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue; // ---/+++/index/rename headers
    if (line.startsWith('-')) cur.removed.push(line.slice(1));
    else if (line.startsWith('+')) cur.added.push(line.slice(1));
  }
  return files;
}

// An assertion line (BT-5496): `expect(`, and any member chain before the call
// (`expect.soft(`, `expect.poll(`, `expect.configure(...)(`, `expect?.(`, `expect['soft'](`)
// with an optional type argument (`expect<T>(`, `expect.soft<() => void>(`); `.parse(`.
// The tripwire is line-based, so the lines of a chain split across lines count too: a line
// ending in an unfinished `expect` chain (`await expect` before `.poll(...)`, `expect.soft`
// or `expect.` before the rest, BT-5517) or an open type argument (`expect<` before `T>(`),
// a trailing comment allowed, and a line that
// starts with `.soft(`/`.poll(`/`.configure(`.
// No capturing groups: MEMBER is used twice in one RegExp.
const MEMBER = String.raw`(?:\?\.|\.)\s*[A-Za-z_$][\w$]*|(?:\?\.)?\s*\[\s*(?:'[\w$]+'|"[\w$]+"|\`[\w$]+\`)\s*\]`;
const ASSERTION = new RegExp(
  [
    String.raw`\bexpect\s*(?:(?:${MEMBER})\s*)*(?:<.*>\s*)?(?:\?\.\s*)?\(`,
    // ...an unfinished chain at the end of the line: after a member, a dangling `.`/`?.`/`[`,
    // or an open type argument (no quotes, so prose like 'we expect <n>' is not one),
    // before an optional trailing comment and any whitespace (a CRLF line's `\r`).
    String.raw`\bexpect\s*(?:(?:${MEMBER})\s*)*(?:\?\.|\.|\[)?\s*(?:<[^'"\`]*)?\s*(?:\/\/.*|\/\*.*)?$`,
    String.raw`^\s*(?:\?\.|\.)\s*(?:soft|poll|configure)\s*[<(]`,
    String.raw`\.parse\s*\(`,
  ].join('|'),
);
// `test(`, `test.describe(` is not a test, `uat.step(`, `step(`.
const TEST_OR_STEP = /(?:^|[^\w.])test\s*\(|\bstep\s*\(/;
const SKIP_FIXME_ONLY = /\.(?:skip|fixme|only)\b/;
const BENCH_CONST = /^(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\b/;

const norm = (l: string) => l.trim().replace(/\s+/g, ' ');

/**
 * Lines present in `from` and not matched by an identical (trimmed) line in `to`.
 * A line that was only moved or re-indented is not a deletion.
 */
function netOnly(from: string[], to: string[], pick: RegExp): string[] {
  const budget = new Map<string, number>();
  for (const l of to) budget.set(norm(l), (budget.get(norm(l)) ?? 0) + 1);
  const out: string[] = [];
  for (const l of from) {
    if (!pick.test(l) || /^\s*(?:\/\/|\*|\/\*)/.test(l)) continue;
    const n = budget.get(norm(l)) ?? 0;
    if (n > 0) budget.set(norm(l), n - 1);
    else out.push(l);
  }
  return out;
}

/** Remove `//` and block comments, leaving string and template literals untouched. */
export function stripComments(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Top-level UPPER_SNAKE consts of a module: name -> whitespace/comment-insensitive text. */
export const governedConstants = (source: string | undefined): Map<string, string> => benchConstants(source);

/** Top-level UPPER_SNAKE consts of a module: name -> whitespace/comment-insensitive text. */
export function benchConstants(source: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (source === undefined) return out;
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = BENCH_CONST.exec(lines[i]!);
    if (!m) continue;
    let j = i + 1;
    // The statement continues until the next line that starts in column 0 with something
    // other than a closing bracket.
    while (j < lines.length && (lines[j]!.length === 0 || /^[\s)\]}]/.test(lines[j]!))) j++;
    const text = stripComments(lines.slice(i, j).join('\n')).replace(/\s+/g, '');
    out.set(m[1]!, text);
  }
  return out;
}

export interface AnalyzeInput {
  changes: FileChange[];
  /** Contents of lib/bench.ts at the base and at the head (undefined = absent). */
  benchBase?: string;
  benchHead?: string;
  /** Contents of lib/triage.ts at the base and at the head (BT-5630). */
  triageBase?: string;
  triageHead?: string;
}

export function analyze({ changes, benchBase, benchHead, triageBase, triageHead }: AnalyzeInput): Violation[] {
  const out: Violation[] = [];
  for (const c of changes) {
    if (!WATCHED.some((d) => c.file.startsWith(`${d}/`))) continue;
    for (const text of netOnly(c.removed, c.added, ASSERTION)) out.push({ rule: 'deleted-assertion', file: c.file, text });
    for (const text of netOnly(c.removed, c.added, TEST_OR_STEP)) out.push({ rule: 'deleted-test-or-step', file: c.file, text });
    for (const text of netOnly(c.added, c.removed, SKIP_FIXME_ONLY)) out.push({ rule: 'added-skip-fixme-only', file: c.file, text });
  }
  const before = benchConstants(benchBase);
  const after = benchConstants(benchHead);
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(name) !== after.get(name)) out.push({ rule: 'changed-bench-constant', file: BENCH_FILE, text: name });
  }
  const tBefore = governedConstants(triageBase);
  const tAfter = governedConstants(triageHead);
  for (const name of new Set([...tBefore.keys(), ...tAfter.keys()])) {
    if (tBefore.get(name) !== tAfter.get(name)) out.push({ rule: 'changed-triage-constant', file: TRIAGE_FILE, text: name });
  }
  return out;
}

// ── Owner approval ───────────────────────────────────────────────────────

export interface Review {
  user: { login: string; type: string } | null;
  state: string;
  commit_id: string | null;
  submitted_at?: string | null;
}

/**
 * The owner has APPROVED the head SHA: the owner's latest decisive review is APPROVED,
 * was made on `headSha`, and was made by a User (a GitHub App or bot that shares the
 * login's text does not count). COMMENTED reviews do not change a decision; a later
 * CHANGES_REQUESTED or DISMISSED supersedes an earlier approval.
 */
export function ownerApproved(reviews: Review[], owner: string, headSha: string): boolean {
  const mine = reviews
    .filter((r) => r.user && r.user.type === 'User' && r.user.login.toLowerCase() === owner.toLowerCase())
    .filter((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state));
  const latest = mine.at(-1); // the reviews API lists in chronological order
  return latest?.state === 'APPROVED' && latest.commit_id === headSha;
}

/** The owner login: the first owner of the `*` rule in CODEOWNERS. */
export function ownerFromCodeowners(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const [pattern, ...owners] = line.split(/\s+/);
    if (pattern === '*' && owners[0]?.startsWith('@')) return owners[0].slice(1);
  }
  throw new Error('CODEOWNERS has no `* @owner` default rule');
}
