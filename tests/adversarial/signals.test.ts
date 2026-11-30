// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: signals and atomic writes (ADR 0154 § 7, BT-5319). The toolchain interrupted
// mid-write, the way a user's Ctrl+C, a CI timeout or an OOM kill does it:
//
//   - SIGTERM during `build` (a process kill on Windows): the build exits promptly, leaves no
//     child process and no held lock, and the next build's output is a clean build's;
//   - SIGKILL during `release --output <dir>` at its swap: the output is the old release, the
//     new one, or recoverable from the `.beamtalk-swap` journal, and the next release recovers;
//   - SIGTERM during an MCP `flush`: the source file is the old file or the new one, never part
//     of each, and no temporary file is left in the source tree.
//
// The signal goes to the ONE process named (lib/signals.ts), as `kill <pid>` from another
// shell does: what the toolchain does with its own children is part of what is under test.

import { existsSync } from 'node:fs';
import { cp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compiledOutput, compilingFor, generateClasses, out } from '../../lib/adversarial.ts';
import { annotateFailureClass } from '../../lib/classify.ts';
import { expect, listFiles, scaffold, test, type Uat } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp-session.ts';
import { exitWithin, interrupt, interruptWhen, runningWorkspaces, survivors, workspaceNodeProcess, type InterruptOutcome } from '../../lib/signals.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, setPackageVersion, stageFixture } from '../../lib/release.ts';

const BUILD = { timeoutMs: 180_000 };
/** Enough classes that a build is still compiling well after it says so, on every runner. */
const CLASSES = 150;

/** The interrupt must have landed: a process that finished first tested nothing (a harness red). */
function landed(outcome: InterruptOutcome, what: string): asserts outcome is Extract<InterruptOutcome, { interrupted: true }> {
  if (!outcome.interrupted) {
    annotateFailureClass(test.info(), 'harness');
    throw new Error(`${what}: the process finished (exit ${outcome.exitCode}) before it could be interrupted; the fixture is too small for this runner`);
  }
}

/** A clean build of the same sources in a sibling copy: what the recovered build must equal. */
async function cleanBuildOf(uat: Uat, project: string): Promise<Record<string, string>> {
  const clean = join(uat.env.work, 'clean');
  await cp(join(project, 'src'), join(clean, 'src'), { recursive: true });
  await cp(join(project, 'beamtalk.toml'), join(clean, 'beamtalk.toml'));
  const r = await uat.bt(['build'], { cwd: clean, timeoutMs: 150_000 });
  expect(r.code, out(r)).toBe(0);
  return compiledOutput(clean);
}

