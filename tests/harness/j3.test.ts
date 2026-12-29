// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J3 (registry packages, BT-5317) tested hermetically: its isolated leg in the matrix and
// in j9.yml, the report job scoping each leg to its own suite, the @thirdparty tag that
// keeps registry code out of every job that holds a token (ADR 0154 § 7), the lockfile
// schema, the HTTP poller and the offline environment. No toolchain, no network (the
// HTTP tests use a server on loopback).

import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { join, sep } from 'node:path';
import ts from 'typescript';
import { allocatePort } from '../../lib/env.ts';
import { httpGet, refusesConnections, waitForHttp } from '../../lib/http.ts';
import { buildJ9Report, legArtifact, statusFor, triageLegs, type LegInput } from '../../lib/j9-report.ts';
import { deadProxyEnv, parseLockfile } from '../../lib/registry.ts';
import { buildJ9Matrix, type MatrixLeg } from '../../lib/resolve.ts';
import { GATED_PROJECTS, ISOLATED_SUITES, ISOLATED_TEST_SUITES, isolatedGrep, isolatedGreps, LISTED_PROJECTS, loadTargets, parseTargets, PERF_PROJECT, THIRDPARTY_TAG } from '../../lib/targets.ts';
import type { Manifest } from '../../schemas/index.ts';
import { asBlocking, asIncubating, graduatingIds } from './incubating.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
const J3 = ISOLATED_SUITES.j3.file;
const REAL = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
/** The real targets.toml with every J3 test `incubating`. */
const J3_INCUBATING = asIncubating(REAL, ...graduatingIds(REAL, J3));
const J3_HTTP = `${J3}::J3: a registry package serves HTTP from new --app, through deps update and a warm rebuild, and stops cleanly`;
const J3_OFFLINE = `${J3}::J3: offline, a locked project builds from cache and an unlocked deps add fails clearly`;
const J3_ESCRIPT = `${J3}::J3: an escript that uses http from the registry fetches from a local server with no beamtalk on PATH`;

const ALL = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b', 'macos-x86_64': 'c', 'windows-x86_64': 'd' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
const j3Legs = (c: Parameters<typeof buildJ9Matrix>[1]) => buildJ9Matrix(ALL, c).filter((l) => l.suite === 'j3');

// ── the isolated leg ──────────────────────────────────────────────────────

test('J3 runs on one isolated linux leg in edge-hourly, nightly, release and weekly runs, grepping @j3', () => {
  for (const c of ['edge-hourly', 'nightly', 'release', 'weekly'] as const) {
    const m = j3Legs(c);
    expect(m.map((l) => `${l.target}/${l.otp_role} ${l.shard}/${l.shards} ${l.grep}`), c).toEqual(['linux-x86_64/min 1/1 @j3']);
    expect(m[0]!.otp).toBe(27);
    expect(m[0]!.name).toBe('J3 · linux-x86_64 · OTP 27');
  }
  // No target without an archive.
  expect(buildJ9Matrix({ ...ALL, toolchains: { 'macos-arm64': 'b' } } as unknown as Manifest, 'nightly').filter((l) => l.suite === 'j3')).toEqual([]);
  // Every isolated leg names its suite, and greps exactly that suite's tag.
  for (const l of buildJ9Matrix(ALL, 'weekly')) expect(l.grep).toBe(isolatedGrep(l.suite!));
});

