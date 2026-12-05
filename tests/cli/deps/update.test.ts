// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk deps update` (ADR 0154 § 5, BT-5316): moves git (and re-resolves
// registry) pins in beamtalk.lock; the manifest is never edited. Local bare repositories
// only.

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { expect, plain, scaffold, test, type Uat } from '../../../lib/index.ts';
import { fileUrl, git, ok, packageWithRemote, pushChange, text, IDENT } from '../git-support.ts';

/** `uat.bt` with BEAMTALK_REGISTRY always pointing at the test's own sandbox registry (see registryDir), never the real index. */
const bt = (uat: Uat, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
  uat.bt(args, { ...opts, env: { BEAMTALK_REGISTRY: join(uat.env.work, 'registry'), ...IDENT } });

test('deps update with nothing to update says so on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await scaffold(uat, 'dep1');
  expect((await bt(uat, ['deps', 'add', 'dep1', '--path', '../dep1'], { cwd: lib })).code).toBe(0);
  await uat.step('beamtalk deps update (a path dependency only)', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: lib });
    ok(r);
    expect(r.stdout).toContain('No git, registry, or native dependencies to update');
    expect(r.stderr).toBe('');
  });
});

test('deps update advances a branch dependency to its new head, rewrites only the lock, and then reports up to date', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dep = await packageWithRemote(uat, 'libdep');
  const app = await scaffold(uat, 'app');
  await uat.step('setup: deps add libdep --branch main', async () => {
    ok(await bt(uat, ['deps', 'add', 'libdep', '--git', dep.url, '--branch', 'main'], { cwd: app }));
  });
  const manifestBefore = await text(join(app, 'beamtalk.toml'));
  const oldSha = /sha = "([0-9a-f]{40})"/.exec(await text(join(app, 'beamtalk.lock')))![1]!;
  await uat.step('beamtalk deps update (already current)', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: already up-to-date (${oldSha.slice(0, 7)})`);
  });
  const newSha = await pushChange(uat, dep.dir);
  await uat.step('beamtalk deps update after the dependency moved', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: ${oldSha.slice(0, 7)} -> ${newSha.slice(0, 7)}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('the lock has the new commit; the manifest is untouched', async () => {
    expect(await text(join(app, 'beamtalk.lock'))).toContain(`sha = "${newSha}"`);
    expect(await text(join(app, 'beamtalk.toml'))).toBe(manifestBefore);
  });
  await uat.step('a second update is a no-op', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`libdep: already up-to-date (${newSha.slice(0, 7)})`);
  });
});

test('deps update NAME re-pins only that dependency in the lock', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const aa = await packageWithRemote(uat, 'aa');
  const bb = await packageWithRemote(uat, 'bb');
  const app = await scaffold(uat, 'app');
  await uat.step('setup: two branch dependencies', async () => {
    ok(await bt(uat, ['deps', 'add', 'aa', '--git', aa.url, '--branch', 'main'], { cwd: app }));
    ok(await bt(uat, ['deps', 'add', 'bb', '--git', bb.url, '--branch', 'main'], { cwd: app }));
  });
  const bbPin = /name = "bb"[\s\S]*?sha = "([0-9a-f]{40})"/.exec(await text(join(app, 'beamtalk.lock')))![1]!;
  const aaNew = await pushChange(uat, aa.dir);
  const bbNew = await pushChange(uat, bb.dir);
  await uat.step('beamtalk deps update aa', async () => {
    const r = await bt(uat, ['deps', 'update', 'aa'], { cwd: app });
    ok(r);
    expect(r.stdout).toContain(`-> ${aaNew.slice(0, 7)}`);
    expect(r.stderr).toBe('');
  });
  await uat.step('aa moved in the lock, bb did not', async () => {
    const lock = await text(join(app, 'beamtalk.lock'));
    expect(lock).toContain(`sha = "${aaNew}"`);
    expect(lock).toContain(`sha = "${bbPin}"`);
    expect(lock).not.toContain(bbNew);
  });
  await uat.step('a plain deps update then moves bb too', async () => {
    ok(await bt(uat, ['deps', 'update'], { cwd: app }));
    expect(await text(join(app, 'beamtalk.lock'))).toContain(`sha = "${bbNew}"`);
  });
});

test('deps update of an unknown dependency exits 1; outside a project exits 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  await uat.step('beamtalk deps update nope', async () => {
    const r = await bt(uat, ['deps', 'update', 'nope'], { cwd: lib });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Dependency 'nope' not found in beamtalk.toml");
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk deps update in an empty directory', async () => {
    const r = await bt(uat, ['deps', 'update']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('deps update accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const lib = await scaffold(uat, 'lib');
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk deps update ${flag}`, async () => {
      const r = await bt(uat, ['deps', 'update', flag], { cwd: lib });
      ok(r);
      expect(r.stdout).toContain('No git, registry, or native dependencies to update');
      expect(r.stdout, 'tracing must not reach stdout').not.toMatch(/\b(DEBUG|TRACE)\b/);
    });
  }
  await uat.step('beamtalk deps update --help', async () => {
    const r = await bt(uat, ['deps', 'update', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? deps update/);
    expect(r.stderr).toBe('');
  });
});

