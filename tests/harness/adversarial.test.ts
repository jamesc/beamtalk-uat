// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The adversarial layer (BT-5319, ADR 0154 § 7) tested hermetically: its project is gated,
// its fast subset is chosen in targets.toml, its tests that point the toolchain at a malicious
// registry are isolated (j9.yml's no-secret jobs) and never counted absent on a gate leg, and
// the tar writer the path-traversal tests craft hostile tarballs with. No toolchain, no network.

import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { evaluateLeg, type PlaywrightReport } from '../../lib/gate-result.ts';
import { buildJ9Report, legArtifact } from '../../lib/j9-report.ts';
import { buildFastMatrix, buildJ9Matrix, FAST_GREP, type MatrixLeg } from '../../lib/resolve.ts';
import { mayTargetFilesystemRoot } from '../../lib/adversarial.ts';
import { appendToTarGz, listTar, memberBlocks } from '../../lib/tarball.ts';
import {
  GATED_PROJECTS,
  inIsolatedSuite,
  ISOLATED_TEST_SUITES,
  isolatedExclusions,
  loadTargets,
  parseTargets,
  THIRDPARTY_TAG,
} from '../../lib/targets.ts';
import type { Manifest } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const DIR = ISOLATED_TEST_SUITES.adv.dir;
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
const ALL = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b', 'macos-x86_64': 'c', 'windows-x86_64': 'd' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;

