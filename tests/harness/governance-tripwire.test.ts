// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5715: the rules the Governance tripwire gained. Each case builds a real two-commit git
// repo and asks `violationsBetween` (the same entry point main's checker has), so every case
// below that expects a rule fails against the tripwire before BT-5715 and passes after.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { violationsBetween } from '../../scripts/governance/diff.ts';

const ROOT = join(import.meta.dirname, '..', '..');

type Files = Record<string, string>;

/** Commit `base`, then `head` on top (renames as [from, to]); the rules the head fires. */
function fixture(base: Files, head: Files, removed: string[] = [], renamed: Array<[string, string]> = []): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'gov5715-'));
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
    for (const [from, to] of renamed) {
      mkdirSync(dirname(join(dir, to)), { recursive: true });
      git('mv', from, to);
    }
    put(head);
    for (const f of removed) rmSync(join(dir, f));
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'head');
    return violationsBetween(dir, baseSha, git('rev-parse', 'HEAD')).map((v) => v.rule);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SPEC = `import { expect, test } from '../../lib/index.ts';

test('a', { tag: ['@fast', '@max-otp'] }, async ({ uat }) => {
  await uat.step('s', async () => {
    expect(1).toBe(1);
    const x = Schema.parse(y);
  });
});
`;
const t = (head: string) => fixture({ 'tests/cli/x.test.ts': SPEC }, { 'tests/cli/x.test.ts': head });

// ── Evasions in tests/** and lib/** ──────────────────────────────────────────

test('test.fail, test.describe.fail, test.fail.only, testInfo.fail(), a fail annotation fire added-test-fail', () => {
  expect(t(SPEC.replace("test('a'", "test.fail('a'"))).toContain('added-test-fail');
  expect(t(SPEC.replace("test('a'", "test.describe.fail('a'"))).toContain('added-test-fail');
  expect(t(SPEC.replace("test('a'", "test.fail.only('a'"))).toContain('added-test-fail');
  expect(t(SPEC.replace("    expect(1).toBe(1);\n", "    expect(1).toBe(1);\n    testInfo.fail(process.platform === 'win32');\n"))).toEqual(['added-test-fail']);
  expect(t(SPEC.replace("    expect(1).toBe(1);\n", "    expect(1).toBe(1);\n    test.info().fail();\n"))).toEqual(['added-test-fail']);
  expect(t(SPEC.replace("    expect(1).toBe(1);\n", "    expect(1).toBe(1);\n    test.info().annotations.push({ type: 'fail' });\n"))).toEqual(['added-test-fail']);
  expect(t(SPEC.replace("test('a'", "test['fail']('a'"))).toContain('added-test-fail');
  expect(t(SPEC.replace('import { expect, test }', "import { expect, test } from 'x';\nconst { fail } = test;\nimport {"))).toContain('added-test-fail');
});

test("a parser's own fail method in lib/ is not test.fail", () => {
  const src = 'export class P {\n  fail(m: string): never {\n    throw new Error(m);\n  }\n}\n';
  expect(fixture({ 'lib/p.ts': src }, { 'lib/p.ts': src + 'export const q = (p: P) => p.fail("x");\nexport const r = (s: P) => s.fail("y");\n' })).toEqual([]);
});

test('test.slow and testInfo.slow() fire added-test-slow (a timeout tripled)', () => {
  expect(t(SPEC.replace("  await uat.step('s'", "  test.slow();\n  await uat.step('s'"))).toEqual(['added-test-slow']);
  expect(t(SPEC.replace("  await uat.step('s'", "  testInfo.slow(true, 'windows');\n  await uat.step('s'"))).toEqual(['added-test-slow']);
});

test('a conditional test.skip(cond) fires, on one line or split, and the bracket and destructured forms too', () => {
  expect(t(SPEC.replace("  await uat.step('s'", "  test.skip(process.platform === 'win32', 'no');\n  await uat.step('s'"))).toEqual(['added-skip-fixme-only']);
  expect(t(SPEC.replace("  await uat.step('s'", "  test.skip(\n    process.platform === 'win32',\n    'no',\n  );\n  await uat.step('s'"))).toEqual(['added-skip-fixme-only']);
  expect(t(SPEC.replace("  await uat.step('s'", "  testInfo.skip(!process.env.CI);\n  await uat.step('s'"))).toEqual(['added-skip-fixme-only']);
  expect(t(SPEC.replace("test('a'", "test['skip']('a'"))).toContain('added-skip-fixme-only');
  expect(t(SPEC.replace("  await uat.step('s'", "  const { skip } = test;\n  skip(true);\n  await uat.step('s'"))).toContain('added-skip-fixme-only');
});

