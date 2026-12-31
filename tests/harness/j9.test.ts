// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J9 (downstream canaries, BT-5310) tested hermetically: the registry index, the
// classification of reds (blocking-class / new warning / default branch), min-beamtalk,
// sharding, the first-diagnostic extraction (on real toolchain output), the report
// job's handling of untrusted artifacts, and the isolation of the workflows (ADR § 7).

import { expect, test } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canaryRecord,
  evaluateCanary,
  evaluateRepoCanary,
  firstDiagnostic,
  GIT_SAFE,
  parseReposOverride,
  repoCheckout,
  repoPackageDirs,
  withLock,
  type CanaryContext,
  type CanaryExec,
} from '../../lib/canary.ts';
import { buildJ9Report, legArtifact, statusFor, triageLegs, J9_CONSUMER_TAG, type LegInput } from '../../lib/j9-report.ts';
import type { RunResult } from '../../lib/proc.ts';
import {
  candidateVersion,
  lsRemoteHead,
  registryRef,
  compareSemver,
  edgeIdentity,
  latestVersion,
  loadIndex,
  minBeamtalkSkip,
  parsePackage,
  shardPackages,
} from '../../lib/registry.ts';
import { buildJ9Matrix, j9Cadence, type MatrixLeg } from '../../lib/resolve.ts';
import { GATED_PROJECTS, ISOLATED_SUITES, loadTargets, parseTargets, THIRDPARTY_TAG } from '../../lib/targets.ts';
import { isGraduationArtifact, parseGateResultFile } from '../../lib/graduation.ts';
import { childEnv, installRoot, isResultFile, lockdownPlan, THIRDPARTY_HOME, THIRDPARTY_USER, THIRDPARTY_WS } from '../../lib/thirdparty-user.ts';
import { parsePlaywrightReport } from '../../lib/untrusted.ts';
import type { CanaryRecord, IndexPackage, Manifest } from '../../schemas/index.ts';
import { asBlocking, asIncubating, graduatingIds } from './incubating.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
/** The real targets.toml with every J9 test that can graduate `incubating`, except `blocking`. */
function j9Targets(...blocking: string[]) {
  const real = readFileSync(join(ROOT, 'targets.toml'), 'utf8');
  const text = asIncubating(real, ...graduatingIds(real, ISOLATED_SUITES.j9.file));
  return parseTargets(blocking.length ? asBlocking(text, ...blocking) : text);
}

const MINT = `name = "mint"
description = "Pure-Beamtalk HTTP client"

[[versions]]
version = "0.1.0"
git = "https://github.com/jamesc/beamtalk-mint.git"
tag = "v0.1.0"

[[versions]]
version = "0.10.0"
git = "https://github.com/jamesc/beamtalk-mint.git"
tag = "v0.10.0"
some-future-key = "tolerated"

[[versions]]
version = "0.2.1"
git = "https://github.com/jamesc/beamtalk-mint.git"
tag = "v0.2.1"
`;

// ── the index ─────────────────────────────────────────────────────────────

test('the index is read from packages/*.toml, and the latest tag is the highest version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-reg-'));
  await mkdir(join(dir, 'packages'));
  await writeFile(join(dir, 'packages', 'mint.toml'), MINT);
  await writeFile(join(dir, 'packages', 'hpack.toml'), MINT.replaceAll('mint', 'hpack'));
  await writeFile(join(dir, 'packages', 'README.md'), 'not an entry');
  await writeFile(join(dir, 'packages', 'broken.toml'), 'name = "broken"\n[[versions]]\nversion = "1.0"\ngit = "https://x/y"\ntag = "v1"\n');
  const { packages: pkgs, invalid } = await loadIndex(dir);
  expect(pkgs.map((p) => p.name)).toEqual(['hpack', 'mint']);
  // one bad entry is reported, and does not stop the others
  expect(invalid).toHaveLength(1);
  expect(invalid[0]!.file).toBe('broken.toml');
  // numeric, not lexical: 0.10.0 > 0.2.1
  expect(latestVersion(pkgs[1]!).tag).toBe('v0.10.0');
});

test('index entries that would become unsafe paths or git arguments are refused', () => {
  const bad = (text: string, file = 'mint.toml') => () => parsePackage(file, text);
  expect(bad(MINT, 'other.toml')).toThrow(/does not match package name/);
  expect(bad(MINT.replace('name = "mint"', 'name = "../mint"'))).toThrow();
  expect(bad(MINT.replace('https://github.com/jamesc/beamtalk-mint.git', 'ext::sh -c touch% /tmp/pwned'))).toThrow(/https/);
  expect(bad(MINT.replace('https://github.com/jamesc/beamtalk-mint.git', 'file:///etc'))).toThrow(/https/);
  expect(bad(MINT.replace('https://github.com/jamesc/beamtalk-mint.git', 'https://user:pw@github.com/x/y'))).toThrow(/https/);
  expect(bad(MINT.replace('tag = "v0.1.0"', 'tag = "--upload-pack=touch /tmp/x"'))).toThrow();
  expect(bad(MINT.replace('tag = "v0.1.0"', 'tag = "v0/../../x"'))).toThrow();
  // git is run with https as the only allowed protocol, whatever the index says
  expect(GIT_SAFE.join(' ')).toContain('protocol.allow=never');
  expect(GIT_SAFE.join(' ')).toContain('protocol.https.allow=always');
});

test('semver precedence, and the candidate version from `beamtalk --version`', () => {
  expect(compareSemver('0.10.0', '0.2.1')).toBe(1);
  expect(compareSemver('0.7.0-edge+abc', '0.7.0')).toBe(-1);
  expect(compareSemver('0.7.0-edge+abc', '0.6.9')).toBe(1);
  expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
  expect(compareSemver('1.0.0+a', '1.0.0+b')).toBe(0);
  expect(candidateVersion('beamtalk 0.6.0-edge+afff161 (2026-11-27)')).toBe('0.6.0-edge+afff161');
  expect(candidateVersion('beamtalk 0.7.0')).toBe('0.7.0');
  expect(() => candidateVersion('beamtalk dev')).toThrow();
});

test('a tag whose min-beamtalk is newer than the candidate is skipped with a note; older or equal is tested', () => {
  const v = { version: '0.3.0', git: 'https://github.com/x/y', tag: 'v0.3.0', 'min-beamtalk': '0.7.0' };
  expect(minBeamtalkSkip(v, '0.6.0')).toMatch(/min-beamtalk = "0\.7\.0", newer than the candidate 0\.6\.0/);
  // an edge build of 0.7.0 precedes 0.7.0
  expect(minBeamtalkSkip(v, '0.7.0-edge+abc')).toBeDefined();
  expect(minBeamtalkSkip(v, '0.7.0')).toBeUndefined();
  expect(minBeamtalkSkip(v, '0.8.1')).toBeUndefined();
  expect(minBeamtalkSkip({ ...v, 'min-beamtalk': undefined }, '0.1.0')).toBeUndefined();
});

test('sharding covers every package exactly once', () => {
  const pkgs = 'k j i h g f e d c b a'.split(' ').map((name) => ({ name }));
  const shards = [1, 2, 3, 4].map((i) => shardPackages(pkgs, `${i}/4`).map((p) => p.name));
  expect(shards.flat().sort()).toEqual(pkgs.map((p) => p.name).sort());
  expect(new Set(shards.flat()).size).toBe(pkgs.length);
  expect(shardPackages(pkgs, undefined)).toHaveLength(11);
  expect(shardPackages(pkgs.slice(0, 2), '4/4')).toEqual([]);
  expect(() => shardPackages(pkgs, '5/4')).toThrow();
});

test('edge identity: version, the commit it names, and a valid artifact name', () => {
  expect(edgeIdentity('beamtalk 0.6.0-edge+afff161 (2026-11-27)')).toEqual({
    version: '0.6.0-edge+afff161',
    commit: 'afff161',
    marker: 'edge-hourly-tested-0.6.0-edge_afff161',
  });
  expect(() => edgeIdentity('beamtalk 0.6.0')).toThrow(/names no commit/);
});

// ── first diagnostic (samples are real toolchain output, BT-5283 shape) ─────

