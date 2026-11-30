// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J3 (registry packages, BT-5317) tested hermetically: its isolated leg in the matrix and
// in j9.yml, the report job scoping each leg to its own suite, the @thirdparty tag that
// keeps registry code out of every job that holds a token (ADR 0154 § 7), the lockfile
// schema, the HTTP poller and the offline environment. No toolchain, no network (the
// HTTP tests use a server on loopback).

import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { allocatePort } from '../../lib/env.ts';
import { httpGet, refusesConnections, waitForHttp } from '../../lib/http.ts';
import { buildJ9Report, legArtifact, statusFor, triageLegs, type LegInput } from '../../lib/j9-report.ts';
import { deadProxyEnv, parseLockfile } from '../../lib/registry.ts';
import { buildJ9Matrix, type MatrixLeg } from '../../lib/resolve.ts';
import { GATED_PROJECTS, ISOLATED_SUITES, ISOLATED_TEST_SUITES, isolatedGrep, isolatedGreps, LISTED_PROJECTS, loadTargets, parseTargets, THIRDPARTY_TAG } from '../../lib/targets.ts';
import type { Manifest } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
const J3 = ISOLATED_SUITES.j3.file;
const J3_HTTP = `${J3}::J3: a registry package serves HTTP from new --app, through deps update and a warm rebuild, and stops cleanly`;
const J3_OFFLINE = `${J3}::J3: offline, a locked project builds from cache and an unlocked deps add fails clearly`;

