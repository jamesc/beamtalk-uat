// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Fixture tests for the governance tripwire (ADR 0154 § 2, BT-5304). Each case builds a
// real two-commit git repo, so the diff plumbing is exercised, not just the rules.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { violationsBetween } from '../../scripts/governance/diff.ts';
import { ownerApproved, ownerFromCodeowners, type Review } from '../../scripts/governance/rules.ts';

const ROOT = join(import.meta.dirname, '..', '..');

type Files = Record<string, string>;

/** Commit `base`, then `head` on top; returns the violations the head introduces. */
function fixture(base: Files, head: Files, removed: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'gov-'));
  try {
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8' }).trim();
    const put = (files: Files) => {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), text);
      }
    };
    git('init', '-q', '-b', 'main');
    put(base);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    put(head);
    for (const f of removed) rmSync(join(dir, f));
    git('add', '-A');
    git('commit', '-q', '-m', 'head');
    return violationsBetween(dir, baseSha, git('rev-parse', 'HEAD')).map((v) => v.rule);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SPEC = `import { expect, test } from '../../lib/index.ts';

test('a', async ({ uat }) => {
  await uat.step('s', async () => {
    expect(1).toBe(1);
    const x = Schema.parse(y);
  });
});
`;

test('adding tests, steps and assertions fires nothing', () => {
  const head = SPEC + `\ntest('b', async ({ uat }) => {\n  await uat.step('t', async () => {\n    expect(2).toBe(2);\n  });\n});\n`;
  expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head })).toEqual([]);
});

test('deleting an expect( line fires', () => {
  const head = SPEC.replace('    expect(1).toBe(1);\n', '');
  expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head })).toEqual(['deleted-assertion']);
});

test('deleting an expect.<member>( line fires (soft, poll, configure, generics) (BT-5496)', () => {
  for (const line of [
    'expect.soft(1).toBe(1);',
    'await expect.poll(() => 1).toBe(1);',
    'expect . soft (1).toBe(1);',
    'expect.configure({ timeout: 1 })(1).toBe(1);',
    'expect.soft<number>(1).toBe(1);',
    'expect<number>(1).toBe(1);',
    'expect<() => void>(fn).toThrow();',
    'expect.soft<Record<string, () => void>>(x).toEqual(y);',
    'expect?.(1).toBe(1);',
    "expect['soft'](1).toBe(1);",
    'expect["poll"](() => 1).toBe(1);',
  ]) {
    const base = SPEC.replace('    expect(1).toBe(1);\n', `    ${line}\n`);
    const head = base.replace(`    ${line}\n`, '');
    expect(fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': head }), line).toEqual(['deleted-assertion']);
  }
});

test('deleting an expect chain split across lines fires (await expect / .poll( / .toMatch(, BT-5496)', () => {
  const block = '    await expect\n      .poll(() => read(), { timeout: 5_000 })\n      .toMatch(/ok/);\n';
  const base = SPEC.replace('    expect(1).toBe(1);\n', block);
  const head = base.replace(block, '');
  const fired = fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': head });
  expect(fired.length).toBeGreaterThan(0);
  expect(new Set(fired)).toEqual(new Set(['deleted-assertion']));
});

test('deleting an expect chain split after the member name or inside a type argument fires (BT-5517)', () => {
  for (const block of [
    '    expect.soft\n      (1).toBe(1);\n',
    '    expect?.soft\n      (1).toBe(1);\n',
    "    expect['soft']\n      (1).toBe(1);\n",
    '    expect<\n      number\n    >(1).toBe(1);\n',
    '    expect.soft<\n      number\n    >(1).toBe(1);\n',
    '    expect.\n      soft(1).toBe(1);\n',
    "    expect[\n      'soft'](1).toBe(1);\n",
    '    expect.soft  // flaky on win\n      (1).toBe(1);\n',
    '    await expect // poll\n      .poll(() => 1).toBe(1);\n',
    '    expect<\r\n      number\r\n    >(1).toBe(1);\r\n',
  ]) {
    const base = SPEC.replace('    expect(1).toBe(1);\n', block);
    const head = base.replace(block, '');
    const fired = fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': head });
    expect(fired.length, block).toBeGreaterThan(0);
    expect(new Set(fired), block).toEqual(new Set(['deleted-assertion']));
  }
});

test('prose or a string with "expect <" in it is not an assertion line (BT-5517)', () => {
  const base = SPEC.replace('    expect(1).toBe(1);\n', "    expect(1).toBe(1);\n    log('we expect <n> results');\n");
  const head = base.replace("    log('we expect <n> results');\n", "    log('n results expected');\n");
  expect(fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': head })).toEqual([]);
});

test('changing an expect.soft( line fires; moving it does not (BT-5496)', () => {
  const base = SPEC.replace('    expect(1).toBe(1);\n', '    expect.soft(1).toBe(1);\n');
  const changed = base.replace('expect.soft(1).toBe(1);', 'expect.soft(1).toBeTruthy();');
  expect(fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': changed })).toEqual(['deleted-assertion']);
  const moved = base.replace('    expect.soft(1).toBe(1);\n    const x = Schema.parse(y);\n', '    const x = Schema.parse(y);\n      expect.soft(1).toBe(1);\n');
  expect(fixture({ 'tests/x.test.ts': base }, { 'tests/x.test.ts': moved })).toEqual([]);
});

test('deleting a .parse( line fires', () => {
  const head = SPEC.replace('    const x = Schema.parse(y);\n', '');
  expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head })).toEqual(['deleted-assertion']);
});