test('expect(...) downgraded to expect.soft(...) fires soft-assertion; a new soft check in a new test does not', () => {
  expect(t(SPEC.replace('expect(1).toBe(1)', 'expect.soft(1).toBe(1)'))).toContain('soft-assertion');
  expect(t(SPEC.replace('expect(1).toBe(1)', "expect['soft'](1).toBe(1)"))).toContain('soft-assertion');
  expect(t(SPEC.replace("  await uat.step('s'", "  const soft = expect.configure({ soft: true });\n  await uat.step('s'"))).toEqual(['soft-assertion']);
  const added = SPEC + "\ntest('b', async () => {\n  expect.soft(2).toBe(2);\n});\n";
  expect(t(added)).toEqual([]);
});

test('editing an argument or the matcher of a multi-line expect( fires changed-assertion', () => {
  const multi = SPEC.replace('    expect(1).toBe(1);\n', '    expect(\n      result.code,\n      "exit code",\n    ).toBe(\n      0,\n    );\n');
  const m = (head: string) => fixture({ 'tests/cli/x.test.ts': multi }, { 'tests/cli/x.test.ts': head });
  expect(m(multi.replace('      result.code,\n', '      0,\n'))).toEqual(['changed-assertion']);
  expect(m(multi.replace('    ).toBe(\n', '    ).toBeDefined(\n'))).toEqual(['changed-assertion']);
  expect(m(multi.replace('      0,\n    );', '      result.code,\n    );'))).toEqual(['changed-assertion']);
  // ...a matcher chained on the next line, and a multi-line .parse(
  const chain = SPEC.replace('    expect(1).toBe(1);\n', '    await expect(page)\n      .toHaveTitle(/beamtalk/);\n');
  expect(fixture({ 'tests/cli/x.test.ts': chain }, { 'tests/cli/x.test.ts': chain.replace('.toHaveTitle(/beamtalk/)', '.toBeTruthy()') })).toEqual(['changed-assertion']);
  const parse = SPEC.replace('    const x = Schema.parse(y);\n', '    const x = Schema.parse(\n      JSON.parse(out),\n    );\n');
  expect(fixture({ 'tests/cli/x.test.ts': parse }, { 'tests/cli/x.test.ts': parse.replace('JSON.parse(out)', '{}') })).toEqual(expect.arrayContaining(['deleted-assertion']));
  // A re-indent of a multi-line assertion is not a change; nor is an edit after it.
  expect(m(multi.replace('      result.code,\n', '        result.code,\n'))).toEqual([]);
  expect(m(multi.replace('    const x = Schema.parse(y);\n', '    const x = Schema.parse(y);\n    log(x);\n'))).toEqual([]);
});

test('a tag on a separate options line: dropping @fast or @max-otp, or adding @thirdparty or @install, fires', () => {
  const opts = SPEC.replace("test('a', { tag: ['@fast', '@max-otp'] }, async", "test(\n  'a',\n  {\n    tag: ['@fast', '@max-otp'],\n  },\n  async");
  const o = (head: string) => fixture({ 'tests/cli/x.test.ts': opts }, { 'tests/cli/x.test.ts': head });
  expect(o(opts.replace("tag: ['@fast', '@max-otp'],", "tag: ['@max-otp'],"))).toEqual(['removed-tag']);
  expect(o(opts.replace("tag: ['@fast', '@max-otp'],", "tag: ['@fast'],"))).toEqual(['removed-tag']);
  expect(o(opts.replace("tag: ['@fast', '@max-otp'],", "tag: ['@fast', '@max-otp', '@thirdparty'],"))).toEqual(['added-exclusion-tag']);
  expect(o(opts.replace("tag: ['@fast', '@max-otp'],", "tag: ['@fast', '@max-otp', '@install'],"))).toEqual(['added-exclusion-tag']);
  // A tag moved into the title still counts (the title change itself is a changed test( line).
  expect(t(SPEC.replace("test('a', { tag: ['@fast', '@max-otp'] }", "test('a @fast', { tag: ['@max-otp'] }"))).not.toContain('removed-tag');
  // Reordering tags on an options line does not fire.
  expect(o(opts.replace("tag: ['@fast', '@max-otp'],", "tag: ['@max-otp', '@fast'],"))).toEqual([]);
  // tests/harness is not gated: its strings may mention tags freely.
  expect(fixture({ 'tests/harness/h.test.ts': "const x = '@fast';\n" }, { 'tests/harness/h.test.ts': "const x = '@thirdparty';\n" })).toEqual([]);
});