test('SIGTERM during build: it exits promptly, leaves no process or lock behind, and the next build equals a clean one', { tag: '@fast' }, async ({ uat }) => {
  const project = await uat.step('a project with many classes, built once', async () => {
    const dir = await scaffold(uat, 'big');
    await generateClasses(dir, CLASSES, 1);
    const r = await uat.bt(['build'], { cwd: dir, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
    return dir;
  }, BUILD);
  await generateClasses(project, CLASSES, 2); // every file changed: the next build recompiles all

  const build = await uat.spawn(uat.toolchain.bin, ['build'], { cwd: project, label: 'build (to be interrupted)' });
  const outcome = await uat.step('SIGTERM the build 300 ms into compiling', async () => {
    const o = await interruptWhen(build, 'SIGTERM', compilingFor(300));
    landed(o, 'build');
    return o;
  }, BUILD);
  build.stopped = true;

  await uat.step('the build exits within 15 s, not with success', async () => {
    const exit = await exitWithin(build, 15_000);
    expect(exit, `${build.label} still running 15 s after SIGTERM\n${build.stderr.slice(-2000)}`).toBeDefined();
    expect(exit!.code === 0 && exit!.signal === null, `exit ${JSON.stringify(exit)}: an interrupted build must not report success`).toBe(false);
  });
  await uat.step('no child of the build is left running', async () => {
    const left = await survivors(outcome.descendants, 10_000);
    expect(left.map((p) => `${p.pid} ${p.cmd.slice(0, 160)}`), 'children still running 10 s after the build was interrupted').toEqual([]);
  });
  await uat.step('the next build takes the lock at once and finishes', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
    expect(r.stderr, 'the interrupted build still held the project lock').not.toMatch(/waiting for another beamtalk process/);
  }, BUILD);
  await uat.step('its output equals a clean build of the same sources', async () => {
    expect(await compiledOutput(project)).toEqual(await cleanBuildOf(uat, project));
  }, BUILD);
});

/** `bin/<name> version`'s first line, or undefined when the release is not there to run. */
async function deployedVersion(uat: Uat, deploy: string): Promise<string | undefined> {
  const launcher = process.platform === 'win32' ? join(deploy, 'bin', 'hello_release.cmd') : join(deploy, 'bin', 'hello_release');
  if (!existsSync(launcher)) return undefined;
  const r = process.platform === 'win32' ? await uat.run('cmd.exe', ['/d', '/c', launcher, 'version']) : await uat.run(launcher, ['version']);
  return r.code === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() : undefined;
}

test('SIGKILL during release at its swap: the output is old, new or journalled, and the next release recovers it', { tag: '@fast' }, async ({ uat }) => {
  const project = await stageFixture('hello_release', join(uat.env.work, 'hello_release'));
  const deploy = join(uat.env.work, 'deploy');
  const journal = `${deploy}.beamtalk-swap`;
  const previous = `${deploy}.beamtalk-previous`;
  await uat.step('release 1.0.0 into the deploy directory', async () => {
    const r = await uat.bt(['release', '--output', deploy], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
    expect(await deployedVersion(uat, deploy)).toBe('hello_release 1.0.0');
  }, BUILD);

  // Two moments in the swap: the journal is written, and the old release has been moved aside.
  const points: [string, () => boolean, boolean][] = [
    ['the journal appears', () => existsSync(journal), true],
    ['the old release is moved aside', () => existsSync(previous), false],
  ];
  let version = 1;
  for (const [what, when, required] of points) {
    const vsn = `1.${version++}.0`;
    const old = await deployedVersion(uat, deploy);
    await setPackageVersion(project, vsn);
    const rel = await uat.spawn(uat.toolchain.bin, ['release', '--output', deploy], { cwd: project, label: `release ${vsn} (to be killed)` });
    const outcome = await uat.step(`release ${vsn}: SIGKILL when ${what}`, () => interruptWhen(rel, 'SIGKILL', when, { timeoutMs: 150_000, pollMs: 0 }), BUILD);
    rel.stopped = true;
    if (!outcome.interrupted) {
      // The swap was too quick to catch this time: the release completed. Only the first moment
      // is required (the journal is written before anything moves); missing it is the harness's.
      if (required) annotateFailureClass(test.info(), 'harness');
      expect(required, `release ${vsn} finished before ${what}: the kill never landed`).toBe(false);
      test.info().annotations.push({ type: 'not hit', description: `release ${vsn} completed before "${what}" could be caught` });
      expect(await deployedVersion(uat, deploy)).toBe(`hello_release ${vsn}`);
      continue;
    }
    await uat.step(`after the kill: no child keeps writing, and ${deploy} is old, new or journalled`, async () => {
      expect(await exitWithin(rel, 10_000), 'the killed release is gone').toBeDefined();
      const left = await survivors(outcome.descendants, 10_000);
      expect(left.map((p) => `${p.pid} ${p.cmd.slice(0, 160)}`), 'children of the killed release still running').toEqual([]);
      const now = await deployedVersion(uat, deploy);
      const ok = now === old || now === `hello_release ${vsn}` || existsSync(journal);
      expect(ok, `deploy reports ${JSON.stringify(now)} (old ${JSON.stringify(old)}, new ${vsn}) and there is no journal to recover from`).toBe(true);
    });
    await uat.step(`release ${vsn} again: it recovers the interrupted swap and installs ${vsn}`, async () => {
      const r = await uat.bt(['release', '--output', deploy], { cwd: project, timeoutMs: 150_000 });
      expect(r.code, out(r)).toBe(0);
      expect(existsSync(journal), `${journal} left after recovery`).toBe(false);
      expect(existsSync(previous), `${previous} left after recovery`).toBe(false);
      expect(await deployedVersion(uat, deploy)).toBe(`hello_release ${vsn}`);
    }, BUILD);
  }
  await uat.step('the recovered release is a working release: it starts, answers ping, and stops', async () => {
    const rel = new Release(uat, { name: 'hello_release', vsn: '', dir: deploy }, {
      RELEASE_NODE: uat.env.nodeName('swap'),
      RELEASE_COOKIE: uat.env.cookie(),
      ...epmdPortEnv(await uat.privateEpmd()),
    });
    const node = await rel.foreground();
    try {
      await waitForClient(() => rel.ping(), { proc: node, timeoutMs: 90_000, what: 'recovered release' });
    } finally {
      const r = await rel.stop();
      expect(r.code, out(r)).toBe(0);
      expect(await waitForExit(node, 30_000)).toBe(0);
    }
  }, { timeoutMs: 150_000 });
  await uat.step('nothing of the swap is left beside the deploy directory', async () => {
    // Top-level entries (an empty leftover directory counts), not just files.
    const beside = (await readdir(uat.env.work)).filter((f) => /beamtalk-(swap|previous)|\.beamtalk-tarball-/.test(f));
    expect(beside).toEqual([]);
  });
});

/** The source of a class with one method, and the methods a test saves into it. */
const BIG = '// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// Flushed to by MCP (BT-5319).\nObject subclass: Big\n\n  /// The base value.\n  base => 0\n';
const SAVED = 120;

test('SIGTERM during an MCP flush: the source file is the old one or the new one, never part of each', async ({ uat }) => {
  // One trial per moment: SIGTERM to the workspace node (which writes the file) or to the MCP
  // server, a few ms into the flush. Each trial has its own project (its own workspace).
  const trials: { target: 'node' | 'server'; ms: number }[] = [
    { target: 'node', ms: 0 },
    { target: 'node', ms: 5 },
    { target: 'node', ms: 20 },
    { target: 'server', ms: 2 },
  ];
  for (const [k, t] of trials.entries()) {
    const project = await uat.step(`trial ${k + 1}: a project with class Big`, async () => {
      const dir = await scaffold(uat, `flush${k}`);
      await writeFile(join(dir, 'src', 'big.bt'), BIG);
      return dir;
    });
    const file = join(project, 'src', 'big.bt');
    const mcp = await uat.step(`trial ${k + 1}: beamtalk-mcp --start`, () => McpSession.start(uat, project), { timeoutMs: 150_000 });
    try {
      await uat.step(`trial ${k + 1}: save_method ${SAVED} methods on Big (pending, not flushed)`, async () => {
        for (let i = 0; i < SAVED; i++) {
          const r = await mcp.call('save_method', { class: 'Big', selector: `m${i}`, body: `${i} + 1` });
          expect(r.isError, r.raw).toBe(false);
        }
        expect(await readFile(file, 'utf8'), 'save_method wrote the file before flush').toBe(BIG);
      }, { timeoutMs: 240_000 });
      await uat.step(`trial ${k + 1}: flush, and SIGTERM the ${t.target} ${t.ms} ms in`, async () => {
        const node = await workspaceNodeProcess(uat.env.home, project);
        if (!node) annotateFailureClass(test.info(), 'harness');
        expect(node, 'the workspace node (beam.smp) serving the project').toBeDefined();
        const pid = t.target === 'node' ? node!.pid : mcp.pid!;
        const flush = mcp.callLater('flush', {}, 30_000).catch((e: Error) => ({ text: e.message, isError: true, raw: '' }));
        if (t.ms) await new Promise((r) => setTimeout(r, t.ms));
        expect(await interrupt(pid, 'SIGTERM'), `SIGTERM reached the ${t.target} (pid ${pid})`).toBe(true);
        await flush; // answered, failed or cut off: the file decides
      }, { timeoutMs: 60_000 });
      await uat.step(`trial ${k + 1}: the file is the old one or holds all ${SAVED} methods, and compiles`, async () => {
        const text = await readFile(file, 'utf8');
        const present = [...text.matchAll(/^\s*m(\d+)\s*=>/gm)].map((m) => Number(m[1]));
        if (present.length === 0) expect(text, 'no method flushed: the file must be the old one, byte for byte').toBe(BIG);
        else {
          expect(new Set(present).size, `methods flushed: ${present.length} of ${SAVED} (a partial flush)`).toBe(SAVED);
          expect(present.length, 'a method written twice').toBe(SAVED);
          expect(text).toContain('base => 0');
        }
        const leftovers = (await listFiles(join(project, 'src'))).filter((f) => f !== 'big.bt' && !/^[a-z0-9_]+\.bt$/.test(f));
        expect(leftovers, 'temporary files of the flush left in src/').toEqual([]);
      });
    } finally {
      await uat.step(`trial ${k + 1}: stop the server and the workspace`, () => mcp.stop(), { timeoutMs: 90_000 });
    }
    await uat.step(`trial ${k + 1}: the project builds`, async () => {
      const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
      expect(r.code, out(r)).toBe(0);
    }, BUILD);
  }
  await uat.step('every workspace of this test is gone', async () => {
    // Scoped to this test's HOME: MCP workspaces run on the shared epmd (the toolchain fixes a
    // workspace node's environment, so uat.privateEpmd() cannot apply, as in J2 and J3).
    expect(await runningWorkspaces(uat.env.home)).toEqual([]);
  });
});
