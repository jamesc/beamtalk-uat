// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/upgrade.ts (BT-5324, J8): which published release is the previous release of a
// candidate (from the releases/latest redirect, or the releases listing for the weekly run);
// the pinning override; which failures are infra; and the archive names a tagged release
// publishes. Hermetic: GitHub is a fake fetch.

import { expect, test } from '@playwright/test';
import {
  archiveName,
  buildSha,
  compareSemver,
  findPreviousRelease,
  latestStableTag,
  listReleases,
  parseSemver,
  previousRelease,
  ReleaseLookupError,
  type PublishedRelease,
} from '../../lib/upgrade.ts';

const rel = (tag: string, prerelease = false, draft = false): PublishedRelease => ({ tag, prerelease, draft });

// What jamesc/beamtalk's listing looks like: rolling pre-releases, tagged releases (one a
// pre-release candidate), a draft, and tags that are not vX.Y.Z.
const LISTING = [rel('edge', true), rel('nightly', true), rel('v0.7.0', true), rel('v0.6.0'), rel('v0.5.0'), rel('v0.10.0', false, true), rel('v0.4.0'), rel('v0.4.1-rc.1'), rel('legacy')];

test('semver: parse and precedence (numeric parts, pre-releases before their release)', () => {
  expect(parseSemver('v0.6.0')).toEqual({ major: 0, minor: 6, patch: 0, pre: undefined });
  expect(parseSemver('0.6.0-edge+623b395')).toEqual({ major: 0, minor: 6, patch: 0, pre: 'edge' });
  expect(parseSemver('edge')).toBeUndefined();
  const cmp = (a: string, b: string) => Math.sign(compareSemver(parseSemver(a)!, parseSemver(b)!));
  expect(cmp('v0.10.0', 'v0.9.0')).toBe(1); // numeric, not lexical
  expect(cmp('v0.6.0-edge', 'v0.6.0')).toBe(-1);
  expect(cmp('v1.0.0-rc.2', 'v1.0.0-rc.10')).toBe(-1);
  expect(cmp('v1.0.0-alpha', 'v1.0.0-alpha.1')).toBe(-1);
  expect(cmp('v1.0.0-1', 'v1.0.0-alpha')).toBe(-1); // numeric identifiers sort before alphanumeric
  expect(cmp('v0.6.0+a', 'v0.6.0+b')).toBe(0); // build metadata does not count
});

test('a rolling candidate upgrades from the newest stable release', () => {
  expect(previousRelease({ channel: 'edge', tag: 'edge', version: '0.6.0-edge+623b395' }, LISTING)).toBe('v0.6.0');
  expect(previousRelease({ channel: 'nightly', tag: 'nightly', version: '0.6.0-dev' }, LISTING)).toBe('v0.6.0');
});

test('a tagged candidate upgrades from the newest stable release older than it', () => {
  // The release candidate v0.7.0 (still a pre-release): users have v0.6.0.
  expect(previousRelease({ channel: 'release', tag: 'v0.7.0', version: '0.7.0' }, LISTING)).toBe('v0.6.0');
  // The weekly run on `latest` (v0.6.0 itself): the one before it, never itself.
  expect(previousRelease({ channel: 'release', tag: 'v0.6.0', version: '0.6.0' }, LISTING)).toBe('v0.5.0');
  // Drafts, pre-releases and non-vX.Y.Z tags are never "the previous release".
  expect(previousRelease({ channel: 'release', tag: 'v0.11.0', version: '0.11.0' }, LISTING)).toBe('v0.6.0');
  // A first release has nothing to upgrade from.
  expect(previousRelease({ channel: 'release', tag: 'v0.4.0', version: '0.4.0' }, LISTING)).toBeUndefined();
  expect(previousRelease({ channel: 'edge', tag: 'edge', version: '0.1.0-edge' }, [rel('edge', true)])).toBeUndefined();
});

test('a tagged candidate without a semver version is an error, not a guess', () => {
  expect(() => previousRelease({ channel: 'release', tag: 'latest', version: 'latest' }, LISTING)).toThrow(/no semver version/);
});

/**
 * A fake GitHub: `releases/latest` redirects to `/releases/tag/<latest>` (or answers
 * `latestStatus`), and the REST listing serves `pages` in order (or answers `status`). It
 * records the URLs and auth it was asked with.
 */
function fakeApi(pages: unknown[][], status = 200, latest = 'v0.6.0', latestStatus = 302) {
  const calls: Array<{ url: string; auth?: string }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), auth: h.authorization });
    if (String(url).endsWith('/releases/latest')) {
      const headers = latestStatus === 302 ? { location: `https://github.com/jamesc/beamtalk/releases/tag/${latest}` } : undefined;
      return new Response(null, { status: latestStatus, headers });
    }
    const page = Number(new URL(String(url)).searchParams.get('page'));
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status });
  }) as typeof fetch;
  const apiCalls = () => calls.filter((c) => c.url.startsWith('https://api.github.com/'));
  return { impl, calls, apiCalls };
}

