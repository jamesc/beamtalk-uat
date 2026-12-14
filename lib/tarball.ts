// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Just enough tar to craft a hostile release tarball for the adversarial layer (BT-5319):
 * take a real `beamtalk release` tarball, keep every member byte for byte, and append members
 * a safe extractor must refuse (`../` names, absolute names, a symlink out of the tree).
 *
 * Pure Node (zlib), so it works the same on every target; no system tar, no Python.
 */
import { chmod, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK = 512;

/** One member to append. `type` is the ustar typeflag: `0` a file, `1` a hard link, `2` a symlink, `5` a directory. */
export interface TarMember {
  name: string;
  type?: '0' | '1' | '2' | '5';
  data?: string | Buffer;
  linkname?: string;
  mode?: number;
}

/** A member as {@link listTar} reads it: its (long) name, typeflag and size. */
export interface TarEntry {
  name: string;
  type: string;
  size: number;
  linkname: string;
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, '0') + '\0';

function header(name: string, type: string, size: number, linkname = '', mode = 0o644): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(octal(mode, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii'); // uid
  h.write(octal(0, 8), 116, 'ascii'); // gid
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  h.write('        ', 148, 'ascii'); // checksum placeholder (spaces) while summing
  h.write(type, 156, 'ascii');
  h.write(linkname.slice(0, 100), 157, 'utf8');
  h.write('ustar  \0', 257, 'ascii'); // GNU magic + version: GNU readers honour the `L` long names below
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((BLOCK - (b.length % BLOCK)) % BLOCK)]);

/** A GNU long-name (`L`) or long-link (`K`) record, for a name or target over 100 bytes. */
function longRecord(kind: 'L' | 'K', value: string): Buffer {
  const data = Buffer.from(value + '\0', 'utf8');
  return Buffer.concat([header('././@LongLink', kind, data.length), pad(data)]);
}

/** The blocks of one member (with GNU long-name records when needed). */
export function memberBlocks(m: TarMember): Buffer {
  const type = m.type ?? '0';
  const data = type === '0' ? Buffer.from(m.data ?? '') : Buffer.alloc(0);
  const parts: Buffer[] = [];
  if (Buffer.byteLength(m.name) > 100) parts.push(longRecord('L', m.name));
  if (m.linkname && Buffer.byteLength(m.linkname) > 100) parts.push(longRecord('K', m.linkname));
  parts.push(header(m.name, type, data.length, m.linkname ?? '', m.mode ?? (type === '5' ? 0o755 : 0o644)));
  if (data.length) parts.push(pad(data));
  return Buffer.concat(parts);
}

/** The byte offset where the archive's members end (the first all-zero header block). */
function endOfMembers(tar: Buffer): number {
  let off = 0;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) return off;
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    if (!Number.isFinite(size)) throw new Error(`tar: bad size field at offset ${off}`);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error('tar: no end-of-archive marker');
}

/**
 * The member names of a `.tar.gz` on disk, as `tar -tzf` prints them, read in process. Never shells
 * out to `tar`: GNU tar (Git for Windows, first on PATH in bash steps) reads `C:` in an absolute
 * Windows path as a remote host (`tar (child): Cannot connect to C: resolve failed`, BT-6204).
 */
export async function listTarGzNames(path: string): Promise<string[]> {
  return listTar(gunzipSync(await readFile(path))).map((e) => e.name);
}

/** Every member of a (decompressed) tar: GNU long names applied. */
export function listTar(tar: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, b: number) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = h[156] ? String.fromCharCode(h[156]) : '0'; // NUL: an old-style regular file
    const body = tar.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '');
    else if (type === 'K') longLink = body.toString('utf8').replace(/\0.*$/s, '');
    else {
      const prefix = str(345, 500);
      const short = str(0, 100);
      out.push({ name: longName ?? (prefix && h.subarray(257, 263).toString('ascii') === 'ustar\0' ? `${prefix}/${short}` : short), type, size, linkname: longLink ?? str(157, 257) });
      longName = longLink = undefined;
    }
  }
  return out;
}

