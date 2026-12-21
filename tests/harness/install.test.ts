// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/install.ts: the channel flag J1 passes to the documented installer. Hermetic.

import { expect, test } from '@playwright/test';
import { installerFlags } from '../../lib/install.ts';

test('the installer flag follows the release channel the tag names', () => {
  expect(installerFlags('edge')).toEqual(['--edge']);
  expect(installerFlags('nightly')).toEqual(['--nightly']);
  expect(installerFlags('v0.6.0')).toEqual(['--version', 'v0.6.0']);
  expect(installerFlags('v1.2.3-rc.1')).toEqual(['--version', 'v1.2.3-rc.1']);
});

test('a tag that is not a documented channel is an error, never a guess', () => {
  expect(() => installerFlags('latest')).toThrow(/no documented install.sh channel flag/);
  expect(() => installerFlags('main')).toThrow();
  expect(() => installerFlags('')).toThrow();
  // a malformed tag must not reach install.sh as an argument
  expect(() => installerFlags('v1.2.3garbage')).toThrow();
  expect(() => installerFlags('v1.2.3 --edge')).toThrow();
});

// ── J1 on a rolling tag: a newer build than the candidate is `superseded` (BT-5499) ──────

test('supersededReason: only a rolling tag that moved, with the right asset installed, is superseded', async () => {
  const { supersededReason } = await import('../../lib/install.ts');
  const C = 'c'.repeat(64);
  const N = 'n'.repeat(64);
  const moved = { tag: 'edge', candidateSha256: C, publishedSha256: N, downloadedSha256: N, installedMatchesPublished: true };
  expect(supersededReason(moved)).toMatch(/edge release moved on/);
  expect(supersededReason({ ...moved, tag: 'nightly' })).toMatch(/nightly release moved on/);
  // A version tag is final: a mismatch there is always a real red.
  expect(supersededReason({ ...moved, tag: 'v0.6.0' })).toBeUndefined();
  // The release has not moved: install.sh installed something else than the candidate.
  expect(supersededReason({ ...moved, publishedSha256: C, downloadedSha256: C })).toBeUndefined();
  expect(supersededReason({ ...moved, publishedSha256: undefined })).toBeUndefined();
  // The asset could not be confirmed against its published sha256.
  expect(supersededReason({ ...moved, downloadedSha256: 'd'.repeat(64) })).toBeUndefined();
  expect(supersededReason({ ...moved, downloadedSha256: undefined })).toBeUndefined();
  // The installed binaries are not the published asset's (a wrong asset): a red.
  expect(supersededReason({ ...moved, installedMatchesPublished: false })).toBeUndefined();
  expect(supersededReason({ ...moved, installedMatchesPublished: undefined })).toBeUndefined();
});

