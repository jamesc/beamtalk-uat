// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the external-dependency classes (BT-5723): a failure to reach a
// service outside the candidate is `infra`, named; anything else keeps its class; and the README
// lists every service, each one used by a test. Hermetic.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { classify, external, EXTERNAL_SERVICES, externalFailure, looksLikeNetworkFailure, type Annotation } from '../../lib/classify.ts';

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
  ]) expect(looksLikeNetworkFailure(t), t).toBe(true);
  for (const t of [
    "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 404",
    "remote: Repository not found.\nfatal: repository 'https://github.com/x/nope.git/' not found",
    "error: package 'buccaneer' not found in the registry",
    'error[E0425]: undefined variable',
  ]) expect(looksLikeNetworkFailure(t), t).toBe(false);
});

test('every external service is in README § External dependencies, and used by a test', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = readme.split(/^## External dependencies/m)[1]?.split(/^## /m)[0] ?? '';
  expect(section, 'README has an "External dependencies" section').not.toBe('');
  const sources = files(join(ROOT, 'tests')).filter((f) => !f.includes(`${join('tests', 'harness')}`)).map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const s of Object.keys(EXTERNAL_SERVICES)) {
    expect(section, `README lists ${s}`).toContain(`\`${s}\``);
    expect(sources, `a gated or promotion test classes ${s}`).toMatch(new RegExp(`external(?:Failure)?\\(test\\.info\\(\\), '${s}'`));
  }
});
