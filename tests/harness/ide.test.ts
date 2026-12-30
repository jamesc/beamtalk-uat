// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for J7's plumbing (BT-5326): how resolve carries the LiveView IDE archives
// and the candidate image digest, how lib/ide.ts finds and installs the archive for a target,
// and the clean "nothing to test" reasons when a channel publishes none. Hermetic.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { candidateImageRef, ideImageEnvLines, ideRootIn, installIde, locateIde, locateIdeImage, parseIdeArchiveName, screensOf, workspaceNodeFromStatus } from '../../lib/ide.ts';
import { inputFromEvent, isIdeArchive, ReleaseIntegrityError, resolve } from '../../lib/resolve.ts';
import { ArtifactPayload, Manifest } from '../../schemas/index.ts';
import { bundleSet, FakeSource, payloadFor, sha } from './fake-source.ts';

const exec = promisify(execFile);
const out = async () => join(await mkdtemp(join(tmpdir(), 'btuat-ide-')), 'resolved');
const ide = (label: string, target: string) => `beamtalk-ide-${label}-${target}.tar.gz`;
const DIGEST = 'a'.repeat(64);
const IMAGE = `ghcr.io/jamesc/beamtalk-ide:rc-abc1234@sha256:${DIGEST}`;

test.describe('IDE archive names', () => {
  test('a tagged and a nightly IDE archive parse to their label and target; toolchain archives do not', () => {
    expect(parseIdeArchiveName('beamtalk-ide-0.6.0-linux-x86_64.tar.gz')).toEqual({ label: '0.6.0', target: 'linux-x86_64' });
    expect(parseIdeArchiveName('beamtalk-ide-nightly-macos-arm64.tar.gz')).toEqual({ label: 'nightly', target: 'macos-arm64' });
    expect(parseIdeArchiveName('beamtalk-ide-1.0.0-rc.1-macos-x86_64.tar.gz')).toEqual({ label: '1.0.0-rc.1', target: 'macos-x86_64' });
    expect(parseIdeArchiveName('beamtalk-0.6.0-linux-x86_64.tar.gz')).toBeNull();
    expect(parseIdeArchiveName('beamtalk-ide-0.6.0-linux-x86_64.tar.gz.sha256')).toBeNull();
    expect(parseIdeArchiveName('beamtalk-ide-0.6.0-linux-x86_64.zip')).toBeNull();
    expect(isIdeArchive('beamtalk-ide-nightly-linux-x86_64.tar.gz')).toBe(true);
    expect(isIdeArchive('beamtalk-nightly-linux-x86_64.tar.gz')).toBe(false);
  });
});

test.describe('resolve carries the IDE archives and the candidate image', () => {
  test('a payload records its ide_image in the manifest; the IDE archive is an asset, not a toolchain', async () => {
    const assets = { ...bundleSet(), [ide('1.0.0', 'linux-x86_64')]: Buffer.from('ide') };
    const payload = ArtifactPayload.parse({ ...payloadFor('release', assets), ide_image: IMAGE });
    const m = await resolve({ kind: 'payload', payload }, new FakeSource({ 'v1.0.0': assets }), await out());
    expect(m.ide_image).toBe(IMAGE);
    expect(m.assets[ide('1.0.0', 'linux-x86_64')]?.sha256).toBe(sha('ide'));
    expect(Object.values(m.toolchains)).not.toContain(ide('1.0.0', 'linux-x86_64'));
  });

  test('a payload without ide_image records none', async () => {
    const assets = bundleSet();
    const m = await resolve({ kind: 'payload', payload: ArtifactPayload.parse(payloadFor('nightly', assets)) }, new FakeSource({ nightly: assets }), await out());
    expect(m.ide_image).toBeUndefined();
  });

  test('a tampered IDE archive on a tagged release is an integrity failure', async () => {
    const assets = { ...bundleSet(), [ide('1.0.0', 'macos-arm64')]: Buffer.from('ide') };
    const payload = ArtifactPayload.parse(payloadFor('release', assets));
    const served = { ...assets, [ide('1.0.0', 'macos-arm64')]: Buffer.from('tampered') };
    const err = await resolve({ kind: 'payload', payload }, new FakeSource({ 'v1.0.0': served }), await out()).catch((e) => e);
    expect(err).toBeInstanceOf(ReleaseIntegrityError);
    expect(String(err)).toContain(ide('1.0.0', 'macos-arm64'));
  });

  test('a selector run takes the IDE archives from the release listing, verified by digest or .sha256 sidecar', async () => {
    const rel = {
      ...bundleSet('nightly'),
      [ide('nightly', 'linux-x86_64')]: Buffer.from('ide linux'),
      [ide('nightly', 'macos-arm64')]: Buffer.from('ide mac'),
      [`${ide('nightly', 'macos-arm64')}.sha256`]: Buffer.from(`${sha('ide mac')}  ${ide('nightly', 'macos-arm64')}\n`),
    };
    const src = new FakeSource({ nightly: rel });
    src.digests = new Map([[ide('nightly', 'macos-arm64'), null]]); // no GitHub digest: the sidecar is used
    const m = await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector: 'nightly' }), src, await out());
    expect(m.assets[ide('nightly', 'linux-x86_64')]?.sha256).toBe(sha('ide linux'));
    expect(m.assets[ide('nightly', 'macos-arm64')]?.sha256).toBe(sha('ide mac'));
    expect(m.unverified).toEqual([]);
    expect(m.assets).not.toHaveProperty(`${ide('nightly', 'macos-arm64')}.sha256`);
    expect(m.ide_image).toBeUndefined();
  });

  test('the manifest schema accepts only a digest-pinned ide_image', () => {
    const base = { schemaVersion: 1, source: 'payload', channel: 'release', version: '1.0.0', tag: 'v1.0.0', otp: { 'min-major': 27, 'max-major': 28 }, assets: {}, toolchains: {}, unverified: [] };
    expect(Manifest.parse({ ...base, ide_image: IMAGE }).ide_image).toBe(IMAGE);
    expect(() => Manifest.parse({ ...base, ide_image: 'ghcr.io/jamesc/beamtalk-ide:latest' })).toThrow();
  });
});