test('listReleases pages through the listing and sends the token when it has one', async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v0.0.${i}`, draft: false, prerelease: false }));
  const { impl, calls } = fakeApi([full, [{ tag_name: 'v1.0.0', draft: false, prerelease: true }, { name: 'no tag' }]]);
  const got = await listReleases('tok', impl);
  expect(got).toHaveLength(101);
  expect(got.at(-1)).toEqual({ tag: 'v1.0.0', draft: false, prerelease: true });
  expect(calls.map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2']);
  expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
  expect((await listReleases(undefined, fakeApi([[]]).impl))).toEqual([]);
});

test('listReleases fails loudly on an API error (e.g. the anonymous rate limit)', async () => {
  await expect(listReleases(undefined, fakeApi([[]], 403).impl)).rejects.toThrow(/: 403/);
});

test('latestStableTag reads the releases/latest redirect, and fails clearly without one', async () => {
  expect(await latestStableTag(fakeApi([], 200, 'v0.6.0').impl)).toBe('v0.6.0');
  await expect(latestStableTag(fakeApi([], 200, 'v0.6.0', 200).impl)).rejects.toThrow(/expected a redirect/);
});

test('findPreviousRelease: BEAMTALK_UAT_PREVIOUS_TAG pins it without a lookup', async () => {
  const { impl, calls } = fakeApi([]);
  const cand = { channel: 'edge' as const, tag: 'edge', version: '0.6.0-edge' };
  expect(await findPreviousRelease(cand, { BEAMTALK_UAT_PREVIOUS_TAG: 'v0.5.0' }, impl)).toBe('v0.5.0');
  expect(calls).toEqual([]);
  await expect(findPreviousRelease(cand, { BEAMTALK_UAT_PREVIOUS_TAG: 'latest' }, impl)).rejects.toThrow(/vX\.Y\.Z/);
});

test('findPreviousRelease: edge, nightly and a release candidate take releases/latest, with no REST API call', async () => {
  for (const cand of [
    { channel: 'edge' as const, tag: 'edge', version: '0.6.0-edge+623b395' },
    { channel: 'nightly' as const, tag: 'nightly', version: '0.6.0-dev' },
    { channel: 'release' as const, tag: 'v0.7.0', version: '0.7.0' },
  ]) {
    const api = fakeApi([[]], 403); // the API would fail: it must not be asked
    expect(await findPreviousRelease(cand, {}, api.impl)).toBe('v0.6.0');
    expect(api.apiCalls()).toEqual([]);
  }
});

test('findPreviousRelease: the weekly run on latest lists the releases (with the token) for the one before', async () => {
  const api = fakeApi([LISTING.map((r) => ({ tag_name: r.tag, draft: r.draft, prerelease: r.prerelease }))]);
  expect(await findPreviousRelease({ channel: 'release', tag: 'v0.6.0', version: '0.6.0' }, { GH_TOKEN: 'abc' }, api.impl)).toBe('v0.5.0');
  expect(api.apiCalls()).toHaveLength(1);
  expect(api.apiCalls()[0]!.auth).toBe('Bearer abc');
});

test('findPreviousRelease: a GitHub failure is a ReleaseLookupError (infra); a bad candidate version is not', async () => {
  const noRedirect = fakeApi([], 200, 'v0.6.0', 503);
  await expect(findPreviousRelease({ channel: 'edge', tag: 'edge', version: '0.6.0-edge' }, {}, noRedirect.impl)).rejects.toBeInstanceOf(ReleaseLookupError);
  const rateLimited = fakeApi([[]], 403, 'v0.6.0');
  await expect(findPreviousRelease({ channel: 'release', tag: 'v0.6.0', version: '0.6.0' }, {}, rateLimited.impl)).rejects.toBeInstanceOf(ReleaseLookupError);
  const bad = await findPreviousRelease({ channel: 'release', tag: 'rc-latest', version: 'beamtalk-0.6.0' }, {}, fakeApi([[]]).impl).catch((e: unknown) => e);
  expect(bad).toBeInstanceOf(Error);
  expect((bad as Error).message).toMatch(/no semver version/);
  expect(bad, 'a malformed candidate version is the toolchain\'s, not infra').not.toBeInstanceOf(ReleaseLookupError);
});

test('archive names follow beamtalk-<ver>-<platform>.<ext>', () => {
  expect(archiveName('v0.6.0', 'linux-x86_64')).toBe('beamtalk-0.6.0-linux-x86_64.tar.gz');
  expect(archiveName('v0.6.0', 'macos-arm64')).toBe('beamtalk-0.6.0-macos-arm64.tar.gz');
  expect(archiveName('v0.6.0', 'windows-x86_64')).toBe('beamtalk-0.6.0-windows-x86_64.zip');
  expect(() => archiveName('edge', 'linux-x86_64')).toThrow(/not a release tag/);
  expect(buildSha('0.6.0-edge+623b395 (2026-11-30)')).toBe('623b395');
  expect(buildSha('0.6.0')).toBeUndefined();
});
