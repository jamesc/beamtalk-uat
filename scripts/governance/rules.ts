// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2). The governance tripwire's rules, as pure functions.
//
// This is a TRIPWIRE, not proof: a determined refactor can evade it. It and the Claude
// review are the enforced gate (CODEOWNERS is advisory). The rules below are
// deliberately line-based and cheap so that a plain weakening shows up.

/** Directories whose TypeScript the line rules (assertions, tests and steps, modifiers) watch. */
export const WATCHED = ['tests', 'lib'] as const;
/** BUnit fixtures (BT-5715): a deleted fixture file, or a deleted BUnit assertion line, fires. */
export const FIXTURES_DIR = 'fixtures';
/** Zod schemas (BT-5715): a changed or removed line of an existing schema file fires; a new file does not. */
export const SCHEMAS_DIR = 'schemas';
/** targets.toml (BT-5715): diffed semantically (targets-diff.ts), not line by line. */
export const TARGETS_FILE = 'targets.toml';
/**
 * BT-5715: owner-gated paths where ANY change (an edit, an addition, a deletion, a rename into or
 * out of them) fires `changed-owner-gated-path`: the workflows, the tripwire's own code, the
 * Playwright config (projects, grep filters, timeouts, retries), the dependency manifests,
 * CODEOWNERS and the perf thresholds. A directory ends in `/`; anything else is an exact path.
 */
export const OWNER_GATED = ['.github/', 'scripts/governance/', 'playwright.config.ts', 'package.json', 'package-lock.json', 'CODEOWNERS', 'bench/thresholds.toml'] as const;

/** Is `file` (a repo-relative path) under an {@link OWNER_GATED} path? `package*.json` at the root counts too. */
export function isOwnerGated(file: string): boolean {
  if (/^package[^/]*\.json$/.test(file)) return true;
  return OWNER_GATED.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}
export const BENCH_FILE = 'lib/bench.ts';
/**
 * BT-5630: triage's filing policy. Its top-level UPPER_SNAKE constants decide whether a red
 * is filed (UNKNOWN_FIX_GRACE_DAYS, MAX_DUPLICATE_HOPS, CLOSED_STATES, ...), so a change to
 * one needs the owner, like a change to the perf method in lib/bench.ts.
 */
export const TRIAGE_FILE = 'lib/triage.ts';

export type Rule =
  | 'deleted-assertion'
  /** BT-5715: a line removed from inside a multi-line `expect(`/`.parse(` statement of the base. */
  | 'changed-assertion'
  | 'deleted-test-or-step'
  | 'added-skip-fixme-only'
  /** BT-5715: `test.fail`, `test.describe.fail`, `testInfo.fail(...)`, a `fail` annotation: red becomes "expected". */
  | 'added-test-fail'
  /** BT-5715: `test.slow` triples the timeout (rule 2: widening a timeout). */
  | 'added-test-slow'
  /** BT-5715: a hard assertion downgraded to `expect.soft`, or `soft: true` configured. */
  | 'soft-assertion'
  /** BT-5715: a `@fast`/`@max-otp` tag removed (the test leaves the fast set or the max-OTP leg). */
  | 'removed-tag'
  /** BT-5715: a `@thirdparty`/`@install` tag added (the gate legs and the PR gate grep it out). */
  | 'added-exclusion-tag'
  /** BT-5715: a watched file renamed to a path outside its watched directory. */
  | 'moved-out-of-watched'
  | 'changed-bench-constant'
  | 'changed-triage-constant'
  /** BT-5715: any change under an {@link OWNER_GATED} path. */
  | 'changed-owner-gated-path'
  /** BT-5715: a removed or changed line of an existing schema file. */
  | 'changed-schema'
  /** BT-5715: an added loosening (`.optional(`, `.passthrough(`, `z.any(`, ...) in an existing schema file. */
  | 'loosened-schema'
  /** BT-5715: a fixture file deleted (or a BUnit assertion line in one removed: `deleted-assertion`). */
  | 'deleted-fixture'
  /** BT-5715: a weakening of targets.toml (targets-diff.ts). */
  | TargetsRule;

