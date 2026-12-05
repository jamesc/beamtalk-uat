// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The candidate's VS Code extension (.vsix), as the editors test (BT-5323) finds it.
 *
 * The .vsix is a first-party release asset. When the dispatch payload lists one, `resolve`
 * downloads it with the other assets and verifies its sha256 (lib/resolve.ts); a selector
 * run takes it from the release listing. This module only LOCATES it in the resolve artifact
 * and re-verifies its hash, so the test never installs bytes resolve did not check. When the
 * channel publishes no .vsix there is nothing to test: {@link locateVsix} says so and the
 * test skips with that reason, never passing vacuously.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Manifest, type Channel } from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import { artifactDir } from './install.ts';
import { isVsix } from './resolve.ts';

export { isVsix };

export type VsixLocation =
  | { found: true; path: string; name: string; sha256: string; tag: string }
  /** `channel`: the channel of the release that has none, when there is a release to ask. */
  | { found: false; reason: string; channel?: Channel };

/**
 * The .vsix in the resolve artifact, hash re-checked; or why there is none. `toolchainSelector`
 * (ToolchainInfo.selector): for a `local:` toolchain the artifact is another build's, so a missing
 * .vsix names no channel (nothing that release had to publish is known).
 */
export async function locateVsix(dir: string = artifactDir(), override = process.env.BEAMTALK_UAT_VSIX, toolchainSelector?: string): Promise<VsixLocation> {
  if (override) {
    if (!existsSync(override)) throw new Error(`BEAMTALK_UAT_VSIX points at ${override}, which does not exist`);
    const { sha256 } = await sha256File(override);
    return { found: true, path: override, name: override.split(/[\\/]/).pop()!, sha256, tag: 'local' };
  }
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) {
    return { found: false, reason: `no resolve artifact at ${dir} (a local: selector has no release assets); set BEAMTALK_UAT_VSIX=<path> to test a .vsix by hand` };
  }
  const manifest = Manifest.parse(JSON.parse(await readFile(file, 'utf8')));
  const names = Object.keys(manifest.assets).filter(isVsix);
  if (names.length === 0) {
    const channel = toolchainSelector?.startsWith('local:') ? undefined : manifest.channel;
    return { found: false, channel, reason: `${manifest.channel} release ${manifest.tag} publishes no .vsix (assets: ${Object.keys(manifest.assets).join(', ') || 'none'})` };
  }
  if (names.length > 1) throw new Error(`release ${manifest.tag} lists several .vsix assets (${names.join(', ')}); the editors test expects one`);
  const name = names[0]!;
  const path = join(dir, 'assets', name);
  const want = manifest.assets[name]!.sha256;
  const got = (await sha256File(path)).sha256;
  if (got !== want) throw new Error(`artifact corrupted: ${name} sha256 ${got} != manifest ${want}`);
  return { found: true, path, name, sha256: got, tag: manifest.tag };
}

/** Read one entry of a zip (a .vsix is one) without extracting it; null if absent. */
export function readZipEntry(zip: Buffer, entry: string): Buffer | null {
  if (zip.length < 22) throw new Error('not a zip file (shorter than an end-of-central-directory record)');
  // End of central directory: the last 22+ bytes, signature 0x06054b50.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== entry) continue;
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + size);
    if (method === 0) return Buffer.from(raw);
    if (method === 8) return inflateRawSync(raw);
    throw new Error(`zip entry ${entry}: unsupported compression method ${method}`);
  }
  return null;
}

/** What the editors test needs from the extension's own manifest (`extension/package.json`). */
export interface VsixManifest {
  /** `publisher.name`, the id VS Code activates it by. */
  id: string;
  version: string;
  /** Language ids that claim the `.bt` extension. */
  languages: string[];
  raw: Record<string, unknown>;
}

export function parseVsixPackage(json: string): VsixManifest {
  const raw = JSON.parse(json) as {
    publisher?: string;
    name?: string;
    version?: string;
    contributes?: { languages?: Array<{ id: string; extensions?: string[] }> };
  };
  if (!raw.publisher || !raw.name || !raw.version) throw new Error('the .vsix package.json has no publisher/name/version');
  const languages = (raw.contributes?.languages ?? []).filter((l) => (l.extensions ?? []).includes('.bt')).map((l) => l.id);
  return { id: `${raw.publisher}.${raw.name}`, version: raw.version, languages, raw };
}

export async function readVsixManifest(path: string): Promise<VsixManifest> {
  const entry = readZipEntry(await readFile(path), 'extension/package.json');
  if (!entry) throw new Error(`${path} has no extension/package.json: not a VS Code extension package`);
  return parseVsixPackage(entry.toString('utf8'));
}
