// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the external-dependency classes (BT-5723): a failure to reach a
// service outside the candidate is `infra`, named; anything else keeps its class; and the README
// lists every service, each one used by a test. Hermetic.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { classify, external, EXTERNAL_SERVICES, externalFailure, externalGitFailure, fetchExternalAsset, FAILURE_CLASS_ANNOTATION, hostReachable, looksLikeNetworkFailure, type Annotation } from '../../lib/classify.ts';
import { runVerdict } from '../../lib/gate-result.ts';
import { buildJ9Report, J9_CONSUMER_TAG } from '../../lib/j9-report.ts';
import { buildJ9Matrix } from '../../lib/resolve.ts';
import { loadTargets, parseTargets } from '../../lib/targets.ts';
import type { Manifest } from '../../schemas/index.ts';

const ROOT = join(import.meta.dirname, '..', '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('external() classes a failure infra, names the service, and rethrows it unchanged', async () => {
  const info = { annotations: [] as Annotation[] };
  const boom = new Error('getaddrinfo ENOTFOUND update.code.visualstudio.com');
  await expect(external(info, 'vscode-download', () => Promise.reject(boom))).rejects.toBe(boom);
  expect(classify(info.annotations)).toBe('infra');
  expect(info.annotations).toContainEqual({ type: 'external', description: 'vscode-download' });
});

test('external() on success sets no class; externalFailure sets infra', async () => {
  const ok = { annotations: [] as Annotation[] };
  expect(await external(ok, 'ghcr', async () => 42)).toBe(42);
  expect(ok.annotations).toEqual([]);
  expect(classify(ok.annotations)).toBe('toolchain');
  const failed = { annotations: [] as Annotation[] };
  externalFailure(failed, 'registry-index');
  expect(classify(failed.annotations)).toBe('infra');
});

test('looksLikeNetworkFailure: the network failing is, an answer from the service is not', () => {
  for (const t of [
    "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com",
    "fatal: unable to access 'https://github.com/x/y.git/': Failed to connect to github.com port 443 after 130 ms: Connection refused",
    'error: RPC failed; curl 56 GnuTLS recv error (-9): A TLS packet with unexpected length was received.\nfatal: early EOF',
    "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 502",
    'Error: connection reset by peer',
    "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 429",
    'Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host',
    'Error response from daemon: Head "https://ghcr.io/v2/x/manifests/sha256:ab": net/http: TLS handshake timeout',
    'toomanyrequests: retry later',
  ]) expect(looksLikeNetworkFailure(t), t).toBe(true);
  for (const t of [
    "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 404",
    "remote: Repository not found.\nfatal: repository 'https://github.com/x/nope.git/' not found",
    "error: package 'buccaneer' not found in the registry",
    'error[E0425]: undefined variable',
    // Answers from a registry: the candidate's image is not there, not public, or not for this platform.
    'Error response from daemon: manifest unknown',
    'Error response from daemon: unauthorized: authentication required',
    'no matching manifest for linux/amd64 in the manifest list entries',
    // The candidate's own TLS failing (a broken CA store) is not, by text alone, an outage.
    'error: TLS handshake failed: invalid peer certificate: UnknownIssuer',
  ]) expect(looksLikeNetworkFailure(t), t).toBe(false);
});

test('every external service is in README § External dependencies, and used by a test', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = readme.split(/^## External dependencies/m)[1]?.split(/^## /m)[0] ?? '';
  expect(section, 'README has an "External dependencies" section').not.toBe('');
  const sources = files(join(ROOT, 'tests')).filter((f) => !f.includes(`${join('tests', 'harness')}`)).map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const s of Object.keys(EXTERNAL_SERVICES)) {
    expect(section, `README lists ${s}`).toContain(`\`${s}\``);
    expect(sources, `a gated or promotion test classes ${s}`).toMatch(new RegExp(`(?:external|externalFailure|externalGitFailure|fetchExternalAsset)\\(test\\.info\\(\\), '${s}'`));
  }
});

/** A local server answering each path with the status in it (`/404`, `/503`), or 200 with a body. */
async function server(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    const status = Number(req.url?.slice(1)) || 200;
    res.writeHead(status).end(status === 200 ? 'asset bytes' : '');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(() => r())) };
}