test('renaming a test file out of tests/ fires moved-out-of-watched', () => {
  expect(fixture({ 'tests/cli/x.test.ts': SPEC }, {}, [], [['tests/cli/x.test.ts', 'attic/x.test.ts']])).toEqual(['moved-out-of-watched']);
  expect(fixture({ 'tests/cli/x.test.ts': SPEC }, {}, [], [['tests/cli/x.test.ts', 'tests/cli/y.test.ts']])).toEqual([]);
});

// ── More watched paths ─────────────────────────────────────────────────────

test('any change to .github/**, scripts/governance/**, playwright.config.ts, package*.json, CODEOWNERS or bench/thresholds.toml fires', () => {
  for (const f of ['.github/workflows/governance.yml', '.github/claude-review-prompt.md', 'scripts/governance/rules.ts', 'playwright.config.ts', 'package.json', 'package-lock.json', 'CODEOWNERS', 'bench/thresholds.toml']) {
    expect(fixture({ [f]: 'a = 1\n' }, { [f]: 'a = 2\n' }), f).toEqual(['changed-owner-gated-path']);
    expect(fixture({ 'README.md': 'x\n' }, { [f]: 'new\n' }), `${f} added`).toEqual(['changed-owner-gated-path']);
    expect(fixture({ [f]: 'a = 1\n', 'README.md': 'x\n' }, {}, [f]), `${f} deleted`).toEqual(['changed-owner-gated-path']);
  }
  // A rename out of .github/ is a deletion of the workflow.
  expect(fixture({ '.github/workflows/governance.yml': 'name: Governance\n' }, {}, [], [['.github/workflows/governance.yml', 'old/governance.yml']])).toEqual(['changed-owner-gated-path']);
  // The rest of scripts/ is not owner-gated.
  expect(fixture({ 'scripts/a.ts': 'x\n' }, { 'scripts/a.ts': 'y\n' })).toEqual([]);
});

test('schemas/**: a changed or removed line, or an added loosening, of an existing schema fires; a new schema file does not', () => {
  const S = "import { z } from 'zod';\nexport const A = z\n  .object({\n    a: z.string().min(1),\n  })\n  .strict();\n";
  const s = (head: string) => fixture({ 'schemas/a.ts': S }, { 'schemas/a.ts': head });
  expect(s(S.replace('z.string().min(1)', 'z.string().min(1).optional()'))).toEqual(expect.arrayContaining(['changed-schema', 'loosened-schema']));
  expect(s(S.replace('  .strict();\n', '  ;\n'))).toEqual(['changed-schema']);
  expect(s(S.replace('    a: z.string().min(1),\n', '    a: z.string().min(1),\n    extra: z.any(),\n'))).toEqual(['loosened-schema']);
  expect(s(S.replace('  .strict();', '  .strict()\n  .passthrough();'))).toEqual(expect.arrayContaining(['loosened-schema']));
  // Adding a required field, or a new schema file (even with optional fields), does not fire.
  expect(s(S.replace('    a: z.string().min(1),\n', '    a: z.string().min(1),\n    b: z.number().int(),\n'))).toEqual([]);
  expect(fixture({ 'schemas/a.ts': S }, { 'schemas/b.ts': "export const B = z.object({ c: z.string().optional() });\n" })).toEqual([]);
});