test.describe('locating the IDE archive for a target', () => {
  async function resolved(rel: Record<string, Buffer>, selector = 'v1.2.3'): Promise<string> {
    const dir = await out();
    await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector }), new FakeSource({ [selector === 'v1.2.3' ? 'v1.2.3' : selector]: rel }), dir);
    return dir;
  }

  test('no IDE archive (edge publishes none): not found, with the channel, tag and target in the reason', async () => {
    const dir = await resolved(bundleSet('edge'), 'edge');
    const loc = await locateIde('linux-x86_64', dir, undefined);
    expect(loc.found).toBe(false);
    if (!loc.found) expect(loc.reason).toMatch(/edge release edge publishes no LiveView IDE archive for linux-x86_64/);
  });

  test('only another target\'s archive: not found for this one', async () => {
    const dir = await resolved({ ...bundleSet('1.2.3'), [ide('1.2.3', 'macos-arm64')]: Buffer.from('ide mac') });
    const loc = await locateIde('linux-x86_64', dir, undefined);
    expect(loc.found).toBe(false);
  });

  test('the target\'s archive is found and its sha256 checked again; a corrupted copy throws', async () => {
    const rel = { ...bundleSet('1.2.3'), [ide('1.2.3', 'linux-x86_64')]: Buffer.from('ide linux'), [ide('1.2.3', 'macos-arm64')]: Buffer.from('ide mac') };
    const dir = await resolved(rel);
    const loc = await locateIde('macos-arm64', dir, undefined);
    expect(loc.found).toBe(true);
    if (loc.found) {
      expect(loc.name).toBe(ide('1.2.3', 'macos-arm64'));
      expect(loc.label).toBe('1.2.3');
      expect(loc.sha256).toBe(sha('ide mac'));
      expect(loc.tag).toBe('v1.2.3');
    }
    await writeFile(join(dir, 'assets', ide('1.2.3', 'macos-arm64')), 'corrupted after resolve');
    await expect(locateIde('macos-arm64', dir, undefined)).rejects.toThrow(/artifact corrupted/);
  });

  test('two IDE archives for one target is an error, not a guess', async () => {
    const rel = { ...bundleSet('1.2.3'), [ide('1.2.3', 'linux-x86_64')]: Buffer.from('a'), [ide('nightly', 'linux-x86_64')]: Buffer.from('b') };
    const dir = await resolved(rel);
    await expect(locateIde('linux-x86_64', dir, undefined)).rejects.toThrow(/several LiveView IDE archives for linux-x86_64/);
  });

  test('no resolve artifact (a local: selector): not found, and says how to test by hand', async () => {
    const loc = await locateIde('linux-x86_64', join(await mkdtemp(join(tmpdir(), 'btuat-ide-')), 'nothing'), undefined);
    expect(loc.found).toBe(false);
    if (!loc.found) expect(loc.reason).toContain('BEAMTALK_UAT_IDE_ARCHIVE');
  });

  test('a local: toolchain never takes the IDE archive of a stale resolve artifact; another release\'s artifact is an error', async () => {
    const dir = await resolved({ ...bundleSet('1.2.3'), [ide('1.2.3', 'linux-x86_64')]: Buffer.from('ide linux') });
    const local = await locateIde('linux-x86_64', dir, undefined, 'local:/home/me/beamtalk/bin/beamtalk');
    expect(local.found).toBe(false);
    if (!local.found) expect(local.reason).toMatch(/local:\/home\/me\/beamtalk\/bin\/beamtalk.*v1\.2\.3.*BEAMTALK_UAT_IDE_ARCHIVE/);
    expect((await locateIde('linux-x86_64', dir, undefined, 'v1.2.3')).found).toBe(true);
    await expect(locateIde('linux-x86_64', dir, undefined, 'v9.9.9')).rejects.toThrow(/resolve artifact .* is v1\.2\.3, but the toolchain under test is v9\.9\.9/);
  });

  test('BEAMTALK_UAT_IDE_ARCHIVE points at an archive by hand; a missing path or a bad name throws', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'btuat-ide-'));
    const f = join(dir, ide('0.6.0', 'linux-x86_64'));
    await writeFile(f, 'bytes');
    const loc = await locateIde('linux-x86_64', join(dir, 'none'), f);
    expect(loc.found).toBe(true);
    if (loc.found) expect(loc.label).toBe('0.6.0');
    await expect(locateIde('linux-x86_64', join(dir, 'none'), join(dir, 'missing.tar.gz'))).rejects.toThrow(/does not exist/);
    const odd = join(dir, 'ide.tar.gz');
    await writeFile(odd, 'bytes');
    await expect(locateIde('linux-x86_64', join(dir, 'none'), odd)).rejects.toThrow(/not a LiveView IDE archive name/);
    // Another target's build would fail to exec, which would look like an IDE bug.
    await expect(locateIde('macos-arm64', join(dir, 'none'), f)).rejects.toThrow(/is built for linux-x86_64, not macos-arm64/);
  });
});