test('fetchExternalAsset: no answer, a 5xx, a 408 or a 429 is infra; a 404 is an answer; a 200 writes the file', async () => {
  const s = await server();
  const dir = mkdtempSync(join(tmpdir(), 'btuat-external-'));
  try {
    const fetchWith = async (path: string) => {
      const info = { annotations: [] as Annotation[] };
      const dest = join(dir, path.replace(/\W/g, '_') || 'ok');
      const err = await fetchExternalAsset(info, 'github-previous-release', `${s.url}${path}`, dest, 5_000).then(() => undefined, (e: Error) => e);
      return { cls: classify(info.annotations), err, dest };
    };
    const ok = await fetchWith('/');
    expect(ok.err).toBeUndefined();
    expect(readFileSync(ok.dest, 'utf8')).toBe('asset bytes');
    expect(ok.cls).toBe('toolchain'); // nothing was set
    for (const p of ['/503', '/502', '/408', '/429']) {
      const r = await fetchWith(p);
      expect(r.err?.message, p).toMatch(new RegExp(`GET .*${p}: ${p.slice(1)}`));
      expect(r.cls, p).toBe('infra');
    }
    const missing = await fetchWith('/404');
    expect(missing.err?.message).toMatch(/: 404$/);
    expect(missing.cls, 'a 404 is an answer, not an outage').toBe('toolchain');
    expect(existsSync(missing.dest)).toBe(false);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
  // Nothing listening any more: no answer at all.
  const info = { annotations: [] as Annotation[] };
  await expect(fetchExternalAsset(info, 'github-previous-release', `${s.url}/`, join(tmpdir(), 'btuat-never'), 5_000)).rejects.toThrow(/GET /);
  expect(classify(info.annotations)).toBe('infra');
});

test('hostReachable: an answer below 500 is reachable; a 5xx or no answer is not', async () => {
  const s = await server();
  try {
    expect(await hostReachable(`${s.url}/404`, 5_000)).toBe(true);
    expect(await hostReachable(`${s.url}/`, 5_000)).toBe(true);
    expect(await hostReachable(`${s.url}/503`, 5_000)).toBe(false);
  } finally {
    await s.close();
  }
  expect(await hostReachable(`${s.url}/`, 5_000)).toBe(false);
});

// ── J9's registry index (the one blocking test this touches): owner condition on #124 ──────

const J9 = join(ROOT, 'tests', 'journeys', 'j9-canaries.test.ts');

test('externalGitFailure: infra only for the network (DNS, connect, timeout, 5xx); a git error that is an answer keeps its class', () => {
  const cases: [string, { code: number | null; timedOut: boolean; stderr: string }, boolean][] = [
    ['DNS', { code: 128, timedOut: false, stderr: "fatal: unable to access 'https://github.com/jamesc/beamtalk-registry.git/': Could not resolve host: github.com" }, true],
    ['connect', { code: 128, timedOut: false, stderr: "fatal: unable to access 'https://github.com/jamesc/beamtalk-registry.git/': Failed to connect to github.com port 443: Connection refused" }, true],
    ['5xx', { code: 128, timedOut: false, stderr: "fatal: unable to access 'https://github.com/jamesc/beamtalk-registry.git/': The requested URL returned error: 503" }, true],
    ['timeout', { code: null, timedOut: true, stderr: '' }, true],
    ['a pinned ref the remote no longer has', { code: 128, timedOut: false, stderr: 'fatal: couldn\'t find remote ref 0123456789abcdef0123456789abcdef01234567' }, false],
    ['a stale cache', { code: 128, timedOut: false, stderr: "fatal: destination path 'registry' already exists and is not an empty directory." }, false],
    ['a 404 (an answer)', { code: 128, timedOut: false, stderr: "fatal: unable to access 'https://github.com/x/nope.git/': The requested URL returned error: 404" }, false],
    ['success', { code: 0, timedOut: false, stderr: '' }, false],
  ];
  for (const [what, r, infra] of cases) {
    const info = { annotations: [] as Annotation[] };
    expect(externalGitFailure(info, 'registry-index', r), what).toBe(infra);
    expect(classify(info.annotations), what).toBe(infra ? 'infra' : 'toolchain');
  }
});

test('J9 classes infra ONLY on the harness\'s own git clone/fetch of the registry index, never on anything beamtalk runs', () => {
  const src = readFileSync(J9, 'utf8');
  const start = src.indexOf('async function indexCheckout(');
  expect(start, 'indexCheckout is where J9 reads the index').toBeGreaterThan(0);
  const body = src.slice(start, src.indexOf('\n}\n', start));
  // Every external classification in the file is in indexCheckout...
  const calls = (text: string) => [...text.matchAll(/\b(external|externalFailure|externalGitFailure|fetchExternalAsset|annotateFailureClass|provisioning)\(/g)].length;
  expect(calls(src), 'external/infra classifications in j9-canaries.test.ts').toBe(2);
  expect(calls(body), 'all of them inside indexCheckout').toBe(2);
  // ...whose only runner is the harness's own git, never the toolchain...
  expect(body).toMatch(/const git = \(args: string\[\]\) => uat\.run\('git', /);
  expect(body).not.toMatch(/uat\.bt\(|toolchain\.bin|beamtalk/);
  // ...and each classifies the result of that git: the clone, and the fetch of the pinned commit.
  expect(body).toMatch(/const r = await git\(\['clone'[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*externalGitFailure\(test\.info\(\), 'registry-index', r\);/);
  expect(body).toMatch(/const f = await git\(\['-C', dir, 'fetch'[^\n]*\n\s*externalGitFailure\(test\.info\(\), 'registry-index', f\);/);
});

/** A J9 leg's report where the latest-tag consumer test is red, with `cls` as its failure class (or none). */
function j9ConsumerRed(cls?: string): string {
  const red = { status: 'unexpected', annotations: cls ? [{ type: FAILURE_CLASS_ANNOTATION, description: cls }] : [] };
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
                tests: [ref === 'latest tag' && t.startsWith('consumer') ? red : { status: 'expected' }],
              })),
            })),
          },
        ],
      },
    ],
  });
}