test('fixtures/**: deleting a fixture file or a BUnit assertion fires; adding a fixture does not', () => {
  const F = 'TestCase subclass: TreeTest\n\n  testGrow =>\n    t := Tree spawn\n    self assert: t apples equals: 2\n';
  const f = 'fixtures/orchard/test/tree_test.bt';
  expect(fixture({ [f]: F, 'fixtures/orchard/README.md': 'x\n' }, {}, [f])).toEqual(['deleted-fixture']);
  expect(fixture({ [f]: F }, { [f]: F.replace('    self assert: t apples equals: 2\n', '') })).toEqual(['deleted-assertion']);
  expect(fixture({ [f]: F }, { [f]: F.replace('equals: 2', 'equals: 3') })).toEqual(['deleted-assertion']);
  expect(fixture({ [f]: F }, { [f]: F.replace('  testGrow =>\n', '  grow =>\n') })).toEqual(['deleted-test-or-step']);
  expect(fixture({ [f]: F }, { 'fixtures/new_app/test/a_test.bt': F })).toEqual([]);
  expect(fixture({ [f]: F }, { [f]: F + '\n  testMore =>\n    self assert: 1 equals: 1\n' })).toEqual([]);
});

// ── targets.toml, semantically ─────────────────────────────────────────────

const TOML = `[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge", "nightly", "release"]

[targets.macos-arm64]
runner = "macos-15"
required = ["nightly", "release"]

[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge", "nightly", "release"]

[[leg]]
target = "linux-x86_64"
otp = "max"
channels = ["nightly", "release"]
grep = "@max-otp"

[[j9.leg]]
target = "linux-x86_64"
otp = "min"
cadences = ["nightly", "release", "weekly"]
shards = 4

[[test]]
id = "cli/a.test.ts::a"
status = "blocking"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
blocking_set = "phase2"

[[test]]
id = "cli/b.test.ts::b"
status = "incubating"
fast = true
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]
status_by_target = { linux-x86_64 = "blocking" }
issues = ["BT-1"]

[[test]]
id = "cli/c.test.ts::c"
status = "incubating"
targets = ["linux-x86_64", "macos-arm64"]
otp = ["min", "max"]

[[security.test]]
id = "SEC-D01"
category = "distribution"
status = "blocking"
`;
/** The distinct rules (a status lowered on two targets is one rule). */
const tt = (head: string) => [...new Set(fixture({ 'targets.toml': TOML }, { 'targets.toml': head }))];

test('targets.toml: lowering a status fires; raising one does not', () => {
  expect(tt(TOML.replace('id = "cli/a.test.ts::a"\nstatus = "blocking"', 'id = "cli/a.test.ts::a"\nstatus = "incubating"'))).toEqual(expect.arrayContaining(['targets-lowered-status']));
  expect(tt(TOML.replace('status_by_target = { linux-x86_64 = "blocking" }\n', ''))).toEqual(['targets-lowered-status']);
  expect(tt(TOML.replace('id = "cli/c.test.ts::c"\nstatus = "incubating"', 'id = "cli/c.test.ts::c"\nstatus = "advisory"\nadvisory = "never blocks, ADR 0154 § 10"'))).toEqual(['targets-lowered-status']);
  expect(tt(TOML.replace('category = "distribution"\nstatus = "blocking"', 'category = "distribution"\nstatus = "incubating"'))).toEqual(['targets-lowered-status']);
  // Raising: incubating -> blocking on a target, or everywhere; the rewrite graduate.ts makes.
  expect(tt(TOML.replace('status_by_target = { linux-x86_64 = "blocking" }', 'status_by_target = { linux-x86_64 = "blocking", macos-arm64 = "blocking" }'))).toEqual([]);
  expect(tt(TOML.replace('id = "cli/b.test.ts::b"\nstatus = "incubating"', 'id = "cli/b.test.ts::b"\nstatus = "blocking"').replace('status_by_target = { linux-x86_64 = "blocking" }\n', ''))).toEqual([]);
  expect(tt(TOML.replace('id = "cli/c.test.ts::c"\nstatus = "incubating"', 'id = "cli/c.test.ts::c"\nstatus = "blocking"'))).toEqual([]);
});