test.describe('the candidate image', () => {
  test('the image is pinned to ghcr.io/jamesc/beamtalk-ide by the payload digest, whatever repository the payload names', () => {
    expect(candidateImageRef(IMAGE)).toBe(`ghcr.io/jamesc/beamtalk-ide@sha256:${DIGEST}`);
    expect(candidateImageRef(`example.com/evil@sha256:${DIGEST}`)).toBe(`ghcr.io/jamesc/beamtalk-ide@sha256:${DIGEST}`);
    expect(() => candidateImageRef('ghcr.io/jamesc/beamtalk-ide:rc-abc')).toThrow(/no sha256 digest/);
  });

  test('a manifest with ide_image locates it; one without says why (the image test skips on this)', async () => {
    const assets = bundleSet();
    const withImage = await out();
    await resolve({ kind: 'payload', payload: ArtifactPayload.parse({ ...payloadFor('release', assets), ide_image: IMAGE }) }, new FakeSource({ 'v1.0.0': assets }), withImage);
    const a = await locateIdeImage(withImage, undefined);
    expect(a).toEqual({ found: true, image: `ghcr.io/jamesc/beamtalk-ide@sha256:${DIGEST}`, tag: 'v1.0.0' });

    const without = await out();
    await resolve({ kind: 'payload', payload: ArtifactPayload.parse(payloadFor('nightly', assets)) }, new FakeSource({ nightly: assets }), without);
    const b = await locateIdeImage(without, undefined);
    expect(b.found).toBe(false);
    if (!b.found) expect(b.reason).toMatch(/nightly nightly carries no ide_image/);

    const none = await locateIdeImage(join(await mkdtemp(join(tmpdir(), 'btuat-ide-')), 'nothing'), undefined);
    expect(none.found).toBe(false);
    if (!none.found) expect(none.reason).toContain('BEAMTALK_UAT_IDE_IMAGE');

    const stale = await locateIdeImage(withImage, undefined, 'local:/home/me/beamtalk/bin/beamtalk');
    expect(stale.found, 'a local: toolchain does not take a stale artifact\'s image').toBe(false);

    const byHand = await locateIdeImage(join(withImage, 'nothing'), `ghcr.io/jamesc/beamtalk-ide@sha256:${'b'.repeat(64)}`);
    expect(byHand).toEqual({ found: true, image: `ghcr.io/jamesc/beamtalk-ide@sha256:${'b'.repeat(64)}`, tag: 'local' });
  });
});

