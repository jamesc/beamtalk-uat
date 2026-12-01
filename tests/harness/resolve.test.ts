// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Tests of the resolve step. Each guards a specific failure: a tampered or
// vanished asset must end the run `superseded`, never green and never red.

import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NotPublishedError,
  ReleaseIntegrityError,
  SupersededError,
  FAST_GREP,
  buildFastMatrix,
  buildMatrix,
  inputFromEvent,
  resolve,
  resolveLocalArtifact,
} from '../../lib/resolve.ts';
import { loadTargets } from '../../lib/targets.ts';
import { ArtifactPayload } from '../../schemas/index.ts';
import { FakeSource, TARGET_NAMES, archiveName, bundleSet, payloadFor, sha } from './fake-source.ts';

const out = () => mkdtemp(join(tmpdir(), 'btuat-resolve-'));

test.describe('beamtalk-artifact payload', () => {
  test('downloads each asset once and writes a verified manifest', async () => {
    const assets = { ...bundleSet(), 'beamtalk-ide-1.0.0-linux-x86_64.tar.gz': Buffer.from('ide'), 'x.vsix': Buffer.from('vsix') };
    const src = new FakeSource({ nightly: assets });
    const dir = await out();
    const m = await resolve({ kind: 'payload', payload: ArtifactPayload.parse(payloadFor('nightly', assets)) }, src, dir);
    expect(src.downloads.sort()).toEqual(Object.keys(assets).map((n) => `nightly/${n}`).sort()); // exactly once each
    expect(Object.keys(m.toolchains).sort()).toEqual([...TARGET_NAMES].sort());
    expect(m.toolchains['linux-x86_64']).toBe(archiveName('linux-x86_64')); // IDE archive is not a toolchain
    expect(await readdir(join(dir, 'assets'))).toHaveLength(Object.keys(assets).length);
    expect(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')).tag).toBe('nightly');
  });

  test('a sha256 mismatch ends the run superseded (rolling release replaced under us)', async () => {
    const assets = bundleSet();
    const payload = ArtifactPayload.parse(payloadFor('edge', assets));
    // The edge release is republished after the dispatch was sent: new bytes, same name.
    const replaced = { ...assets, [archiveName('linux-x86_64')]: Buffer.from('a newer build') };
    const src = new FakeSource({ edge: replaced });
    const err = await resolve({ kind: 'payload', payload }, src, await out()).catch((e) => e);
    expect(err).toBeInstanceOf(SupersededError);
    expect((err as SupersededError).mismatches).toEqual([
      { asset: archiveName('linux-x86_64'), expected: sha(assets[archiveName('linux-x86_64')]!), actual: sha('a newer build') },
    ]);
  });

  test('an asset that vanished from a rolling release is superseded too', async () => {
    const assets = bundleSet();
    const payload = ArtifactPayload.parse(payloadFor('nightly', assets));
    const { [archiveName('macos-arm64')]: _gone, ...rest } = assets;
    const err = await resolve({ kind: 'payload', payload }, new FakeSource({ nightly: rest }), await out()).catch((e) => e);
    expect(err).toBeInstanceOf(SupersededError);
    expect((err as SupersededError).missing).toEqual([archiveName('macos-arm64')]);
  });

  test('a mismatch on a tagged release is a real integrity failure, not superseded', async () => {
    const assets = bundleSet();
    const payload = ArtifactPayload.parse(payloadFor('release', assets));
    const tampered = { ...assets, [archiveName('windows-x86_64')]: Buffer.from('evil') };
    const err = await resolve({ kind: 'payload', payload }, new FakeSource({ 'v1.0.0': tampered }), await out()).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(err).not.toBeInstanceOf(SupersededError);
  });

  test('the payload schema rejects malformed payloads', () => {
    const good = payloadFor('edge', bundleSet());
    expect(() => ArtifactPayload.parse(good)).not.toThrow();
    const bad: Record<string, unknown>[] = [
      { ...good, channel: 'beta' },
      { ...good, assets: {} },
      { ...good, assets: { 'a.tar.gz': 'not-a-hash' } },
      { ...good, assets: { '../escape.tar.gz': 'a'.repeat(64) } },
      { ...good, assets: { 'sub/dir.tar.gz': 'a'.repeat(64) } },
      { ...good, otp: { 'min-major': 29, 'max-major': 28 } },
      { ...good, sha: 'zzz' },
    ];
    for (const b of bad) expect(() => ArtifactPayload.parse(b), JSON.stringify(b).slice(0, 80)).toThrow();
  });
});

test.describe('dispatch types and the .sha256 sidecar fallback', () => {
  // The sidecar check is not legacy-only: the selector path (weekly `latest`, a pinned
  // version) falls back to it when GitHub lists no digest for an asset.
  test('a selector verifies against the published .sha256 files when GitHub has no digest', async () => {
    const assets = bundleSet();
    const rel: Record<string, Buffer> = { ...assets };
    for (const [n, b] of Object.entries(assets)) rel[`${n}.sha256`] = Buffer.from(`${sha(b)}  ${n}\n`);
    const src = new FakeSource({ 'v1.0.0': rel });
    src.digests = new Map(Object.keys(assets).map((n) => [n, null])); // force the sidecar path
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.0.0' }), src, await out());
    expect(m.source).toBe('selector');
    expect(m.channel).toBe('release');
    expect(m.unverified).toEqual([]);
    expect(src.downloads.filter((d) => d.endsWith('.sha256'))).toHaveLength(4);
  });

  test('a bundle that disagrees with its .sha256 sidecar fails (never installs)', async () => {
    const assets = bundleSet();
    const rel: Record<string, Buffer> = { ...assets };
    for (const [n, b] of Object.entries(assets)) rel[`${n}.sha256`] = Buffer.from(`${sha(b)}  ${n}\n`);
    rel[archiveName('macos-x86_64')] = Buffer.from('corrupted after the sidecar was written');
    const src = new FakeSource({ 'v1.0.0': rel });
    src.digests = new Map(Object.keys(assets).map((n) => [n, null]));
    const err = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.0.0' }), src, await out()).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(String(err)).toContain(archiveName('macos-x86_64'));
  });

  test('beamtalk-artifact maps to an input; every other dispatch type, beamtalk-release included, is rejected', () => {
    const art = inputFromEvent({ eventName: 'repository_dispatch', eventAction: 'beamtalk-artifact', payload: payloadFor('edge', bundleSet()) });
    expect(art.kind).toBe('payload');
    expect(() => inputFromEvent({ eventName: 'repository_dispatch', eventAction: 'something-else', payload: {} })).toThrow(/unsupported/);
    expect(() => inputFromEvent({ eventName: 'repository_dispatch', eventAction: 'beamtalk-release', payload: { version: '1.0.0', tag: 'v1.0.0' } })).toThrow(/unsupported/);
  });
});

test.describe('selector path', () => {
  test('latest resolves the newest tag and verifies against GitHub digests', async () => {
    const src = new FakeSource({ 'v1.2.3': bundleSet('1.2.3') }, 'v1.2.3');
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'latest' }), src, await out());
    expect(m.tag).toBe('v1.2.3');
    expect(m.channel).toBe('release');
    expect(m.otp).toEqual({ 'min-major': 28, 'max-major': 29 });
  });

  test('an asset with no digest and no sidecar is flagged unverified, not trusted silently', async () => {
    const src = new FakeSource({ edge: bundleSet('1.0.0', ['linux-x86_64']) });
    src.digests = new Map([[archiveName('linux-x86_64'), null]]);
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'edge' }), src, await out());
    expect(m.unverified).toEqual([archiveName('linux-x86_64')]);
  });
});

