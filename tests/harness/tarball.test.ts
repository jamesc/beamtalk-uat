// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/tarball.ts's unpacker (BT-5721): it reads the toolchain's release tarball the way an
// operator's `tar xzf` does, for tests/cli/release.test.ts. Hermetic: tarballs built here.

import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, readlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { extractTarGz, listTar, listTarGzNames, memberBlocks, type TarMember } from '../../lib/tarball.ts';

const tarGz = (members: TarMember[]) => gzipSync(Buffer.concat([...members.map(memberBlocks), Buffer.alloc(1024)]));

async function inTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-tar-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('extractTarGz writes directories, files with their modes, long names and symlinks, and returns what listTar lists', async () => {
  const long = `lib/${'a'.repeat(120)}/ebin/x.beam`;
  const src = tarGz([
    { name: 'bin', type: '5' },
    { name: 'bin/app', data: '#!/bin/sh\necho hi\n', mode: 0o755 },
    { name: 'releases/1.0.0/start.boot', data: 'boot' },
    { name: long, data: 'beam' },
    { name: 'bin/link', type: '2', linkname: 'app' },
    { name: 'bin/copy', type: '1', linkname: 'bin/app' },
  ]);
  await inTmp(async (dir) => {
    const entries = await extractTarGz(src, dir);
    expect(entries.map((e) => e.name)).toEqual(listTar(gunzipSync(src)).map((e) => e.name));
    expect(await readFile(join(dir, 'bin', 'app'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect(await readFile(join(dir, 'releases', '1.0.0', 'start.boot'), 'utf8')).toBe('boot');
    expect(await readFile(join(dir, long), 'utf8')).toBe('beam');
    expect(await readFile(join(dir, 'bin', 'copy'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    if (process.platform !== 'win32') {
      expect((await stat(join(dir, 'bin', 'app'))).mode & 0o777).toBe(0o755);
      expect((await stat(join(dir, 'releases', '1.0.0', 'start.boot'))).mode & 0o777).toBe(0o644);
      expect(await readlink(join(dir, 'bin', 'link'))).toBe('app');
    }
  });
});

test('extractTarGz refuses a member, or a symlink target, that is absolute or climbs out with ..', async () => {
  for (const name of ['../escape.txt', 'lib/../../escape.txt', '/abs/escape.txt']) {
    await inTmp(async (dir) => {
      const dest = join(dir, 'dest');
      await expect(extractTarGz(tarGz([{ name, data: 'x' }]), dest), name).rejects.toThrow(/outside the destination/);
      expect(existsSync(join(dir, 'escape.txt')), name).toBe(false);
    });
  }
  await inTmp(async (dir) => {
    // Each link alone stays inside; through the first, the second points out of dest.
    const chain = tarGz([
      { name: 'a/b', type: '2', linkname: '..' },
      { name: 'a/b/c', type: '2', linkname: '..' },
      { name: 'a/b/c/escape.txt', data: 'x' },
    ]);
    await expect(extractTarGz(chain, join(dir, 'dest'))).rejects.toThrow(/through a symlink/);
    expect(existsSync(join(dir, 'escape.txt'))).toBe(false);
  });
  for (const linkname of ['../../outside', '/etc']) {
    await inTmp(async (dir) => {
      await expect(extractTarGz(tarGz([{ name: 'bin/link', type: '2', linkname }]), join(dir, 'dest')), linkname).rejects.toThrow(/symlink outside the destination/);
    });
  }
});

test('listTarGzNames lists a tarball whose path has a drive-letter colon, which GNU tar takes for a remote host (BT-6204)', async () => {
  await inTmp(async (dir) => {
    // `<dir>/C:/work/x.tar.gz`: `tar -tzf` on this path fails with "Cannot connect to C: resolve failed".
    // Windows cannot name a directory `C:`, but its absolute temp path already starts with one.
    const colon = process.platform === 'win32' ? join(dir, 'work') : join(dir, 'C:', 'work');
    await mkdir(colon, { recursive: true });
    const file = join(colon, 'hello_release-1.0.0.tar.gz');
    await writeFile(file, tarGz([{ name: 'lib', type: '5' }, { name: 'lib/hello_release-1.0.0/ebin/a.beam', data: 'b' }, { name: './releases/1.0.0/x.rel', data: 'r' }]));
    expect(await listTarGzNames(file)).toEqual(['lib', 'lib/hello_release-1.0.0/ebin/a.beam', './releases/1.0.0/x.rel']);
  });
});
