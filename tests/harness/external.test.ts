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
import { classify, external, EXTERNAL_SERVICES, externalFailure, fetchExternalAsset, hostReachable, looksLikeNetworkFailure, type Annotation } from '../../lib/classify.ts';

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
    expect(sources, `a gated or promotion test classes ${s}`).toMatch(new RegExp(`(?:external|externalFailure|fetchExternalAsset)\\(test\\.info\\(\\), '${s}'`));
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
