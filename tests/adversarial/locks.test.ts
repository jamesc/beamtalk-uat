// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: locks (ADR 0154 § 7, BT-5319). Several toolchain processes on one directory:
//
//   - a `build` lock holder SIGKILLed: the next build proceeds within 5 s;
//   - concurrent `build`s on one project: the second waits, both succeed, the output is a
//     clean build's;
//   - two `release` runs (from two copies of a project) on one `--output`: they serialise, and
//     the output is one complete release;
//   - the CLI, the LSP and MCP on one registry cache at once: every one of them finishes, and
//     the cache is still a usable index.
//
// The registry case uses a local index served from a local bare git repository (so the
// toolchain clones and refreshes it into its cache, as it does the real one): an isolated
// member (`isolated = "adv"`, @thirdparty @adv), run only in j9.yml's no-secret jobs.

import { cp, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { bareRemote, compiledOutput, compilingFor, generateClasses, indexEntry, localRegistry, out, registryEnv } from '../../lib/adversarial.ts';
import { annotateFailureClass } from '../../lib/classify.ts';
import { expect, listFiles, scaffold, StdioRpc, test, type Proc, type Uat } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp-session.ts';
import { exitWithin, interruptWhen, runningWorkspaces, survivors } from '../../lib/signals.ts';
import { setPackageVersion, stageFixture } from '../../lib/release.ts';

const BUILD = { timeoutMs: 180_000 };
const CLASSES = 150;
const ISOLATED = { tag: ['@thirdparty', '@adv'] };
const WAITING = /waiting for another beamtalk process/;

/** A project with CLASSES generated classes, built once, then every file changed. */
async function bigProject(uat: Uat, name = 'big'): Promise<string> {
  const dir = await scaffold(uat, name);
  await generateClasses(dir, CLASSES, 1);
  const r = await uat.bt(['build'], { cwd: dir, timeoutMs: 150_000 });
  expect(r.code, out(r)).toBe(0);
  await generateClasses(dir, CLASSES, 2);
  return dir;
}

/** A clean build of `project`'s sources in a sibling copy: what any finished build must equal. */
async function cleanBuildOf(uat: Uat, project: string): Promise<Record<string, string>> {
  const clean = join(uat.env.work, 'clean');
  await cp(join(project, 'src'), join(clean, 'src'), { recursive: true });
  await cp(join(project, 'beamtalk.toml'), join(clean, 'beamtalk.toml'));
  const r = await uat.bt(['build'], { cwd: clean, timeoutMs: 150_000 });
  expect(r.code, out(r)).toBe(0);
  return compiledOutput(clean);
}

/** Resolve when `proc` has printed `re`; the ms that took. Rejects if it exits first. */
async function msUntil(proc: Proc, re: RegExp, timeoutMs: number): Promise<number> {
  const t = Date.now();
  await proc.waitForOutput(re, timeoutMs);
  return Date.now() - t;
}

test('a SIGKILLed build lock holder: the next build proceeds within 5 s', { tag: '@fast' }, async ({ uat }) => {
  const project = await uat.step('a project with many classes, built once, then edited', () => bigProject(uat), BUILD);
  const holder = await uat.spawn(uat.toolchain.bin, ['build'], { cwd: project, label: 'build (the lock holder)' });
  const outcome = await uat.step('SIGKILL the build while it holds the lock (compiling)', () => interruptWhen(holder, 'SIGKILL', compilingFor(300)), BUILD);
  holder.stopped = true;
  if (!outcome.interrupted) {
    annotateFailureClass(test.info(), 'harness');
    throw new Error(`the build finished (exit ${outcome.exitCode}) before it could be killed; the fixture is too small for this runner`);
  }
  expect(await exitWithin(holder, 10_000), 'the killed build is gone').toBeDefined();
  await uat.step('the next build starts compiling within 5 s, and finishes', async () => {
    const next = await uat.spawn(uat.toolchain.bin, ['build'], { cwd: project, label: 'build (after the kill)' });
    const ms = await msUntil(next, /Compiling \d+|unchanged/, 60_000);
    expect(ms, `the next build waited ${ms} ms for the lock\n${next.stderr}`).toBeLessThanOrEqual(5_000);
    expect(await exitWithin(next, 120_000)).toEqual({ code: 0, signal: null });
    next.stopped = true;
  }, BUILD);
  await uat.step('no child of the killed build is left, and the output is a clean build\'s', async () => {
    expect((await survivors(outcome.descendants, 10_000)).map((p) => p.cmd.slice(0, 160))).toEqual([]);
    expect(await compiledOutput(project)).toEqual(await cleanBuildOf(uat, project));
  }, BUILD);
});

test('concurrent builds of one project: the second waits, both succeed, and the output is a clean build\'s', { tag: '@fast' }, async ({ uat }) => {
  const project = await uat.step('a project with many classes, built once, then edited', () => bigProject(uat), BUILD);
  const [a, b] = await uat.step('two builds, the second started once the first is compiling', async () => {
    const first = await uat.spawn(uat.toolchain.bin, ['build'], { cwd: project, label: 'build A' });
    await first.waitForOutput(/Compiling \d+/, 60_000);
    const second = await uat.spawn(uat.toolchain.bin, ['build'], { cwd: project, label: 'build B' });
    if (first.exited) {
      annotateFailureClass(test.info(), 'harness');
      throw new Error('build A finished before build B started: the fixture is too small for this runner to overlap them');
    }
    return [first, second] as const;
  });
  await uat.step('both exit 0, the second said it was waiting, and finished after the first', async () => {
    const bDone = b.done.then(() => a.exited); // was A already done when B finished?
    expect(await exitWithin(a, 150_000), `${a.label}\n${a.stderr}`).toEqual({ code: 0, signal: null });
    expect(await exitWithin(b, 150_000), `${b.label}\n${b.stderr}`).toEqual({ code: 0, signal: null });
    expect(await bDone, 'build B finished before build A: it did not wait').toBe(true);
    a.stopped = b.stopped = true;
    expect(b.stderr, 'build B ran beside build A instead of waiting for it').toMatch(WAITING);
    expect(a.stderr).not.toMatch(WAITING);
  }, BUILD);
  await uat.step('the output is a clean build\'s', async () => {
    expect(await compiledOutput(project)).toEqual(await cleanBuildOf(uat, project));
  }, BUILD);
});

test('two releases on one --output serialise, and the output is one complete release', { tag: '@fast' }, async ({ uat }) => {
  // Two copies of the project: two project locks, so only the output's own lock can serialise them.
  const one = await stageFixture('hello_release', join(uat.env.work, 'one', 'hello_release'));
  const two = await stageFixture('hello_release', join(uat.env.work, 'two', 'hello_release'));
  await setPackageVersion(one, '1.1.0');
  await setPackageVersion(two, '1.2.0');
  const deploy = join(uat.env.work, 'deploy');
  await uat.step('build both first, so the releases overlap in the output step', async () => {
    for (const p of [one, two]) {
      const r = await uat.bt(['build'], { cwd: p, timeoutMs: 150_000 });
      expect(r.code, out(r)).toBe(0);
    }
  }, BUILD);
  const [r1, r2] = await uat.step('release 1.1.0, and once it is writing the output, release 1.2.0 into the same --output', async () => {
    const a = await uat.spawn(uat.toolchain.bin, ['release', '--output', deploy], { cwd: one, label: 'release 1.1.0' });
    // "Writing launcher scripts" is printed while the release writes its output.
    await a.waitForOutput(/Writing launcher scripts/, 150_000);
    const b = await uat.spawn(uat.toolchain.bin, ['release', '--output', deploy], { cwd: two, label: 'release 1.2.0' });
    if (a.exited) {
      annotateFailureClass(test.info(), 'harness');
      throw new Error('release 1.1.0 finished before release 1.2.0 started: they never overlapped');
    }
    return [a, b] as const;
  }, BUILD);
  await uat.step('both exit 0, the second waited for the first to finish writing, and finished after it', async () => {
    const r2Done = r2.done.then(() => r1.exited);
    expect(await exitWithin(r1, 170_000), `${r1.label}\n${r1.stderr}`).toEqual({ code: 0, signal: null });
    expect(await exitWithin(r2, 170_000), `${r2.label}\n${r2.stderr}`).toEqual({ code: 0, signal: null });
    expect(await r2Done, 'release 1.2.0 finished before release 1.1.0: it did not wait').toBe(true);
    r1.stopped = r2.stopped = true;
    expect(r1.stdout + r1.stderr + r2.stdout + r2.stderr, 'neither release waited for the other').toMatch(/waiting for another beamtalk release to finish writing/);
  }, { timeoutMs: 360_000 });
  await uat.step('the output is one complete release (the one that finished last), and nothing of the swap is left', async () => {
    const launcher = process.platform === 'win32' ? join(deploy, 'bin', 'hello_release.cmd') : join(deploy, 'bin', 'hello_release');
    const v = process.platform === 'win32' ? await uat.run('cmd.exe', ['/d', '/c', launcher, 'version']) : await uat.run(launcher, ['version']);
    expect(v.code, out(v)).toBe(0);
    const vsn = /hello_release (\d+\.\d+\.\d+)/.exec(v.stdout)?.[1];
    expect(['1.1.0', '1.2.0']).toContain(vsn);
    // Exactly that version's release files, none of the other's.
    const releases = await readdir(join(deploy, 'releases'));
    expect(releases.filter((r) => /^\d+\.\d+\.\d+$/.test(r))).toEqual([vsn]);
    const beside = (await readdir(uat.env.work)).filter((f) => /beamtalk-(swap|previous)|\.beamtalk-tarball-/.test(f));
    expect(beside).toEqual([]);
  });
});

test('the CLI, the LSP and MCP on one registry cache at once: each finishes, and the cache is still a usable index', ISOLATED, async ({ uat }) => {
  const pkg = await uat.step('a package as a local git remote', () => bareRemote(uat, 'goodpkg'));
  const index = await uat.step('a local index served from a bare git repository', () =>
    localRegistry(uat, [{ file: 'goodpkg.toml', toml: indexEntry('goodpkg', { git: pkg.url, tag: pkg.tag }) }], { git: true }),
  );
  const env = registryEnv(uat, index);
  const cache = env.BEAMTALK_REGISTRY_CACHE_DIR!;
  // Three projects on the one cache: the CLI refreshes it in two, MCP's workspace resolves the
  // third (it has no lockfile, so starting it resolves through the registry). The LSP serves
  // the first meanwhile. (0.6.0-edge+4ca00b3's LSP does not read the registry itself.)
  const projects = await uat.step('three projects that depend on goodpkg, with no lockfile', async () => {
    const dirs: string[] = [];
    for (const name of ['cli_a', 'cli_b', 'mcp_c']) {
      const dir = await scaffold(uat, name);
      const r = await uat.bt(['deps', 'add', 'goodpkg'], { cwd: dir, env, timeoutMs: 60_000 });
      expect(r.code, out(r)).toBe(0);
      await rm(join(dir, 'beamtalk.lock'), { force: true });
      dirs.push(dir);
    }
    // ...and an empty cache, so the first of them to get there clones it.
    await rm(cache, { recursive: true, force: true });
    return dirs;
  }, { timeoutMs: 120_000 });
  await uat.step('all at once: deps update x2 (CLI), MCP --start, LSP initialize', async () => {
    const lsp = new StdioRpc(join(dirname(uat.toolchain.bin), process.platform === 'win32' ? 'beamtalk-lsp.exe' : 'beamtalk-lsp'), [], 'content-length', {
      cwd: projects[0]!,
      env: uat.env.childEnv(env),
      transcript: uat.transcript,
    });
    const starting = McpSession.start(uat, projects[2]!, { env });
    try {
      // allSettled, not all: the `deps update` runs are not tracked by the teardown sweep, so
      // even when one of the others fails first, both must have exited before the step ends.
      const settled = await Promise.allSettled([
        uat.bt(['deps', 'update'], { cwd: projects[0]!, env, timeoutMs: 120_000 }),
        uat.bt(['deps', 'update'], { cwd: projects[1]!, env, timeoutMs: 120_000 }),
        starting,
        lsp.request('initialize', { processId: null, rootUri: pathToFileURL(projects[0]!).href, capabilities: {} }, 60_000),
      ] as const);
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (failed) throw failed.reason;
      const [ua, ub, m, l] = settled.map((s) => (s as PromiseFulfilledResult<unknown>).value) as [
        Awaited<ReturnType<Uat['bt']>>,
        Awaited<ReturnType<Uat['bt']>>,
        McpSession,
        Awaited<ReturnType<StdioRpc['request']>>,
      ];
      expect(ua.code, out(ua)).toBe(0);
      expect(ub.code, out(ub)).toBe(0);
      expect(l.json.error, l.raw).toBeUndefined();
      const r = await m.call('evaluate', { code: 'Goodpkg greet' }, 120_000);
      expect(r.isError, r.raw).toBe(false);
      expect(r.text).toContain('Hello from goodpkg');
    } finally {
      await lsp.stop();
      // Whatever else failed, wait for the MCP start to settle and stop what it started.
      const mcp = await starting.catch(() => undefined);
      if (mcp) await mcp.stop();
      else await uat.bt(['workspace', 'stop'], { cwd: projects[2]!, timeoutMs: 60_000 });
    }
  }, { timeoutMs: 300_000 });
  await uat.step('each project is locked to goodpkg, and the cache holds one clean index', async () => {
    // Read as plain TOML: the Lockfile schema (schemas/lockfile.ts) is the REAL registry's
    // shape (https URLs only), and these locks point at local file:// fixtures on purpose.
    for (const p of projects) {
      const lock = parseToml(await readFile(join(p, 'beamtalk.lock'), 'utf8')) as { package?: { name?: string; sha?: string }[] };
      expect((lock.package ?? []).map((x) => x.name), p).toEqual(['goodpkg']);
      expect(lock.package![0]!.sha, `${p}: goodpkg pinned to a commit`).toMatch(/^[0-9a-f]{40}$/);
    }
    const files = await listFiles(cache);
    expect(files.filter((f) => /staging|\.tmp|orphan/i.test(f)), 'refresh leftovers in the registry cache').toEqual([]);
    const indexes = [...new Set(files.filter((f) => /(^|\/)index\/packages\/goodpkg\.toml$/.test(f)))];
    expect(indexes.length, `index checkouts in the cache: ${indexes.join(', ')}`).toBe(1);
    expect(await readFile(join(cache, indexes[0]!), 'utf8')).toContain('goodpkg');
  });
  await uat.step('the cache still serves: deps update and build in each CLI project', async () => {
    for (const p of projects.slice(0, 2)) {
      for (const cmd of [['deps', 'update'], ['build']]) {
        const r = await uat.bt(cmd, { cwd: p, env, timeoutMs: 120_000 });
        expect(r.code, `${cmd.join(' ')} in ${p}\n${out(r)}`).toBe(0);
      }
    }
  }, BUILD);
  await uat.step('the workspace is gone', async () => {
    // Scoped to this test's HOME: the MCP workspace runs on the shared epmd (its environment is
    // the toolchain's, so uat.privateEpmd() cannot apply, as in J2 and J3).
    expect(await runningWorkspaces(uat.env.home)).toEqual([]);
  });
});