test.describe('missing releases', () => {
  test('a rolling release that is not published yet is a skip, not a failure', async () => {
    for (const sel of ['edge', 'nightly']) {
      const err = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: sel }), new FakeSource({}), await out()).catch((e) => e);
      expect(err, sel).toBeInstanceOf(NotPublishedError);
    }
  });

  test('a pinned version that does not exist still fails loudly', async () => {
    const err = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v9.9.9' }), new FakeSource({}), await out()).catch((e) => e);
    expect(err).not.toBeInstanceOf(NotPublishedError);
    expect(err).not.toBeInstanceOf(SupersededError);
    expect(String(err)).toContain('v9.9.9');
  });

  test('a dispatched rolling release that no longer exists is an error, not a silently cancelled run', async () => {
    const assets = bundleSet();
    const payload = ArtifactPayload.parse(payloadFor('nightly', assets));
    const err = await resolve({ kind: 'payload', payload }, new FakeSource({}), await out()).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(err).not.toBeInstanceOf(SupersededError);
  });

  test('a release older than otp-support.toml falls back to main\'s window', async () => {
    const src = new FakeSource({ 'v0.1.0': bundleSet('0.1.0') }, 'v0.1.0');
    src.noOtpAt.add('v0.1.0');
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v0.1.0' }), src, await out());
    expect(m.otp).toEqual({ 'min-major': 28, 'max-major': 29 });
  });
});