/** Every `test(` call in the adversarial files: its id (as targets.toml spells it) and tags. */
function adversarialTests(): { id: string; tags: string[] }[] {
  const out: { id: string; tags: string[] }[] = [];
  for (const f of readdirSync(join(ROOT, 'tests', DIR)).filter((n) => n.endsWith('.test.ts')).sort()) {
    const src = readFileSync(join(ROOT, 'tests', DIR, f), 'utf8');
    // `test('title', <opts>, async` where <opts> is `{ tag: ... }` or a constant naming one.
    for (const m of src.matchAll(/^test\((['"])(.*?)\1,\s*(\{[^}]*\}|[A-Z_]+),\s*async/gm)) {
      const title = m[2]!.replace(/\\'/g, "'");
      const opts = /^[A-Z_]+$/.test(m[3]!) ? new RegExp(`^const ${m[3]} = (\\{[^}]*\\});`, 'm').exec(src)?.[1] ?? '' : m[3]!;
      out.push({ id: `${DIR}/${f}::${title}`, tags: [...opts.matchAll(/'(@[\w-]+)'/g)].map((t) => t[1]!) });
    }
    // a test with no options at all
    for (const m of src.matchAll(/^test\((['"])(.*?)\1,\s*async/gm)) out.push({ id: `${DIR}/${f}::${m[2]!.replace(/\\'/g, "'")}`, tags: [] });
  }
  return out;
}

// ── the project and the fast subset ────────────────────────────────────────

test('the adversarial project is gated: the gate, the fast set and gate-edge run it, minus @thirdparty', () => {
  expect(GATED_PROJECTS).toContain('adversarial');
  const config = readFileSync(join(ROOT, 'playwright.config.ts'), 'utf8');
  expect(config).toMatch(/name: 'adversarial',\s*\n\s*testDir: 'tests\/adversarial'/);
  for (const f of ['gate.yml', 'fast-set.yml', 'ci.yml']) {
    // code, not comments; a shell line continuation joins its command into one line
    const code = WF(f).replace(/^\s*#.*$/gm, '').replace(/\\\n\s*/g, ' ');
    const lines = code.split('\n').filter((l) => /--project=adversarial/.test(l));
    expect(lines.length, `${f} runs the adversarial project`).toBeGreaterThan(0);
    for (const l of lines) expect(l, `${f}: ${l.trim()}`).toMatch(/--grep-invert[= ]["']?@thirdparty\b/);
  }
  // The required PR check (Smoke vs edge) does not run it: an incubating adversarial red there
  // would fail an unrelated harness PR. gate-edge (not required) does, with the gate result.
  const smokeJob = /\n  smoke:\n([\s\S]*?)\n  [a-z-]+:\n/.exec(WF('ci.yml'))![1]!;
  expect(smokeJob).not.toContain('--project=adversarial');
});

test('the adversarial fast subset is chosen in targets.toml: fast = true exactly when the test is tagged @fast', () => {
  const entries = new Map(loadTargets().test.map((t) => [t.id, t]));
  const tests = adversarialTests();
  expect(tests.length, 'the adversarial files have tests').toBeGreaterThan(0);
  for (const t of tests) {
    const e = entries.get(t.id);
    expect(e, `${t.id} is listed in targets.toml`).toBeDefined();
    expect(t.tags.includes(FAST_GREP), `${t.id}: tag ${FAST_GREP} vs targets.toml fast = ${e!.fast}`).toBe(e!.fast === true);
  }
  // `fast` is the adversarial layer's own switch: other layers choose by tag alone.
  for (const e of loadTargets().test) if (e.fast !== undefined) expect(e.id.startsWith(`${DIR}/`), e.id).toBe(true);
  // An isolated test cannot be in the fast set: fast-set.yml excludes @thirdparty.
  for (const e of loadTargets().test) if (e.isolated) expect(e.fast, e.id).not.toBe(true);
});

// A new test lands incubating (the Governance tripwire checks the diff); after that only graduation
// changes its status, to blocking, on some targets or on all (BT-7006).
test('every adversarial test is incubating, or graduated to blocking', () => {
  const adv = loadTargets().test.filter((t) => t.id.startsWith(`${DIR}/`));
  expect(adv.length).toBeGreaterThan(0);
  for (const t of adv) {
    expect(['incubating', 'blocking'], t.id).toContain(t.status);
    for (const s of Object.values(t.status_by_target)) expect(s, t.id).toBe('blocking');
  }
});

// ── the isolated members ──────────────────────────────────────────────────

test('isolated = "adv" exactly when the test carries @thirdparty and @adv', () => {
  const entries = new Map(loadTargets().test.map((t) => [t.id, t]));
  const tests = adversarialTests();
  expect(tests.some((t) => entries.get(t.id)?.isolated === 'adv'), 'at least one isolated member').toBe(true);
  for (const t of tests) {
    const isolated = entries.get(t.id)?.isolated === 'adv';
    expect(t.tags.includes(THIRDPARTY_TAG), `${t.id}: ${THIRDPARTY_TAG}`).toBe(isolated);
    expect(t.tags.includes(ISOLATED_TEST_SUITES.adv.grep), `${t.id}: ${ISOLATED_TEST_SUITES.adv.grep}`).toBe(isolated);
  }
});

test('an isolated member outside tests/adversarial is refused, and so is an id that prefixes another', () => {
  const base = `
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge"]
`;
  const entry = (id: string, extra = '') => `\n[[test]]\nid = "${id}"\nstatus = "incubating"\ntargets = ["linux-x86_64"]\notp = ["min"]\n${extra}\n`;
  expect(() => parseTargets(base + entry('journeys/x.test.ts::y', 'isolated = "adv"'))).toThrow(/outside adversarial\//);
  const clash = parseTargets(base + entry('adversarial/x.test.ts::y', 'isolated = "adv"') + entry('adversarial/x.test.ts::y and more'));
  expect(() => isolatedExclusions(clash)).toThrow(/prefix/);
  expect(isolatedExclusions(loadTargets()).every((id) => id.startsWith(`${DIR}/`))).toBe(true);
});

const advLegs = (c: Parameters<typeof buildJ9Matrix>[1]) => buildJ9Matrix(ALL, c).filter((l) => l.suite === 'adv');

test('the isolated adversarial tests run on [[adv.leg]] in the adversarial project, grepping @adv', () => {
  expect(advLegs('edge-hourly').map((l) => l.target)).toEqual(['linux-x86_64']);
  for (const c of ['nightly', 'release', 'weekly'] as const) {
    expect(advLegs(c).map((l) => `${l.target}/${l.otp_role}`), c).toEqual(['linux-x86_64/min', 'macos-arm64/max', 'windows-x86_64/max']);
  }
  for (const l of advLegs('weekly')) {
    expect(l.grep).toBe('@adv');
    expect(l.project).toBe('adversarial');
    expect(l.name).toMatch(/^ADV · /);
  }
  // J9 and J3 legs still run the journeys project.
  for (const l of buildJ9Matrix(ALL, 'weekly').filter((x) => x.suite !== 'adv')) expect(l.project).toBe('journeys');
  // An adversarial leg's artifact is named for its suite, and j9.yml's expression agrees.
  const [adv] = advLegs('nightly');
  expect(legArtifact(adv!)).toBe('j9-report-adv-linux-x86_64-otpmin-1of1');
  const name = /name: (j9-report-\$\{\{.*)/.exec(WF('j9.yml'))![1]!;
  const rendered = name
    .replace("${{ matrix.suite && matrix.suite != 'j9' && format('{0}-', matrix.suite) || '' }}", 'adv-')
    .replace('${{ matrix.target }}', adv!.target)
    .replace('${{ matrix.otp_role }}', adv!.otp_role)
    .replace('${{ matrix.shard }}', String(adv!.shard))
    .replace('${{ matrix.shards }}', String(adv!.shards));
  expect(rendered).toBe(legArtifact(adv!));
  // The fast set never carries an isolated test: it greps @fast and inverts @thirdparty.
  const fast = buildFastMatrix({ ...ALL, channel: 'edge', tag: 'edge' } as unknown as Manifest, { target: 'linux-x86_64', otp: 'min', shards: 2 });
  for (const l of fast) expect(l.suite).toBeUndefined();
});

/** A Playwright JSON report for one file's tests. */
function report(file: string, outcomes: Record<string, 'expected' | 'unexpected'>): PlaywrightReport {
  return {
    errors: [],
    suites: [{ title: file, file, specs: Object.entries(outcomes).map(([title, status]) => ({ title, file, tests: [{ status }] })) }],
  };
}

const MIXED = `
[targets.linux-x86_64]
runner = "ubuntu-24.04"
required = ["edge"]
[[leg]]
target = "linux-x86_64"
otp = "min"
channels = ["edge"]
[[adv.leg]]
target = "linux-x86_64"
otp = "min"
cadences = ["nightly"]
[[test]]
id = "adversarial/p.test.ts::gated"
status = "blocking"
targets = ["linux-x86_64"]
otp = ["min"]
[[test]]
id = "adversarial/p.test.ts::isolated"
status = "blocking"
isolated = "adv"
targets = ["linux-x86_64"]
otp = ["min"]
`;

test('a complete gate leg never counts a blocking isolated member absent, but still a gated one in the same file', () => {
  const t = parseTargets(MIXED);
  const leg = { target: 'linux-x86_64', otp: 'min' } as const;
  const opts = { complete: true, dirs: ['adversarial'], exclude: isolatedExclusions(t) };
  expect(evaluateLeg(report('adversarial/p.test.ts', { gated: 'expected' }), t, leg, opts).verdict).toBe('pass');
  const r = evaluateLeg(report('adversarial/p.test.ts', {}), t, leg, opts);
  expect(r.blocking_not_run).toEqual(['adversarial/p.test.ts::gated']);
  // Without the exclusion, the isolated one would be "did not run" on every gate leg.
  expect(evaluateLeg(report('adversarial/p.test.ts', { gated: 'expected' }), t, leg, { complete: true, dirs: ['adversarial'] }).blocking_not_run).toEqual([
    'adversarial/p.test.ts::isolated',
  ]);
  // gate-result.ts passes those exclusions.
  expect(readFileSync(join(ROOT, 'scripts', 'governance', 'gate-result.ts'), 'utf8')).toContain('.concat(isolatedExclusions(targets))');
});

test('an adversarial isolated leg is scoped to the isolated members: the gated tests of the same file are not "missing" there', () => {
  const t = parseTargets(MIXED);
  expect(inIsolatedSuite({ id: 'adversarial/p.test.ts::isolated', isolated: 'adv' }, 'adv')).toBe(true);
  expect(inIsolatedSuite({ id: 'adversarial/p.test.ts::gated' }, 'adv')).toBe(false);
  const leg = buildJ9Matrix(ALL, 'nightly', t).find((l) => l.suite === 'adv') as MatrixLeg;
  expect(leg).toBeDefined();
  const ok = buildJ9Report([{ leg, report: JSON.stringify(report('adversarial/p.test.ts', { isolated: 'expected' })), records: {} }], t);
  expect(ok.verdict).toBe('pass');
  expect(ok.legs[0]!.errors).toEqual([]);
  const missing = buildJ9Report([{ leg, report: JSON.stringify(report('adversarial/p.test.ts', {})), records: {} }], t);
  expect(missing.verdict).toBe('fail');
  expect(missing.legs[0]!.blocking_not_run).toEqual(['adversarial/p.test.ts::isolated']);
  expect(missing.incomplete).toEqual([]);
  const red = buildJ9Report([{ leg, report: JSON.stringify(report('adversarial/p.test.ts', { isolated: 'unexpected' })), records: {} }], t);
  expect(red.verdict).toBe('fail');
  expect(red.legs[0]!.blocking_failures).toEqual(['adversarial/p.test.ts::isolated']);
});

test('the report job accepts an adversarial leg in the matrix', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'j9-report.ts'), 'utf8');
  expect(src).toContain("suite: z.enum(['j9', 'j3', 'adv']).optional()");
  expect(src).toContain('project: z.string().optional()');
});

// ── lib/tarball.ts ────────────────────────────────────────────────────────

test('the tar writer appends members (long names, symlinks) after the originals, byte for byte', () => {
  const original = Buffer.concat([memberBlocks({ name: 'releases/1.0.0/start.boot', data: 'boot' }), memberBlocks({ name: 'bin/app', data: '#!/bin/sh\n', mode: 0o755 }), Buffer.alloc(1024)]);
  const long = `/tmp/${'x'.repeat(150)}/abs_escape`;
  const out = gunzipSync(
    appendToTarGz(gzipSync(original), [
      { name: '../../dotdot', data: 'escaped\n' },
      { name: long, data: 'abs\n' },
      { name: 'lib/escape', type: '2', linkname: '/tmp' },
    ]),
  );
  // the originals are untouched, byte for byte
  expect(out.subarray(0, original.length - 1024).equals(original.subarray(0, original.length - 1024))).toBe(true);
  expect(listTar(out).map((e) => `${e.type} ${e.name}${e.linkname ? ` -> ${e.linkname}` : ''} ${e.size}`)).toEqual([
    '0 releases/1.0.0/start.boot 4',
    '0 bin/app 10',
    '0 ../../dotdot 8',
    `0 ${long} 4`,
    '2 lib/escape -> /tmp 0',
  ]);
  // the archive ends with two zero blocks, and every header checksum is valid
  expect(out.subarray(out.length - 1024).every((b) => b === 0)).toBe(true);
  for (let off = 0; off < out.length - 1024; ) {
    const h = out.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const stored = parseInt(h.subarray(148, 156).toString('ascii'), 8);
    const sum = [...h].reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    expect(sum, `checksum at ${off}`).toBe(stored);
    off += 512 + Math.ceil(parseInt(h.subarray(124, 136).toString('ascii'), 8) / 512) * 512;
  }
  expect(() => appendToTarGz(gzipSync(Buffer.alloc(100, 1)), [])).toThrow(/tar:/);
});

// ── release --output / (owner decision, BT-5319) ──────────────────────────────

test('release --output / runs only on a GitHub-hosted runner (CI and RUNNER_ENVIRONMENT=github-hosted), as its test\'s last step', () => {
  expect(mayTargetFilesystemRoot({ CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted' })).toBe(true);
  expect(mayTargetFilesystemRoot({ CI: '1', RUNNER_ENVIRONMENT: 'github-hosted' })).toBe(true);
  expect(mayTargetFilesystemRoot({ CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }), 'a self-hosted runner').toBe(false);
  expect(mayTargetFilesystemRoot({ CI: 'true' }), 'CI without the runner environment (a developer with CI=1)').toBe(false);
  expect(mayTargetFilesystemRoot({ RUNNER_ENVIRONMENT: 'github-hosted' }), 'no CI').toBe(false);
  expect(mayTargetFilesystemRoot({ CI: 'false', RUNNER_ENVIRONMENT: 'github-hosted' })).toBe(false);
  expect(mayTargetFilesystemRoot({})).toBe(false);
  // The test calls it, and the `/` refusal is the last thing it does.
  const src = readFileSync(join(ROOT, 'tests', DIR, 'path-traversal.test.ts'), 'utf8');
  const body = src.slice(src.indexOf("test('release --output refuses"));
  const end = body.indexOf('\n});');
  const guard = body.indexOf('if (mayTargetFilesystemRoot())');
  expect(guard, 'the guard is in the test').toBeGreaterThan(0);
  // The guarded block holds exactly one refusal (the root's) and nothing else after it.
  const guarded = body.slice(guard, end);
  expect(guarded.match(/refusesOutput\(/g)?.length, 'one refusal in the guarded block').toBe(1);
  expect(guarded, 'the guarded refusal is the filesystem root').toMatch(/refusesOutput\(uat, project, '\/', parse\(project\)\.root\)/);
  expect(guarded, 'nothing after the guarded / refusal').not.toMatch(/uat\.step\(/);
  expect(body.slice(0, guard), 'no unguarded root refusal').not.toMatch(/refusesOutput\(uat, project, '\//);
});