// ── The dependency graph through git dependencies (BT-5721; BT-5133 item 9, BT-5186 item 5) ──
// Each package is a scaffolded library pushed to a local bare repository, with its own git
// dependencies (on other local bare repositories) written into its manifest before the push.

/** The `file://` URL `name`'s bare repository will have, so a dependent can name it before it exists. */
const remoteUrl = (uat: Uat, name: string) => fileUrl(join(uat.env.work, `${name}.git`));

/** A `name = { git = <url>, tag = <tag> }` line for `[dependencies]`. */
const gitDep = (uat: Uat, name: string, tag: string) => `${name} = { git = ${JSON.stringify(remoteUrl(uat, name))}, tag = ${JSON.stringify(tag)} }`;

/** Put `lines` under `[dependencies]` of the package at `dir`. */
async function withDeps(dir: string, lines: string[]): Promise<void> {
  const path = join(dir, 'beamtalk.toml');
  const t = await readFile(path, 'utf8');
  if (!/^\[dependencies\][ \t]*\r?$/m.test(t)) throw new Error(`no [dependencies] table in ${path}`);
  await writeFile(path, t.replace(/^\[dependencies\][ \t]*\r?$/m, ['[dependencies]', ...lines].join('\n')));
}

/**
 * A library `name` whose manifest declares `deps`, committed and tagged with each of `tags` in
 * turn (each tag a new commit), and pushed to its bare repository (`remoteUrl`).
 */
async function gitPackage(uat: Uat, name: string, deps: string[], tags = ['v1.0.0']): Promise<string> {
  const dir = await scaffold(uat, name);
  await withDeps(dir, deps);
  await git(uat, uat.env.work, 'init', '--bare', '-q', join(uat.env.work, `${name}.git`));
  await git(uat, dir, 'init', '-q');
  await git(uat, dir, 'remote', 'add', 'origin', remoteUrl(uat, name));
  for (const [i, tag] of tags.entries()) {
    if (i > 0) await writeFile(join(dir, 'CHANGES.md'), `${tag}\n`);
    await git(uat, dir, 'add', '-A');
    await git(uat, dir, 'commit', '-q', '-m', tag);
    await git(uat, dir, 'tag', tag);
  }
  await git(uat, dir, 'push', '-q', 'origin', 'main', ...tags);
  return dir;
}

/** The `[[package]]` entries of a project's beamtalk.lock (plain TOML: these URLs are local fixtures). */
async function lockedPackages(project: string): Promise<{ name?: string; reference?: string; sha?: string }[]> {
  const lock = parseToml(await readFile(join(project, 'beamtalk.lock'), 'utf8')) as { package?: { name?: string; reference?: string; sha?: string }[] };
  return lock.package ?? [];
}