test('a J3 leg uploads under its own artifact name, which j9.yml builds the same way', () => {
  const [j3] = j3Legs('edge-hourly');
  const [j9] = buildJ9Matrix(ALL, 'edge-hourly');
  expect(legArtifact(j3!)).toBe('j9-report-j3-linux-x86_64-otpmin-1of1');
  expect(legArtifact(j9!)).toBe('j9-report-linux-x86_64-otpmin-1of4');
  // A matrix from before J3 (no `suite`) is J9.
  expect(legArtifact({ target: 'linux-x86_64', otp_role: 'min', shard: 2, shards: 4 })).toBe('j9-report-linux-x86_64-otpmin-2of4');
  // j9.yml's `name:` expression, evaluated for both suites, agrees with legArtifact.
  const name = /name: (j9-report-\$\{\{.*)/.exec(WF('j9.yml'))![1]!;
  const render = (l: MatrixLeg) =>
    name
      .replace("${{ matrix.suite && matrix.suite != 'j9' && format('{0}-', matrix.suite) || '' }}", l.suite && l.suite !== 'j9' ? `${l.suite}-` : '')
      .replace('${{ matrix.target }}', l.target)
      .replace('${{ matrix.otp_role }}', l.otp_role)
      .replace('${{ matrix.shard }}', String(l.shard))
      .replace('${{ matrix.shards }}', String(l.shards));
  expect(render(j3!)).toBe(legArtifact(j3!));
  expect(render(j9!)).toBe(legArtifact(j9!));
  // report.yml downloads every isolated leg's artifact.
  expect(WF('report.yml')).toContain('pattern: j9-report-*');
});

test("j9.yml greps the leg's own suite, from the matrix through the environment, and only an isolated tag", () => {
  const yml = WF('j9.yml').replace(/^\s*#.*$/gm, '');
  expect(yml).toContain('SUITE_GREP: ${{ matrix.grep }}');
  expect(yml).toContain('--grep "$SUITE_GREP"');
  // the tag is never interpolated into the script itself
  const run = /- name: Run[^\n]*\n[\s\S]*?run: \|\n((?:\s{10}.+\n)+)/.exec(yml)![1]!;
  expect(run).not.toContain('${{');
  // ...and anything but an isolated suite's tag stops the job before Playwright runs
  const allow = /case "\$SUITE_GREP" in ([^)]+)\)/.exec(run)![1]!.split('|');
  expect(new Set(allow)).toEqual(new Set(isolatedGreps()));
  // ...and the project comes from the matrix the same way, limited to the suites' projects.
  expect(yml).toContain("SUITE_PROJECT: ${{ matrix.project || 'journeys' }}");
  expect(yml).toContain('--project="$SUITE_PROJECT"');
  const projects = /case "\$SUITE_PROJECT" in ([^)]+)\)/.exec(run)![1]!.split('|');
  expect(new Set(projects)).toEqual(new Set(['journeys', ...Object.values(ISOLATED_TEST_SUITES).map((s) => s.project)]));
});

// ── the report job: each leg is scoped to its suite ─────────────────────────

/** A J3 leg's report; the escript test (BT-7271) passed unless a case says otherwise. */
function j3Report(results: Partial<Record<'http' | 'offline' | 'escript', 'expected' | 'unexpected'>>): string {
  const spec = (title: string, s: 'expected' | 'unexpected' | undefined) => (s ? [{ title, file: J3, tests: [{ status: s }] }] : []);
  return JSON.stringify({
    suites: [
      {
        title: J3,
        file: J3,
        specs: [...spec(J3_HTTP.split('::')[1]!, results.http), ...spec(J3_OFFLINE.split('::')[1]!, results.offline), ...spec(J3_ESCRIPT.split('::')[1]!, results.escript ?? 'expected')],
      },
    ],
  });
}

test('the report scopes a J3 leg to J3: an incubating J3 red is reported, never fails the verdict, and J9 is not "missing" there', () => {
  const [j3] = j3Legs('edge-hourly');
  const inputs: LegInput[] = [{ leg: j3!, report: j3Report({ http: 'unexpected', offline: 'expected' }), records: {} }];
  const r = buildJ9Report(inputs, parseTargets(J3_INCUBATING));
  expect(r.verdict).toBe('pass');
  expect(r.complete).toBe(true);
  expect(r.legs[0]!.errors).toEqual([]);
  expect(r.legs[0]!.incubating_failures).toEqual([J3_HTTP]);
  expect(r.legs[0]!.results[J3_OFFLINE]).toBe('passed');
  // triage files J3's red with the linux leg's other reds
  const t = triageLegs(inputs, r, { channel: 'edge', version: '0.6.0-edge+afff161', tag: 'edge' });
  expect(t.map((x) => x.dir)).toEqual(['report-j9-linux-x86_64-otpmin']);
  expect(t[0]!.gate.incubating_failures).toEqual([J3_HTTP]);
  // Once graduated, the same red fails the verdict.
  const g = buildJ9Report(inputs, parseTargets(asBlocking(J3_INCUBATING, J3_HTTP)));
  expect(g.legs[0]!.blocking_failures).toEqual([J3_HTTP]);
  expect(g.verdict).toBe('fail');
});