test('a BLOCKING J9 latest-tag red is a gate failure whatever its class: an infra index fetch never makes it inconclusive', () => {
  // The latest-tag consumer test as blocking (it is the blocking-set member; graduated or not).
  const blocking = parseTargets(
    readFileSync(join(ROOT, 'targets.toml'), 'utf8').replace(
      /(id = "journeys\/j9-canaries\.test\.ts::J9 canaries › latest tag › consumer: build and test"\n)status = "incubating"/,
      '$1status = "blocking"',
    ),
  );
  expect(blocking.test.find((t) => t.id === J9_CONSUMER_TAG)?.status).toBe('blocking');
  const m = { toolchains: { 'linux-x86_64': 'beamtalk-1-linux-x86_64.tar.gz' }, otp: { 'min-major': 27, 'max-major': 28 } } as unknown as Manifest;
  const legs = buildJ9Matrix(m, 'edge-hourly').filter((l) => l.suite === 'j9');
  for (const cls of [undefined, 'toolchain', 'infra']) {
    const inputs = legs.map((leg, k) => ({ leg, report: k === 0 ? j9ConsumerRed(cls) : j9ConsumerRed('none-red').replace('"unexpected"', '"expected"'), records: {} }));
    const r = buildJ9Report(inputs, blocking);
    expect(r.legs[0]!.blocking_failures, String(cls)).toEqual([J9_CONSUMER_TAG]);
    expect(r.verdict, `J9 verdict with the red classed ${cls ?? '(none)'}`).toBe('fail');
    // ...and the gate's result reads that verdict as a failure, never inconclusive.
    expect(runVerdict({ resolve: 'success', planned: [], found: [], j9: { job: 'success', verdict: r.verdict } }).result, String(cls)).toBe('failure');
  }
  // The incubating state of today (BT-5723 does not change it) is unaffected.
  expect(loadTargets().test.find((t) => t.id === J9_CONSUMER_TAG)).toBeDefined();
});
