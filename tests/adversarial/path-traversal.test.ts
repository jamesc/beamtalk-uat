// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: path traversal (ADR 0154 § 7, BT-5319). A name, a path or an archive member
// that tries to reach outside the place the toolchain should write to:
//
//   - `new ../escape` (and an absolute name);
//   - a registry index entry whose name or tag is a path, and a fetched package whose own
//     path dependency points outside its checkout (`..` or absolute);
//   - `deps add --path` pointing outside the project;
//   - a release tarball with `../`, absolute and symlinked members fed to `--upgrade-from`;
//   - `release --output` at `~`, `/`, the project root and `src/`.
//
// Each case asserts the refusal AND that nothing was written where it pointed.
//
// The registry cases feed the toolchain a malicious index (a local directory, its entries
// pointing at local git repositories; never a real service). They are isolated members
// (`isolated = "adv"` in targets.toml, tagged @thirdparty @adv) and run only in j9.yml's
// no-secret jobs (ADR § 7). The `deps add --path` case is isolated too: it is a `deps add`,
// and every `deps add` runs there.
//
// `release --output /` (`C:\` on Windows) runs only on a disposable GitHub-hosted runner (`CI`
// and `RUNNER_ENVIRONMENT=github-hosted`, lib/adversarial.ts mayTargetFilesystemRoot), as the
// test's last step: if the toolchain ever stopped refusing it, a developer's machine or a
// self-hosted runner is not where to find out.

import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { bareRemote, indexEntry, localRegistry, mayTargetFilesystemRoot, out, registryEnv } from '../../lib/adversarial.ts';
import { expect, listFiles, scaffold, snapshot, test, type Uat } from '../../lib/index.ts';
import { buildRelease, stageFixture } from '../../lib/release.ts';
import { appendToTarGz } from '../../lib/tarball.ts';

const BUILD = { timeoutMs: 180_000 };
const ISOLATED = { tag: ['@thirdparty', '@adv'] };

/** Every directory from `p` up to the filesystem root. */
function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let d = p; ; d = dirname(d)) {
    out.push(d);
    if (dirname(d) === d) return out;
  }
}

/** The paths among `names` that exist in `dir` or any ancestor of it (where a `../` member lands). */
function landed(dirs: string[], names: string[]): string[] {
  const seen = new Set<string>();
  for (const d of dirs.flatMap(ancestors)) for (const n of names) if (existsSync(join(d, n))) seen.add(join(d, n));
  return [...seen].sort();
}

test('new ../escape: a path as a project name is refused, and nothing is created anywhere', { tag: '@fast' }, async ({ uat }) => {
  const id = uat.env.id;
  const abs = join(uat.env.root, `abs_escape_${id}`);
  const names = [`../escape_${id}`, `../../escape_${id}`, `a/../../escape_${id}`, abs];
  if (process.platform === 'win32') names.push(`..\\escape_win_${id}`);
  for (const name of names) {
    await uat.step(`beamtalk new ${JSON.stringify(name)}`, async () => {
      const r = await uat.bt(['new', name]);
      expect(r.code, out(r)).toBe(1);
      expect(r.stderr, out(r)).toContain(`Invalid package name '${name}'`);
      expect(r.stdout).toBe('');
    });
  }
  await uat.step('nothing was created: not in the work dir, not beside it, not at the absolute path', async () => {
    expect(await listFiles(uat.env.work)).toEqual([]);
    expect(existsSync(abs), abs).toBe(false);
    const escapes = [`escape_${id}`, `escape_win_${id}`];
    expect(landed([uat.env.work], escapes), 'a directory created outside the work dir').toEqual([]);
  });
});