test.describe('matrix', () => {
  const manifestFor = async (channel: 'edge' | 'nightly' | 'release', targets: readonly string[], otp = { 'min-major': 28, 'max-major': 29 }) => {
    const assets = bundleSet('1.0.0', targets);
    const payload = ArtifactPayload.parse({ ...payloadFor(channel, assets), otp });
    return resolve({ kind: 'payload', payload }, new FakeSource({ [payload.tag]: assets }), await out());
  };

  test('nightly: the per-target OTP assignment of ADR § 3', async () => {
    const legs = buildMatrix(await manifestFor('nightly', TARGET_NAMES), loadTargets());
    // The OTP assignment is per (target, role); a sharded leg repeats it once per shard (BT-5424).
    const key = [...new Set(legs.map((l) => `${l.target}@${l.otp}${l.grep ? ` ${l.grep}` : ''}`))].sort();
    expect(key).toEqual(
      [
        'linux-x86_64@28',
        'linux-x86_64@29 @max-otp',
        'macos-arm64@29',
        'macos-x86_64@28',
        'windows-x86_64@29',
      ].sort(),
    );
    expect(legs.find((l) => l.target === 'macos-arm64')?.runner).toBe('macos-15');
    expect(legs.find((l) => l.target === 'macos-x86_64')?.runner).toBe('macos-15-intel');
    expect(legs.find((l) => l.target === 'windows-x86_64')?.runner).toBe('windows-2022');
    expect(legs.find((l) => l.target === 'linux-x86_64')?.runner).toBe('ubuntu-24.04');
  });

  test('windows is sharded so its leg fits the global timeout (BT-5424)', async () => {
    const legs = buildMatrix(await manifestFor('nightly', TARGET_NAMES), loadTargets()).filter((l) => l.target === 'windows-x86_64');
    expect(legs.map((l) => `${l.shard}/${l.shards}`)).toEqual(Array.from({ length: 12 }, (_, i) => `${i + 1}/12`));
  });

  test('an OTP window bump in the payload needs no uat edit', async () => {
    const legs = buildMatrix(await manifestFor('release', TARGET_NAMES, { 'min-major': 29, 'max-major': 30 }), loadTargets());
    expect(legs.filter((l) => l.otp_role === 'min').every((l) => l.otp === 29)).toBe(true);
    expect(legs.filter((l) => l.otp_role === 'max').every((l) => l.otp === 30)).toBe(true);
  });

  test('edge with only a linux asset runs just the linux min leg', async () => {
    const legs = buildMatrix(await manifestFor('edge', ['linux-x86_64']), loadTargets());
    expect(legs.map((l) => `${l.target}@${l.otp}`)).toEqual(['linux-x86_64@28']);
  });

  test('edge picks up macos-arm64 as soon as the asset exists', async () => {
    const legs = buildMatrix(await manifestFor('edge', ['linux-x86_64', 'macos-arm64']), loadTargets());
    expect(legs.map((l) => `${l.target}@${l.otp}`).sort()).toEqual(['linux-x86_64@28', 'macos-arm64@29']);
  });

  test('a required target with no archive is an error, not a silently smaller matrix', async () => {
    const m = await manifestFor('release', ['linux-x86_64', 'macos-arm64', 'macos-x86_64']);
    expect(() => buildMatrix(m, loadTargets())).toThrow(/requires a windows-x86_64/);
  });
  test('edge-fast: the @fast tests on linux min-major, on 2 shards', async () => {
    const legs = buildFastMatrix(await manifestFor('edge', ['linux-x86_64']), { target: 'linux-x86_64', otp: 'min', shards: 2 }, loadTargets());
    expect(legs.map((l) => [l.target, l.runner, l.otp, l.otp_role, l.grep, `${l.shard}/${l.shards}`])).toEqual([
      ['linux-x86_64', 'ubuntu-24.04', 28, 'min', FAST_GREP, '1/2'],
      ['linux-x86_64', 'ubuntu-24.04', 28, 'min', FAST_GREP, '2/2'],
    ]);
    expect(new Set(legs.map((l) => l.name)).size).toBe(2);
  });

  test('macOS fast set: macos-arm64 at max-major on 2 shards, and nothing when edge has no macOS build', async () => {
    const set = { target: 'macos-arm64', otp: 'max', shards: 2 } as const;
    const legs = buildFastMatrix(await manifestFor('edge', ['linux-x86_64', 'macos-arm64']), set, loadTargets());
    expect(legs.map((l) => `${l.runner}@${l.otp} ${l.grep} ${l.shard}/${l.shards}`)).toEqual([
      `macos-15@29 ${FAST_GREP} 1/2`,
      `macos-15@29 ${FAST_GREP} 2/2`,
    ]);
    expect(buildFastMatrix(await manifestFor('edge', ['linux-x86_64']), set, loadTargets())).toEqual([]);
  });

  test('a fast set still refuses a release missing a required target, and a bad shard count', async () => {
    const m = await manifestFor('release', ['linux-x86_64', 'macos-arm64', 'macos-x86_64']);
    expect(() => buildFastMatrix(m, { target: 'linux-x86_64', otp: 'min', shards: 2 }, loadTargets())).toThrow(/requires a windows-x86_64/);
    const e = await manifestFor('edge', ['linux-x86_64']);
    expect(() => buildFastMatrix(e, { target: 'linux-x86_64', otp: 'min', shards: 0 }, loadTargets())).toThrow(/shards/);
  });
});

