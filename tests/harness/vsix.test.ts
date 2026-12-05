// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the editors test's plumbing (BT-5323): how resolve carries a .vsix,
// how the test finds it, and the clean skip when a channel publishes none. Hermetic.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { ArtifactPayload } from '../../schemas/index.ts';
import { expect, test } from '@playwright/test';
import { inputFromEvent, ReleaseIntegrityError, resolve } from '../../lib/resolve.ts';
import { locateVsix, parseVsixPackage, readVsixManifest, readZipEntry } from '../../lib/vsix.ts';
import { archiveName, bundleSet, FakeSource, payloadFor, sha } from './fake-source.ts';

const out = async () => join(await mkdtemp(join(tmpdir(), 'btuat-vsix-')), 'resolved');
const VSIX = 'beamtalk-0.1.0.vsix';

/** A minimal zip with stored/deflated entries (what vsce makes, without its extras). */
function zip(entries: Record<string, string>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text);
    const body = deflate ? deflateRawSync(data) : data;
    const n = Buffer.from(name);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(deflate ? 8 : 0, 8);
    l.writeUInt32LE(body.length, 18);
    l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(body.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(l, n, body);
    centrals.push(c, n);
    offset += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const PKG = JSON.stringify({
  publisher: 'beamtalk',
  name: 'beamtalk',
  version: '0.1.0',
  contributes: { languages: [{ id: 'beamtalk', extensions: ['.bt'] }, { id: 'other', extensions: ['.x'] }] },
});

test.describe('resolve carries the .vsix', () => {
  test('a payload .vsix is downloaded and verified like the toolchain archives', async () => {
    const assets = { ...bundleSet(), [VSIX]: Buffer.from('vsix bytes') };
    const payload = ArtifactPayload.parse(payloadFor('nightly', assets));
    const m = await resolve({ kind: 'payload', payload }, new FakeSource({ nightly: assets }), await out());
    expect(m.assets[VSIX]?.sha256).toBe(sha('vsix bytes'));
    expect(m.toolchains).not.toHaveProperty(VSIX);
  });

  test('a .vsix whose bytes differ from the payload sha256 on a tagged release is an integrity failure', async () => {
    const assets = { ...bundleSet(), [VSIX]: Buffer.from('vsix bytes') };
    const payload = ArtifactPayload.parse(payloadFor('release', assets));
    const served = { ...assets, [VSIX]: Buffer.from('tampered') };
    const err = await resolve({ kind: 'payload', payload }, new FakeSource({ 'v1.0.0': served }), await out()).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(String(err)).toContain(VSIX);
  });

  test('a selector run takes the .vsix from the release listing, verified by its digest', async () => {
    const rel = { ...bundleSet('1.2.3'), [VSIX]: Buffer.from('vsix bytes'), 'install.sh': Buffer.from('#!/bin/sh') };
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.2.3' }), new FakeSource({ 'v1.2.3': rel }), await out());
    expect(m.assets[VSIX]?.sha256).toBe(sha('vsix bytes'));
    expect(m.assets).not.toHaveProperty('install.sh');
  });

  test('a release with no .vsix resolves without one', async () => {
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.2.3' }), new FakeSource({ 'v1.2.3': bundleSet('1.2.3') }), await out());
    expect(Object.keys(m.assets).some((n) => n.endsWith('.vsix'))).toBe(false);
    expect(archiveName('linux-x86_64', '1.2.3')).toBeTruthy();
  });
});

test.describe('locating the .vsix', () => {
  test('no .vsix in the manifest: not found, with the channel, tag and assets in the reason (red on a release, a skip elsewhere: publish-required.test.ts)', async () => {
    const dir = await out();
    await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.2.3' }), new FakeSource({ 'v1.2.3': bundleSet('1.2.3') }), dir);
    const loc = await locateVsix(dir, undefined);
    expect(loc.found).toBe(false);
    if (!loc.found) expect(loc.reason).toMatch(/release release v1\.2\.3 publishes no \.vsix/);
    if (!loc.found) expect(loc.channel).toBe('release');
  });

  test('no resolve artifact at all (a local: selector): not found, and says how to test by hand', async () => {
    const loc = await locateVsix(join(await mkdtemp(join(tmpdir(), 'btuat-vsix-')), 'nothing'), undefined);
    expect(loc.found).toBe(false);
    if (!loc.found) expect(loc.reason).toContain('BEAMTALK_UAT_VSIX');
  });

  test('a .vsix in the manifest is found, and its sha256 is checked again; a corrupted copy throws', async () => {
    const dir = await out();
    const rel = { ...bundleSet('1.2.3'), [VSIX]: Buffer.from('vsix bytes') };
    await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'v1.2.3' }), new FakeSource({ 'v1.2.3': rel }), dir);
    const loc = await locateVsix(dir, undefined);
    expect(loc.found).toBe(true);
    if (loc.found) {
      expect(loc.name).toBe(VSIX);
      expect(loc.sha256).toBe(sha('vsix bytes'));
      expect(loc.tag).toBe('v1.2.3');
    }
    await writeFile(join(dir, 'assets', VSIX), 'corrupted after resolve');
    await expect(locateVsix(dir, undefined)).rejects.toThrow(/artifact corrupted/);
  });

  test('BEAMTALK_UAT_VSIX points at a .vsix by hand; a missing path throws instead of skipping', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'btuat-vsix-'));
    await mkdir(dir, { recursive: true });
    const f = join(dir, 'x.vsix');
    await writeFile(f, 'bytes');
    const loc = await locateVsix(join(dir, 'none'), f);
    expect(loc.found).toBe(true);
    await expect(locateVsix(join(dir, 'none'), join(dir, 'missing.vsix'))).rejects.toThrow(/does not exist/);
  });
});

test.describe('reading the extension manifest', () => {
  test('deflated and stored entries both read; an absent entry is null', () => {
    for (const deflate of [true, false]) {
      const z = zip({ '[Content_Types].xml': '<x/>', 'extension/package.json': PKG }, deflate);
      expect(readZipEntry(z, 'extension/package.json')?.toString()).toBe(PKG);
      expect(readZipEntry(z, 'extension/missing')).toBeNull();
    }
    expect(() => readZipEntry(Buffer.from('not a zip at all, just text'), 'x')).toThrow(/not a zip/);
    expect(() => readZipEntry(Buffer.from('tiny'), 'x')).toThrow(/not a zip/);
  });

  test('the id is publisher.name and only languages that claim .bt count', async () => {
    const m = parseVsixPackage(PKG);
    expect(m.id).toBe('beamtalk.beamtalk');
    expect(m.languages).toEqual(['beamtalk']);
    expect(() => parseVsixPackage('{"name":"x"}')).toThrow(/publisher/);
    const dir = await mkdtemp(join(tmpdir(), 'btuat-vsix-'));
    await writeFile(join(dir, 'a.vsix'), zip({ 'extension/package.json': PKG }));
    expect((await readVsixManifest(join(dir, 'a.vsix'))).version).toBe('0.1.0');
    await writeFile(join(dir, 'b.vsix'), zip({ 'other.txt': 'x' }));
    await expect(readVsixManifest(join(dir, 'b.vsix'))).rejects.toThrow(/not a VS Code extension package/);
  });
});