test('supersededInstall: decides from the installed bytes and the release as published now (BT-5499)', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { exe, supersededInstall, RELEASES } = await import('../../lib/install.ts');
  const { sha256File } = await import('../../lib/hash.ts');

  const root = mkdtempSync(join(tmpdir(), 'btuat-superseded-'));
  const name = 'beamtalk-edge-linux-x86_64.tar.gz';
  /** A toolchain archive whose three binaries hold `body`. */
  const archive = async (label: string, body: string) => {
    const src = join(root, label);
    mkdirSync(join(src, 'beamtalk-edge', 'bin'), { recursive: true });
    for (const b of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) writeFileSync(join(src, 'beamtalk-edge', 'bin', exe(b)), `${b}:${body}`);
    const tgz = join(root, `${label}.tar.gz`);
    execFileSync('tar', ['-czf', tgz, '-C', src, 'beamtalk-edge']);
    return { tgz, sha: (await sha256File(tgz)).sha256 };
  };
  /** An install prefix whose binaries hold `body`. */
  const install = (label: string, body: string) => {
    const prefix = join(root, label);
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    for (const b of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) writeFileSync(join(prefix, 'bin', exe(b)), `${b}:${body}`);
    return prefix;
  };
  const cand = await archive('cand', 'old');
  const newer = await archive('newer', 'new');
  const candidate = (tag: string) => ({ manifest: {} as never, tag, archive: join(root, name), archiveSha256: cand.sha, installerUrl: '' });
  writeFileSync(join(root, name), await readFile(cand.tgz));

  /** Serve the release as it is published now. */
  const realFetch = globalThis.fetch;
  const serve = (published: { tgz: string; sha: string } | 'down') => {
    globalThis.fetch = (async (url: string) => {
      if (published === 'down') return new Response('', { status: 503 });
      if (url === `${RELEASES}/download/edge/${name}.sha256`) return new Response(`${published.sha}  ${name}\n`);
      if (url === `${RELEASES}/download/edge/${name}`) return new Response(await readFile(published.tgz));
      return new Response('', { status: 404 });
    }) as typeof fetch;
  };
  const tmp = (l: string) => {
    const d = join(root, `tmp-${l}`);
    mkdirSync(d, { recursive: true });
    return d;
  };
  try {
    // edge moved on and install.sh installed the newer edge: superseded.
    serve(newer);
    expect(await supersededInstall(candidate('edge'), install('p1', 'new'), tmp('1'))).toMatch(/edge release moved on/);
    // The install is the candidate: nothing to explain.
    expect(await supersededInstall(candidate('edge'), install('p2', 'old'), tmp('2'))).toBeUndefined();
    // edge moved on, but the installed bytes are neither build (a wrong asset): stays a red.
    expect(await supersededInstall(candidate('edge'), install('p3', 'other'), tmp('3'))).toBeUndefined();
    // edge did not move, yet the install differs: stays a red.
    serve(cand);
    expect(await supersededInstall(candidate('edge'), install('p4', 'new'), tmp('4'))).toBeUndefined();
    // The release cannot be read: no doubt resolved in superseded's favour.
    serve('down');
    expect(await supersededInstall(candidate('edge'), install('p5', 'new'), tmp('5'))).toBeUndefined();
    // A version tag is final.
    serve(newer);
    expect(await supersededInstall(candidate('v0.6.0'), install('p6', 'new'), tmp('6'))).toBeUndefined();

    // The sidecar is parsed as resolve parses it: an uppercase hash is the same hash,
    // a malformed one is doubt (no class).
    globalThis.fetch = (async (url: string) =>
      url.endsWith('.sha256') ? new Response(`${newer.sha.toUpperCase()}  ${name}\n`) : new Response(await readFile(newer.tgz))) as typeof fetch;
    expect(await supersededInstall(candidate('edge'), install('p7', 'new'), tmp('7'))).toMatch(/edge release moved on/);
    globalThis.fetch = (async (url: string) =>
      url.endsWith('.sha256') ? new Response('not a hash\n') : new Response(await readFile(newer.tgz))) as typeof fetch;
    expect(await supersededInstall(candidate('edge'), install('p8', 'new'), tmp('8'))).toBeUndefined();

    // A download slower than its bound is abandoned (no class), well inside the step's hang guard.
    globalThis.fetch = ((url: string, init?: RequestInit) =>
      url.endsWith('.sha256')
        ? Promise.resolve(new Response(`${newer.sha}  ${name}\n`))
        : new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
    const t0 = Date.now();
    expect(await supersededInstall(candidate('edge'), install('p9', 'new'), tmp('9'), { sidecar: 200, archive: 200 })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5_000);

    // A stray top-level entry next to the archive's directory (macOS AppleDouble) is not taken for it.
    serve(newer);
    const stray = await (async () => {
      const src = join(root, 'stray');
      mkdirSync(join(src, 'beamtalk-edge', 'bin'), { recursive: true });
      for (const b of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) writeFileSync(join(src, 'beamtalk-edge', 'bin', exe(b)), `${b}:new`);
      writeFileSync(join(src, '._beamtalk-edge'), 'appledouble');
      const tgz = join(root, 'stray.tar.gz');
      execFileSync('tar', ['-czf', tgz, '-C', src, '._beamtalk-edge', 'beamtalk-edge']);
      return { tgz, sha: (await sha256File(tgz)).sha256 };
    })();
    serve(stray);
    expect(await supersededInstall(candidate('edge'), install('p10', 'new'), tmp('10'))).toMatch(/edge release moved on/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('J1 classes a newer rolling install superseded before it asserts the bytes, and keeps the assertion (BT-5499)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const step = /uat\.step\('the installed bytes are the archive the payload vouches for'[\s\S]*?\n {2}\}\);/.exec(src)?.[0] ?? '';
  expect(step).toMatch(
    /const superseded = await supersededInstall\(cand, prefix, uat\.env\.tmp\);\s*if \(superseded\) \{\s*annotateFailureClass\(test\.info\(\), 'superseded'\);/,
  );
  // The assertion itself is unchanged, and comes after the classification.
  const cls = step.indexOf('supersededInstall(');
  const assertion = step.indexOf("expect((await sha256File(installed)).sha256, `${bin} differs from the verified archive`).toBe(want);");
  expect(cls).toBeGreaterThan(0);
  expect(assertion).toBeGreaterThan(cls);
});

test('J8 classes a newer rolling install superseded before it asserts the bytes, and keeps the assertion (BT-5499)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j8-upgrade.test.ts'), 'utf8');
  const step = /uat\.step\('3\. the installed toolchain is now the candidate, byte for byte'[\s\S]*?\n {2}\}\);/.exec(src)?.[0] ?? '';
  expect(step).toMatch(
    /const superseded = await supersededInstall\(cand, tool\.prefix, uat\.env\.tmp\);\s*if \(superseded\) \{\s*annotateFailureClass\(test\.info\(\), 'superseded'\);/,
  );
  // The assertion is unchanged and comes after the classification.
  const cls = step.indexOf('supersededInstall(');
  const assertion = step.indexOf("await expectInstalledFrom(uat, candArchive, tool.prefix, 'candidate');");
  expect(cls).toBeGreaterThan(0);
  expect(assertion).toBeGreaterThan(cls);
  expect(src).toContain("expect((await sha256File(at)).sha256, `${b} must be the ${label} archive's`).toBe(want);");
});

test('reclassAfterSuperseded overrides only superseded, so a later red files (BT-5499)', async () => {
  const { annotateFailureClass, classify, reclassAfterSuperseded } = await import('../../lib/classify.ts');
  const info = (...cls: string[]) => ({ annotations: cls.map((c) => ({ type: 'failure-class', description: c })) });
  const sup = info('superseded');
  reclassAfterSuperseded(sup);
  expect(classify(sup.annotations)).toBe('toolchain');
  const supDocs = info('superseded');
  reclassAfterSuperseded(supDocs, 'docs');
  expect(classify(supDocs.annotations)).toBe('docs');
  for (const c of ['performance', 'infra', 'docs', 'harness']) {
    const other = info(c);
    reclassAfterSuperseded(other);
    expect(classify(other.annotations), c).toBe(c);
  }
  const none = info();
  reclassAfterSuperseded(none);
  expect(none.annotations).toEqual([]);
  // A superseded class set again AFTER the override wins again: the helper changes nothing else.
  const later = info('superseded');
  reclassAfterSuperseded(later);
  annotateFailureClass(later, 'superseded');
  expect(classify(later.annotations)).toBe('superseded');
});

test('fetchReleaseAsset: a transient failure on a rolling tag is infra; a persistent 404 or a version tag keeps the default; no retry (BT-5586)', async () => {
  const { fetchReleaseAsset, RELEASES, transientStatus } = await import('../../lib/install.ts');
  const { classify } = await import('../../lib/classify.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'btuat-fetch-'));
  const realFetch = globalThis.fetch;
  const fast = { fetchMs: 500, probeDelayMs: 10, probeMs: 500 };
  const url = (tag: string) => `${RELEASES}/download/${tag}/install.sh`;
  /** A response with any status (a real Response refuses statuses outside 200-599). */
  const status = (n: number) => ({ ok: n >= 200 && n < 300, status: n, arrayBuffer: async () => new ArrayBuffer(0) }) as unknown as Response;
  let gets = 0;
  let heads = 0;
  /** GET answers `get`; the later HEAD probe answers `head`. */
  const serve = (get: () => Promise<Response> | Response, head: () => Promise<Response> | Response = () => status(404)) => {
    gets = 0;
    heads = 0;
    globalThis.fetch = (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        heads++;
        return head();
      }
      gets++;
      return get();
    }) as typeof fetch;
  };
  const info = () => ({ annotations: [] as { type: string; description?: string }[] });
  try {
    expect(transientStatus(undefined)).toBe(true);
    expect(transientStatus(503)).toBe(true);
    expect(transientStatus(429)).toBe(true);
    expect(transientStatus(618)).toBe(true);
    expect(transientStatus(404)).toBe('probe');
    expect(transientStatus(403)).toBe('probe');

    // A non-standard status (an arbitrary one here; the run that motivated this got 618): infra, no probe.
    serve(() => status(618));
    const odd = info();
    await expect(fetchReleaseAsset(odd, 'edge', url('edge'), join(dir, 'a'), fast)).rejects.toThrow(/: 618$/);
    expect(classify(odd.annotations)).toBe('infra');
    expect([gets, heads], 'one GET, no retry, no probe').toEqual([1, 0]);

    // 5xx on nightly: infra.
    serve(() => status(503));
    const five = info();
    await expect(fetchReleaseAsset(five, 'nightly', url('nightly'), join(dir, 'b'), fast)).rejects.toThrow(/503/);
    expect(classify(five.annotations)).toBe('infra');

    // A network error, or a stall cut off by the bound: infra.
    serve(() => Promise.reject(new TypeError('fetch failed')));
    const net = info();
    await expect(fetchReleaseAsset(net, 'edge', url('edge'), join(dir, 'c'), fast)).rejects.toThrow(/fetch failed/);
    expect(classify(net.annotations)).toBe('infra');
    globalThis.fetch = ((_u: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
    const stall = info();
    const t0 = Date.now();
    await expect(fetchReleaseAsset(stall, 'edge', url('edge'), join(dir, 'd'), fast)).rejects.toThrow(/GET/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(classify(stall.annotations)).toBe('infra');

    // A 404 mid-republish: the asset is back when probed, so it was transient (infra).
    serve(() => status(404), () => status(200));
    const back = info();
    await expect(fetchReleaseAsset(back, 'edge', url('edge'), join(dir, 'e'), fast)).rejects.toThrow(/404/);
    expect(classify(back.annotations)).toBe('infra');
    expect([gets, heads], 'one GET and one probe; the GET is not retried').toEqual([1, 1]);

    // A 404 that persists (the release stopped publishing the asset): a real red, default class.
    serve(() => status(404), () => status(404));
    const gone = info();
    await expect(fetchReleaseAsset(gone, 'edge', url('edge'), join(dir, 'f'), fast)).rejects.toThrow(/404/);
    expect(gone.annotations).toEqual([]);
    expect(classify(gone.annotations)).toBe('toolchain');

    // A version tag is final: any failure keeps the default class, and nothing is probed.
    serve(() => status(503), () => status(200));
    const pinned = info();
    await expect(fetchReleaseAsset(pinned, 'v0.6.0', url('v0.6.0'), join(dir, 'g'), fast)).rejects.toThrow(/503/);
    expect(pinned.annotations).toEqual([]);
    expect(heads).toBe(0);

    // The headers say 200 but the body fails mid-download: a network error, infra.
    serve(() => ({ ok: true, status: 200, arrayBuffer: () => Promise.reject(new TypeError('terminated')) }) as unknown as Response);
    const reset = info();
    await expect(fetchReleaseAsset(reset, 'edge', url('edge'), join(dir, 'i'), fast)).rejects.toThrow(/terminated/);
    expect(classify(reset.annotations)).toBe('infra');

    // Two calls in one step (install.sh, then .sha256) set their class before the 60 s hang guard:
    // a slow success then a probed failure, at the default bounds.
    const { RELEASE_FETCH } = await import('../../lib/install.ts');
    expect(RELEASE_FETCH.fetchMs + (RELEASE_FETCH.fetchMs + RELEASE_FETCH.probeDelayMs + RELEASE_FETCH.probeMs)).toBeLessThanOrEqual(40_000);

    // Success writes the asset and adds no class.
    serve(() => new Response('#!/bin/sh\n'));
    const ok = info();
    await fetchReleaseAsset(ok, 'edge', url('edge'), join(dir, 'h'), fast);
    expect(ok.annotations).toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchReleaseAsset retries a 403/404/429/5xx on a rolling tag, bounded and logged; a version tag is not retried (BT-6562)', async () => {
  const { fetchReleaseAsset, RELEASES, RELEASE_FETCH, retryableStatus } = await import('../../lib/install.ts');
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'btuat-retry-'));
  const realFetch = globalThis.fetch;
  const realErr = console.error;
  const logs: string[] = [];
  console.error = (...a: unknown[]) => void logs.push(a.join(' '));
  const limits = { fetchMs: 500, probeDelayMs: 10, probeMs: 500, retryDelaysMs: [5, 5], retryBudgetMs: 1_000 };
  const url = (tag: string) => `${RELEASES}/download/${tag}/install.sh`;
  const info = () => ({ annotations: [] as { type: string; description?: string }[] });
  let gets = 0;
  const serve = (answers: (() => Response)[]) => {
    gets = 0;
    globalThis.fetch = (async (_u: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response('', { status: 404 });
      return answers[Math.min(gets++, answers.length - 1)]!();
    }) as typeof fetch;
  };
  try {
    for (const s of [403, 404, 429, 500, 503]) expect(retryableStatus(s)).toBe(true);
    for (const s of [200, 301, 400, 401, 410]) expect(retryableStatus(s)).toBe(false);

    // 403 twice, then the asset: written, no class, each retry logged.
    serve([() => new Response('', { status: 403 }), () => new Response('', { status: 403 }), () => new Response('#!/bin/sh\n')]);
    const ok = info();
    await fetchReleaseAsset(ok, 'edge', url('edge'), join(dir, 'a'), limits);
    expect(gets).toBe(3);
    expect(ok.annotations).toEqual([]);
    expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('#!/bin/sh\n');
    expect(logs.filter((l) => /answered 403; retrying/.test(l))).toHaveLength(2);

    // A persistent 403: three GETs, then the unchanged error; the status, retry-after,
    // x-ratelimit-* and the first 200 bytes of the body are logged.
    logs.length = 0;
    serve([() => new Response('x'.repeat(500), { status: 403, headers: { 'retry-after': '60', 'x-ratelimit-remaining': '0', 'x-other': 'no' } })]);
    await expect(fetchReleaseAsset(info(), 'edge', url('edge'), join(dir, 'b'), limits)).rejects.toThrow(/install\.sh: 403$/);
    expect(gets).toBe(3);
    const failed = logs.find((l) => /failed: status=403/.test(l)) ?? '';
    expect(failed).toContain('retry-after=60');
    expect(failed).toContain('x-ratelimit-remaining=0');
    expect(failed).not.toContain('x-other');
    expect(failed).toContain('x'.repeat(200));
    expect(failed).not.toContain('x'.repeat(201));

    // The budget bounds the retries: a wait that would end past it is not started.
    serve([() => new Response('', { status: 403 })]);
    await expect(fetchReleaseAsset(info(), 'edge', url('edge'), join(dir, 'c'), { ...limits, retryBudgetMs: 7 })).rejects.toThrow(/403/);
    expect(gets).toBe(2);

    // Not retried: a version tag, a 401/410, and a limits object with no retry delays.
    serve([() => new Response('', { status: 403 })]);
    await expect(fetchReleaseAsset(info(), 'v0.6.0', url('v0.6.0'), join(dir, 'd'), limits)).rejects.toThrow(/403/);
    expect(gets).toBe(1);
    serve([() => new Response('', { status: 410 })]);
    await expect(fetchReleaseAsset(info(), 'edge', url('edge'), join(dir, 'e'), limits)).rejects.toThrow(/410/);
    expect(gets).toBe(1);

    // At the default bounds, J1's two fetches (a slow success, then a retried and probed
    // failure) end inside the step's 60 s hang guard; nothing here widens it.
    // The retry budget is shared by the test's calls, so the last retry GET ends by
    // retryBudgetMs + fetchMs; then either one more GET plus supersededInstaller's GET, or a
    // failed GET plus its probe.
    const d = RELEASE_FETCH;
    const lastRetryEnds = d.retryBudgetMs + d.fetchMs;
    expect(lastRetryEnds + 2 * d.fetchMs).toBeLessThanOrEqual(58_000);
    expect(lastRetryEnds + d.fetchMs + d.probeDelayMs + d.probeMs).toBeLessThanOrEqual(58_000);

    // Two fetches of one test (install.sh, then its .sha256) share one budget: once the first
    // spent it, the second is not retried.
    const shared = info();
    serve([() => new Response('', { status: 403 })]);
    await expect(fetchReleaseAsset(shared, 'edge', url('edge'), join(dir, 'f'), { ...limits, retryDelaysMs: [5, 5], retryBudgetMs: 12 })).rejects.toThrow(/403/);
    const first = gets;
    expect(first).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 20));
    await expect(fetchReleaseAsset(shared, 'edge', url('edge'), join(dir, 'g'), { ...limits, retryDelaysMs: [5, 5], retryBudgetMs: 12 })).rejects.toThrow(/403/);
    expect(gets - first, 'the second call made one GET and no retry').toBe(1);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realErr;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J1 fetches install.sh and its .sha256 through fetchReleaseAsset with the candidate tag (BT-5586)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const fn = /async function getInstaller\([\s\S]*?\n\}/.exec(src)?.[0] ?? '';
  expect(fn).toContain('await fetchReleaseAsset(test.info(), tag, url, dest);');
  expect(fn).toContain('await fetchReleaseAsset(test.info(), tag, `${url}.sha256`, sums);');
  expect(fn).not.toMatch(/\bfetchAsset\(/);
  expect(src.match(/getInstaller\(uat, cand\.tag, /g)).toHaveLength(2);
});

// ── BT-5589: J1's install.sh vs a .sha256 fetched after a republish ──────────────────

test('supersededInstallerReason: only a consistent newer publish of a rolling tag is superseded (BT-5589)', async () => {
  const { supersededInstallerReason } = await import('../../lib/install.ts');
  const C = 'c'.repeat(64);
  const N = 'n'.repeat(64);
  const moved = { tag: 'edge', installerSha256: C, candidateSha256: C, candidateSidecarSha256: C, publishedSha256: N, nowSha256: N };
  expect(supersededInstallerReason(moved)).toMatch(/edge release moved on/);
  // The candidate's own pair never agreed (a broken publish), or there is no proof it did: a red.
  expect(supersededInstallerReason({ ...moved, candidateSidecarSha256: 'w'.repeat(64) })).toBeUndefined();
  expect(supersededInstallerReason({ ...moved, candidateSidecarSha256: undefined })).toBeUndefined();
  expect(supersededInstallerReason({ ...moved, tag: 'v0.6.0' })).toBeUndefined();
  // The install.sh J1 checked is not the candidate's (a corrupted copy): a red.
  expect(supersededInstallerReason({ ...moved, installerSha256: 'x'.repeat(64) })).toBeUndefined();
  // No verified candidate hash to compare with: doubt, no class.
  expect(supersededInstallerReason({ ...moved, candidateSha256: undefined })).toBeUndefined();
  // The release did not move, yet they differ: a red.
  expect(supersededInstallerReason({ ...moved, publishedSha256: C })).toBeUndefined();
  // The newer publish is itself broken (install.sh does not match its .sha256): a red.
  expect(supersededInstallerReason({ ...moved, nowSha256: 'b'.repeat(64) })).toBeUndefined();
  expect(supersededInstallerReason({ ...moved, nowSha256: undefined })).toBeUndefined();
});

test('supersededInstaller: decides from install.sh as published now, bounded, never throws (BT-5589)', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { supersededInstaller, RELEASES } = await import('../../lib/install.ts');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const dir = mkdtempSync(join(tmpdir(), 'btuat-inst-sup-'));
  const realFetch = globalThis.fetch;
  const url = `${RELEASES}/download/edge/install.sh`;
  const OLD = '#!/bin/sh\n# old\n';
  const NEW = '#!/bin/sh\n# new\n';
  const local = join(dir, 'install.sh');
  writeFileSync(local, OLD);
  let calls = 0;
  const serve = (body: string | 'down' | 'hang') => {
    calls = 0;
    globalThis.fetch = ((_u: string, init?: RequestInit) => {
      calls++;
      if (body === 'down') return Promise.resolve(new Response('', { status: 503 }));
      if (body === 'hang') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
      return Promise.resolve(new Response(body));
    }) as typeof fetch;
  };
  const cand = { sha256: sha(OLD), sidecarSha256: sha(OLD) };
  try {
    // edge republished: the candidate's install.sh vs the new .sha256, and the new install.sh matches it.
    serve(NEW);
    expect(await supersededInstaller('edge', local, cand, sha(NEW), url, dir)).toMatch(/edge release moved on/);
    // They match: nothing to explain (and nothing is fetched).
    serve('down');
    expect(await supersededInstaller('edge', local, cand, sha(OLD), url, dir)).toBeUndefined();
    expect(calls, 'a green J1 downloads nothing more').toBe(0);
    // An uppercase .sha256 is the same hash.
    serve(NEW);
    expect(await supersededInstaller('edge', local, cand, sha(NEW).toUpperCase(), url, dir)).toMatch(/edge release moved on/);
    // No proof the candidate's pair agreed: no class.
    expect(await supersededInstaller('edge', local, { sha256: sha(OLD) }, sha(NEW), url, dir)).toBeUndefined();
    // The published install.sh does not match its own .sha256: a red.
    serve('#!/bin/sh\n# something else\n');
    expect(await supersededInstaller('edge', local, cand, sha(NEW), url, dir)).toBeUndefined();
    // The release cannot be read, or stalls past the bound: doubt, no class.
    serve('down');
    expect(await supersededInstaller('edge', local, cand, sha(NEW), url, dir)).toBeUndefined();
    serve('hang');
    const t0 = Date.now();
    expect(await supersededInstaller('edge', local, cand, sha(NEW), url, dir, { archive: 200 })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5_000);
    // A version tag is final.
    serve(NEW);
    expect(await supersededInstaller('v0.6.0', local, cand, sha(NEW), url, dir)).toBeUndefined();
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J1 classes a proved newer install.sh publish superseded before its unchanged sha256 assertion (BT-5589)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const fn = /async function getInstaller\([\s\S]*?\n\}/.exec(src)?.[0] ?? '';
  const cls = fn.indexOf('await supersededInstaller(tag, dest, candidate, ');
  const assertion = fn.indexOf("expect((await sha256File(dest)).sha256, 'install.sh must match its published .sha256').toBe(want);");
  expect(cls).toBeGreaterThan(0);
  expect(assertion).toBeGreaterThan(cls);
  expect(fn).toMatch(/if \(superseded\) \{\s*annotateFailureClass\(test\.info\(\), 'superseded'\);/);
  // Both callers pass the candidate's install.sh hash as resolve verified it.
  expect(src.match(/await candidateInstaller\(cand\)\)/g)).toHaveLength(2);
});

test('candidateInstaller: only what resolve verified counts as proof (BT-5589)', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { candidateInstaller } = await import('../../lib/install.ts');
  const dir = mkdtempSync(join(tmpdir(), 'btuat-cand-inst-'));
  mkdirSync(join(dir, 'assets'));
  const H = 'a'.repeat(64);
  writeFileSync(join(dir, 'assets', 'install.sh.sha256'), `${H.toUpperCase()}  install.sh\n`);
  const prev = process.env.BEAMTALK_UAT_ARTIFACT_DIR;
  process.env.BEAMTALK_UAT_ARTIFACT_DIR = dir;
  const cand = (assets: Record<string, { sha256: string; size: number }>, unverified: string[] = []) =>
    ({ manifest: { assets, unverified } as never, tag: 'edge', archive: '', archiveSha256: '', installerUrl: '' });
  try {
    const both = { 'install.sh': { sha256: H, size: 1 }, 'install.sh.sha256': { sha256: 'f'.repeat(64), size: 1 } };
    expect(await candidateInstaller(cand(both))).toEqual({ sha256: H, sidecarSha256: H });
    // Unverified at resolve (no digest, no sidecar): no proof.
    expect(await candidateInstaller(cand(both, ['install.sh']))).toEqual({ sidecarSha256: H });
    expect(await candidateInstaller(cand(both, ['install.sh.sha256']))).toEqual({ sha256: H });
    // Not listed in the payload at all (a selector run): no proof.
    expect(await candidateInstaller(cand({}))).toEqual({});
    // A malformed sidecar: no proof.
    writeFileSync(join(dir, 'assets', 'install.sh.sha256'), 'not a hash\n');
    expect(await candidateInstaller(cand(both))).toEqual({ sha256: H });
  } finally {
    if (prev === undefined) delete process.env.BEAMTALK_UAT_ARTIFACT_DIR;
    else process.env.BEAMTALK_UAT_ARTIFACT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