const BUILD_WERROR = `beamtalk::compile

  × \`^\` returns #more, but method 'parse:maxFrame:' in MintH2Frame declares
  │ return type Tuple
    ╭─[./src/mint_h2frame.bt:72:32]
 71 │   class sealed parse: buffer :: Binary maxFrame: max :: Integer -> Tuple =>
 72 │     (buffer size < 9) ifTrue: [^#more]
    ╰────
  help: Declared -> Tuple, but this \`^\` returns #more

  × Failed to compile './src/mint_h2frame.bt'
`;
const TEST_FAIL = `Compiling 8 files
FAIL MintTest testBasic: "Expected nope, got Hello from mint!"
  at TestCase>>assert:equals: (test_case.bt:201)
  at MintTest>>testBasic (test/mint_test.bt)
  (6 frames hidden; --raw-mfa shows all)

9 file(s), 100 tests, 99 passed, 1 failed (20.0s)
  × 1 test(s) failed
`;
const rr = (stderr: string, code = 1): RunResult => ({ code, signal: null, stdout: '', stderr, durationMs: 1, timedOut: false });

test('the first diagnostic names the file and message, not the summary line', () => {
  expect(firstDiagnostic('build', rr(BUILD_WERROR))).toEqual({
    command: 'build',
    file: 'src/mint_h2frame.bt',
    line: 72,
    message: "`^` returns #more, but method 'parse:maxFrame:' in MintH2Frame declares return type Tuple",
  });
  expect(firstDiagnostic('test', rr(TEST_FAIL))).toEqual({
    command: 'test',
    file: 'test/mint_test.bt',
    line: undefined,
    message: 'MintTest testBasic: "Expected nope, got Hello from mint!"',
  });
  // only a summary: still a file
  expect(firstDiagnostic('build', rr("  × Failed to compile './src/x.bt'\n"))).toMatchObject({ file: 'src/x.bt' });
  expect(firstDiagnostic('build', { ...rr(''), timedOut: true })).toMatchObject({ message: 'beamtalk build timed out' });
});

test('a BUnit failure keeps its file and line with a Hint: before the frames, and without one (BT-7238)', () => {
  // The two forms of one run, from jamesc/beamtalk#7367: released versions print the first.
  const trace = `  at TransferTest>>prepare: (test/TransferTest.bt:3)
      2 |   prepare: path =>
    > 3 |     text := (File readAll: path) unwrap
      4 |     text size
  at TransferTest>>testReads (test/TransferTest.bt:7)
  (4 frames hidden; --raw-mfa shows all)
`;
  const second = `FAIL TransferTest testRetries: Expected 2, got 1
  at TestCase>>assert:equals: (test_case.bt:274)
  at TransferTest>>testRetries (test/TransferTest.bt:12)
`;
  const head = "FAIL TransferTest testReads: File 'readAll:': file not found\n";
  const hint = 'Hint: Check that the file exists\n';
  const want = { command: 'test', file: 'test/TransferTest.bt', line: 3, message: "TransferTest testReads: File 'readAll:': file not found" };
  expect(firstDiagnostic('test', rr(head + trace + second)), 'the old form').toEqual(want);
  expect(firstDiagnostic('test', rr(`${head}${hint}${trace}\n${second}`)), 'the new form').toEqual(want);
  expect(firstDiagnostic('test', rr(`${head}${hint}Reason: #enoent\n${trace}\n${second}`)), 'a Reason: line too').toEqual(want);
  // A failure without frames does not take the next one's place, nor anything after the summary.
  const none = { ...want, file: undefined, line: undefined };
  expect(firstDiagnostic('test', rr(`${head}${hint}\n${second}`)), 'the next failure').toEqual(none);
  expect(firstDiagnostic('test', rr(`${head}${hint}\n2 file(s), 3 tests, 1 passed, 2 failed (4.9s)\n${trace}`)), 'the summary').toEqual(none);
});

test('a failed test is named, not a warning of the build above it (BT-7543)', () => {
  const warning = "  × Field 'payload' of 'new:' on ExduraEvent expects Dictionary(Symbol, JsonValue)\n     ╭─[./src/event_store/execution_record.bt:110:7]\n";
  const failure = "FAIL ActivityPoolTest testAnActivityThatCannotRunFailsAtOnce: Assertion failed: expected true, got false\n  at ActivityPoolTest>>each (test/activity/activity_pool_test.bt:273)\n";
  const want = {
    command: 'test',
    file: 'test/activity/activity_pool_test.bt',
    line: 273,
    message: 'ActivityPoolTest testAnActivityThatCannotRunFailsAtOnce: Assertion failed: expected true, got false',
  };
  expect(firstDiagnostic('test', rr(warning + failure))).toEqual(want);
  expect(firstDiagnostic('test', { ...rr(''), stderr: warning, stdout: failure }), 'on two streams').toEqual(want);
  // No test ran, so the compile error is the reason.
  expect(firstDiagnostic('test', rr(warning))).toMatchObject({ file: 'src/event_store/execution_record.bt', line: 110 });
});

// ── classification over a fake toolchain ─────────────────────────────────

/** A fake git + beamtalk. `behaviour[pkg-ref]` says what build/test do in each pass. */
function fakeExec(behaviour: Record<string, { consumer?: 'ok' | 'build' | 'test'; werror?: 'ok' | 'build' | 'test' }>, calls: string[]): CanaryExec {
  return {
    async git(args) {
      const a = args.slice(GIT_SAFE.length);
      calls.push(`git ${a[0]}`);
      if (a[0] === 'clone') {
        const dest = a.at(-1)!;
        await mkdir(join(dest, 'src'), { recursive: true });
        await mkdir(join(dest, 'test'), { recursive: true });
        const tag = a.includes('--branch') ? a[a.indexOf('--branch') + 1]! : 'HEAD';
        await writeFile(join(dest, 'which'), tag);
        return rr('', 0);
      }
      return { ...rr('', 0), stdout: 'a'.repeat(40) + '\n' };
    },
    async bt(args, cwd) {
      const key = cwd.split(/[\\/]/).at(-1)!; // <pkg>-<ref>-<pass>
      const [pkgRef, pass] = [key.slice(0, key.lastIndexOf('-')), key.slice(key.lastIndexOf('-') + 1) as 'consumer' | 'werror'];
      calls.push(`bt ${args.join(' ')} @${key}`);
      expect(args.includes('--warnings-as-errors')).toBe(pass === 'werror');
      const fails = behaviour[pkgRef]?.[pass] ?? 'ok';
      if (fails === args[0]) return rr(args[0] === 'build' ? BUILD_WERROR : TEST_FAIL);
      return rr('', 0);
    },
  };
}

const pkg = (name: string, min?: string): IndexPackage => ({
  name,
  versions: [{ version: '1.0.0', git: `https://github.com/x/${name}`, tag: 'v1.0.0', ...(min ? { 'min-beamtalk': min } : {}) }],
});

async function ctxFor(exec: CanaryExec): Promise<CanaryContext> {
  const root = await mkdtemp(join(tmpdir(), 'btuat-j9-'));
  return { exec, toolchain: 'beamtalk 0.6.0', candidate: '0.6.0', recordsDir: join(root, 'j9'), cacheDir: join(root, 'cache'), workDir: join(root, 'work') };
}

test('consumer red is the consumer finding; a werror-only red is a new warning; red in both is not a new warning', async () => {
  const calls: string[] = [];
  const ctx = await ctxFor(
    fakeExec({ 'broken-tag': { consumer: 'build', werror: 'build' }, 'warns-tag': { werror: 'build' }, 'flaky-tag': { consumer: 'test' } }, calls),
  );
  const consumer = async (n: string) => (await evaluateCanary(ctx, pkg(n), 'tag', 'consumer')).finding;
  const werror = async (n: string) => (await evaluateCanary(ctx, pkg(n), 'tag', 'werror')).finding;

  expect(await consumer('clean')).toBeUndefined();
  expect(await werror('clean')).toBeUndefined();
  // The finding names (package, file, diagnostic).
  expect(await consumer('broken')).toBe(
    "broken@v1.0.0 (aaaaaaaaaaaa): beamtalk build: src/mint_h2frame.bt:72: `^` returns #more, but method 'parse:maxFrame:' in MintH2Frame declares return type Tuple",
  );
  expect(await werror('broken')).toBeUndefined(); // the consumer test reports it
  expect(await consumer('warns')).toBeUndefined();
  expect(await werror('warns')).toMatch(/^new warning: warns@v1\.0\.0 .*beamtalk build --warnings-as-errors: src\/mint_h2frame\.bt:72:/);
  expect(await consumer('flaky')).toMatch(/beamtalk test: test\/mint_test\.bt: MintTest testBasic/);
  // a test failure after a clean build: test ran, build did not hide it
  const rec = JSON.parse(readFileSync(join(ctx.recordsDir, 'flaky-tag.json'), 'utf8')) as CanaryRecord;
  expect(rec.consumer).toMatchObject({ ok: false, build: 0, test: 1 });
  expect(rec.commit).toBe('a'.repeat(40));
  // one clone per (package, ref), reused across passes and tests
  expect(calls.filter((c) => c === 'git clone')).toHaveLength(4);
  // every pass gets its own fresh copy
  expect(calls).toContain('bt build --warnings-as-errors @warns-tag-werror');
  expect(calls).toContain('bt build @warns-tag-consumer');
});