// ── `local:<artifact>`: a bundle the CALLER built in its own run (BT-5327) ────
// pr-gate.yml downloads the caller's artifact into a directory; resolve verifies the target's
// archive against a sha256 the caller passes or uploads beside it, and writes the same manifest.

test.describe('local artifact (a caller-built bundle, pr-gate.yml)', () => {
  const NAME = archiveName('linux-x86_64', '0.9.0-pr.7');
  const BYTES = Buffer.from('a pr bundle');
  const stage = async (files: Record<string, Buffer | string>) => {
    const dir = await mkdtemp(join(tmpdir(), 'btuat-local-in-'));
    for (const [n, b] of Object.entries(files)) await writeFile(join(dir, n), b);
    return dir;
  };
  const run = async (files: Record<string, Buffer | string>, sha256?: string, src = new FakeSource({})) => {
    const dir = await stage(files);
    const outDir = await out();
    return { m: await resolveLocalArtifact({ dir, target: 'linux-x86_64', sha256, otpSource: src }, outDir), outDir, src };
  };

  test('verifies the archive against the input sha256 and writes the manifest', async () => {
    const { m, outDir } = await run({ [NAME]: BYTES }, sha(BYTES));
    expect(m).toMatchObject({ source: 'selector', channel: 'edge', version: '0.9.0-pr.7', tag: 'local', unverified: [] });
    expect(m.toolchains).toEqual({ 'linux-x86_64': NAME });
    expect(m.assets[NAME]).toEqual({ sha256: sha(BYTES), size: BYTES.length });
    expect(await readFile(join(outDir, 'assets', NAME))).toEqual(BYTES);
    expect(JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8')).tag).toBe('local');
  });

  test('takes the checksum from a `.sha256` sidecar the caller uploaded, and accepts upper case', async () => {
    const { m } = await run({ [NAME]: BYTES, [`${NAME}.sha256`]: `${sha(BYTES).toUpperCase()}  ${NAME}\n` });
    expect(m.assets[NAME]!.sha256).toBe(sha(BYTES));
  });

  test('the input sha256 wins over a sidecar', async () => {
    await expect(run({ [NAME]: BYTES, [`${NAME}.sha256`]: sha(BYTES) }, sha('other'))).rejects.toThrow(ReleaseIntegrityError);
  });

  test('a mismatch is an integrity failure, never superseded', async () => {
    const err = await run({ [NAME]: BYTES }, sha('tampered')).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(err).not.toBeInstanceOf(SupersededError);
    expect(err.message).toContain(NAME);
  });

  test('no checksum at all is an error: there is no unverified path', async () => {
    await expect(run({ [NAME]: BYTES })).rejects.toThrow(/sha256/);
  });

  test('a blank sha256 input (a caller\'s empty or newline-only job output) falls back to the sidecar', async () => {
    for (const blank of [' ', '\n']) {
      const { m } = await run({ [NAME]: BYTES, [`${NAME}.sha256`]: `${sha(BYTES)}  ${NAME}\n` }, blank);
      expect(m.assets[NAME]!.sha256).toBe(sha(BYTES));
    }
    await expect(run({ [NAME]: BYTES }, '\n')).rejects.toThrow(/no sha256/);
  });

  // BT-5427: the version comes from the CALLER's archive filename (a fork's PR can choose it) and
  // goes on to GITHUB_OUTPUT, so a name that could smuggle in a line or a command is refused.
  // Windows cannot store control characters in a file name, so there the list is the part of it
  // a Windows file system can hold; the validation itself is the same code.
  test('an archive whose version holds a line break, control character or whitespace is refused', async () => {
    const hostile = ['--help', '-', '.hidden', '+x', '0.9.0 pr', '0.9.0;rm', '0.9.0$(id)', "0.9.0'x", '0.9.0%0a', ...(process.platform === 'win32' ? [] : ['0.9.0\nevil=1', '0.9.0\r\nevil=1', '0.9.0\tx', '0.9.0\u001bx'])];
    for (const v of hostile) {
      const name = archiveName('linux-x86_64', v);
      const err = await run({ [name]: BYTES }, sha(BYTES)).catch((e) => e);
      expect(err, JSON.stringify(v)).toBeInstanceOf(Error);
      expect(String(err.message), JSON.stringify(v)).toMatch(/invalid version/);
      expect(String(err.message), JSON.stringify(v)).not.toMatch(/[\r\n]/);
    }
  });

  test('every build identifier a real version uses is accepted', async () => {
    for (const v of ['0.9.0', '1.2.3-rc.1', '0.9.0-pr.7', '0.9.0+build.5', 'edge', 'nightly', '0.9.0_x']) {
      const name = archiveName('linux-x86_64', v);
      const { m } = await run({ [name]: BYTES }, sha(BYTES));
      expect(m.version).toBe(v);
    }
  });

  test('a malformed input sha256 is rejected', async () => {
    await expect(run({ [NAME]: BYTES }, 'abc123')).rejects.toThrow(/sha256/);
  });

  test('needs exactly one archive for the target; other targets are ignored', async () => {
    await expect(run({}, sha(BYTES))).rejects.toThrow(/no linux-x86_64/);
    await expect(run({ [NAME]: BYTES, [archiveName('linux-x86_64', '1.0.0')]: BYTES }, sha(BYTES))).rejects.toThrow(/more than one/);
    const { m } = await run({ [NAME]: BYTES, [archiveName('macos-arm64', '0.9.0-pr.7')]: Buffer.from('mac') }, sha(BYTES));
    expect(Object.keys(m.assets)).toEqual([NAME]);
  });

  test('the OTP window is the artifact\'s otp-support.toml when it carries one, else main\'s', async () => {
    const src = new FakeSource({}, 'v1.0.0', { 'min-major': 27, 'max-major': 28 });
    const spy = await run({ [NAME]: BYTES }, sha(BYTES), src);
    expect(spy.m.otp).toEqual({ 'min-major': 27, 'max-major': 28 });
    const own = await run({ [NAME]: BYTES, 'otp-support.toml': 'min-major = 28\nmax-major = 29\n' }, sha(BYTES), src);
    expect(own.m.otp).toEqual({ 'min-major': 28, 'max-major': 29 });
  });

  test('is not a tagged release: a fast matrix is built from it like an edge publish', async () => {
    const { m } = await run({ [NAME]: BYTES }, sha(BYTES));
    const legs = buildFastMatrix(m, { target: 'linux-x86_64', otp: 'min', shards: 2 }, loadTargets());
    expect(legs.map((l) => `${l.runner}@${l.otp} ${l.grep} ${l.shard}/${l.shards}`)).toEqual([`ubuntu-24.04@28 ${FAST_GREP} 1/2`, `ubuntu-24.04@28 ${FAST_GREP} 2/2`]);
  });
});