test('a diamond of git dependencies (app to B and C, both to D at one tag) locks D once, through build and deps update', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await gitPackage(uat, 'dd', []);
  await gitPackage(uat, 'bb', [gitDep(uat, 'dd', 'v1.0.0')]);
  await gitPackage(uat, 'cc', [gitDep(uat, 'dd', 'v1.0.0')]);
  const app = await scaffold(uat, 'app');
  await withDeps(app, [gitDep(uat, 'bb', 'v1.0.0'), gitDep(uat, 'cc', 'v1.0.0')]);
  await uat.step('beamtalk build resolves the diamond', async () => {
    const r = await bt(uat, ['build'], { cwd: app, timeoutMs: 150_000 });
    ok(r);
  }, { timeoutMs: 180_000 });
  const first = await uat.step('beamtalk.lock has one entry per package: dd once', async () => {
    const pkgs = await lockedPackages(app);
    expect(pkgs.map((p) => p.name).sort()).toEqual(['bb', 'cc', 'dd']);
    expect(pkgs.find((p) => p.name === 'dd')!.reference).toBe('tag:v1.0.0');
    return pkgs;
  });
  await uat.step('dd was compiled once: one dd under _build/deps', async () => {
    const built = (await readdir(join(app, '_build', 'deps'), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    expect(built.filter((n) => /^dd\b/.test(n)), built.join(', ')).toEqual(['dd']);
  });
  await uat.step('beamtalk deps update keeps one dd entry, at the same commit', async () => {
    const r = await bt(uat, ['deps', 'update'], { cwd: app, timeoutMs: 150_000 });
    ok(r);
    expect(await lockedPackages(app)).toEqual(first);
  }, { timeoutMs: 180_000 });
});

test('two git dependencies that need D at different tags: build and deps update fail naming both requesters, and write no lock', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await gitPackage(uat, 'dd', [], ['v1.0.0', 'v2.0.0']);
  await gitPackage(uat, 'bb', [gitDep(uat, 'dd', 'v1.0.0')]);
  await gitPackage(uat, 'cc', [gitDep(uat, 'dd', 'v2.0.0')]);
  const app = await scaffold(uat, 'app');
  await withDeps(app, [gitDep(uat, 'bb', 'v1.0.0'), gitDep(uat, 'cc', 'v1.0.0')]);
  for (const cmd of [['build'], ['deps', 'update']]) {
    await uat.step(`beamtalk ${cmd.join(' ')}`, async () => {
      const r = await bt(uat, cmd, { cwd: app, timeoutMs: 150_000 });
      expect(r.code, r.stdout + r.stderr).toBe(1);
      const err = plain(r.stderr);
      expect(err).toMatch(/'dd'/);
      expect(err).toMatch(/'bb' requires/);
      expect(err).toMatch(/'cc' requires/);
    }, { timeoutMs: 180_000 });
  }
  await uat.step('no beamtalk.lock was written', async () => {
    await expect(readFile(join(app, 'beamtalk.lock'), 'utf8')).rejects.toThrow(/ENOENT/);
  });
});

test('a cycle through two git dependencies is refused, and the error names the cycle', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  // xx and yy name each other's repository: their URLs are fixed before either is pushed.
  await gitPackage(uat, 'xx', [gitDep(uat, 'yy', 'v1.0.0')]);
  await gitPackage(uat, 'yy', [gitDep(uat, 'xx', 'v1.0.0')]);
  const app = await scaffold(uat, 'app');
  await withDeps(app, [gitDep(uat, 'xx', 'v1.0.0')]);
  await uat.step('beamtalk build (app -> xx -> yy -> xx)', async () => {
    const r = await bt(uat, ['build'], { cwd: app, timeoutMs: 150_000 });
    expect(r.code, r.stdout + r.stderr).toBe(1);
    expect(plain(r.stderr)).toMatch(/[Cc]ircular dependency[^\n]*xx -> yy -> xx/);
    expect(r.stdout).toBe('');
  }, { timeoutMs: 180_000 });
  await uat.step('no beamtalk.lock was written', async () => {
    await expect(readFile(join(app, 'beamtalk.lock'), 'utf8')).rejects.toThrow(/ENOENT/);
  });
});
