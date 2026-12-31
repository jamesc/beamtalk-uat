// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J8 installs the build that its run began with, also when `edge` is published again meanwhile
// (BT-7553). Hermetic: a directory stands in for GitHub's releases, and a few lines of sh for
// install.sh, with its documented contract only (BEAMTALK_RELEASES_URL, download/<tag>/<archive>
// and its .sha256). The published install.sh itself is what J8 runs.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { sha256File } from '../../lib/hash.ts';
import { candidateReleases, type Candidate } from '../../lib/install.ts';

const NAME = 'beamtalk-edge-linux-x86_64.tar.gz';

const INSTALLER = `set -eu
url="\${BEAMTALK_RELEASES_URL:-$GITHUB}/download/edge/${NAME}"
curl -sSf --proto =file "$url" -o "$T/archive"
curl -sSf --proto =file "$url.sha256" -o "$T/archive.sha256"
[ "$(awk '{print $1}' "$T/archive.sha256")" = "$(sha256sum "$T/archive" | awk '{print $1}')" ] || { echo "Checksum verification failed" >&2; exit 1; }
mkdir -p "$PREFIX"
tar -xzf "$T/archive" -C "$PREFIX" --strip-components=1
`;

/** A run's candidate, an edge release that serves it, and an install.sh stand-in. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'btuat-own candidate-'));
  const build = async (body: string) => {
    const src = join(root, body);
    mkdirSync(join(src, 'beamtalk-edge', 'bin'), { recursive: true });
    writeFileSync(join(src, 'beamtalk-edge', 'bin', 'beamtalk'), body);
    const tgz = join(src, NAME);
    execFileSync('tar', ['-czf', tgz, '-C', src, 'beamtalk-edge']);
    return { tgz, sha: (await sha256File(tgz)).sha256 };
  };
  const github = join(root, 'github');
  mkdirSync(join(github, 'download', 'edge'), { recursive: true });
  const publish = (b: { tgz: string; sha: string }) => {
    copyFileSync(b.tgz, join(github, 'download', 'edge', NAME));
    writeFileSync(join(github, 'download', 'edge', `${NAME}.sha256`), `${b.sha}  ${NAME}\n`);
  };
  const first = await build('first');
  publish(first);
  const cand: Candidate = { manifest: {} as never, tag: 'edge', archive: first.tgz, archiveSha256: first.sha, installerUrl: '' };
  const install = (label: string, env: Record<string, string>) => {
    const t = join(root, label);
    mkdirSync(t);
    const prefix = join(t, 'prefix');
    execFileSync('sh', ['-c', INSTALLER], { env: { PATH: process.env.PATH, T: t, PREFIX: prefix, GITHUB: pathToFileURL(github).href, ...env }, stdio: 'pipe' });
    return readFileSync(join(prefix, 'bin', 'beamtalk'), 'utf8');
  };
  return { root, build, publish, cand, install };
}

test('edge moves during the run: the candidate is installed, not the newer edge (BT-7553)', async () => {
  const { root, build, publish, cand, install } = await setup();
  const own = await candidateReleases(cand, join(root, 'own'));
  publish(await build('second'));
  // Without the run's own copy the newer build comes in, which is what made J8 red.
  expect(install('from-github', {})).toBe('second');
  expect(install('own-copy', own)).toBe('first');
});

test('the own copy is made from the archive that the payload vouches for, and from nothing else (BT-7553)', async () => {
  const { root, build, cand, install } = await setup();
  const other = await build('other');
  await expect(candidateReleases({ ...cand, archive: other.tgz }, join(root, 'own'))).rejects.toThrow(/sha256 .* != payload/);
  // install.sh still has a checksum to refuse a damaged copy with.
  const own = await candidateReleases(cand, join(root, 'own'));
  copyFileSync(other.tgz, join(root, 'own', 'download', 'edge', NAME));
  expect(() => install('damaged', own)).toThrow(/Checksum verification failed/);
});

test('J8 installs the candidate from its own copy, and says so when install.sh did not (BT-7553)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j8-upgrade.test.ts'), 'utf8');
  expect(src).toMatch(
    /const own = await candidateReleases\(cand, [^;]*\);\s*const r = await runInstaller\(uat, installer, installerFlags\(cand\.tag\), own\);\s*expect\([^;]*\)\.toContain\(`Releases: \$\{own\.BEAMTALK_RELEASES_URL\}`\);/,
  );
  // No other install of the candidate, which could still come from GitHub.
  expect(src.match(/installerFlags\(cand\.tag\), own\)/g)).toHaveLength(1);
  expect(src.match(/runInstaller\(uat, installer, installerFlags/g)).toHaveLength(1);
});