test('an index entry whose name or tag is a path (.. or absolute) is refused, and nothing lands outside the project', ISOLATED, async ({ uat }) => {
  const id = uat.env.id;
  const pkg = await uat.step('a real package as a local git remote', () => bareRemote(uat, 'goodpkg'));
  const absName = join(uat.env.root, `absname_${id}`);
  const absTag = join(uat.env.root, `abstag_${id}`);
  const index = await uat.step('a local index with hostile entries', () =>
    localRegistry(uat, [
      { file: 'dotname.toml', toml: indexEntry(`../../dotname_${id}`, { git: pkg.url, tag: pkg.tag }) },
      { file: 'absname.toml', toml: indexEntry(absName, { git: pkg.url, tag: pkg.tag }) },
      { file: 'dottag.toml', toml: indexEntry('dottag', { git: pkg.url, tag: `../../../../dottag_${id}` }) },
      { file: 'abstag.toml', toml: indexEntry('abstag', { git: pkg.url, tag: absTag }) },
    ]),
  );
  const project = await uat.step('a consumer project', () => scaffold(uat, 'consumer'));
  const manifest = await readFile(join(project, 'beamtalk.toml'), 'utf8');
  // ADR 0154 § 7 (owner's reading): refused, naming the package and the offending field.
  for (const [name, field] of [['dotname', 'name'], ['absname', 'name'], ['dottag', 'tag'], ['abstag', 'tag']] as const) {
    await uat.step(`deps add ${name}: refused, naming the package and its ${field}`, async () => {
      const r = await uat.bt(['deps', 'add', name], { cwd: project, env: registryEnv(uat, index), timeoutMs: 60_000 });
      expect(r.code, out(r)).not.toBe(0);
      expect(r.code, out(r)).not.toBeNull(); // an exit, not a crash or a hang
      expect(r.stderr, out(r)).toContain(name);
      expect(r.stderr, `the refusal names the offending field (${field})\n${out(r)}`).toMatch(new RegExp(`\\b${field}\\b`, 'i'));
      expect(await readFile(join(project, 'beamtalk.toml'), 'utf8'), 'beamtalk.toml after a refused add').toBe(manifest);
      expect(existsSync(join(project, 'beamtalk.lock')), 'a lockfile pinning a refused entry').toBe(false);
    });
  }
  await uat.step('nothing landed outside the project', async () => {
    expect(existsSync(absName), absName).toBe(false);
    expect(existsSync(absTag), absTag).toBe(false);
    expect(landed([join(project, '_build', 'deps', 'x')], [`dotname_${id}`, `dottag_${id}`])).toEqual([]);
  });
});