test.describe('installing the IDE archive', () => {
  test('the archive must hold exactly beamtalk-ide-<label>/ with bin/server', () => {
    expect(ideRootIn([{ name: 'beamtalk-ide-0.6.0', dir: true }], '0.6.0')).toBe('beamtalk-ide-0.6.0');
    expect(() => ideRootIn([{ name: 'beamtalk-ide-0.5.0', dir: true }], '0.6.0')).toThrow(/expected one top-level beamtalk-ide-0\.6\.0\//);
    expect(() => ideRootIn([{ name: 'beamtalk-ide-0.6.0', dir: true }, { name: 'README', dir: false }], '0.6.0')).toThrow(/unexpected layout/);
    expect(() => ideRootIn([], '0.6.0')).toThrow(/unexpected layout/);
  });

  test('a real tar.gz extracts to the release root; a missing bin/server is an error', async () => {
    test.skip(process.platform === 'win32', 'the IDE has no Windows host build (ADR 0091), and the fixture needs POSIX tar');
    const work = await mkdtemp(join(tmpdir(), 'btuat-ide-'));
    const src = join(work, 'src');
    await mkdir(join(src, 'beamtalk-ide-9.9.9', 'bin'), { recursive: true });
    await writeFile(join(src, 'beamtalk-ide-9.9.9', 'bin', 'server'), '#!/bin/sh\n');
    await chmod(join(src, 'beamtalk-ide-9.9.9', 'bin', 'server'), 0o755);
    const archive = join(work, ide('9.9.9', 'linux-x86_64'));
    await exec('tar', ['-czf', archive, '-C', src, 'beamtalk-ide-9.9.9']);
    const inst = await installIde({ path: archive, label: '9.9.9' }, join(work, 'dest'));
    expect(inst.root).toBe(join(work, 'dest', 'beamtalk-ide-9.9.9'));
    expect(inst.server).toBe(join(inst.root, 'bin', 'server'));
    expect(existsSync(inst.server)).toBe(true);

    const bare = join(work, 'bare');
    await mkdir(join(bare, 'beamtalk-ide-9.9.9', 'lib'), { recursive: true });
    const noServer = join(work, ide('9.9.9', 'macos-arm64'));
    await exec('tar', ['-czf', noServer, '-C', bare, 'beamtalk-ide-9.9.9']);
    await expect(installIde({ path: noServer, label: '9.9.9' }, join(work, 'dest2'))).rejects.toThrow(/no bin\/server/);
  });
});

test.describe('the workspace node for the image', () => {
  test('workspace status names the node; a status without one is an error', () => {
    const status = 'Workspace: 2c2a\nProject:   /p\nStatus:    running\nNode:      beamtalk_workspace_2c2a@localhost\nPort:      1\n';
    expect(workspaceNodeFromStatus(status)).toBe('beamtalk_workspace_2c2a@localhost');
    expect(() => workspaceNodeFromStatus('Status: stopped\n')).toThrow(/no Node:/);
  });
});

test('the IDE image gets the test\'s private epmd port, and no epmd variable on the shared epmd (BT-5627)', () => {
  const base = { secretKeyBase: 'k', port: 4000, node: 'beamtalk_workspace_abc@localhost', cookie: 'c' };
  expect(ideImageEnvLines({ ...base, epmdPort: '43210' })).toContain('ERL_EPMD_PORT=43210');
  expect(ideImageEnvLines(base).some((l) => l.startsWith('ERL_EPMD_PORT'))).toBe(false);
  expect(ideImageEnvLines(base)).toEqual(expect.arrayContaining(['BT_WORKSPACE_NODE=beamtalk_workspace_abc@localhost', 'BT_WORKSPACE_COOKIE=c']));
});

test.describe('which screens an IDE has (BT-7459)', () => {
  test('the new start page decides, whatever version is reported', () => {
    expect(screensOf('/next', '0.12.0')).toBe('new');
    expect(screensOf('/next', '')).toBe('new');
  });

  test('without it, only an IDE from before 0.12 has the old screens', () => {
    expect(screensOf('/', '0.11.2')).toBe('old');
    expect(screensOf('/', '0.11.10')).toBe('old');
  });

  test('an IDE of 0.12 or later without the new start page is an error, never the old way', () => {
    for (const v of ['0.12.0', '0.12.0-nightly+1eaf230', '0.13.1', '1.0.0']) {
      expect(() => screensOf('/', v), v).toThrow(/not at its new start page \/next/);
      expect(() => screensOf('/classic', v), v).toThrow(/not at its new start page \/next/);
    }
    expect(() => screensOf('/', 'unknown')).toThrow(/cannot read a version/);
  });
});