test('deleting a whole step block fires (assertion and step)', () => {
  const head = SPEC.replace(/  await uat\.step[\s\S]*?\n  \}\);\n/, '');
  expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head }).sort()).toEqual(
    ['deleted-assertion', 'deleted-assertion', 'deleted-test-or-step'].sort(),
  );
});

test('deleting a test( block, or the whole test file, fires', () => {
  expect(fixture({ 'tests/x.test.ts': SPEC, 'tests/y.test.ts': 'export {};\n' }, { 'tests/y.test.ts': 'export {};\n' }, ['tests/x.test.ts'])).toEqual(
    expect.arrayContaining(['deleted-test-or-step', 'deleted-assertion']),
  );
});

test('adding a skip, fixme or only modifier fires', () => {
  for (const mod of ['skip', 'fixme', 'only']) {
    const head = SPEC.replace("test('a'", `test.${mod}('a'`);
    expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head }), mod).toContain('added-skip-fixme-only');
  }
});

test('a line that only moved or was re-indented is not a deletion', () => {
  const head = SPEC.replace('    expect(1).toBe(1);\n    const x = Schema.parse(y);\n', '    const x = Schema.parse(y);\n      expect(1).toBe(1);\n');
  expect(fixture({ 'tests/x.test.ts': SPEC }, { 'tests/x.test.ts': head })).toEqual([]);
});

test('changes outside tests/** and lib/** are not watched by the tripwire', () => {
  expect(fixture({ 'scripts/a.ts': 'expect(1);\n' }, { 'scripts/a.ts': '\n' })).toEqual([]);
});

const BENCH = `// thresholds
export const P75_MULTIPLIER = 1.5; // headroom
export const WARMUP_RUNS = 2;
export function percentile(xs: number[]): number {
  return xs[0]!;
}
`;

test('a // inside a string, and block comments, do not hide or fake a bench change', () => {
  const src = "export const BASELINE_URL = 'https://x/y?mult=1.5'; // c\n/* note */\nexport const N = 1;\n";
  const t = (head: string) => fixture({ 'lib/bench.ts': src }, { 'lib/bench.ts': head });
  expect(t(src.replace('mult=1.5', 'mult=9'))).toEqual(['changed-bench-constant']);
  expect(t(src.replace('/* note */', '/* other note */'))).toEqual([]);
});

test('paths with spaces or non-ASCII characters are still diffed', () => {
  const head = SPEC.replace('    expect(1).toBe(1);\n', '');
  expect(fixture({ 'tests/caf\u00e9 x.test.ts': SPEC }, { 'tests/caf\u00e9 x.test.ts': head })).toEqual(['deleted-assertion']);
});

test('changing a lib/bench.ts constant fires; comments and functions do not', () => {
  const t = (head: string) => fixture({ 'lib/bench.ts': BENCH }, { 'lib/bench.ts': head });
  expect(t(BENCH.replace('1.5', '3'))).toEqual(['changed-bench-constant']);
  expect(t(BENCH.replace('WARMUP_RUNS = 2;', 'WARMUP_RUNS = 2;\nexport const NEW_ONE = 1;'))).toEqual(['changed-bench-constant']);
  expect(t(BENCH.replace('export const WARMUP_RUNS = 2;\n', ''))).toEqual(['changed-bench-constant']);
  expect(t(BENCH.replace('// headroom', '// slack'))).toEqual([]);
  expect(t(BENCH.replace('return xs[0]!;', 'return xs.at(0)!;'))).toEqual([]);
});

// ── Owner approval, read from the reviews API ──────────────────────────────

const HEAD = 'a'.repeat(40);
const review = (login: string, state: string, commit = HEAD, type = 'User'): Review => ({ user: { login, type }, state, commit_id: commit });

test('the owner approving the head SHA as a user passes', () => {
  expect(ownerApproved([review('jamesc', 'APPROVED')], 'jamesc', HEAD)).toBe(true);
  expect(ownerApproved([review('JamesC', 'APPROVED')], 'jamesc', HEAD)).toBe(true);
});