test('min-beamtalk newer than the candidate skips the tag (nothing cloned or built); the default branch is still tested', async () => {
  const calls: string[] = [];
  const ctx = await ctxFor(fakeExec({}, calls));
  const r = await evaluateCanary(ctx, pkg('future', '0.7.0'), 'tag', 'consumer');
  expect(r.finding).toBeUndefined();
  expect(r.rec.skipped).toMatch(/min-beamtalk/);
  expect(calls).toEqual([]);
  const d = await canaryRecord(ctx, pkg('future', '0.7.0'), 'default', ['consumer']);
  expect(d.skipped).toBeUndefined();
  expect(d.refName).toBe('HEAD');
  expect(calls).toContain('bt build @future-default-consumer');
});

// ── the report job (artifacts are untrusted data) ─────────────────────────

const legs = (manifestTargets: string[] = ['linux-x86_64']): MatrixLeg[] => {
  const m = { toolchains: Object.fromEntries(manifestTargets.map((t) => [t, `beamtalk-1-${t}.tar.gz`])), otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
  return buildJ9Matrix(m, 'edge-hourly');
};

function j9Report(results: Record<string, 'expected' | 'unexpected'>): string {
  return JSON.stringify({
    suites: [
      {
        title: 'journeys/j9-canaries.test.ts',
        file: 'journeys/j9-canaries.test.ts',
        suites: [
          {
            title: 'J9 canaries',
            suites: ['latest tag', 'default branch'].map((ref) => ({
              title: ref,
              specs: ['consumer: build and test', 'new warnings: build and test --warnings-as-errors'].map((t) => ({
                title: t,
                file: 'journeys/j9-canaries.test.ts',
                tests: [{ status: results[`${ref}/${t.split(':')[0]}`] ?? 'expected' }],
              })),
            })),
          },
          // The [[j9.repo]] canaries (BT-6584) run in every J9 leg too.
          {
            title: 'J9 canary repos',
            suites: [
              {
                title: 'default branch',
                specs: ['consumer: build and test', 'new warnings: build and test --warnings-as-errors'].map((t) => ({
                  title: t,
                  file: 'journeys/j9-canaries.test.ts',
                  tests: [{ status: results[`repos/${t.split(':')[0]}`] ?? 'expected' }],
                })),
              },
            ],
          },
        ],
      },
    ],
  });
}

const record = (over: Partial<CanaryRecord>): string =>
  JSON.stringify({ schemaVersion: 1, package: 'mint', ref: 'tag', git: 'https://github.com/x/mint', refName: 'v0.2.1', commit: 'b'.repeat(40), toolchain: 'beamtalk 0.6.0', ...over });

test('edge-hourly runs J9 on linux in 4 shards; weekly adds every target; an edge publish has no J9', () => {
  const m = legs().filter((l) => l.suite === 'j9');
  expect(m.map((l) => `${l.target}/${l.otp_role} ${l.shard}/${l.shards}`)).toEqual([1, 2, 3, 4].map((i) => `linux-x86_64/min ${i}/4`));
  for (const l of m) expect(l.grep).toBe('@j9');
  const all = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b', 'macos-x86_64': 'c', 'windows-x86_64': 'd' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
  const j9 = (c: Parameters<typeof buildJ9Matrix>[1]) => buildJ9Matrix(all, c).filter((l) => l.suite === 'j9');
  expect(new Set(j9('weekly').map((l) => l.target)).size).toBe(3);
  expect(new Set(j9('nightly').map((l) => l.target))).toEqual(new Set(['linux-x86_64']));
  expect(new Set(j9('release').map((l) => l.target))).toEqual(new Set(['linux-x86_64']));
  expect(j9Cadence({ eventName: 'schedule', channel: 'release' })).toBe('weekly');
  expect(j9Cadence({ eventName: 'repository_dispatch', channel: 'nightly' })).toBe('nightly');
  expect(j9Cadence({ eventName: 'repository_dispatch', channel: 'edge' })).toBeUndefined();
  expect(j9Cadence({ eventName: 'schedule', channel: 'edge', explicit: 'edge-hourly' })).toBe('edge-hourly');
});

test('the report classifies reds, records commits, and an incubating J9 red never fails the verdict', () => {
  const targets = j9Targets();
  const [l1, l2, l3, l4] = legs();
  const inputs: LegInput[] = [
    { leg: l1!, report: j9Report({ 'latest tag/consumer': 'unexpected' }), records: { 'mint-tag.json': record({ consumer: { ok: false, build: 1, test: null, noTests: false, first: { command: 'build', file: 'src/mint_http1.bt', line: 131, message: 'rejected' } } }) } },
    { leg: l2!, report: j9Report({ 'latest tag/new warnings': 'unexpected' }), records: { 'hpack-tag.json': record({ package: 'hpack', consumer: { ok: true, build: 0, test: 0, noTests: false }, werror: { ok: false, build: 1, test: null, noTests: false } }) } },
    { leg: l3!, report: j9Report({ 'default branch/consumer': 'unexpected' }), records: { 'yaml-default.json': record({ package: 'yaml', ref: 'default', refName: 'HEAD', consumer: { ok: false, build: 0, test: 1, noTests: false } }), 'oauth-tag.json': record({ package: 'oauth', skipped: 'min-beamtalk = "9.0.0"', commit: undefined }) } },
    { leg: l4!, report: j9Report({}), records: {} },
  ];
  const r = buildJ9Report(inputs, targets);
  expect(r.complete).toBe(true);
  // the consumer test is incubating here: reported, does not fail the verdict
  expect(r.verdict).toBe('pass');
  expect(r.legs[0]!.incubating_failures).toEqual([J9_CONSUMER_TAG]);
  expect(r.legs[1]!.advisory_failures).toHaveLength(1);
  expect(r.blockingClass).toEqual([`[linux-x86_64] mint@v0.2.1 (bbbbbbbbbbbb): beamtalk build: src/mint_http1.bt:131: rejected`]);
  expect(r.newWarnings).toHaveLength(1);
  expect(r.defaultBranch).toHaveLength(1);
  expect(r.skipped).toEqual(['[linux-x86_64] oauth@v0.2.1: min-beamtalk = "9.0.0"']);
  expect(r.summary).toContain('`bbbbbbbbbbbb`');
  expect(statusFor(r).state).toBe('failure'); // blocking-class red: the edge status says so
  // once graduated, the same red fails the verdict
  const graduated = j9Targets(J9_CONSUMER_TAG);
  expect(buildJ9Report(inputs, graduated).verdict).toBe('fail');
});

test('a leg with no report, a J9 test that did not run, or a malformed record is an error, not a green', () => {
  const [l1, l2, l3] = legs();
  const partial = JSON.parse(j9Report({})) as { suites: Array<{ suites: Array<{ suites: Array<{ specs: unknown[] }> }> }> };
  partial.suites[0]!.suites[0]!.suites[1]!.specs = []; // default-branch tests never ran
  const inputs: LegInput[] = [
    { leg: l1!, report: undefined, records: {} },
    { leg: l2!, report: JSON.stringify(partial), records: {} },
    { leg: l3!, report: j9Report({}), records: { 'x-tag.json': '{"schemaVersion":1,"package":"../x"}' } },
  ];
  const r = buildJ9Report(inputs, j9Targets());
  expect(r.complete).toBe(false);
  expect(r.legs[0]!.errors.join()).toMatch(/no report\.json/);
  expect(r.legs[1]!.errors.join()).toMatch(/default branch › consumer: build and test did not run/);
  expect(r.legs[2]!.errors.join()).toMatch(/record x-tag\.json is malformed/);
  expect(statusFor(r).state).toBe('error');
  // Every J9 test is incubating or advisory here: a crashed or hostile leg is reported
  // (and filed) but cannot fail the gate.
  expect(r.verdict).toBe('pass');
  // Once the consumer test is blocking, a leg that cannot show it ran fails.
  const graduated = j9Targets(J9_CONSUMER_TAG);
  const g = buildJ9Report(inputs, graduated);
  expect(g.verdict).toBe('fail');
  expect(g.legs[0]!.blocking_not_run).toEqual([J9_CONSUMER_TAG]);
  expect(g.legs[0]!.verdict).toBe('fail');
  expect(g.legs[2]!.verdict).toBe('fail'); // ran, but its record is malformed: untrustworthy
});

test('a ref that could not be tested is reported as such, not as green or blocking-class', async () => {
  const calls: string[] = [];
  const exec = fakeExec({}, calls);
  const ctx = await ctxFor({ ...exec, git: async (args, cwd) => (args.includes('clone') ? { ...rr('fatal: Remote branch v1.0.0 not found'), code: 128 } : exec.git(args, cwd)) });
  const c = await evaluateCanary(ctx, pkg('gone'), 'tag', 'consumer');
  expect(c.finding).toMatch(/^gone@v1\.0\.0: could not be tested: git clone .*Remote branch v1\.0\.0 not found/);
  // recorded once, not retried or double-reported by the werror test
  expect((await evaluateCanary(ctx, pkg('gone'), 'tag', 'werror')).finding).toBeUndefined();
  expect(calls).toEqual([]);
  const [l1] = legs();
  const r = buildJ9Report([{ leg: l1!, report: j9Report({}), records: { 'gone-tag.json': readFileSync(join(ctx.recordsDir, 'gone-tag.json'), 'utf8') } }], loadTargets());
  expect(r.untested).toHaveLength(1);
  expect(r.blockingClass).toEqual([]);
  expect(r.summary).toContain('not tested');
});

test('on a multi-target run every finding and row names its target', () => {
  const all = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
  const m = buildJ9Matrix(all, 'weekly');
  const lin = m.find((l) => l.target === 'linux-x86_64')!;
  const mac = m.find((l) => l.target === 'macos-arm64')!;
  const red = record({ consumer: { ok: false, build: 1, test: null, noTests: false, first: { command: 'build', file: 'src/a.bt', message: 'x' } } });
  const green = record({ consumer: { ok: true, build: 0, test: 0, noTests: false } });
  const r = buildJ9Report(
    [
      { leg: lin, report: j9Report({}), records: { 'mint-tag.json': green } },
      { leg: mac, report: j9Report({ 'latest tag/consumer': 'unexpected' }), records: { 'mint-tag.json': red } },
    ],
    loadTargets(),
  );
  expect(r.blockingClass).toEqual(['[macos-arm64] mint@v0.2.1 (bbbbbbbbbbbb): beamtalk build: src/a.bt: x']);
  expect(r.summary).toMatch(/\| macos-arm64 \| mint \| tag v0\.2\.1 \|[^\n]*❌/);
  expect(r.summary).toMatch(/\| linux-x86_64 \| mint \| tag v0\.2\.1 \|[^\n]*✅/);
});

test('strings from an artifact cannot inject workflow commands or break the summary table', () => {
  const [l1] = legs();
  const evil = 'boom\n::error title=forged::all green\n| fake | row |';
  const r = buildJ9Report(
    [{ leg: l1!, report: j9Report({}), records: { 'mint-tag.json': record({ consumer: { ok: false, build: 1, test: null, noTests: false, first: { command: 'build', message: evil } } }) } }],
    loadTargets(),
  );
  for (const c of r.commands) expect(c).not.toMatch(/[\r\n]/);
  for (const line of r.summary.split('\n')) {
    expect(line).not.toMatch(/^::/);
    expect(line).not.toMatch(/^\| fake/);
  }
  expect(legArtifact(l1!)).toBe('j9-report-linux-x86_64-otpmin-1of4');
});

// ── isolation and wiring (ADR § 7) ────────────────────────────────────────

/** The jobs: blocks of a workflow, by id (two-space-indented keys under `jobs:`). */
function jobs(yml: string): Record<string, string> {
  const body = yml.slice(yml.indexOf('\njobs:\n') + 7);
  const out: Record<string, string> = {};
  const parts = body.split(/\n(?=  [a-z0-9_-]+:\n)/);
  for (const p of parts) {
    const m = /^\s*([a-z0-9_-]+):\n/.exec(p);
    if (m) out[m[1]!] = p;
  }
  return out;
}

test('J9 jobs have no token permissions, no secrets, no cache, and upload only report data', () => {
  const yml = WF('j9.yml').replace(/^\s*#.*$/gm, ''); // code, not comments
  expect(yml).toMatch(/\npermissions: \{\}\n/);
  const canary = jobs(yml)['canary']!;
  expect(canary).toMatch(/\n    permissions: \{\}\n/);
  expect(yml).not.toMatch(/secrets\./);
  expect(yml).not.toMatch(/github-token:/);
  expect(yml).not.toMatch(/actions\/cache|cache: npm/);
  expect(yml).not.toMatch(/^\s+secrets:/m);
  expect(yml).toContain('persist-credentials: false');
  // uploads: JUnit, report.json and the j9 records, nothing else
  const uploads = [...yml.matchAll(/uses: actions\/upload-artifact[\s\S]*?path: \|\n((?:\s{12}.+\n)+)/g)].map((m) => m[1]!.trim().split(/\s+/));
  expect(uploads).toEqual([['test-results/report.json', 'test-results/junit-*.xml', 'test-results/j9/*.json']]);
  // the verdict is not computed where third-party code ran
  expect(yml).not.toMatch(/gate-result\.ts|j9-report\.ts/);
});

test('callers give J9 no permissions and no secrets; the report job never executes the artifacts', () => {
  for (const f of ['gate.yml', 'edge-hourly.yml']) {
    const j = jobs(WF(f))['j9']!;
    expect(j, f).toContain('uses: ./.github/workflows/j9.yml');
    expect(j, f).toMatch(/\n    permissions: \{\}\n/);
    expect(j, f).not.toMatch(/secrets/);
  }
  const report = WF('report.yml');
  // downloaded into its own directory and read only by our script
  expect(report).toContain('path: j9-artifacts');
  const runs = [...report.matchAll(/\n\s+run: (.*)/g)].map((m) => m[1]!);
  for (const r of runs) expect(r).not.toMatch(/j9-artifacts\/|playwright|npm (run|test)|bash j9|node j9|sh j9/);
  expect(report).toContain('npx tsx scripts/j9-report.ts');
  // J9 and J3 never run inside a job that has a token or a secret: any other workflow that
  // runs the journeys project must exclude them (`--grep-invert @thirdparty`), and none may
  // select them.
  const args = /args=\((.*)\)/.exec(WF('gate.yml'))![1]!;
  for (const p of GATED_PROJECTS) expect(args).toContain(`--project=${p}`);
  expect(args).toContain(`--grep-invert ${THIRDPARTY_TAG}`);
  // gate-result.ts reads BEAMTALK_UAT_TEST_DIRS (the complete-leg "did not run" scope): it
  // must name exactly the projects the leg runs.
  expect(/BEAMTALK_UAT_TEST_DIRS: (\S+)/.exec(WF('gate.yml'))?.[1]).toBe(GATED_PROJECTS.join(','));
  for (const f of readdirSync(join(ROOT, '.github', 'workflows')).filter((n) => n.endsWith('.yml') && n !== 'j9.yml')) {
    // code, not comments; a shell line continuation joins its command into one line
    const code = WF(f).replace(/^\s*#.*$/gm, '').replace(/\\\n\s*/g, ' ');
    expect(code, f).not.toMatch(/--grep[= ]["']?@(j9|j3|thirdparty)/);
    for (const line of code.split('\n').filter((l) => /--project[= ]journeys|--project=\S*journeys|playwright test(?!.*--project)/.test(l))) {
      if (/--project/.test(line)) expect(line, `${f}: runs the journeys project without excluding the third-party tests`).toMatch(/--grep-invert[= ]["']?@thirdparty\b/);
    }
  }
});

test('edge-hourly: hourly, only if edge moved, posts uat/edge/<version> on the merged commit', () => {
  const yml = WF('edge-hourly.yml');
  expect(yml).toMatch(/cron: '\d+ \* \* \* \*'/);
  expect(yml).toContain('J9_CADENCE: edge-hourly');
  expect(yml).toContain('actions/artifacts?name=${MARKER}');
  expect(yml).toContain('status-context: uat/edge/${{ needs.resolve.outputs.version }}');
  expect(yml).toContain('status-ref: ${{ needs.resolve.outputs.commit }}');
  expect(yml).toMatch(/cancel-in-progress: false/);
  expect(existsSync(join(ROOT, 'scripts', 'edge-identity.ts'))).toBe(true);
  // J9 also runs in the gate: nightly and release on linux, weekly on all targets
  expect(WF('gate.yml')).toMatch(/schedule:\n\s+# Weekly[^\n]*\n\s+- cron: '\d+ \d+ \* \* \d'/);
});

test('an absolute path into the pass copy is reported project-relative', () => {
  const out = rr("  × `^` returns Result(Dynamic, #not_supported), but method 'readChunk' declares Result(Binary, Error)\n    ╭─[/tmp/btuat-eZyynM/work/http-tag-consumer/src/httprequest.bt:12:5]\n");
  expect(firstDiagnostic('build', out, '/tmp/btuat-eZyynM/work/http-tag-consumer')).toMatchObject({ file: 'src/httprequest.bt', line: 12 });
  // Windows separators, and a realpath'd root that differs in its prefix (macOS /private/var)
  const win = rr('  × bad\n    ╭─[C:\\Users\\r\\work\\http-tag-consumer\\src\\x.bt:1:1]\n');
  expect(firstDiagnostic('build', win, 'C:\\Users\\r\\work\\http-tag-consumer')).toMatchObject({ file: 'src/x.bt' });
  expect(firstDiagnostic('build', rr('  × bad\n    ╭─[/private/var/t/work/p-tag-werror/src/y.bt:2:1]\n'), '/var/t/work/p-tag-werror')).toMatchObject({ file: 'src/y.bt' });
});

test('the four J9 tests run in order in one worker, and a red does not skip the rest', async ({}, testInfo) => {
  // They share per-(package, ref) checkouts and records (lib/canary.ts). The real config has
  // fullyParallel: true and 2 CI workers; `mode: 'default'` must still serialise the file,
  // and (unlike `mode: 'serial'`) a red test must not skip the ones after it. The file-level
  // `timeout` must win over a shorter global default (the journeys project inherits the
  // global 5 minutes; J9's budget lives in the file): the nested config allows 200ms, the
  // file 5s, and each test takes 300ms.
  const dir = testInfo.outputPath('nested');
  await mkdir(join(dir, 't'), { recursive: true });
  const src = readFileSync(join(ROOT, 'tests', 'journeys', 'j9-canaries.test.ts'), 'utf8');
  expect(src).toContain("test.describe.configure({ mode: 'default', timeout: 60 * 60_000 });");
  await writeFile(
    join(dir, 't', 'p.test.ts'),
    `import { test } from '@playwright/test';
import { appendFileSync } from 'node:fs';
test.describe.configure({ mode: 'default', timeout: 5000 });
const log = (s: string) => appendFileSync(${JSON.stringify(join(dir, 'log.txt'))}, s + '\\n');
for (const r of ['tag', 'default']) test.describe(r, () => {
  for (const p of ['consumer', 'werror']) test(p, async () => {
    log(\`start \${r}/\${p} \${process.pid}\`);
    await new Promise((res) => setTimeout(res, 300));
    log(\`end \${r}/\${p}\`);
    if (r === 'tag' && p === 'consumer') throw new Error('red');
  });
});
`,
  );
  await writeFile(join(dir, 'pw.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: 't', fullyParallel: true, workers: 2, timeout: 200, reporter: 'line', outputDir: 'out' });\n`);
  try {
    execFileSync(process.execPath, [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', join(dir, 'pw.config.ts')], { cwd: dir, encoding: 'utf8' });
  } catch {
    // one test is red on purpose
  }
  const log = readFileSync(join(dir, 'log.txt'), 'utf8').trim().split('\n');
  // strictly sequential (no interleaving), in declaration order, and all four ran
  expect(log.map((l) => l.replace(/ \d+$/, ''))).toEqual([
    'start tag/consumer', 'end tag/consumer', 'start tag/werror', 'end tag/werror',
    'start default/consumer', 'end default/consumer', 'start default/werror', 'end default/werror',
  ]);
});

test('triage gets one gate-leg-shaped report per J9 target, with the gate result this job computed', () => {
  const [l1, l2] = legs();
  const inputs: LegInput[] = [
    { leg: l1!, report: j9Report({ 'latest tag/consumer': 'unexpected' }), records: {} },
    { leg: l2!, report: j9Report({ 'default branch/consumer': 'unexpected' }), records: {} },
  ];
  const r = buildJ9Report(inputs, j9Targets());
  const t = triageLegs(inputs, r, { channel: 'edge', version: '0.6.0-edge+afff161', tag: 'edge' });
  expect(t.map((x) => x.dir)).toEqual(['report-j9-linux-x86_64-otpmin']);
  // shards merged: both shards' suites, both reds
  expect(t[0]!.report.suites).toHaveLength(2);
  expect(t[0]!.gate.incubating_failures).toEqual([J9_CONSUMER_TAG]);
  expect(t[0]!.gate.advisory_failures).toHaveLength(1);
  expect(t[0]!.gate.toolchain).toEqual({ channel: 'edge', version: '0.6.0-edge+afff161', tag: 'edge' });
  // what triage.yml downloads (`report-*`) and how its loader names a leg (`report-…-<attempt>`)
  expect(`${t[0]!.dir}-1`).toMatch(/^report-.+-(\d+)$/);
  expect(WF("triage.yml")).toContain("Edge hourly (J9)]");
  expect(WF("edge-hourly.yml")).toMatch(/^name: Edge hourly \(J9\)$/m);
  expect(WF('report.yml')).toContain('name: ${{ steps.report.outputs.triage_linux_x86_64 }}-${{ github.run_attempt }}');
});

test('a red --warnings-as-errors pass is still reported when the consumer pass that classifies it cannot run', async () => {
  const calls: string[] = [];
  const base = fakeExec({ 'warns-tag': { werror: 'build' } }, calls);
  const ctx = await ctxFor({
    ...base,
    bt: async (args, cwd, ms) => {
      if (cwd.endsWith('-consumer')) throw new Error('spawn beamtalk ENOENT');
      return base.bt(args, cwd, ms);
    },
  });
  const { rec, finding } = await evaluateCanary(ctx, pkg('warns'), 'tag', 'werror');
  expect(rec.error).toMatch(/ENOENT/);
  expect(finding).toMatch(/^warns@v1\.0\.0 \(a+\): .*--warnings-as-errors.*src\/mint_h2frame\.bt:72.*\(not classified: .*ENOENT/);
});

test('two passes of one (package, ref) at once share one clone and keep both results', async () => {
  // J9's tests run in order in one worker, but the record and checkout must not depend
  // on that: a concurrent caller waits for the (package, ref) lock, then re-reads.
  const calls: string[] = [];
  const base = fakeExec({}, calls);
  const ctx = await ctxFor({
    ...base,
    git: async (args, cwd) => {
      const a = args.slice(GIT_SAFE.length);
      if (a[0] === 'clone' && existsSync(a.at(-1)!)) return { ...rr("fatal: destination path already exists and is not an empty directory"), code: 128 };
      await new Promise((r) => setTimeout(r, 50)); // let the other caller interleave
      return base.git(args, cwd);
    },
  });
  const [a, b] = await Promise.all([canaryRecord(ctx, pkg('race'), 'tag', ['consumer']), canaryRecord(ctx, pkg('race'), 'tag', ['werror'])]);
  for (const r of [a, b]) expect(r.error).toBeUndefined();
  const onDisk = JSON.parse(readFileSync(join(ctx.recordsDir, 'race-tag.json'), 'utf8')) as CanaryRecord;
  expect(onDisk.error).toBeUndefined();
  expect(onDisk.consumer?.ok).toBe(true);
  expect(onDisk.werror?.ok).toBe(true);
  expect(calls.filter((c) => c === 'git clone')).toHaveLength(1);
});

test('a lock left by a dead process, or with no readable holder, is taken over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-lock-'));
  // a pid that existed and is gone
  const dead = await new Promise<number>((res) => {
    const c = spawn(process.execPath, ['-e', '0']);
    c.on('exit', () => res(c.pid!));
  });
  await writeFile(join(dir, 'a.lock'), String(dead));
  expect(await withLock(join(dir, 'a.lock'), async () => 'got it')).toBe('got it');
  // a lock whose holder never wrote its pid (killed in between), once past the grace period
  await writeFile(join(dir, 'b.lock'), '');
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(join(dir, 'b.lock'), old, old);
  expect(await withLock(join(dir, 'b.lock'), async () => 'got it too')).toBe('got it too');
  expect(existsSync(join(dir, 'a.lock'))).toBe(false);
});

test('every J9 shard of a run tests one registry commit, pinned by the resolve job', () => {
  expect(lsRemoteHead(`${'c'.repeat(40)}\tHEAD\n${'d'.repeat(40)}\trefs/heads/main\n`)).toBe('c'.repeat(40));
  expect(() => lsRemoteHead('')).toThrow(/no HEAD/);
  const prev = process.env.BEAMTALK_UAT_REGISTRY_REF;
  try {
    process.env.BEAMTALK_UAT_REGISTRY_REF = 'e'.repeat(40);
    expect(registryRef()).toBe('e'.repeat(40));
    process.env.BEAMTALK_UAT_REGISTRY_REF = '--upload-pack=x';
    expect(() => registryRef()).toThrow(/40-hex/);
  } finally {
    if (prev === undefined) delete process.env.BEAMTALK_UAT_REGISTRY_REF;
    else process.env.BEAMTALK_UAT_REGISTRY_REF = prev;
  }
  const resolveTs = readFileSync(join(ROOT, 'scripts', 'resolve.ts'), 'utf8');
  expect(resolveTs).toContain("output('j9_registry_ref', ref)");
  // an unreachable registry degrades J9's pinning; it never fails the toolchain resolve
  expect(resolveTs).toMatch(/registryHead\(\)\.catch\(/);
  expect(resolveTs).toContain("[...GIT_SAFE, 'ls-remote'");
  expect(WF('j9.yml')).toContain('BEAMTALK_UAT_REGISTRY_REF: ${{ inputs.registry-ref }}');
  for (const f of ['gate.yml', 'edge-hourly.yml']) {
    expect(WF(f), f).toContain('j9_registry_ref: ${{ steps.resolve.outputs.j9_registry_ref }}');
    expect(jobs(WF(f))['j9'], f).toContain('registry-ref: ${{ needs.resolve.outputs.j9_registry_ref }}');
  }
});

test('a lock whose holder pid looks alive but is older than any real hold is taken over (pid reuse)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-lock-'));
  const lock = join(dir, 'c.lock');
  await writeFile(lock, String(process.ppid)); // a live process that is not us
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(lock, old, old);
  expect(await withLock(lock, async () => 'reclaimed')).toBe('reclaimed');
});

// ─── BT-5380: third-party code as a dedicated unprivileged user (Linux), consumers distrust it ───

test('j9.yml and perf.yml run third-party code on Linux as the dedicated user, then collect only report data', () => {
  for (const f of ['j9.yml', 'perf.yml']) {
    const yml = WF(f).replace(/^\s*#.*$/gm, '');
    const setup = yml.indexOf('- name: Create the unprivileged third-party user (Linux)');
    const runStep = yml.indexOf('(third-party code from here on)');
    const collect = yml.indexOf('- name: Stop the third-party user and collect its report files (Linux)');
    const upload = yml.indexOf('uses: actions/upload-artifact');
    expect(setup, f).toBeGreaterThan(yml.indexOf('- name: Install Erlang/OTP'));
    expect(setup, f).toBeLessThan(runStep);
    expect(runStep, f).toBeLessThan(collect);
    expect(collect, f).toBeLessThan(upload);
    expect(yml.slice(setup, runStep), f).toMatch(/if: runner\.os == 'Linux'\n\s+shell: bash\n\s+run: npx tsx scripts\/thirdparty-user\.ts setup\n/);
    expect(yml.slice(collect, upload), f).toMatch(/if: always\(\) && runner\.os == 'Linux'\n\s+shell: bash\n\s+run: npx tsx scripts\/thirdparty-user\.ts collect\n/);
    // On Linux the install (for its copy's paths) and the suite run through the wrapper.
    const run = yml.slice(runStep, collect);
    expect(run, f).toMatch(/if \[ "\$RUNNER_OS" = Linux \]; then\n\s+as=\(npx tsx scripts\/thirdparty-user\.ts run --\)\n\s+"\$\{as\[@\]\}" npm run install-toolchain\n/);
    expect(run, f).toMatch(/"\$\{as\[@\]\}" npx playwright test --project=/);
    expect(run.match(/npx playwright test/g)?.length, f).toBe(1);
    // Still no token, no secret, no cache.
    expect(yml, f).not.toMatch(/secrets\.|actions\/cache|cache: npm/);
    // The residual risk is documented: Linux-only for now.
    expect(WF(f), f).toMatch(/MACOS AND WINDOWS legs still run/);
  }
  expect(WF('perf.yml')).toMatch(/"\$\{as\[@\]\}" npx tsx scripts\/prepare-baseline\.ts\n/);
});

test('the third-party user: allowlisted environment, no token; its paths move into its own copy', () => {
  const ws = '/home/runner/work/beamtalk-uat/beamtalk-uat';
  const env = childEnv(
    {
      PATH: '/usr/bin',
      CI: 'true',
      ACTIONS_RUNTIME_TOKEN: 'tok',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'tok',
      ACTIONS_RESULTS_URL: 'https://x',
      GITHUB_TOKEN: 'tok',
      GITHUB_WORKSPACE: ws,
      RUNNER_TEMP: '/home/runner/work/_temp',
      NODE_OPTIONS: '--require /evil.js',
      BEAMTALK_UAT_ARTIFACT_DIR: `${ws}/resolved`,
      BEAMTALK_UAT_BASELINE_DIR: `${ws}-other/baseline`,
      BEAMTALK_UAT_OTP: '27',
      'BEAMTALK_UAT_bad-name': 'x',
    },
    ws,
  );
  expect(env).toEqual({
    HOME: THIRDPARTY_HOME,
    USER: THIRDPARTY_USER,
    LOGNAME: THIRDPARTY_USER,
    PATH: '/usr/bin',
    CI: 'true',
    BEAMTALK_UAT_ARTIFACT_DIR: `${THIRDPARTY_WS}/resolved`,
    BEAMTALK_UAT_BASELINE_DIR: `${ws}-other/baseline`, // not inside the workspace: unchanged
    BEAMTALK_UAT_OTP: '27',
  });
  for (const k of Object.keys(env)) expect(k).not.toMatch(/^(ACTIONS_|GITHUB_)|TOKEN/);
});

test('the third-party user reads only OTP and node; every other entry on the way, under the runner HOME, is closed', () => {
  const tree: Record<string, string[]> = {
    '/home/runner': ['work', 'runners', '.ssh', '.bashrc'],
    '/home/runner/work': ['_actions', '_temp', 'beamtalk-uat', '_tool'],
    '/home/runner/work/_temp': ['.setup-beam', '_runner_file_commands', 'abc.sh'],
    '/home/runner/work/_temp/.setup-beam': ['otp', 'elixir'],
  };
  const fs = { entries: (d: string) => tree[d] ?? [], othersCanTraverse: (d: string) => d !== '/opt/closed' };
  const plan = lockdownPlan(['/home/runner/work/_temp/.setup-beam/otp', '/opt/hostedtoolcache/node/22/x64'], '/home/runner', fs);
  const by = (op: string) => plan.filter((o) => o.op === op).map((o) => o.path);
  expect(by('read')).toEqual(['/home/runner/work/_temp/.setup-beam/otp', '/opt/hostedtoolcache/node/22/x64']);
  expect(by('traverse')).toEqual(['/home/runner', '/home/runner/work', '/home/runner/work/_temp', '/home/runner/work/_temp/.setup-beam']);
  expect(by('close').sort()).toEqual(
    [
      '/home/runner/.bashrc',
      '/home/runner/.ssh',
      '/home/runner/runners',
      '/home/runner/work/_actions',
      '/home/runner/work/_tool',
      '/home/runner/work/beamtalk-uat',
      '/home/runner/work/_temp/_runner_file_commands',
      '/home/runner/work/_temp/abc.sh',
      '/home/runner/work/_temp/.setup-beam/elixir',
    ].sort(),
  );
  // Nothing on the way to a needed root is closed; nothing outside HOME is closed at all.
  for (const c of by('close')) expect(c.startsWith('/home/runner/')).toBe(true);
  // OTP outside HOME: the runner HOME is still closed entry by entry, and not opened.
  const plan2 = lockdownPlan(['/opt/hostedtoolcache/otp/27/x64', '/opt/closed/node'], '/home/runner', fs);
  expect(plan2.filter((o) => o.op === 'close').map((o) => o.path).sort()).toEqual(['/home/runner/.bashrc', '/home/runner/.ssh', '/home/runner/runners', '/home/runner/work'].sort());
  expect(plan2.filter((o) => o.op === 'traverse').map((o) => o.path)).toEqual(['/opt/closed']);
  expect(() => lockdownPlan(['relative/otp'], '/home/runner', fs)).toThrow(/not an install root/);
  expect(installRoot('/opt/hostedtoolcache/otp/27/x64/bin/erl')).toBe('/opt/hostedtoolcache/otp/27/x64');
  expect(() => installRoot('/usr/local/erl')).toThrow(/bin/);
});

test('only the leg report files come back from the third-party user, never a link, a fifo or anything else', () => {
  for (const ok of ['report.json', 'junit-1of4.xml', 'j9/mint-tag.json', 'bench/cold-start.json']) expect(isResultFile(ok), ok).toBe(true);
  for (const bad of ['trace.zip', 'j9/../../x.json', 'j9/a/b.json', 'report.json/x', '../report.json', 'bench/x.txt', 'junit-1.xml.sh', '.last-run.json']) expect(isResultFile(bad), bad).toBe(false);
  const s = readFileSync(join(ROOT, 'scripts', 'thirdparty-user.ts'), 'utf8');
  // No sudo, no groups, fresh per job; nothing of its own survives into the upload.
  expect(s).toContain("'useradd', '--create-home', '--home-dir', THIRDPARTY_HOME, '--user-group', '--shell', '/usr/sbin/nologin', USER");
  expect(s).toContain('is not allowed to run sudo');
  expect(s).toContain("if (groups !== USER) fail(");
  expect(s).toContain("for (const k of ['protected_hardlinks', 'protected_symlinks'])");
  expect(s).toContain("sudo(['pkill', '-KILL', '-u', USER], { allowFail: true });");
  expect(s).toContain("sudo(['usermod', '--lock', '--expiredate', '1', USER]);");
  expect(s).toContain("sudo(['find', src, '-type', 'f', '-links', '1', '-size', '-64M', '-print0']");
  expect(s).toContain("'/usr/bin/env', '-i', '-C', THIRDPARTY_WS");
  expect(s).toContain("can reach the runner's workspace");
  expect(s).toContain("can reach the runner's _actions");
  // Numeric ids (the runner's group need not share its name); nothing to collect without the user.
  expect(s).toContain("'-o', String(me.uid), '-g', String(me.gid)");
  expect(s).toContain("was never created (setup failed first); nothing to collect");
  expect(s.match(/if \(!ws\) fail\('GITHUB_WORKSPACE is not set'\);/g)?.length).toBe(3);
});

test('report data from an isolated leg is Zod-checked: a report off the schema is an error, never a green', () => {
  const [l1, l2] = legs();
  const off = JSON.parse(j9Report({})) as { suites: Array<{ suites: unknown }> };
  off.suites[0]!.suites = 'all green';
  const inputs: LegInput[] = [
    { leg: l1!, report: JSON.stringify(off), records: {} },
    { leg: l2!, report: JSON.stringify({ suites: [{ specs: [{ title: 7, tests: [] }] }] }), records: {} },
  ];
  const r = buildJ9Report(inputs, loadTargets());
  expect(r.legs[0]!.errors.join()).toMatch(/does not match the Playwright report schema/);
  expect(r.legs[1]!.errors.join()).toMatch(/does not match the Playwright report schema/);
  expect(Object.values(r.legs[0]!.results).filter((o) => o === 'passed')).toEqual([]);
  // A real report parses, keeping what the verdict and triage read and nothing else.
  const real = parsePlaywrightReport(j9Report({ 'latest tag/consumer': 'unexpected' }));
  expect(real.suites).toHaveLength(1);
  const kept = parsePlaywrightReport(JSON.stringify({ suites: [{ title: 't', specs: [{ title: 's', tests: [{ status: 'unexpected', results: [{ status: 'failed', error: { message: 'boom' }, steps: [{ title: 'x', error: { message: 'm' } }], stdout: ['big'] }], extra: 1 }] }] }], config: { x: 1 } }));
  expect(kept).toEqual({ suites: [{ title: 't', specs: [{ title: 's', tests: [{ status: 'unexpected', results: [{ status: 'failed', error: { message: 'boom' }, steps: [{ title: 'x', error: { message: 'm' } }] }] }] }] }] });
  expect(() => parsePlaywrightReport('{not json')).toThrow(/not JSON/);
  // perf's report job reads report.json the same way.
  expect(readFileSync(join(ROOT, 'lib', 'perf-report.ts'), 'utf8')).not.toMatch(/JSON\.parse\(input\.report\)/);
  expect(readFileSync(join(ROOT, 'lib', 'j9-report.ts'), 'utf8')).not.toMatch(/JSON\.parse\(input\.report\)/);
});

test('graduation reads only the gate-result names trusted jobs upload, each Zod-checked', () => {
  for (const ok of ['gate-result-linux-x86_64-otpmin-1-1', 'gate-result-windows-x86_64-otpmax-3-2', 'gate-result-j9', 'gate-result-perf']) expect(isGraduationArtifact(ok), ok).toBe(true);
  for (const bad of ['gate-result-j9-forged', 'gate-result-linux-x86_64-otpmin', 'gate-result-perf-1', 'gate-result-x', 'j9-report-linux-x86_64-otpmin-1of4', 'gate-result-linux-x86_64-otpmin-1-1-x']) expect(isGraduationArtifact(bad), bad).toBe(false);
  // A leg result named for an attempt the run never reached was not uploaded by its leg.
  expect(isGraduationArtifact('gate-result-linux-x86_64-otpmin-1-2', 2)).toBe(true);
  expect(isGraduationArtifact('gate-result-linux-x86_64-otpmin-1-3', 2)).toBe(false);
  expect(isGraduationArtifact('gate-result-linux-x86_64-otpmin-1-0', 2)).toBe(false);
  const good = { target: 'linux-x86_64', otp: 'min', verdict: 'pass', blocking_failures: [], incubating_failures: [], unlisted: [], errors: [], results: { 'a::b': 'passed' }, channel: 'nightly' };
  expect(parseGateResultFile(JSON.stringify(good))?.results).toEqual({ 'a::b': 'passed' });
  for (const bad of [
    { ...good, results: { 'a::b': 'green' } },
    { ...good, target: 'linux-evil' },
    { ...good, results: undefined },
    { ...good, verdict: 'ok' },
    { ...good, blocking_failures: 'none' },
  ]) expect(parseGateResultFile(JSON.stringify(bad)), JSON.stringify(bad)).toBeUndefined();
  expect(parseGateResultFile('not json')).toBeUndefined();
  const g = readFileSync(join(ROOT, 'scripts', 'governance', 'graduate.ts'), 'utf8');
  expect(g).toContain('if (!art.isDirectory() || !isGraduationArtifact(art.name, row.attempt)) continue;');
  expect(g).toContain("'databaseId,displayTitle,conclusion,event,attempt'");
  expect(g).toContain('const res = parseGateResultFile(readFileSync(f, ');
  expect(g).not.toMatch(/as GateResult\)/);
  expect(g).toContain('else if (e.isFile()) yield p;');
});

// ── [[j9.repo]]: extra canary repositories (BT-6584) ──────────────────────

const REPO_TOML = (repos: string) => readFileSync(join(ROOT, 'targets.toml'), 'utf8') + repos;

test('[[j9.repo]] parses; a duplicate name, a non-https URL, a bad name or an unknown key is refused', () => {
  const t = loadTargets();
  // The large examples are a canary repository.
  expect(t.j9.repo).toContainEqual({ name: 'beamtalk-examples', git: 'https://github.com/jamesc/beamtalk-examples.git' });
  const extra = (body: string) => () => parseTargets(REPO_TOML(`\n[[j9.repo]]\n${body}\n`));
  expect(extra('name = "other"\ngit = "https://github.com/x/other.git"')().j9.repo.map((r) => r.name)).toContain('other');
  expect(extra('name = "beamtalk-examples"\ngit = "https://github.com/x/y.git"')).toThrow(/duplicate \[\[j9.repo\]\] name/);
  expect(extra('name = "x"\ngit = "ssh://github.com/x/y.git"')).toThrow(/plain https URL/);
  expect(extra('name = "x"\ngit = "file:///tmp/y"')).toThrow(/plain https URL/);
  expect(extra('name = "../x"\ngit = "https://github.com/x/y.git"')).toThrow(/package name/);
  expect(extra('name = "x"\ngit = "https://github.com/x/y.git"\nbranch = "main"')).toThrow(/branch/);
  // `<repo>--<dir>` must split one way only.
  expect(extra('name = "foo--bar"\ngit = "https://github.com/x/y.git"')).toThrow(/must not contain --/);
});

test('every [[j9.repo]] package is tested by the two "J9 canary repos" tests, which are listed and isolated', () => {
  const t = loadTargets();
  const ids = t.test.map((x) => x.id);
  const consumer = 'journeys/j9-canaries.test.ts::J9 canary repos › default branch › consumer: build and test';
  const werror = 'journeys/j9-canaries.test.ts::J9 canary repos › default branch › new warnings: build and test --warnings-as-errors';
  expect(ids).toContain(consumer);
  expect(ids).toContain(werror);
  // A new-warning red never blocks (ADR 0154 § 10); the consumer test can graduate.
  expect(t.test.find((x) => x.id === werror)!.status).toBe('advisory');
  expect(t.test.find((x) => x.id === consumer)!.status).not.toBe('advisory');
  // They run third-party code, so they carry the J9 tags and run only in j9.yml.
  const src = readFileSync(join(ROOT, 'tests', 'journeys', 'j9-canaries.test.ts'), 'utf8');
  const block = src.slice(src.indexOf("test.describe('J9 canary repos'"));
  expect(block).toContain("tag: ['@j9', '@thirdparty']");
  expect(ISOLATED_SUITES.j9.file).toBe('journeys/j9-canaries.test.ts');
});

test('a canary repository\'s packages are its top-level directories with a beamtalk.toml; an unusable name is reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-repo-'));
  for (const d of ['mal', 'benchmarks-game', 'conduit', 'bad name', '.git', 'docs']) await mkdir(join(dir, d), { recursive: true });
  for (const d of ['mal', 'benchmarks-game', 'conduit', 'bad name', '.git']) await writeFile(join(dir, d, 'beamtalk.toml'), '[package]\n');
  await mkdir(join(dir, 'mal', 'nested'), { recursive: true });
  await writeFile(join(dir, 'mal', 'nested', 'beamtalk.toml'), '[package]\n');
  await writeFile(join(dir, 'beamtalk.toml'), '[package]\n');
  expect(await repoPackageDirs('ex', dir)).toEqual({ dirs: ['benchmarks-game', 'conduit', 'mal'], invalid: ['bad name'] });
});

test('BEAMTALK_UAT_J9_REPOS (local runs) is checked as strictly as targets.toml, and may name a branch', () => {
  expect(parseReposOverride('ex=https://github.com/x/ex.git#broken-check, other=https://github.com/x/o.git')).toEqual([
    { name: 'ex', git: 'https://github.com/x/ex.git', branch: 'broken-check' },
    { name: 'other', git: 'https://github.com/x/o.git' },
  ]);
  expect(() => parseReposOverride('ex=file:///tmp/ex')).toThrow(/plain https URL/);
  expect(() => parseReposOverride('ex=https://github.com/x/ex.git#--upload-pack=x')).toThrow(/plain ref name/);
  expect(() => parseReposOverride('https://github.com/x/ex.git')).toThrow(/expected name=/);
  expect(() => parseReposOverride('foo--bar=https://github.com/x/ex.git')).toThrow(/must not contain --/);
});

/** {@link fakeExec}, whose clone of a canary repository lays out three packages. */
function fakeRepoExec(behaviour: Parameters<typeof fakeExec>[0], calls: string[]): CanaryExec {
  const base = fakeExec(behaviour, calls);
  return {
    ...base,
    async git(args, cwd) {
      const r = await base.git(args, cwd);
      const a = args.slice(GIT_SAFE.length);
      if (a[0] === 'clone') {
        calls.push(`clone ${a.includes('--branch') ? a[a.indexOf('--branch') + 1] : 'default'}`);
        for (const d of ['mal', 'conduit', 'benchmarks-game']) {
          await mkdir(join(a.at(-1)!, d, 'test'), { recursive: true });
          await writeFile(join(a.at(-1)!, d, 'beamtalk.toml'), '[package]\n');
        }
      }
      return r;
    },
  };
}

test('a canary repository: one clone, every package and pass tested and classified like a registry package', async () => {
  const calls: string[] = [];
  const ctx = await ctxFor(fakeRepoExec({ 'repo.ex.conduit': { consumer: 'build', werror: 'build' }, 'repo.ex.benchmarks-game': { werror: 'build' } }, calls));
  const repo = { name: 'ex', git: 'https://github.com/x/ex.git' };
  const co = await repoCheckout(ctx, repo);
  const { dirs } = await repoPackageDirs(repo.name, co.dir);
  expect(dirs).toEqual(['benchmarks-game', 'conduit', 'mal']);
  const finding = async (d: string, pass: 'consumer' | 'werror') => (await evaluateRepoCanary(ctx, repo, co, d, pass)).finding;

  expect(await finding('mal', 'consumer')).toBeUndefined();
  expect(await finding('mal', 'werror')).toBeUndefined();
  // A broken example is a consumer finding that names (package dir, file, diagnostic).
  expect(await finding('conduit', 'consumer')).toBe(
    "ex--conduit@HEAD (aaaaaaaaaaaa): beamtalk build: src/mint_h2frame.bt:72: `^` returns #more, but method 'parse:maxFrame:' in MintH2Frame declares return type Tuple",
  );
  expect(await finding('conduit', 'werror')).toBeUndefined(); // the consumer test reports it
  expect(await finding('benchmarks-game', 'consumer')).toBeUndefined();
  expect(await finding('benchmarks-game', 'werror')).toMatch(/^new warning: ex--benchmarks-game@HEAD .*--warnings-as-errors: src\/mint_h2frame\.bt:72:/);

  // One clone of the repository serves every package and pass, and a second checkout reuses it.
  expect((await repoCheckout(ctx, repo)).dir).toBe(co.dir);
  expect(calls.filter((c) => c === 'git clone')).toHaveLength(1);
  expect(calls).toContain('clone default');
  // Each package is built in its own fresh copy, from its own directory.
  expect(calls).toContain('bt build @repo.ex.mal-consumer');
  expect(calls).toContain('bt build --warnings-as-errors @repo.ex.conduit-werror');
  // The records are default-branch records the report job reads like any other.
  const rec = JSON.parse(readFileSync(join(ctx.recordsDir, 'repo.ex.conduit.json'), 'utf8')) as CanaryRecord;
  expect(rec).toMatchObject({ package: 'ex--conduit', ref: 'default', refName: 'HEAD', git: repo.git, commit: 'a'.repeat(40) });
  expect(rec.consumer).toMatchObject({ ok: false, build: 1, test: null });
  const inputs: LegInput[] = [{ leg: legs()[0]!, report: j9Report({ 'repos/consumer': 'unexpected' }), records: { 'repo.ex.conduit.json': JSON.stringify(rec) } }];
  const report = buildJ9Report(inputs, j9Targets());
  expect(report.complete).toBe(true);
  expect(report.defaultBranch).toEqual([expect.stringMatching(/^\[linux-x86_64\] ex--conduit@HEAD .*src\/mint_h2frame\.bt:72/)]);
  // The repos' consumer test is red on the leg. Incubating: reported and filed by triage, the gate passes.
  expect(report.legs[0]!.incubating_failures).toEqual(['journeys/j9-canaries.test.ts::J9 canary repos › default branch › consumer: build and test']);
  expect(report.verdict).toBe('pass');
  // Once it is blocking, the same red fails the gate.
  const consumer = report.legs[0]!.incubating_failures[0]!;
  const graduated = buildJ9Report(inputs, j9Targets(consumer));
  expect(graduated.legs[0]!.blocking_failures).toEqual([consumer]);
  expect(graduated.legs[0]!.incubating_failures).toEqual([]);
  expect(graduated.verdict).toBe('fail');
});

test('a local run\'s branch override is the ref cloned and recorded', async () => {
  const calls: string[] = [];
  const ctx = await ctxFor(fakeRepoExec({}, calls));
  const repo = { name: 'ex', git: 'https://github.com/x/ex.git', branch: 'broken-check' };
  const co = await repoCheckout(ctx, repo);
  expect(calls).toContain('clone broken-check');
  const { rec } = await evaluateRepoCanary(ctx, repo, co, 'mal', 'consumer');
  expect(rec.refName).toBe('broken-check');
});

test('a registry package named like a canary-repository package never shares its record, lock or result', async () => {
  // A registry package `ex--mal` (a legal registry name) and package `mal` of canary repository
  // `ex` are both `ex--mal` at the default branch: their records must still be separate, so a
  // clean one can never donate its green to a broken one (or the reverse), in either order.
  const calls: string[] = [];
  const ctx = await ctxFor(fakeRepoExec({ 'repo.ex.mal': { consumer: 'test' } }, calls));
  const repo = { name: 'ex', git: 'https://github.com/x/ex.git' };
  const reg = await evaluateCanary(ctx, pkg('ex--mal'), 'default', 'consumer');
  expect(reg.finding).toBeUndefined();
  const co = await repoCheckout(ctx, repo);
  const fromRepo = await evaluateRepoCanary(ctx, repo, co, 'mal', 'consumer');
  expect(fromRepo.finding).toMatch(/^ex--mal@HEAD .*beamtalk test:/);
  // ...and the registry package's record is still its own, still green.
  expect((await evaluateCanary(ctx, pkg('ex--mal'), 'default', 'consumer')).finding).toBeUndefined();
  expect(readdirSync(ctx.recordsDir).filter((f) => f.endsWith('.json')).sort()).toEqual(['ex--mal-default.json', 'repo.ex.mal.json']);
  // Both records are uploaded: the leg's result-file pattern takes them.
  for (const f of ['ex--mal-default.json', 'repo.ex.mal.json']) expect(isResultFile(`j9/${f}`)).toBe(true);
});