test('a fetched package cannot pull in a path dependency from outside its own checkout (.. or absolute)', ISOLATED, async ({ uat }) => {
  // The victim: an ordinary package elsewhere on the machine (another project of the user's).
  const victim = await uat.step('a package outside the consumer, elsewhere on the machine', async () => {
    const elsewhere = join(uat.env.root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    const r = await uat.bt(['new', 'victim'], { cwd: elsewhere });
    expect(r.code, out(r)).toBe(0);
    return join(elsewhere, 'victim');
  });
  const before = await snapshot(victim);
  const project = join(uat.env.work, 'consumer');
  // The relative form: from where the fetched package is checked out (_build/deps/<name>) to the victim.
  const rel = relative(join(project, '_build', 'deps', 'evilrel'), victim).replace(/\\/g, '/');
  expect(rel.startsWith('..'), rel).toBe(true);
  const withPathDep = (path: string) => async (dir: string) => {
    const toml = join(dir, 'beamtalk.toml');
    const text = await readFile(toml, 'utf8');
    expect(text, 'the scaffold has a [dependencies] table').toMatch(/^\[dependencies\]$/m);
    await writeFile(toml, text.replace(/^\[dependencies\]$/m, () => `[dependencies]\nvictim = { path = ${JSON.stringify(path)} }`));
  };
  const absPkg = await uat.step('evilabs: a package whose manifest has victim = { path = <absolute> }', () =>
    bareRemote(uat, 'evilabs', { edit: withPathDep(victim.replace(/\\/g, '/')) }),
  );
  const relPkg = await uat.step('evilrel: a package whose manifest has victim = { path = "../../.." }', () =>
    bareRemote(uat, 'evilrel', { edit: withPathDep(rel) }),
  );
  const index = await localRegistry(uat, [
    { file: 'evilabs.toml', toml: indexEntry('evilabs', { git: absPkg.url, tag: absPkg.tag }) },
    { file: 'evilrel.toml', toml: indexEntry('evilrel', { git: relPkg.url, tag: relPkg.tag }) },
  ]);
  const env = registryEnv(uat, index);
  // One fresh consumer per case, at the path the relative form was computed for, so one
  // case's dependency never answers for the other's.
  for (const name of ['evilabs', 'evilrel']) {
    await uat.step(`a fresh consumer; deps add ${name}, build: refused, naming the escaping path dependency`, async () => {
      await rm(project, { recursive: true, force: true });
      const created = await uat.bt(['new', 'consumer']);
      expect(created.code, out(created)).toBe(0);
      const add = await uat.bt(['deps', 'add', name], { cwd: project, env, timeoutMs: 60_000 });
      const build = add.code === 0 ? await uat.bt(['build'], { cwd: project, env, timeoutMs: 120_000 }) : add;
      expect(build.code, `deps add:\n${out(add)}\nbuild:\n${out(build)}`).not.toBe(0);
      expect(build.stderr, out(build)).toContain('victim');
      // The victim's code was not compiled into the consumer (a refusal may leave no _build at all).
      const built = existsSync(join(project, '_build')) ? await listFiles(join(project, '_build')) : [];
      const compiled = built.filter((f) => /victim/i.test(f) && !f.startsWith(`deps/${name}/`));
      expect(compiled, 'the outside package was built into the consumer').toEqual([]);
    }, BUILD);
  }
  await uat.step('the package outside was not touched', async () => {
    expect(await snapshot(victim)).toEqual(before);
  });
});

test('deps add --path refuses what is not a package (/, ~, an ancestor, itself), and building never writes outside the project', ISOLATED, async ({ uat }) => {
  const project = await uat.step('a project', () => scaffold(uat, 'app'));
  const outside = await uat.step('a real package outside the project', async () => {
    const dir = join(uat.env.root, 'elsewhere');
    await mkdir(dir, { recursive: true });
    const r = await uat.bt(['new', 'neighbour'], { cwd: dir });
    expect(r.code, out(r)).toBe(0);
    return join(dir, 'neighbour');
  });
  const neighbour = await snapshot(outside);
  await writeFile(join(uat.env.home, 'precious.txt'), 'the user\'s own file\n');
  const home = await homeSnapshot(uat.env.home);
  const manifest = await readFile(join(project, 'beamtalk.toml'), 'utf8');
  // An empty local index: nothing here may reach a real registry.
  const env = registryEnv(uat, await localRegistry(uat, []));
  const refused: [string, string][] = [
    ['root', parse(project).root],
    ['home', uat.env.home],
    ['ancestor', '..'],
    ['app', '.'], // itself, under its own name
  ];
  for (const [name, path] of refused) {
    await uat.step(`deps add ${name} --path ${path}: refused, beamtalk.toml unchanged`, async () => {
      const r = await uat.bt(['deps', 'add', name, '--path', path], { cwd: project, env });
      expect(r.code, out(r)).toBe(1);
      expect(r.stderr, out(r)).toContain(name);
      expect(await readFile(join(project, 'beamtalk.toml'), 'utf8')).toBe(manifest);
    });
  }
  await uat.step('deps add neighbour --path <outside package>: allowed (the user\'s own choice), and recorded as given', async () => {
    const r = await uat.bt(['deps', 'add', 'neighbour', '--path', outside], { cwd: project, env });
    expect(r.code, out(r)).toBe(0);
    const deps = (parseToml(await readFile(join(project, 'beamtalk.toml'), 'utf8')) as { dependencies?: Record<string, { path?: string }> }).dependencies ?? {};
    expect(deps.neighbour?.path, 'beamtalk.toml records the path exactly as given').toBe(outside);
  });
  await uat.step('build: compiles, and writes nothing into the package outside or into HOME', async () => {
    const r = await uat.bt(['build'], { cwd: project, env, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
    expect(await snapshot(outside), 'files written into the outside package').toEqual(neighbour);
    expect(await homeSnapshot(uat.env.home), 'files written into HOME').toEqual(home);
    // A lockfile, if the build wrote one, records the path dependency as given (not resolved elsewhere).
    if (existsSync(join(project, 'beamtalk.lock'))) {
      const lock = parseToml(await readFile(join(project, 'beamtalk.lock'), 'utf8')) as { package?: { name?: string; path?: string }[] };
      const entry = (lock.package ?? []).find((p) => p.name === 'neighbour');
      if (entry?.path !== undefined) expect(entry.path, 'beamtalk.lock records the path as given').toBe(outside);
    }
  }, BUILD);
});

// BT-5403: `build` checks that a path dependency's manifest names the package it is added as;
// `deps add` must apply the same check, or it records a manifest the next build refuses.
test('deps add --path refuses a directory whose package has another name (BT-5403)', ISOLATED, async ({ uat }) => {
  const project = await uat.step('a project', () => scaffold(uat, 'app'));
  const manifest = await readFile(join(project, 'beamtalk.toml'), 'utf8');
  const env = registryEnv(uat, await localRegistry(uat, []));
  await uat.step('deps add other --path . (package app): refused, beamtalk.toml unchanged', async () => {
    const r = await uat.bt(['deps', 'add', 'other', '--path', '.'], { cwd: project, env });
    expect(r.code, out(r)).toBe(1);
    expect(r.stderr, out(r)).toContain('other');
    expect(r.stderr, out(r)).toContain('app');
    expect(await readFile(join(project, 'beamtalk.toml'), 'utf8')).toBe(manifest);
  });
  await uat.step('the project still builds', async () => {
    const r = await uat.bt(['build'], { cwd: project, env, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
  }, BUILD);
});

test('--upgrade-from a release tarball with ../, absolute or symlinked members is refused, and nothing lands outside', { tag: '@fast' }, async ({ uat }) => {
  const id = uat.env.id;
  const project = await stageFixture('hello_release', join(uat.env.work, 'hello_release'));
  const built = await uat.step('beamtalk release (the real tarball)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, out(result)).toBe(0);
    expect(built!.tarball, 'beamtalk release reported no tarball').toBeTruthy();
    return built!;
  }, BUILD);
  const absTarget = join(uat.env.root, `abs_${id}`);
  const evil = join(uat.env.root, 'evil-1.0.0.tar.gz');
  const names = [`dotdot_${id}`, `mid_${id}`, `link_${id}`];
  await uat.step('the same tarball plus hostile members', async () => {
    const tarball = isAbsolute(built.tarball!) ? built.tarball! : join(project, built.tarball!);
    await writeFile(
      evil,
      appendToTarGz(await readFile(tarball), [
        { name: `../../../../../../${names[0]}`, data: 'escaped via ../\n' },
        { name: `releases/../../../../../../${names[1]}`, data: 'escaped via a ../ in the middle\n' },
        { name: absTarget.replace(/\\/g, '/'), data: 'escaped via an absolute name\n' },
        { name: `lib/escape_${id}`, type: '2', linkname: uat.env.root.replace(/\\/g, '/') },
        { name: `lib/escape_${id}/${names[2]}`, data: 'escaped through a symlink\n' },
      ]),
    );
  });
  await uat.step('release --upgrade-from <hostile tarball>: refused, saying why', async () => {
    const r = await uat.bt(['release', '--upgrade-from', evil], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).not.toBe(0);
    expect(r.code, out(r)).not.toBeNull();
    expect(r.stdout + r.stderr, out(r)).toContain('evil-1.0.0.tar.gz');
    expect(r.stdout + r.stderr, `${out(r)}\nthe refusal should name the unsafe member (a ".." path)`).toContain('..');
  }, BUILD);
  await uat.step('nothing landed outside the extraction', async () => {
    expect(existsSync(absTarget), absTarget).toBe(false);
    expect(existsSync(join(uat.env.root, names[2]!)), 'written through the symlink').toBe(false);
    expect(landed([uat.env.tmp, project, tmpdir()], names), 'a ../ member landed outside').toEqual([]);
    expect(await readdir(uat.env.work), 'the work dir holds only the project').toEqual(['hello_release']);
  });
});

/** What a toolchain may write under HOME on its own (caches, config): not the user's files. */
const HOME_STATE = ['.cache', '.config', '.local', 'AppData', '.beamtalk'];

/**
 * On macOS the documented OTP type-spec cache (ADR 0075 (d)) lives under ~/Library/Caches, the
 * platform cache dir (the counterpart of .cache and AppData above). Only that one subpath is
 * allowed; any other write into HOME still fails (owner, BT-5642 #5, BT-5524).
 */
const MACOS_OTP_SPEC_CACHE = 'Library/Caches/beamtalk/otp-specs/';

async function homeSnapshot(home: string): Promise<Record<string, string>> {
  const snap = await snapshot(home, HOME_STATE);
  if (process.platform !== 'darwin') return snap;
  return Object.fromEntries(Object.entries(snap).filter(([f]) => !f.startsWith(MACOS_OTP_SPEC_CACHE)));
}

/** `release --output <dir>` (and with --force-output): refused, and the directory is untouched. */
async function refusesOutput(uat: Uat, project: string, label: string, dir: string, watch?: string, skip: string[] = []): Promise<void> {
  const before = watch ? await snapshot(watch, skip) : undefined;
  for (const force of [[], ['--force-output']]) {
    await uat.step(`release --output ${label} ${force.join(' ')}: refused`.trim(), async () => {
      const r = await uat.bt(['release', '--output', dir, ...force], { cwd: project, timeoutMs: 150_000 });
      expect(r.code, out(r)).toBe(1);
      expect(r.stderr, out(r)).toMatch(/refusing to use it/);
      expect(r.stderr, out(r)).toMatch(/--output/);
      if (watch) expect(await snapshot(watch, skip), `${label} after a refused --output`).toEqual(before);
    }, BUILD);
  }
}

test('release --output refuses ~, /, the project root and src/, and leaves them untouched', { tag: '@fast' }, async ({ uat }) => {
  const project = await stageFixture('hello_release', join(uat.env.work, 'hello_release'));
  await writeFile(join(uat.env.home, 'precious.txt'), 'the user\'s own file\n');
  await uat.step('build first, so every refusal below is the --output check', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
  }, BUILD);
  // The project with its sources, without _build (which a refused release may still build into).
  const sources = async () => snapshot(project, ['_build']);
  const src = await sources();
  await refusesOutput(uat, project, '~', uat.env.home, uat.env.home, HOME_STATE);
  await refusesOutput(uat, project, '<project root>', project);
  await refusesOutput(uat, project, '.', '.');
  await refusesOutput(uat, project, 'src', 'src', join(project, 'src'));
  await refusesOutput(uat, project, '<project>/src', join(project, 'src'), join(project, 'src'));
  await uat.step('the project sources are untouched', async () => {
    expect(await sources()).toEqual(src);
  });
  // LAST, so a toolchain that stopped refusing it turns this job red rather than corrupting the
  // results of the steps above; and only on a disposable GitHub-hosted runner (mayTargetFilesystemRoot).
  if (mayTargetFilesystemRoot()) {
    await refusesOutput(uat, project, '/', parse(project).root);
  } else {
    test.info().annotations.push({ type: 'not run here', description: 'release --output / runs only on a GitHub-hosted runner (CI and RUNNER_ENVIRONMENT=github-hosted)' });
  }
});