/**
 * `src` (a .tar.gz) with `extra` members appended after its own, re-gzipped. Every original
 * member is kept byte for byte, so the result is the same release plus the hostile members.
 */
export function appendToTarGz(src: Buffer, extra: TarMember[]): Buffer {
  const tar = gunzipSync(src);
  const end = endOfMembers(tar);
  return gzipSync(Buffer.concat([tar.subarray(0, end), ...extra.map(memberBlocks), Buffer.alloc(BLOCK * 2)]));
}

/**
 * Unpack a `.tar.gz` into `dest` the way an operator's `tar xzf` does: directories, regular
 * files with their permission bits (a release's launcher and its ERTS binaries must stay executable),
 * and symlinks. GNU long names are applied. A member whose name (or a symlink's target) is
 * absolute or climbs out with `..` is refused (the whole unpack throws): this is for the toolchain's own tarballs, and a
 * hostile one is what lib/adversarial.ts tests feed the toolchain, never this.
 */
export async function extractTarGz(src: Buffer, dest: string): Promise<TarEntry[]> {
  const tar = gunzipSync(src);
  const entries: TarEntry[] = [];
  let off = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  /** Symlinks written so far (normalised relative paths): nothing may be written through one. */
  const links: string[] = [];
  const outside = (rel: string) => /^\.\.([\\/]|$)/.test(rel);
  const throughLink = (rel: string) => links.some((l) => rel.startsWith(l + sep));
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, b: number) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    if (!Number.isFinite(size)) throw new Error(`tar: bad size field at offset ${off}`);
    const parsedMode = parseInt(str(100, 108).trim() || '644', 8);
    const mode = Number.isFinite(parsedMode) ? parsedMode : 0o644;
    const type = h[156] ? String.fromCharCode(h[156]) : '0';
    const body = tar.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'K') {
      longLink = body.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    const prefix = str(345, 500);
    const short = str(0, 100);
    const name = longName ?? (prefix && h.subarray(257, 263).toString('ascii') === 'ustar\0' ? `${prefix}/${short}` : short);
    const linkname = longLink ?? str(157, 257);
    longName = longLink = undefined;
    entries.push({ name, type, size, linkname });
    if (type === 'x' || type === 'g') continue; // pax headers: metadata only
    const rel = normalize(name);
    if (isAbsolute(name) || outside(rel)) throw new Error(`tar: refusing member outside the destination: ${name}`);
    if (throughLink(rel)) throw new Error(`tar: refusing member written through a symlink: ${name}`);
    const path = join(dest, rel);
    if (type === '5') {
      await mkdir(path, { recursive: true });
    } else if (type === '0' || type === '7') {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
      if (process.platform !== 'win32') await chmod(path, mode & 0o777);
    } else if (type === '2') {
      // A link out of `dest` would let a later member write through it: refused like a `..` name
      // (and no member is ever written through a link, so a chain of links cannot climb out either).
      if (isAbsolute(linkname) || outside(normalize(join(dirname(rel), linkname)))) throw new Error(`tar: refusing symlink outside the destination: ${name} -> ${linkname}`);
      await mkdir(dirname(path), { recursive: true });
      await symlink(linkname, path);
      links.push(rel);
    } else if (type === '1') {
      // A hard link names an earlier member of the archive: a copy of it.
      const target = normalize(linkname);
      if (isAbsolute(linkname) || outside(target) || throughLink(target)) throw new Error(`tar: refusing hard link outside the destination: ${name} -> ${linkname}`);
      await mkdir(dirname(path), { recursive: true });
      await copyFile(join(dest, target), path);
    } else {
      throw new Error(`tar: unsupported member type ${JSON.stringify(type)} for ${name}`);
    }
  }
  return entries;
}
