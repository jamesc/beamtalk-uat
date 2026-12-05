// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk release` (ADR 0154 § 5, BT-5316): assembles an OTP release. The
// summary is program output on stdout, progress on stderr. J4 (journeys) boots one;
// this checks the command's own contract. There is no `--format json`.

import { existsSync } from 'node:fs';
import { mkdir, readFile, symlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, listFiles, plain, scaffold, snapshot, test, writeSource, type Uat } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture, type BuiltRelease } from '../../lib/release.ts';
import { extractTarGz, listTar } from '../../lib/tarball.ts';

const SLOW = { timeoutMs: 180_000 };

test('release builds an OTP release and a tarball, summary on stdout, progress on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  const sources = await snapshot(dir);
  await uat.step('beamtalk release', async () => {
    const r = await uat.bt(['release'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Built release app-0\.1\.0 \(with ERTS \S+, \S+\)/);
    expect(r.stderr).toContain('Building...');
    expect(r.stderr).toContain('Building tarball...');
  }, { timeoutMs: 200_000 });
  await uat.step('the effects are under _build/release and nothing else', async () => {
    const root = join(dir, '_build', 'release', 'app-0.1.0');
    for (const d of ['bin', 'lib', 'releases']) expect(existsSync(join(root, d)), d).toBe(true);
    const top = await listFiles(join(dir, '_build', 'release'));
    expect(top.some((f) => /^app-0\.1\.0\.tar\.gz$/.test(f)), top.slice(0, 20).join(',')).toBe(true);
    const after = await snapshot(dir, ['_build']);
    for (const [f, h] of Object.entries(sources)) expect(after[f], `${f} must be left alone`).toBe(h);
  });
});

test('release --no-include-erts leaves the ERTS out and says what the host needs', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await uat.step('beamtalk release --no-include-erts --output slim', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--output', 'slim'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/no ERTS bundled/);
    expect(r.stdout).toContain('requires a host Erlang/OTP');
  }, { timeoutMs: 200_000 });
  const top = await listFiles(join(dir, 'slim'));
  expect(top.some((f) => /^erts-/.test(f)), top.slice(0, 20).join(',')).toBe(false);
  expect(existsSync(join(dir, 'slim', 'bin'))).toBe(true);
});

test('release --output refuses a non-empty directory it did not write: exit 1, nothing deleted', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await writeSource(dir, 'busy/keep.txt', 'mine\n');
  await uat.step('beamtalk release --output busy', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--output', 'busy'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(plain(r.stderr)).toMatch(/already exists and was not[\s│]+written by `beamtalk release`/);
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
  expect(existsSync(join(dir, 'busy', 'keep.txt'))).toBe(true);
});