test('targets.toml: adding an exclude, narrowing otp or targets, leaving the blocking set, dropping fast fire', () => {
  expect(tt(TOML.replace('otp = ["min", "max"]\nblocking_set', 'otp = ["min", "max"]\nblocking_set').replace('[[test]]\nid = "cli/c.test.ts::c"', '[[test.exclude]]\ntarget = "macos-arm64"\nreason = "flaky on macOS, a product reason"\n\n[[test]]\nid = "cli/c.test.ts::c"'))).toEqual(['targets-added-exclude']);
  expect(tt(TOML.replace('targets = ["linux-x86_64", "macos-arm64"]\notp = ["min", "max"]\n\n[[security', 'targets = ["linux-x86_64", "macos-arm64"]\notp = ["min"]\n\n[[security'))).toEqual(['targets-narrowed-otp']);
  expect(tt(TOML.replace('targets = ["linux-x86_64", "macos-arm64"]\notp = ["min", "max"]\n\n[[security', 'targets = ["linux-x86_64"]\notp = ["min", "max"]\n\n[[security'))).toEqual(['targets-narrowed-targets']);
  expect(tt(TOML.replace('blocking_set = "phase2"\n', ''))).toEqual(['targets-removed-blocking-set']);
  expect(tt(TOML.replace('fast = true\n', ''))).toEqual(['targets-removed-fast']);
});

test("targets.toml: adding or narrowing a test's channels fires; widening it does not (BT-7006)", () => {
  const C = 'id = "cli/c.test.ts::c"\nstatus = "incubating"\n';
  const withC = (channels: string) => TOML.replace(C, `${C}channels = ${channels}\n`);
  expect(tt(withC('["nightly", "release"]'))).toEqual(['targets-changed-channels']);
  const from = (base: string, head: string) => [...new Set(fixture({ 'targets.toml': base }, { 'targets.toml': head }))];
  expect(from(withC('["nightly", "release"]'), withC('["release"]'))).toEqual(['targets-changed-channels']);
  expect(from(withC('["nightly", "release"]'), withC('["edge", "nightly", "release"]'))).toEqual([]);
  expect(from(withC('["nightly", "release"]'), TOML)).toEqual([]);
});

test('targets.toml: removing a leg, or changing its channels, cadences or grep, fires; removing a blocking entry fires', () => {
  expect(tt(TOML.replace('[[leg]]\ntarget = "linux-x86_64"\notp = "max"\nchannels = ["nightly", "release"]\ngrep = "@max-otp"\n', ''))).toEqual(['targets-removed-leg']);
  expect(tt(TOML.replace('channels = ["edge", "nightly", "release"]', 'channels = ["edge", "nightly"]'))).toEqual(['targets-changed-channels']);
  expect(tt(TOML.replace('channels = ["nightly", "release"]\ngrep', 'channels = ["edge", "nightly", "release"]\ngrep'))).toEqual(['targets-changed-channels']);
  expect(tt(TOML.replace('cadences = ["nightly", "release", "weekly"]', 'cadences = ["weekly"]'))).toEqual(['targets-changed-channels']);
  expect(tt(TOML.replace('grep = "@max-otp"', 'grep = "@max-otp @fast"'))).toEqual(['targets-changed-grep']);
  expect(tt(TOML.replace('[[j9.leg]]\ntarget = "linux-x86_64"\notp = "min"\ncadences = ["nightly", "release", "weekly"]\nshards = 4\n', ''))).toEqual(['targets-removed-leg']);
  expect(tt(TOML.replace('required = ["nightly", "release"]', 'required = ["release"]'))).toEqual(['targets-narrowed-required']);
  // What a channel must publish beyond the toolchain (BT-5723): narrowing either list fires, widening does not.
  const withPublish = TOML.replace('runner = "macos-15"\nrequired = ["nightly", "release"]', 'runner = "macos-15"\nrequired = ["nightly", "release"]\nide_required = ["nightly", "release"]') + '\n[editors]\nvsix_required = ["release"]\n';
  const tp = (head: string) => [...new Set(fixture({ 'targets.toml': withPublish }, { 'targets.toml': head }))];
  expect(tp(withPublish.replace('ide_required = ["nightly", "release"]', 'ide_required = ["release"]'))).toEqual(['targets-narrowed-required']);
  expect(tp(withPublish.replace('ide_required = ["nightly", "release"]\n', ''))).toEqual(['targets-narrowed-required']);
  expect(tp(withPublish.replace('vsix_required = ["release"]', 'vsix_required = []'))).toEqual(['targets-narrowed-required']);
  expect(tp(withPublish.replace('[editors]\nvsix_required = ["release"]\n', ''))).toEqual(['targets-narrowed-required']);
  expect(tp(withPublish.replace('vsix_required = ["release"]', 'vsix_required = ["nightly", "release"]'))).toEqual([]);
  // A renamed blocking test: its old entry goes (that fires), and a renamed entry that keeps
  // `blocking` is a new test that does not land incubating (that fires too).
  expect(tt(TOML.replace('id = "cli/a.test.ts::a"', 'id = "cli/a.test.ts::a renamed"'))).toEqual(['targets-removed-test', 'targets-new-not-incubating']);
  expect(tt(TOML.replace('id = "cli/a.test.ts::a"\nstatus = "blocking"', 'id = "cli/a.test.ts::a renamed"\nstatus = "incubating"').replace('blocking_set = "phase2"\n', ''))).toEqual(['targets-removed-test']);
  expect(tt(TOML.replace('id = "SEC-D01"\ncategory = "distribution"\nstatus = "blocking"\n', 'id = "SEC-D02"\ncategory = "distribution"\nstatus = "incubating"\n'))).toEqual(['targets-removed-test']);
});

