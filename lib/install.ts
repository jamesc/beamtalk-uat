// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * What J1 needs to drive the documented installer against the candidate: the channel
 * flag for the tag under test, and the resolve artifact (manifest + the verified archive).
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Manifest, type TargetName } from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import { uatDir } from './toolchain.ts';

export const RELEASES = 'https://github.com/jamesc/beamtalk/releases';

/** install.sh's documented channel flag for a release tag. */
export function installerFlags(tag: string): string[] {
  if (tag === 'edge') return ['--edge'];
  if (tag === 'nightly') return ['--nightly'];
  if (/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) return ['--version', tag];
  throw new Error(`no documented install.sh channel flag for tag ${JSON.stringify(tag)}`);
}

export interface Candidate {
  manifest: Manifest;
  tag: string;
  /** The archive the resolve job downloaded and verified against the payload's sha256. */
  archive: string;
  archiveSha256: string;
  /** install.sh as a published release asset: URL, and the local copy if resolve kept it. */
  installerUrl: string;
  installerLocal?: string;
}

/** The artifact directory of this run: CI shards set it; local runs resolved into .uat. */
export function artifactDir(): string {
  return process.env.BEAMTALK_UAT_ARTIFACT_DIR || join(uatDir(), 'resolved');
}

export async function loadCandidate(target: TargetName): Promise<Candidate> {
  const dir = artifactDir();
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) {
    throw new Error(
      `J1 tests the installer against a published release, but there is no resolve artifact at ${dir}.\n` +
        'Run it with BEAMTALK_UAT_VERSION=latest|edge|nightly|vX.Y.Z (not local:<path>), or leave it out with --grep-invert @install.',
    );
  }
  const manifest = Manifest.parse(JSON.parse(await readFile(file, 'utf8')));
  const name = manifest.toolchains[target];
  if (!name) throw new Error(`manifest has no toolchain archive for ${target}`);
  const asset = manifest.assets[name];
  if (!asset) throw new Error(`manifest lists ${name} as the ${target} toolchain but has no sha256 for it`);
  const archive = join(dir, 'assets', name);
  const local = join(dir, 'assets', 'install.sh');
  return {
    manifest,
    tag: manifest.tag,
    archive,
    archiveSha256: asset.sha256,
    installerUrl: `${RELEASES}/download/${manifest.tag}/install.sh`,
    installerLocal: existsSync(local) ? local : undefined,
  };
}

export async function verifiedArchive(c: Candidate): Promise<string> {
  const got = (await sha256File(c.archive)).sha256;
  if (got !== c.archiveSha256) throw new Error(`archive ${c.archive} sha256 ${got} != payload ${c.archiveSha256}`);
  return c.archive;
}