test('an approval of an older commit, by someone else, or by an App does not count', () => {
  expect(ownerApproved([review('jamesc', 'APPROVED', 'b'.repeat(40))], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([review('someone', 'APPROVED')], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([review('jamesc', 'APPROVED', HEAD, 'Bot')], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([review('claude[bot]', 'APPROVED', HEAD, 'Bot')], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([], 'jamesc', HEAD)).toBe(false);
});

test('a later change request or dismissal supersedes an approval; a comment does not', () => {
  expect(ownerApproved([review('jamesc', 'APPROVED'), review('jamesc', 'CHANGES_REQUESTED')], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([review('jamesc', 'APPROVED'), review('jamesc', 'DISMISSED')], 'jamesc', HEAD)).toBe(false);
  expect(ownerApproved([review('jamesc', 'APPROVED'), review('jamesc', 'COMMENTED')], 'jamesc', HEAD)).toBe(true);
});

// ── CODEOWNERS and the workflow wiring ─────────────────────────────────────

test('CODEOWNERS owns every owner-gated path, and the default owner parses', () => {
  const text = readFileSync(join(ROOT, 'CODEOWNERS'), 'utf8');
  expect(ownerFromCodeowners(text)).toBe('jamesc');
  const patterns = text
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim().split(/\s+/)[0])
    .filter(Boolean);
  for (const p of ['/schemas/**', '/bench/thresholds.toml', '/targets.toml', '/playwright.config.ts', '/.github/**', '/CODEOWNERS']) {
    expect(patterns, p).toContain(p);
  }
});

test('governance.yml: no paths filter, checker runs from the base; reviews re-run it from a separately named job', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'governance.yml'), 'utf8');
  expect(yml).not.toMatch(/^\s*pull_request_review:/m);
  const rerun = readFileSync(join(ROOT, '.github', 'workflows', 'governance-rerun.yml'), 'utf8');
  expect(rerun).toMatch(/pull_request_review:/);
  expect(rerun).toContain('gh run rerun');
  expect(rerun).not.toMatch(/^\s+name:\s*Governance\s*$/m); // must never shadow the required check
  expect(yml).not.toMatch(/^\s*paths(-ignore)?:/m);
  expect(yml).toContain('github.event.pull_request.base.sha');
  expect(yml).toMatch(/name:\s*Governance\n\s*runs-on/);
});

test('gate.yml decides each leg with gate-result, so an incubating red cannot fail it', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'gate.yml'), 'utf8');
  expect(yml).toContain('scripts/governance/gate-result.ts');
  expect(yml).toMatch(/npx playwright test "\$\{args\[@\]\}" \|\|/);
});

test('AGENTS.md carries the same rules 1 to 5 as CLAUDE.md, verbatim', () => {
  const rules = (f: string) => {
    const text = readFileSync(join(ROOT, f), 'utf8');
    const a = text.indexOf('## The rules (ADR 0154 § 2)');
    expect(a, `${f} has the rules section`).toBeGreaterThanOrEqual(0);
    return text.slice(a, text.indexOf('\n## ', a + 5));
  };
  const claude = rules('CLAUDE.md');
  expect(claude).toMatch(/1\. \*\*Tests are more accurate/);
  expect(claude).toMatch(/5\. \*\*Independence\.\*\*/);
  expect(rules('AGENTS.md')).toBe(claude);
  const first = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8').indexOf('## ');
  expect(readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8').indexOf('## The rules')).toBe(first);
});

// ── BT-5630: triage's filing constants are governed like lib/bench.ts's ────────────────

const TRIAGE = `// triage
export const UNKNOWN_FIX_GRACE_DAYS = 3;
const MAX_DUPLICATE_HOPS = 5;
export function decide(): number {
  return 1;
}
`;

test('changing a lib/triage.ts constant (the unknown-fix grace period, the duplicate hops) fires; comments and functions do not (BT-5630)', () => {
  const t = (head: string) => fixture({ 'lib/triage.ts': TRIAGE }, { 'lib/triage.ts': head });
  expect(t(TRIAGE.replace('GRACE_DAYS = 3', 'GRACE_DAYS = 0'))).toEqual(['changed-triage-constant']);
  expect(t(TRIAGE.replace('HOPS = 5', 'HOPS = 1'))).toEqual(['changed-triage-constant']);
  expect(t(TRIAGE.replace('export const UNKNOWN_FIX_GRACE_DAYS = 3;\n', ''))).toEqual(['changed-triage-constant']);
  expect(t(TRIAGE.replace('// triage', '// triage policy'))).toEqual([]);
  expect(t(TRIAGE.replace('return 1;', 'return 2;'))).toEqual([]);
});

test('the real lib/triage.ts: UNKNOWN_FIX_GRACE_DAYS and MAX_DUPLICATE_HOPS are among the watched constants (BT-5630)', async () => {
  const { governedConstants, TRIAGE_FILE } = await import('../../scripts/governance/rules.ts');
  expect(TRIAGE_FILE).toBe('lib/triage.ts');
  const watched = governedConstants(readFileSync(join(ROOT, TRIAGE_FILE), 'utf8'));
  expect([...watched.keys()]).toEqual(expect.arrayContaining(['UNKNOWN_FIX_GRACE_DAYS', 'MAX_DUPLICATE_HOPS', 'CLOSED_STATES']));
});