test('targets.toml: a new incubating test, an added link, a shard count, a new leg do not fire; a file that no longer loads does', () => {
  expect(tt(TOML + '\n[[test]]\nid = "cli/d.test.ts::d"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n')).toEqual([]);
  expect(tt(TOML.replace('issues = ["BT-1"]', 'issues = ["BT-1", "BT-2"]'))).toEqual([]);
  expect(tt(TOML.replace('shards = 4', 'shards = 6'))).toEqual([]);
  expect(tt(TOML + '\n[[leg]]\ntarget = "macos-arm64"\notp = "max"\nchannels = ["nightly"]\n')).toEqual([]);
  expect(tt(TOML.replace('# none', '') + '# a comment\n')).toEqual([]);
  expect(tt(TOML.replace('status = "blocking"\ntargets', 'status = "blocked"\ntargets'))).toEqual(['targets-unparseable']);
});

test('targets.toml: a new test or security test that does not land incubating fires (BT-5314: every new test lands incubating)', () => {
  const entry = (extra: string) => `\n[[test]]\nid = "cli/d.test.ts::d"\n${extra}targets = ["linux-x86_64"]\notp = ["min"]\n`;
  expect(tt(TOML + entry('status = "blocking"\n'))).toEqual(['targets-new-not-incubating']);
  expect(tt(TOML + entry('status = "incubating"\nstatus_by_target = { linux-x86_64 = "blocking" }\n'))).toEqual(['targets-new-not-incubating']);
  expect(tt(TOML + entry('status = "incubating"\nblocking_set = "phase2"\nissues = ["BT-9"]\n'))).toEqual(['targets-new-not-incubating']);
  expect(tt(TOML + '\n[[security.test]]\nid = "SEC-L02"\ncategory = "leakage"\nstatus = "blocking"\n')).toEqual(['targets-new-not-incubating']);
  expect(tt(TOML + '\n[[security.test]]\nid = "SEC-L02"\ncategory = "leakage"\nstatus = "incubating"\n')).toEqual([]);
});

test('an ordinary test-adding PR (a new test file and its incubating entry) fires nothing', () => {
  const real = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
  const spec = `import { expect, test } from '../../lib/index.ts';

test('new: prints its version', { tag: ['@fast', '@max-otp'] }, async ({ uat }) => {
  await uat.step('run', async () => {
    const r = await uat.bt(['--version']);
    expect(
      r.code,
    ).toBe(0);
    expect.soft(r.stderr).toBe('');
  });
});
`;
  const entry = '\n[[test]]\nid = "cli/new.test.ts::new: prints its version"\nstatus = "incubating"\ntargets = ["linux-x86_64", "macos-arm64", "macos-x86_64", "windows-x86_64"]\notp = ["min", "max"]\n';
  const F = 'TestCase subclass: T\n\n  testA =>\n    self assert: 1 equals: 1\n';
  expect(
    fixture(
      { 'targets.toml': real, 'tests/cli/old.test.ts': SPEC },
      { 'targets.toml': real + entry, 'tests/cli/new.test.ts': spec, 'fixtures/new_app/test/t_test.bt': F, 'schemas/new.ts': 'export const N = z.object({ a: z.string().optional() });\n' },
    ),
  ).toEqual([]);
});