/** BT-5715: the semantic weakenings of targets.toml (targets-diff.ts). */
export type TargetsRule =
  | 'targets-lowered-status'
  | 'targets-removed-test'
  /** A new entry that does not land `incubating` (blocking, or in the blocking set): BT-5314. */
  | 'targets-new-not-incubating'
  | 'targets-added-exclude'
  | 'targets-narrowed-otp'
  | 'targets-narrowed-targets'
  | 'targets-removed-blocking-set'
  | 'targets-changed-isolation'
  | 'targets-removed-fast'
  | 'targets-removed-leg'
  | 'targets-changed-channels'
  | 'targets-changed-grep'
  | 'targets-removed-target'
  | 'targets-narrowed-required'
  | 'targets-unparseable';

export interface Violation {
  rule: Rule;
  file: string;
  /** The offending line (or the constant's name for `changed-bench-constant` / `changed-triage-constant`). */
  text: string;
}

export interface FileChange {
  file: string;
  /** The path at the base (differs from `file` for a rename). */
  oldFile: string;
  removed: string[];
  added: string[];
  /** The base line number (1-based) of each `removed` line, in the same order. */
  removedAt: number[];
  /** `new file mode` / `deleted file mode` in the header. */
  created: boolean;
  deleted: boolean;
}

/** Parse `git diff --unified=0` output into per-file removed/added lines. */
export function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let cur: FileChange | undefined;
  let inHunk = false;
  let oldLine = 0;
  for (const line of diff.split('\n')) {
    // Git quotes a path with a tab, quote, backslash or control character.
    const head = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
    if (head) {
      cur = { file: head[2]!, oldFile: head[1]!, removed: [], added: [], removedAt: [], created: false, deleted: false };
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
      const at = /^@@ -(\d+)/.exec(line);
      if (!at) throw new Error(`unparseable diff: hunk header ${JSON.stringify(line)}`);
      oldLine = Number(at[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // ---/+++/index/rename headers
      if (line.startsWith('new file mode')) cur.created = true;
      else if (line.startsWith('deleted file mode')) cur.deleted = true;
      continue;
    }
    if (line.startsWith('-')) {
      cur.removed.push(line.slice(1));
      cur.removedAt.push(oldLine++);
    } else if (line.startsWith('+')) cur.added.push(line.slice(1));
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
// `.skip`/`.fixme`/`.only` (a conditional `test.skip(cond)` and `testInfo.skip(...)` included),
// and (BT-5715) the bracket form `test['skip']` and destructuring `const { skip } = test`.
const SKIP_FIXME_ONLY = /\.(?:skip|fixme|only)\b|\[\s*['"`](?:skip|fixme|only)['"`]\s*\]|\{[^}]*\b(?:skip|fixme|only)\b[^}]*\}\s*=\s*test\b|\btype\s*:\s*['"`](?:skip|fixme)['"`]/;
// BT-5715: `test.fail(...)`, `test.describe.fail(...)`, `test.fail.only(...)`, `testInfo.fail(...)`,
// `test.info().fail(...)`, `test['fail']`, `const { fail } = test`, a `fail` annotation. A red test
// marked "expected to fail" counts as passed. The receiver is named so a parser's `this.fail(` is not one.
const RECEIVER = String.raw`(?:\btest|\bdescribe|\binfo\(\)|\b\w*[iI]nfo)`;
const TEST_FAIL = new RegExp(
  [
    String.raw`${RECEIVER}\s*(?:\?\.|\.)\s*fail\b`,
    String.raw`\btest\b[\w.]*\[\s*['"\`]fail['"\`]\s*\]`,
    String.raw`\{[^}]*\bfail\b[^}]*\}\s*=\s*test\b`,
    String.raw`\btype\s*:\s*['"\`]fail['"\`]`,
  ].join('|'),
);
// BT-5715: `test.slow(...)`, `testInfo.slow(...)`: the timeout triples (rule 2: widening a timeout).
const TEST_SLOW = new RegExp(String.raw`${RECEIVER}\s*(?:\?\.|\.)\s*slow\b|\btest\b[\w.]*\[\s*['"\`]slow['"\`]\s*\]|\{[^}]*\bslow\b[^}]*\}\s*=\s*test\b|\btype\s*:\s*['"\`]slow['"\`]`);
// BT-5715: a soft assertion. `expect.soft(` (any spelling of the member), and `soft: true`.
const SOFT_MEMBER = /(?:\?\.|\.)\s*soft\b|\[\s*['"`]soft['"`]\s*\]/;
const SOFT_MEMBER_ALL = new RegExp(SOFT_MEMBER.source, 'g');
const SOFT_CONFIG = /\bsoft\s*:\s*true\b/;
// BT-5715: a tag token in a string (a `tag:` option on its own line, or a title tag).
const TAG = /(?<=['"`\s,[])@[a-z][\w-]*/g;
const TAG_LINE = /(?<=['"`\s,[])@[a-z][\w-]*/;
/** Tags that put a test in a leg: removing one takes it out of the fast set / the max-OTP leg. */
export const INCLUSION_TAGS = ['@fast', '@max-otp'] as const;
/** Tags the gate legs and the PR gate grep out (`--grep-invert`): adding one takes a test out of them. */
export const EXCLUSION_TAGS = ['@thirdparty', '@install'] as const;
// BT-5715: fixtures are BUnit. An assertion (`self assert: x equals: 1`, `deny:`, `should:raise:`)
// and a test method (`testFoo =>`).
const BUNIT_ASSERTION = /\b(?:assert|deny|should|shouldnt|shouldNot)\w*\s*:/;
const BUNIT_TEST = /^\s*test\w*\s*=>/;
// BT-5715: an added loosening in an existing schema file.
const SCHEMA_LOOSENING = /\.(?:optional|nullable|nullish|passthrough|catchall|catch|partial|loose|nonstrict)\s*\(|\bz\s*\.\s*(?:any|unknown|looseObject)\s*\(/;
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

/** Paren/bracket/brace depth change of one line, outside string literals and `//` comments. */
function depthDelta(line: string): number {
  let d = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
      i = j;
    } else if (c === '/' && line[i + 1] === '/') break;
    else if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) d--;
  }
  return d;
}

const isCommentOrBlank = (l: string) => /^\s*(?:\/\/|\*|\/\*|$)/.test(l);

/**
 * BT-5715: the base line numbers (1-based) that lie inside a multi-line assertion statement
 * (`expect(` or `.parse(` and its chain), after its first line: an argument, a matcher or its
 * expected value on a line of its own. The statement runs while a bracket is open, or the next
 * line continues the chain (`.toBe(`), or the line ends in an operator, `.`, `(` or `,`.
 * Maps each such line to the line its statement starts on.
 */
export function assertionSpans(src: string | undefined): Map<number, number> {
  const out = new Map<number, number>();
  if (src === undefined) return out;
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (isCommentOrBlank(lines[i]!) || !ASSERTION.test(lines[i]!)) continue;
    let depth = 0;
    let j = i;
    for (; j < lines.length && j - i < 80; j++) {
      depth += depthDelta(lines[j]!);
      const next = lines[j + 1];
      const cont = depth > 0 || /(?:\.|\?\.|\(|,|=>|&&|\|\||\?\?|[+\-*/])\s*$/.test(lines[j]!) || (next !== undefined && /^\s*(?:\?\.|\.)/.test(next));
      if (!cont) break;
    }
    for (let k = i + 1; k <= j && k < lines.length; k++) if (!out.has(k + 1)) out.set(k + 1, i + 1);
  }
  return out;
}

/** The tag tokens of `lines`, counted. */
function tagCounts(lines: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) for (const m of l.matchAll(TAG)) out.set(m[0], (out.get(m[0]) ?? 0) + 1);
  return out;
}

const under = (file: string, dir: string) => file.startsWith(`${dir}/`);

export interface AnalyzeInput {
  changes: FileChange[];
  /** Contents of lib/bench.ts at the base and at the head (undefined = absent). */
  benchBase?: string;
  benchHead?: string;
  /** Contents of lib/triage.ts at the base and at the head (BT-5630). */
  triageBase?: string;
  triageHead?: string;
  /** BT-5715: a file's contents at the base (undefined = absent), for multi-line assertions. */
  baseText?: (file: string) => string | undefined;
  /** BT-5715: the semantic weakenings of targets.toml (targets-diff.ts). */
  targetsViolations?: Violation[];
}

export function analyze({ changes, benchBase, benchHead, triageBase, triageHead, baseText, targetsViolations = [] }: AnalyzeInput): Violation[] {
  const out: Violation[] = [];
  for (const c of changes) {
    // BT-5715: an owner-gated path, on either side of a rename.
    if (isOwnerGated(c.file) || isOwnerGated(c.oldFile)) {
      out.push({ rule: 'changed-owner-gated-path', file: c.file === c.oldFile ? c.file : `${c.oldFile} -> ${c.file}`, text: c.deleted ? '(deleted)' : c.created ? '(added)' : '(changed)' });
      continue;
    }
    // BT-5715: a watched file renamed out of its watched directory leaves the suite.
    for (const d of [...WATCHED, FIXTURES_DIR, SCHEMAS_DIR]) {
      if (under(c.oldFile, d) && !under(c.file, d)) out.push({ rule: 'moved-out-of-watched', file: `${c.oldFile} -> ${c.file}`, text: `out of ${d}/` });
    }
    if (under(c.file, FIXTURES_DIR)) {
      if (c.deleted) out.push({ rule: 'deleted-fixture', file: c.file, text: '(deleted)' });
      else {
        for (const text of netOnly(c.removed, c.added, BUNIT_ASSERTION)) out.push({ rule: 'deleted-assertion', file: c.file, text });
        for (const text of netOnly(c.removed, c.added, BUNIT_TEST)) out.push({ rule: 'deleted-test-or-step', file: c.file, text });
      }
      continue;
    }
    if (under(c.file, SCHEMAS_DIR)) {
      if (c.created) continue; // a new schema file adds; it cannot loosen an existing contract
      for (const text of netOnly(c.removed, c.added, /\S/)) out.push({ rule: 'changed-schema', file: c.file, text });
      for (const text of netOnly(c.added, c.removed, SCHEMA_LOOSENING)) out.push({ rule: 'loosened-schema', file: c.file, text });
      continue;
    }
    if (!WATCHED.some((d) => under(c.file, d))) continue;
    for (const text of netOnly(c.removed, c.added, ASSERTION)) out.push({ rule: 'deleted-assertion', file: c.file, text });
    for (const text of netOnly(c.removed, c.added, TEST_OR_STEP)) out.push({ rule: 'deleted-test-or-step', file: c.file, text });
    for (const text of netOnly(c.added, c.removed, SKIP_FIXME_ONLY)) out.push({ rule: 'added-skip-fixme-only', file: c.file, text });
    for (const text of netOnly(c.added, c.removed, TEST_FAIL)) out.push({ rule: 'added-test-fail', file: c.file, text });
    for (const text of netOnly(c.added, c.removed, TEST_SLOW)) out.push({ rule: 'added-test-slow', file: c.file, text });
    for (const text of netOnly(c.added, c.removed, SOFT_CONFIG)) out.push({ rule: 'soft-assertion', file: c.file, text });
    // A hard assertion that comes back soft: the added soft line, hardened, is a removed line.
    const removedNorm = new Set(netOnly(c.removed, c.added, ASSERTION).map(norm));
    for (const text of netOnly(c.added, c.removed, SOFT_MEMBER)) {
      if (removedNorm.has(norm(text.replace(SOFT_MEMBER_ALL, '')))) out.push({ rule: 'soft-assertion', file: c.file, text });
    }
    // A line removed from inside a multi-line assertion of the base whose first line survives.
    // (When the first line goes too, the whole statement is a `deleted-assertion`.)
    if (!c.created && baseText) {
      const spans = assertionSpans(baseText(c.oldFile));
      if (spans.size) {
        const gone = new Set(c.removedAt);
        const budget = new Map<string, number>();
        for (const l of c.added) budget.set(norm(l), (budget.get(norm(l)) ?? 0) + 1);
        c.removed.forEach((l, k) => {
          const start = spans.get(c.removedAt[k]!);
          if (start === undefined || gone.has(start) || isCommentOrBlank(l) || ASSERTION.test(l)) return;
          const n = budget.get(norm(l)) ?? 0;
          if (n > 0) budget.set(norm(l), n - 1);
          else out.push({ rule: 'changed-assertion', file: c.file, text: l });
        });
      }
    }
    // Tags (a `tag:` option on a line of its own included). tests/harness is not gated.
    if (under(c.file, 'tests') && !under(c.file, 'tests/harness')) {
      const gone = tagCounts(netOnly(c.removed, c.added, TAG_LINE));
      const come = tagCounts(netOnly(c.added, c.removed, TAG_LINE));
      for (const t of INCLUSION_TAGS) if ((gone.get(t) ?? 0) > (come.get(t) ?? 0)) out.push({ rule: 'removed-tag', file: c.file, text: t });
      for (const t of EXCLUSION_TAGS) if ((come.get(t) ?? 0) > (gone.get(t) ?? 0)) out.push({ rule: 'added-exclusion-tag', file: c.file, text: t });
    }
  }
  out.push(...targetsViolations);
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