test('a J3 test that did not run on its leg is an error (and a blocking one fails the verdict)', () => {
  const [j3] = j3Legs('edge-hourly');
  const r = buildJ9Report([{ leg: j3!, report: j3Report({ http: 'expected' }), records: {} }], parseTargets(J3_INCUBATING));
  expect(r.legs[0]!.errors).toEqual([`${j3!.name}: ${J3_OFFLINE} did not run`]);
  expect(r.complete).toBe(false);
  // The edge status names the suite that is incomplete, not J9 by default.
  expect(statusFor(r)).toEqual({ state: 'error', description: 'J9: 0 blocking-class, 0 new-warning, 0 default-branch; incomplete (J3)' });
  // Once graduated, the same gap fails the verdict.
  const text = asBlocking(J3_INCUBATING, J3_OFFLINE);
  expect(text).not.toBe(readFileSync(join(ROOT, 'targets.toml'), 'utf8'));
  const g = buildJ9Report([{ leg: j3!, report: j3Report({ http: 'expected' }), records: {} }], parseTargets(text));
  expect(g.verdict).toBe('fail');
  expect(g.legs[0]!.blocking_not_run).toEqual([J3_OFFLINE]);
});

// ── @thirdparty: registry code only in the isolated jobs (ADR § 7) ──────────

/**
 * Everything in `src` outside the bodies of its @thirdparty tests: the header (imports and
 * helpers), every gated test and every helper between tests. The file is PARSED (the
 * TypeScript compiler), so an isolated test is exactly its top-level `test(...)` call
 * statement, however it is formatted: an indented or commented closing cannot stretch it over
 * the gated test after it, and a `});` inside a string cannot end it early. Only that text
 * may touch the registry, so a helper that fetches registry code cannot hide in the header, or
 * after an isolated test, and be called from a gated one.
 */
function outsideIsolatedTests(src: string): string {
  const file = ts.createSourceFile('t.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // Top-level `const NAME = { ... }` option objects, by name.
  const consts = new Map<string, ts.VariableStatement>();
  for (const st of file.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, st);
  }
  const thirdparty = (node: ts.Node): boolean =>
    (ts.isStringLiteralLike(node) && node.text === THIRDPARTY_TAG) || (ts.forEachChild(node, thirdparty) ?? false);
  const cut: [number, number][] = [];
  for (const st of file.statements) {
    if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) continue;
    const call = st.expression;
    if (!ts.isIdentifier(call.expression) || call.expression.text !== 'test') continue;
    const opts = call.arguments.length > 2 ? call.arguments[1]! : undefined;
    if (!opts) continue;
    if (ts.isObjectLiteralExpression(opts)) {
      if (thirdparty(opts)) cut.push([st.getStart(file), st.getEnd()]);
    } else if (ts.isIdentifier(opts)) {
      const decl = consts.get(opts.text);
      if (decl && thirdparty(decl)) {
        cut.push([st.getStart(file), st.getEnd()]);
        // The tag constant an isolated test names is its own too.
        cut.push([decl.getStart(file), decl.getEnd()]);
      }
    }
  }
  let rest = '';
  let at = 0;
  for (const [a, b] of [...new Set(cut.map((c) => c.join(',')))].map((c) => c.split(',').map(Number) as [number, number]).sort((x, y) => x[0] - y[0])) {
    rest += src.slice(at, a);
    at = b;
  }
  return rest + src.slice(at);
}