const ALL = { toolchains: { 'linux-x86_64': 'a', 'macos-arm64': 'b', 'macos-x86_64': 'c', 'windows-x86_64': 'd' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
const j3Legs = (c: Parameters<typeof buildJ9Matrix>[1]) => buildJ9Matrix(ALL, c).filter((l) => l.suite === 'j3');

// ── the isolated leg ──────────────────────────────────────────────────────

test('J3 runs on one isolated linux leg in edge-hourly, nightly and weekly runs, grepping @j3', () => {
  for (const c of ['edge-hourly', 'nightly', 'weekly'] as const) {
    const m = j3Legs(c);
    expect(m.map((l) => `${l.target}/${l.otp_role} ${l.shard}/${l.shards} ${l.grep}`), c).toEqual(['linux-x86_64/min 1/1 @j3']);
    expect(m[0]!.otp).toBe(27);
    expect(m[0]!.name).toBe('J3 · linux-x86_64 · OTP 27');
  }
  // Not a release candidate's cadence (the issue: edge-hourly, nightly, weekly); no target without an archive.
  expect(j3Legs('release')).toEqual([]);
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

function j3Report(results: Partial<Record<'http' | 'offline', 'expected' | 'unexpected'>>): string {
  const spec = (title: string, s: 'expected' | 'unexpected' | undefined) => (s ? [{ title, file: J3, tests: [{ status: s }] }] : []);
  return JSON.stringify({
    suites: [
      {
        title: J3,
        file: J3,
        specs: [...spec(J3_HTTP.split('::')[1]!, results.http), ...spec(J3_OFFLINE.split('::')[1]!, results.offline)],
      },
    ],
  });
}

test('the report scopes a J3 leg to J3: an incubating J3 red is reported, never fails the verdict, and J9 is not "missing" there', () => {
  const [j3] = j3Legs('edge-hourly');
  const inputs: LegInput[] = [{ leg: j3!, report: j3Report({ http: 'unexpected', offline: 'expected' }), records: {} }];
  const r = buildJ9Report(inputs, loadTargets());
  expect(r.verdict).toBe('pass');
  expect(r.complete).toBe(true);
  expect(r.legs[0]!.errors).toEqual([]);
  expect(r.legs[0]!.incubating_failures).toEqual([J3_HTTP]);
  expect(r.legs[0]!.results[J3_OFFLINE]).toBe('passed');
  // triage files J3's red with the linux leg's other reds
  const t = triageLegs(inputs, r, { channel: 'edge', version: '0.6.0-edge+afff161', tag: 'edge' });
  expect(t.map((x) => x.dir)).toEqual(['report-j9-linux-x86_64-otpmin']);
  expect(t[0]!.gate.incubating_failures).toEqual([J3_HTTP]);
});

test('a J3 test that did not run on its leg is an error (and a blocking one fails the verdict)', () => {
  const [j3] = j3Legs('edge-hourly');
  const r = buildJ9Report([{ leg: j3!, report: j3Report({ http: 'expected' }), records: {} }], loadTargets());
  expect(r.legs[0]!.errors).toEqual([`${j3!.name}: ${J3_OFFLINE} did not run`]);
  expect(r.complete).toBe(false);
  // The edge status names the suite that is incomplete, not J9 by default.
  expect(statusFor(r)).toEqual({ state: 'error', description: 'J9: 0 blocking-class, 0 new-warning, 0 default-branch; incomplete (J3)' });
  // Once graduated, the same gap fails the verdict.
  const text = readFileSync(join(ROOT, 'targets.toml'), 'utf8').replace(
    /(id = "journeys\/j3-packages\.test\.ts::J3: offline[^"]*"\n)status = "incubating"/,
    '$1status = "blocking"',
  );
  expect(text).not.toBe(readFileSync(join(ROOT, 'targets.toml'), 'utf8'));
  const g = buildJ9Report([{ leg: j3!, report: j3Report({ http: 'expected' }), records: {} }], parseTargets(text));
  expect(g.verdict).toBe('fail');
  expect(g.legs[0]!.blocking_not_run).toEqual([J3_OFFLINE]);
});

// ── @thirdparty: registry code only in the isolated jobs (ADR § 7) ──────────

/**
 * Everything in `src` outside the bodies of its @thirdparty tests: the header (imports and
 * helpers), every gated test and every helper between tests. An isolated test's body runs from
 * its `test(` call to the `});` that closes it at the start of a line. Only that text may
 * touch the registry, so a helper that fetches registry code cannot hide in the header, or
 * after an isolated test, and be called from a gated one.
 */
function outsideIsolatedTests(src: string): string {
  const optsOf = (call: string) => {
    const m = /^test\(\s*(?:(['"`]).*?\1|[\w.[\]]+),\s*(\{[^}]*\}|[A-Z_]+)\s*,/.exec(call);
    if (!m) return '';
    return /^[A-Z_]+$/.test(m[2]!) ? (new RegExp(`^const ${m[2]} = (\\{[^}]*\\});`, 'm').exec(src)?.[1] ?? '') : m[2]!;
  };
  let rest = '';
  let at = 0;
  for (const m of src.matchAll(/^test\(/gm)) {
    if (m.index! < at) continue;
    const end = src.indexOf('\n});', m.index!);
    if (end < 0) throw new Error(`a test( call with no closing \`});\` at the start of a line: ${src.slice(m.index!, m.index! + 80)}`);
    if (!/['"]@thirdparty['"]/.test(optsOf(src.slice(m.index!)))) continue;
    rest += src.slice(at, m.index!);
    at = end + '\n});'.length;
  }
  // The tag constants the isolated tests name (`const ISOLATED = { tag: [...] };`) are theirs too.
  return (rest + src.slice(at)).replace(/^const [A-Z_]+ = \{ tag: \[[^\]]*\] \};$/gm, '');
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

test('no other listed test touches the registry or claims an isolated tag', () => {
  const isolated = new Set<string>(Object.values(ISOLATED_SUITES).map((s) => s.file));
  // A per-test isolated suite's directory (the adversarial layer, BT-5319) mixes isolated and
  // gated tests in one file: there everything but the @thirdparty tests' own bodies is checked.
  const perTest = new Set<string>(Object.values(ISOLATED_TEST_SUITES).map((s) => s.dir));
  for (const project of LISTED_PROJECTS) {
    for (const f of readdirSync(join(ROOT, 'tests', project)).filter((n) => n.endsWith('.test.ts'))) {
      const rel = `${project}/${f}`;
      if (isolated.has(rel)) continue;
      const file = readFileSync(join(ROOT, 'tests', rel), 'utf8');
      for (const src of perTest.has(project) ? [outsideIsolatedTests(file)] : [file]) {
        // registry code is fetched by `deps add` (or the registry/canary helpers); a test that
        // does that belongs in ISOLATED_SUITES (or is an isolated member), run only by j9.yml.
        expect(src, rel).not.toMatch(/['"]deps['"],\s*['"](add|update)['"]|lib\/(registry|canary)\.ts/);
        expect(src, rel).not.toMatch(/['"]@(thirdparty|j9|j3)['"]/);
        // ...nor any way to point the toolchain at a local registry: the env var, or the helpers
        // that build one (lib/adversarial.ts). Everything else stays inside an isolated test.
        if (perTest.has(project)) expect(src, rel).not.toMatch(/BEAMTALK_REGISTRY|localRegistry\(|bareRemote\(|registryEnv\(|indexEntry\(/);
      }
    }
  }
  expect([...isolated].every((f) => GATED_PROJECTS.some((p) => f.startsWith(`${p}/`)))).toBe(true);
});

test('targets.toml lists J3 incubating on its leg only, with the Bugs that keep it red', () => {
  const t = loadTargets();
  const j3 = t.test.filter((x) => x.id.startsWith(`${J3}::`));
  expect(j3.map((x) => x.id).sort()).toEqual([J3_HTTP, J3_OFFLINE].sort());
  for (const x of j3) {
    expect(x.status, x.id).toBe('incubating');
    expect(x.targets).toEqual(['linux-x86_64']);
    expect(x.otp).toEqual(['min']);
  }
  expect(t.j3.leg).toEqual([{ target: 'linux-x86_64', otp: 'min', cadences: ['edge-hourly', 'nightly', 'weekly'], shards: 1 }]);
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