test('release --upgrade-from a missing path exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await uat.step('beamtalk release --upgrade-from nonexist', async () => {
    const r = await uat.bt(['release', '--no-include-erts', '--upgrade-from', 'nonexist'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--upgrade-from 'nonexist' does not exist");
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});

test('release of a library (no [application] supervisor) exits 1 saying a root supervisor is needed', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'lib');
  await uat.step('beamtalk release', async () => {
    const r = await uat.bt(['release', '--no-include-erts'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('requires a root supervisor');
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
});

test('release outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk release in an empty directory', async () => {
    const r = await uat.bt(['release']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No 'beamtalk.toml' found");
    expect(r.stdout).toBe('');
  });
});

test('release accepts -v, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk release -v -vv outside a project still fails cleanly', async () => {
    for (const flag of ['-v', '-vv']) {
      const r = await uat.bt(['release', flag]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("No 'beamtalk.toml' found");
    }
  });
  await uat.step('beamtalk release --help', async () => {
    const r = await uat.bt(['release', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? release/);
    expect(r.stdout).toContain('--no-include-erts');
    expect(r.stderr).toBe('');
  });
});

// ── Release contents (BT-5721, BT-5072) ─────────────────────────────────────
// fixtures/native_release has native/native_release_native.erl and priv/d.txt, and a path
// dependency (fixtures/native_release_dep) with its own native module and priv/dep.txt.

const NATIVE_APP = 'native_release';
const NATIVE_DEP = 'native_release_dep';

/** Both fixtures, side by side in the work dir (the app's manifest names `../native_release_dep`). */
async function stageNativeRelease(uat: Uat): Promise<string> {
  await stageFixture(NATIVE_DEP, join(uat.env.work, NATIVE_DEP));
  return stageFixture(NATIVE_APP, join(uat.env.work, NATIVE_APP));
}

/** `beamtalk release` in `project`, which must succeed and report a tarball. */
async function releaseWithTarball(uat: Uat, project: string): Promise<BuiltRelease & { tarball: string }> {
  const { result, built } = await buildRelease(uat, project, [], { timeoutMs: 180_000 });
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(built!.tarball, `beamtalk release reported no tarball\n${result.stdout}${result.stderr}`).toBeTruthy();
  return { ...built!, tarball: isAbsolute(built!.tarball!) ? built!.tarball! : join(project, built!.tarball!) };
}

test('release stages the project\'s and a path dependency\'s native modules and priv/ files into their own apps, in the release and its tarball (BT-5072)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const project = await stageNativeRelease(uat);
  const built = await uat.step('beamtalk release', () => releaseWithTarball(uat, project), { timeoutMs: 200_000 });
  const app = `lib/${NATIVE_APP}-1.0.0`;
  const dep = `lib/${NATIVE_DEP}-0.1.0`;
  // Every file each app must carry: its Beamtalk class, its native module, its priv file.
  const expected = [
    `${app}/ebin/bt@${NATIVE_APP}@probe.beam`,
    `${app}/ebin/${NATIVE_APP}_native.beam`,
    `${app}/priv/d.txt`,
    `${dep}/ebin/bt@${NATIVE_DEP}@${NATIVE_DEP}.beam`,
    `${dep}/ebin/${NATIVE_DEP}_native.beam`,
    `${dep}/priv/dep.txt`,
  ];
  /** Each native module and priv file, wherever it landed: it must be in its own app, once. */
  const placed = (files: string[]) =>
    Object.fromEntries(
      [`${NATIVE_APP}_native.beam`, `${NATIVE_DEP}_native.beam`, 'd.txt', 'dep.txt'].map((f) => [f, files.filter((p) => p.endsWith(`/${f}`)).sort()]),
    );
  const wanted = placed(expected);
  await uat.step('the tarball lists the beams and priv files of both apps, each in its own app', async () => {
    const names = listTar(gunzipSync(await readFile(built.tarball))).filter((e) => e.type === '0').map((e) => e.name.replace(/^\.\//, ''));
    for (const f of expected) expect(names, `${f} in ${built.tarball}`).toContain(f);
    expect(placed(names)).toEqual(wanted);
  });
  await uat.step('the release directory has the same files in the same apps', async () => {
    const files = await listFiles(built.dir);
    for (const f of expected) expect(files, `${f} in ${built.dir}`).toContain(f);
    expect(placed(files)).toEqual(wanted);
  });
  await uat.step('the priv files are the sources\' bytes', async () => {
    expect(await readFile(join(built.dir, app, 'priv', 'd.txt'), 'utf8')).toBe(await readFile(join(project, 'priv', 'd.txt'), 'utf8'));
    expect(await readFile(join(built.dir, dep, 'priv', 'dep.txt'), 'utf8')).toBe(await readFile(join(uat.env.work, NATIVE_DEP, 'priv', 'dep.txt'), 'utf8'));
  });
});

test('the release tarball, unpacked into a fresh directory, starts and answers its own and its dependency\'s native and priv calls over rpc (BT-5072)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const project = await stageNativeRelease(uat);
  const built = await uat.step('beamtalk release', () => releaseWithTarball(uat, project), { timeoutMs: 200_000 });
  const unpacked = join(uat.env.work, 'unpacked');
  await uat.step('unpack the tarball into a fresh directory, as an operator copying it to a server does', async () => {
    await mkdir(unpacked, { recursive: true });
    await extractTarGz(await readFile(built.tarball), unpacked);
  });
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('tarball'), RELEASE_COOKIE: uat.env.cookie() };
  const rel = new Release(uat, { name: NATIVE_APP, vsn: '1.0.0', dir: unpacked }, env);
  await uat.step('the unpacked tarball has its launcher', async () => {
    const top = await listFiles(unpacked);
    expect(existsSync(rel.launcher.path), `${rel.launcher.path}; the tarball holds: ${[...new Set(top.map((f) => f.split('/').slice(0, 2).join('/')))].join(', ')}`).toBe(true);
  });
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));
  const node = await uat.step('start: foreground in the background, until ping answers', async () => {
    const proc = await rel.foreground();
    const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${NATIVE_APP} (unpacked tarball)` });
    expect(pong.stdout).toMatch(/is running \(pong\)/);
    return proc;
  }, { timeoutMs: 120_000 });
  await uat.step('rpc calls the project\'s and the dependency\'s native functions, and reads each app\'s priv file', async () => {
    for (const [expr, want] of [
      ['Probe answer', 42],
      ['Probe depAnswer', 7],
      ['Probe privText', 'native_release priv data'],
      ['Probe depPrivText', 'native_release_dep priv data'],
    ] as const) {
      const { result, value } = await rel.rpcTerm(expr);
      expect(result.code, `rpc "${expr}"\n${result.stdout}${result.stderr}`).toBe(0);
      expect(value, `rpc "${expr}" printed ${result.stdout}`).toEqual(want);
    }
  });
  await uat.step('stop: the node exits cleanly', async () => {
    const r = await rel.stop();
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(0);
  });
});

test('release refuses a priv/ symlink that points outside the project: exit 1 naming it, and no tarball', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const project = await stageNativeRelease(uat);
  const outside = join(uat.env.work, 'outside');
  await writeSource(outside, 'secret.txt', 'not part of the release\n');
  await uat.step('priv/leak points at a directory outside the project', async () => {
    // A junction on Windows: it needs no symlink privilege, and it is a link out all the same.
    await symlink(outside, join(project, 'priv', 'leak'), process.platform === 'win32' ? 'junction' : 'dir');
  });
  await uat.step('beamtalk release', async () => {
    const r = await uat.bt(['release'], { cwd: project, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(1);
    expect(plain(r.stderr)).toMatch(/leak/);
    // A link by any name: on Windows it is a junction (a reparse point).
    expect(plain(r.stderr)).toMatch(/symlink|junction|reparse point/i);
    expect(plain(r.stderr)).toMatch(/outside/i);
    expect(r.stdout).toBe('');
  }, { timeoutMs: 200_000 });
  await uat.step('no tarball (and no release) was written, and nothing outside was touched', async () => {
    const out = join(project, '_build', 'release');
    const written = existsSync(out) ? await listFiles(out) : [];
    expect(written.filter((f) => /\.tar\.gz$/.test(f)), written.slice(0, 20).join(',')).toEqual([]);
    expect(written.filter((f) => /(^|\/)(secret\.txt|leak)(\/|$)/.test(f)), 'the link target was copied').toEqual([]);
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('not part of the release\n');
  });
});