/** `test(` calls of a test file and the options text before their body. */
// A title is a string literal or an expression (J9's `PASS_TITLE[pass]`).
const testCalls = (src: string) =>
  [...src.matchAll(/^\s*test\(\s*((['"`]).*?\2|[\w.[\]]+),\s*(\{[^}]*\})?/gm)].map((m) => ({ title: m[1]!, opts: m[3] ?? '' }));

test('every test of an isolated suite carries @thirdparty and its own suite tag', () => {
  for (const [suite, { file, grep }] of Object.entries(ISOLATED_SUITES)) {
    const calls = testCalls(readFileSync(join(ROOT, 'tests', file), 'utf8'));
    expect(calls.length, `${suite}: ${file} has tests`).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.opts, `${file} ${c.title}`).toContain(`'${THIRDPARTY_TAG}'`);
      expect(c.opts, `${file} ${c.title}`).toContain(`'${grep}'`);
    }
  }
});

/**
 * Files that may fetch registry code with `deps add|update` outside the isolated J9/J3 jobs
 * (BT-5404). Explicit paths under `tests/`, each with a one-line reason; no patterns. A file
 * listed here is still held to the `lib/registry|canary` and isolated-tag rules, and must
 * point BEAMTALK_REGISTRY at a local path or fixture (checked below). Adding to this list
 * widens an exemption: it needs the owner (CLAUDE.md rule 2).
 */
const REGISTRY_ALLOWLIST: Readonly<Record<string, string>> = {
  'cli/deps/add.test.ts': 'Layer 1 deps add: local bare repos and a sandbox directory registry; every call sets BEAMTALK_REGISTRY to the test sandbox',
  'cli/deps/list.test.ts': 'Layer 1 deps list: local bare repos and a sandbox directory registry; every call sets BEAMTALK_REGISTRY to the test sandbox',
  'cli/deps/update.test.ts': 'Layer 1 deps update: local bare repos only; every call sets BEAMTALK_REGISTRY to the test sandbox',
  'journeys/j8-upgrade.test.ts': 'J8 upgrade: one git dependency from a local bare repo (fixtures/orchard_seeds), no registry package; every call sets BEAMTALK_REGISTRY to an empty sandbox registry',
};

const DEPS_FETCH = /['"]deps['"],\s*['"](add|update)['"]/;
const REGISTRY_LIB = /lib\/(registry|canary)\.ts/;
const ISOLATED_TAG = /['"]@(thirdparty|j9|j3)['"]/;

/** Every `.test.ts` under each listed project, recursively, as `project/sub/file.test.ts`. */
function listedTestFiles(testsDir: string, projects: readonly string[]): string[] {
  return projects.flatMap((project) =>
    (readdirSync(join(testsDir, project), { recursive: true }) as string[])
      .map((f) => f.split(sep).join('/'))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => `${project}/${f}`),
  );
}

/** Pointing the toolchain at a local registry: the env var, or lib/adversarial.ts's helpers that build one. */
const LOCAL_REGISTRY = /BEAMTALK_REGISTRY|localRegistry\(|bareRemote\(|registryEnv\(|indexEntry\(/;

/**
 * The isolation violations of the listed test files under `testsDir`. In a per-test isolated
 * suite's directory (`perTest`: the adversarial layer, BT-5319) a file mixes isolated and gated
 * tests: there everything but the @thirdparty tests' own bodies is checked, and must not point
 * the toolchain at a registry either.
 */
function isolationViolations(
  testsDir: string,
  projects: readonly string[],
  isolated: ReadonlySet<string>,
  allow: Readonly<Record<string, string>>,
  perTest: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  for (const rel of listedTestFiles(testsDir, projects)) {
    if (isolated.has(rel)) continue;
    const whole = readFileSync(join(testsDir, rel), 'utf8');
    const mixed = perTest.has(rel.split('/')[0]!);
    const src = mixed ? outsideIsolatedTests(whole) : whole;
    if (mixed && LOCAL_REGISTRY.test(src)) out.push(`${rel}: points the toolchain at a registry outside an isolated test`);
    // registry code is fetched by `deps add` (or the registry/canary helpers); a test that
    // does that belongs in ISOLATED_SUITES, run only by j9.yml, unless allowlisted.
    if (DEPS_FETCH.test(src) && !Object.hasOwn(allow, rel)) out.push(`${rel}: runs deps add/update`);
    if (REGISTRY_LIB.test(src)) out.push(`${rel}: imports lib/registry or lib/canary`);
    if (ISOLATED_TAG.test(src)) out.push(`${rel}: claims an isolated tag`);
  }
  return out;
}

/** Why `src` does not point BEAMTALK_REGISTRY at a local path or fixture, or '' if it does. */
function registryProblem(src: string): string {
  const code = src.replace(/^\s*(\/\/|\*|\/\*|#).*$/gm, ''); // a comment is not a setting
  const values = [...code.matchAll(/BEAMTALK_REGISTRY['"]?\s*[:=]\s*(.+)/g)].map((m) => m[1]!.trim());
  if (values.length === 0) return 'never sets BEAMTALK_REGISTRY';
  for (const v of values) {
    // Unset, empty or inherited means the real index (the default, or the runner's setting).
    if (/^[`'"]{0,2}[,;)}\s]*$|^(undefined|null)\b|process\.env|\bdelete\b/.test(v)) return `BEAMTALK_REGISTRY is ${v} (unset, empty or inherited: falls back to the real index)`;
    // A network URL, including the real index (github.com/jamesc/beamtalk-registry); file:// is local.
    if (/\b[a-z][a-z0-9+.-]*:\/\/|\bgit@/i.test(v.replace(/file:\/\//gi, ''))) return `BEAMTALK_REGISTRY is ${v} (a network URL, or the real index)`;
  }
  return '';
}

/** Problems with an allowlist: not an explicit file, no reason, missing file, or not a local registry. */
function allowlistProblems(testsDir: string, projects: readonly string[], allow: Readonly<Record<string, string>>): string[] {
  const files = new Set(listedTestFiles(testsDir, projects));
  const out: string[] = [];
  for (const [rel, reason] of Object.entries(allow)) {
    if (!/^[\w./-]+\.test\.ts$/.test(rel) || rel.includes('..')) out.push(`${rel}: not an explicit file path`);
    else if (!files.has(rel)) out.push(`${rel}: not a listed test file`);
    else {
      const p = registryProblem(readFileSync(join(testsDir, rel), 'utf8'));
      if (p) out.push(`${rel}: ${p}`);
    }
    if (reason.trim() === '' || reason.includes('\n')) out.push(`${rel}: needs a one-line reason`);
  }
  return out;
}

test('no other listed test touches the registry or claims an isolated tag, in any subdirectory', () => {
  const isolated = new Set<string>(Object.values(ISOLATED_SUITES).map((s) => s.file));
  const perTest = new Set<string>(Object.values(ISOLATED_TEST_SUITES).map((s) => s.dir));
  expect(isolationViolations(join(ROOT, 'tests'), LISTED_PROJECTS, isolated, REGISTRY_ALLOWLIST, perTest)).toEqual([]);
  // An isolated file is in a gated project (whose runs exclude @thirdparty) or the perf project (run only by perf.yml).
  expect([...isolated].every((f) => [...GATED_PROJECTS, PERF_PROJECT].some((p) => f.startsWith(`${p}/`)))).toBe(true);
});

test('the isolation scan recurses: a nested registry-touching or tag-claiming file is caught', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uat-isolation-'));
  try {
    const put = (rel: string, body: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    put('cli/top.test.ts', "uat.bt(['build']);\n");
    put('cli/deps/add.test.ts', "uat.bt(['deps', 'add', 'x']);\n");
    put('cli/generate/g.test.ts', "import { x } from '../../../lib/registry.ts';\n");
    put('cli/registry/deep/r.test.ts', "test('t', { tag: ['@thirdparty'] }, () => {});\n");
    put('cli/ignored.ts', "uat.bt(['deps', 'add', 'x']);\n");
    const none = new Set<string>();
    expect(listedTestFiles(dir, ['cli']).sort()).toEqual(['cli/deps/add.test.ts', 'cli/generate/g.test.ts', 'cli/registry/deep/r.test.ts', 'cli/top.test.ts']);
    expect(isolationViolations(dir, ['cli'], none, {}).sort()).toEqual([
      'cli/deps/add.test.ts: runs deps add/update',
      'cli/generate/g.test.ts: imports lib/registry or lib/canary',
      'cli/registry/deep/r.test.ts: claims an isolated tag',
    ]);
    // An allowlisted path is exempt from the deps rule only, never from the lib/registry or tag rules.
    expect(isolationViolations(dir, ['cli'], none, { 'cli/deps/add.test.ts': 'sandboxed registry' })).not.toContain('cli/deps/add.test.ts: runs deps add/update');
    put('cli/deps/add.test.ts', "import { x } from '../../../lib/canary.ts';\nuat.bt(['deps', 'add', 'x']);\n");
    expect(isolationViolations(dir, ['cli'], none, { 'cli/deps/add.test.ts': 'sandboxed registry' })).toContain('cli/deps/add.test.ts: imports lib/registry or lib/canary');
    // An isolated suite is skipped, as before.
    expect(isolationViolations(dir, ['cli'], new Set(['cli/deps/add.test.ts']), {}).some((v) => v.startsWith('cli/deps/add'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in a per-test isolated directory, only the @thirdparty tests\' own bodies may touch the registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uat-pertest-'));
  try {
    const put = (rel: string, body: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    const ok = [
      "const ISOLATED = { tag: ['@thirdparty', '@adv'] };",
      "test('gated', async ({ uat }) => {\n  await uat.bt(['build']);\n});",
      "test('isolated', ISOLATED, async ({ uat }) => {\n  const idx = await localRegistry(uat, []);\n  await uat.bt(['deps', 'add', 'x'], { env: registryEnv(uat, idx) });\n});",
    ].join('\n');
    put('adversarial/ok.test.ts', ok);
    put('adversarial/gated.test.ts', "test('gated', async ({ uat }) => {\n  await uat.bt(['deps', 'add', 'x']);\n});\n");
    put('adversarial/helper.test.ts', `${ok}\nasync function sneaky(uat) { return localRegistry(uat, []); }\n`);
    const v = isolationViolations(dir, ['adversarial'], new Set(), {}, new Set(['adversarial'])).sort();
    expect(v).toEqual([
      'adversarial/gated.test.ts: runs deps add/update',
      'adversarial/helper.test.ts: points the toolchain at a registry outside an isolated test',
    ]);
    // Without the per-test handling, the isolated test's own body is (rightly) a violation of a gated file.
    expect(isolationViolations(dir, ['adversarial'], new Set(), {})).toContain('adversarial/ok.test.ts: runs deps add/update');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the per-test isolation guard parses the code: reformatting an isolated test never hides a gated test\'s registry call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uat-pertest-fmt-'));
  try {
    const put = (rel: string, body: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    const tags = "const ISOLATED = { tag: ['@thirdparty', '@adv'] };\n";
    const isolatedBody = "  const idx = await localRegistry(uat, []);\n  await uat.bt(['deps', 'add', 'x'], { env: registryEnv(uat, idx) });\n";
    const gated = "test('gated', async ({ uat }) => {\n  await localRegistry(uat, []);\n});\n";
    // Each isolated test is followed by a GATED test that points the toolchain at a registry.
    const closings: Record<string, string> = {
      indented: '  });\n',
      'no semicolon, trailing comment': '}) // end of the isolated test\n',
      'semicolon on its own line': '})\n;\n',
      'inline options object': '});\n',
    };
    for (const [name, close] of Object.entries(closings)) {
      const inline = name === 'inline options object';
      const opts = inline ? "{ tag: ['@thirdparty', '@adv'] }" : 'ISOLATED';
      put(`adversarial/${name.replace(/\W+/g, '-')}.test.ts`, `${inline ? '' : tags}test('isolated', ${opts}, async ({ uat }) => {\n${isolatedBody}${close}${gated}`);
    }
    // A `});` at the start of a line INSIDE an isolated test (a template literal) does not end it early.
    put('adversarial/template.test.ts', `${tags}test('isolated', ISOLATED, async ({ uat }) => {\n  const s = \`\n});\n\`;\n${isolatedBody}});\n`);
    const v = isolationViolations(dir, ['adversarial'], new Set(), {}, new Set(['adversarial'])).sort();
    expect(v).toEqual(
      Object.keys(closings)
        .map((name) => `adversarial/${name.replace(/\W+/g, '-')}.test.ts: points the toolchain at a registry outside an isolated test`)
        .sort(),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the registry allowlist is explicit paths with reasons, and each file points BEAMTALK_REGISTRY at a local fixture', () => {
  expect(allowlistProblems(join(ROOT, 'tests'), LISTED_PROJECTS, REGISTRY_ALLOWLIST)).toEqual([]);
});

test('allowlistProblems refuses patterns, missing files, no reason, and a registry that is not local', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uat-allowlist-'));
  try {
    const put = (rel: string, body: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    put('cli/deps/ok.test.ts', "env: { BEAMTALK_REGISTRY: join(tmp, 'registry') }\n");
    put('cli/deps/net.test.ts', "env: { BEAMTALK_REGISTRY: 'https://github.com/jamesc/beamtalk-registry' }\n");
    put('cli/deps/none.test.ts', "uat.bt(['deps', 'add', 'x']);\n");
    put('cli/deps/inherit.test.ts', 'env: { BEAMTALK_REGISTRY: process.env.BEAMTALK_REGISTRY }\n');
    put('cli/deps/comment.test.ts', '// BEAMTALK_REGISTRY: ./x\n');
    const check = (allow: Record<string, string>) => allowlistProblems(dir, ['cli'], allow);
    expect(check({ 'cli/deps/ok.test.ts': 'sandboxed local registry' })).toEqual([]);
    expect(check({ 'cli/deps/*.test.ts': 'r' })).toEqual(['cli/deps/*.test.ts: not an explicit file path']);
    expect(check({ 'cli/deps/gone.test.ts': 'r' })).toEqual(['cli/deps/gone.test.ts: not a listed test file']);
    expect(check({ 'cli/deps/ok.test.ts': ' ' })).toEqual(['cli/deps/ok.test.ts: needs a one-line reason']);
    expect(check({ 'cli/deps/net.test.ts': 'r' })[0]).toMatch(/network URL, or the real index/);
    expect(check({ 'cli/deps/none.test.ts': 'r' })[0]).toMatch(/never sets/);
    expect(check({ 'cli/deps/inherit.test.ts': 'r' })[0]).toMatch(/inherited/);
    expect(check({ 'cli/deps/comment.test.ts': 'r' })[0]).toMatch(/never sets/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registryProblem accepts local registries and refuses a network URL, the real index, an unset value, or no setting', () => {
  expect(registryProblem('env: { BEAMTALK_REGISTRY: registryDir }')).toBe('');
  expect(registryProblem('BEAMTALK_REGISTRY: `file://${dir}/index`,')).toBe('');
  expect(registryProblem("BEAMTALK_REGISTRY: join(tmp, 'beamtalk-registry')")).toBe('');
  expect(registryProblem("BEAMTALK_REGISTRY: 'file:///tmp/beamtalk-registry'")).toBe('');
  expect(registryProblem('BEAMTALK_REGISTRY=/tmp/fixture')).toBe('');
  expect(registryProblem('uat.bt(["deps", "add", "x"])')).toMatch(/never sets/);
  expect(registryProblem("BEAMTALK_REGISTRY: 'https://github.com/jamesc/beamtalk-registry'")).toMatch(/network URL, or the real index/);
  expect(registryProblem("BEAMTALK_REGISTRY: 'https://example.com/index'")).toMatch(/network URL/);
  expect(registryProblem("BEAMTALK_REGISTRY: 'git@github.com:x/y.git'")).toMatch(/network URL/);
  for (const v of ['undefined', "''", 'process.env.BEAMTALK_REGISTRY', 'null']) expect(registryProblem(`BEAMTALK_REGISTRY: ${v}`), v).toMatch(/inherited/);
  // one local setting does not excuse a second, remote one
  expect(registryProblem("BEAMTALK_REGISTRY: dir,\nBEAMTALK_REGISTRY: 'http://x.test/'")).toMatch(/network URL/);
});

test('targets.toml lists J3 incubating on its leg only, with the Bugs that keep it red', () => {
  const t = loadTargets();
  const j3 = t.test.filter((x) => x.id.startsWith(`${J3}::`));
  expect(j3.map((x) => x.id).sort()).toEqual([J3_HTTP, J3_OFFLINE, J3_ESCRIPT].sort());
  for (const x of j3) {
    // It lands incubating and may graduate (BT-7006); it is never advisory.
    expect(['incubating', 'blocking'], x.id).toContain(x.status);
    expect(x.targets).toEqual(['linux-x86_64']);
    expect(x.otp).toEqual(['min']);
  }
  expect(t.j3.leg).toEqual([{ target: 'linux-x86_64', otp: 'min', cadences: ['edge-hourly', 'nightly', 'release', 'weekly'], shards: 1 }]);
});

// ── the lockfile ───────────────────────────────────────────────────────────

const LOCK = `# This file is auto-generated by beamtalk. Do not edit manually.

[[package]]
name = "buccaneer"
version = "0.1.7"
registry = "https://github.com/jamesc/beamtalk-registry"
url = "https://github.com/jamesc/beamtalk-buccaneer.git"
reference = "tag:v0.1.7"
sha = "6acfc24baba900ebd00b3c5673053d11cdc6a7a2"

[[package]]
name = "catalina"
version = "0.2.7"
registry = "https://github.com/jamesc/beamtalk-registry"
url = "https://github.com/jamesc/beamtalk-catalina.git"
reference = "tag:v0.2.7"
sha = "78fa5fb38ff3f768aad2f5e715db0bbfaa464aa3"
`;

test('the lockfile schema reads what deps add/build write, and refuses one that pins nothing', () => {
  const lock = parseLockfile(LOCK);
  expect(lock.package.map((p) => `${p.name}@${p.version} ${p.reference}`)).toEqual(['buccaneer@0.1.7 tag:v0.1.7', 'catalina@0.2.7 tag:v0.2.7']);
  expect(parseLockfile('# empty\n').package).toEqual([]);
  // a short or missing sha locks nothing
  expect(() => parseLockfile(LOCK.replace('6acfc24baba900ebd00b3c5673053d11cdc6a7a2', '6acfc24'))).toThrow(/sha/);
  expect(() => parseLockfile(LOCK.replace(/sha = "78fa[^\n]+\n/, ''))).toThrow();
  // one package locked twice, an unknown reference kind, a non-https source
  expect(() => parseLockfile(LOCK.replace('name = "catalina"', 'name = "buccaneer"'))).toThrow(/locked twice/);
  expect(() => parseLockfile(LOCK.replace('tag:v0.2.7', 'v0.2.7'))).toThrow(/reference/);
  expect(() => parseLockfile(LOCK.replace('https://github.com/jamesc/beamtalk-catalina.git', 'git@github.com:jamesc/beamtalk-catalina.git'))).toThrow();
});

// ── offline, and the HTTP poller ───────────────────────────────────────────

test('the offline environment points every proxy variable at the dead port and exempts nothing', () => {
  const env = deadProxyEnv(9);
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) expect(env[k], k).toBe('http://127.0.0.1:9');
  expect(env.NO_PROXY).toBe('');
  expect(env.no_proxy).toBe('');
});

function listen(port: number, body = 'hello from beamtalk'): Promise<Server> {
  return new Promise((resolve) => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(body);
    });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

test('waitForHttp retries until a late service answers, and names the last failure when none does', async () => {
  const port = await allocatePort();
  let srv: Server | undefined;
  const late = setTimeout(() => void listen(port).then((s) => (srv = s)), 700);
  try {
    const res = await waitForHttp(`http://127.0.0.1:${port}/`, { timeoutMs: 10_000, intervalMs: 100 });
    expect(res.status).toBe(200);
    expect(res.body).toBe('hello from beamtalk');
  } finally {
    clearTimeout(late);
    if (srv) await close(srv);
  }
  const dead = await allocatePort();
  await expect(waitForHttp(`http://127.0.0.1:${dead}/`, { timeoutMs: 600, intervalMs: 100 })).rejects.toThrow(
    new RegExp(`GET http://127\\.0\\.0\\.1:${dead}/: nothing answered within 600 ms \\(\\d+ attempts; last: .*ECONNREFUSED`),
  );
});

test('the HTTP client never goes through a proxy from the environment', async () => {
  const port = await allocatePort();
  const srv = await listen(port, 'direct');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, deadProxyEnv(await allocatePort()));
    expect((await httpGet(`http://127.0.0.1:${port}/`)).body).toBe('direct');
    expect(await refusesConnections(`http://127.0.0.1:${port}/`)).toBe(false);
  } finally {
    for (const k of Object.keys(deadProxyEnv(0))) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await close(srv);
  }
  expect(await refusesConnections(`http://127.0.0.1:${port}/`)).toBe(true);
});

test('a listener that accepts and drops the connection is NOT refusing connections', async () => {
  const port = await allocatePort();
  const { createServer: tcp } = await import('node:net');
  const srv = tcp((sock) => sock.destroy());
  await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
  try {
    expect(await refusesConnections(`http://127.0.0.1:${port}/`)).toBe(false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('the @j9 -> @thirdparty rename is complete: nothing excludes @j9 alone, only j9.yml selects an isolated tag', () => {
  // Every place a run of the gated projects is spelled: workflows, npm scripts, the Justfile.
  const files: Array<[string, string]> = [
    ...readdirSync(join(ROOT, '.github', 'workflows'))
      .filter((n) => n.endsWith('.yml'))
      .map((n): [string, string] => [`.github/workflows/${n}`, WF(n)]),
    ['package.json', readFileSync(join(ROOT, 'package.json'), 'utf8')],
    ['Justfile', readFileSync(join(ROOT, 'Justfile'), 'utf8')],
  ];
  for (const [f, text] of files) {
    const code = text.replace(/^\s*#.*$/gm, '');
    // An exclusion of @j9 without @thirdparty would let a gate leg run J3.
    for (const m of code.matchAll(/--grep-invert[= ]\\?["']?([^\s"'\\]+)/g)) {
      expect(m[1]!.split('|'), `${f}: ${m[0]}`).toContain(THIRDPARTY_TAG);
    }
    if (f === '.github/workflows/j9.yml') continue;
    // Selecting an isolated suite is j9.yml's alone (npm's uat:j9 / uat:j3 are local-only scripts).
    if (f !== 'package.json') expect(code, f).not.toMatch(/--grep[= ]\\?["']?@(j9|j3|thirdparty)\b/);
  }
});
