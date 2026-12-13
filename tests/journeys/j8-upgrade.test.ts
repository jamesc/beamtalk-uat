// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J8 Upgrade path (ADR 0154 § 6, BT-5324): a user on the previous release upgrades to the
// candidate, and what the previous release left behind does not get in the way.
//
//   1. install.sh --version <previous>, verified against that release's published .sha256
//      (so it works for a previous release that predates the § 3 payload);
//   2. with it: a project (with a git dependency pinned in beamtalk.lock) builds, tests,
//      releases and runs a workspace;
//   3. install the candidate over it, into the same (default) prefix;
//   4. the same project builds, tests and releases with the candidate, untouched;
//   5. `release --upgrade-from <the previous release>` is clean;
//   6. the previous release's ~/.beamtalk state (a stopped workspace of the same project) and
//      its caches are harmless: the candidate lists it, runs the project and answers.
//
// How it installs: the documented way for the platform (docs/installation).
// - Linux and macOS: the documented installer, https://beamtalk.dev/install.sh (the Pages copy),
//   with `--version <previous>` and then the candidate's channel flag, into the default prefix
//   ~/.beamtalk. That is how a user pins a version and moves to another; it is also the only
//   route for v0.6.0, which attaches no install.sh (BT-5375). The installer attached to the
//   candidate is J1's subject. install.sh verifies each archive's .sha256 ("Checksum verified").
// - Windows (no install.sh route): the release's zip, extracted, with bin\ on PATH; the
//   upgrade extracts the candidate's zip over the same directory, as a user does.
// Either way, this test checks the installed bytes against the verified archives itself.
//
// "The previous release" is lib/upgrade.ts's: the newest stable release (for edge or
// nightly), or the newest one older than a tagged candidate. BEAMTALK_UAT_PREVIOUS_TAG pins it.
//
// Needs published releases: tagged @install, like J1, so `just uat-local` leaves it out. Not
// @max-otp: linux's max-major leg runs contracts, J1 to J4 and J6 (targets.toml), and J8 is long.

import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fetchExternalAsset } from '../../lib/classify.ts';
import { annotateFailureClass, expect, listFiles, parseWorkspaceIds, plain, remainingWorkspaceProcs, runInPty, test, type RunResult, type Uat } from '../../lib/index.ts';
import { sha256File } from '../../lib/hash.ts';
import { IS_WIN, bashExe, bashPath, exe, fetchAsset, installerFlags, loadCandidate, supersededInstall, verifiedArchive } from '../../lib/install.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { FIXTURES, Release, buildRelease, setPackageVersion, stageFixture } from '../../lib/release.ts';
import { hostTarget } from '../../lib/targets.ts';
import { extractArchive } from '../../lib/toolchain.ts';
import { DOCUMENTED_INSTALLER, ReleaseLookupError, archiveName, assetUrl, buildSha, findPreviousRelease } from '../../lib/upgrade.ts';
import { ReleaseInfo } from '../../schemas/index.ts';
import { IDENT, fileUrl, git } from '../cli/git-support.ts';

const SLOW = { timeoutMs: 240_000 };
const INSTALL = { timeoutMs: 320_000 };
const BINARIES = ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp'];

interface Installed {
  prefix: string;
  bin: string;
  /** The child environment: the installed bin dir first on PATH, and the harness's own toolchain off it. */
  env: Record<string, string>;
  bt: (args: string[], cwd: string, timeoutMs?: number) => Promise<RunResult>;
}

/**
 * The toolchain the user installed: ~/.beamtalk (install.sh's default prefix), or ~/beamtalk
 * for the Windows zip. Its PATH has only what a user has: the harness's extracted candidate
 * (uat.toolchain.bin) is taken off, so the previous release cannot reach the candidate's
 * binaries by name (CLAUDE.md rule 5).
 */
function installed(uat: Uat): Installed {
  const prefix = join(uat.env.home, IS_WIN ? 'beamtalk' : '.beamtalk');
  const binDir = join(prefix, 'bin');
  const bin = join(binDir, exe('beamtalk'));
  const base = uat.env.childEnv();
  const key = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const harness = dirname(uat.toolchain.bin);
  const same = (a: string, b: string) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  const rest = (base[key] ?? '').split(delimiter).filter((d) => d && !same(d, harness));
  // The only dependency is a local bare repository; BEAMTALK_REGISTRY points every call at an
  // empty sandbox registry so neither toolchain can reach the real index (ADR § 7).
  const env: Record<string, string> = { [key]: [binDir, ...rest].join(delimiter), BEAMTALK_REGISTRY: join(uat.env.work, 'registry'), ...IDENT };
  const bt = (args: string[], cwd: string, timeoutMs = 180_000) => uat.run(bin, args, { cwd, env, timeoutMs });
  return { prefix, bin, env, bt };
}

/** `install.sh <flags>` with no --prefix: the default, ~/.beamtalk under the sandbox HOME. */
async function runInstaller(uat: Uat, installer: string, flags: string[]): Promise<void> {
  const r = await uat.run(bashExe(), [bashPath(installer), ...flags], { timeoutMs: 300_000 });
  expect(r.code, `install.sh ${flags.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0);
  expect(plain(r.stdout + r.stderr), 'install.sh verifies the archive against its .sha256').toContain('Checksum verified');
}

/** Windows: extract a verified zip and copy its tree over `prefix` (files it does not ship stay, as for a user). */
async function extractOver(uat: Uat, archive: string, prefix: string, label: string): Promise<void> {
  const staging = join(uat.env.tmp, `${label}-zip`);
  await extractArchive(archive, staging);
  const top = (await listFiles(staging)).map((f) => f.split('/')[0]!).find(Boolean)!;
  for (const f of await listFiles(join(staging, top))) {
    await mkdir(dirname(join(prefix, f)), { recursive: true });
    await copyFile(join(staging, top, f), join(prefix, f));
  }
}

/** A tagged release's archive for this host, downloaded and checked against its published .sha256. */
async function publishedArchive(uat: Uat, tag: string): Promise<string> {
  const name = archiveName(tag, hostTarget());
  const archive = join(uat.env.tmp, name);
  // The release before the candidate, from GitHub: no answer, a 5xx or a rate limit is infra; a
  // 404 is an answer and keeps its class (BT-5723). Bounded below the step's hang guard.
  await fetchExternalAsset(test.info(), 'github-previous-release', assetUrl(tag, name), archive, 180_000);
  await fetchExternalAsset(test.info(), 'github-previous-release', assetUrl(tag, `${name}.sha256`), `${archive}.sha256`, 20_000);
  const want = (await readFile(`${archive}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  expect((await sha256File(archive)).sha256, `${name} must match its published .sha256`).toBe(want);
  return archive;
}

/** The installed binaries are byte for byte those of `archive` (extracted into a fresh dir). */
async function expectInstalledFrom(uat: Uat, archive: string, prefix: string, label: string): Promise<void> {
  const out = join(uat.env.tmp, `${label}-extracted`);
  await extractArchive(archive, out);
  const top = (await listFiles(out)).map((f) => f.split('/')[0]!).find(Boolean)!;
  for (const b of BINARIES) {
    const at = join(prefix, 'bin', exe(b));
    expect(existsSync(at), `${at} must exist`).toBe(true);
    const want = (await sha256File(join(out, top, 'bin', exe(b)))).sha256;
    expect((await sha256File(at)).sha256, `${b} must be the ${label} archive's`).toBe(want);
  }
}

const ok = (r: RunResult | undefined, what: string) => expect(r?.code, `${what}\n${r?.stdout ?? '(did not run)'}${r?.stderr ?? ''}`).toBe(0);

/** `text` names the candidate: the same build sha when it has one, else the same version. */
function expectCandidateVersion(text: string, candidate: string, what: string): void {
  const sha = buildSha(candidate);
  if (sha) expect(buildSha(text), `${what}: ${text.trim()} vs ${candidate}`).toBe(sha);
  else expect(text, what).toContain(candidate.replace(/^beamtalk\s+/, '').split(/\s/)[0]!);
}

/** What a REPL printed in reply to `input`: after its echo (or the first prompt), up to the next prompt. */
function replyTo(output: string, input: string): string {
  const out = plain(output).replace(/\r/g, '');
  const at = out.lastIndexOf(input);
  const from = at >= 0 ? at + input.length : out.indexOf('> ') + 2;
  const rest = out.slice(from);
  const end = rest.search(/(^|\n)> /);
  return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

/** The project's workspace ids, as `workspace list` gives them: undefined when the listing failed, [] when its output did not parse. */
async function workspaceIds(tool: Installed, project: string): Promise<string[] | undefined> {
  const r = await tool.bt(['workspace', 'list', '--format', 'json', '--project', project], project).catch(() => undefined);
  return r?.code === 0 ? parseWorkspaceIds(r.stdout) : undefined;
}

test('J8: upgrade from the previous release: same project builds, tests and releases; --upgrade-from is clean; old state is harmless', { tag: ['@install'] }, async ({ uat }) => {
  test.setTimeout(15 * 60_000); // two installs, two of build+test+release, two workspaces: far over the 5-minute default
  const cand = await loadCandidate(hostTarget());
  const tool = installed(uat);
  const project = join(uat.env.work, 'orchard');
  const prevRelease = join(uat.env.work, 'previous-release');
  let previous = '';
  let oldIds: string[] = [];

  await uat.step('find the previous release', async () => {
    let tag: string | undefined;
    try {
      tag = await findPreviousRelease({ channel: cand.manifest.channel, tag: cand.tag, version: cand.manifest.version });
    } catch (e) {
      // Only a failure to read GitHub is infra; anything else keeps its default class.
      if (e instanceof ReleaseLookupError) annotateFailureClass(test.info(), 'infra');
      throw e;
    }
    expect(tag, `no stable release older than ${cand.tag} to upgrade from`).toBeTruthy();
    previous = tag!;
    await uat.transcript.write(`previous release: ${previous} (candidate ${cand.tag})\n`);
  });
  const prevVersion = previous.slice(1);

  // ── 1. the previous release, installed and verified ──────────────────────────
  const installer = join(uat.env.tmp, 'install.sh');
  const prevArchive = await uat.step(`1. ${previous}'s archive matches its published .sha256`, () => publishedArchive(uat, previous), SLOW);

  await uat.step(IS_WIN ? `1. install ${previous}: extract its zip, bin\\ on PATH` : `1. install.sh --version ${previous} (${DOCUMENTED_INSTALLER}, default prefix)`, async () => {
    if (IS_WIN) return extractOver(uat, prevArchive, tool.prefix, previous);
    await fetchAsset(DOCUMENTED_INSTALLER, installer);
    await uat.transcript.write(`install.sh sha256 ${(await sha256File(installer)).sha256}\n`);
    await runInstaller(uat, installer, ['--version', previous]);
  }, INSTALL);

  await uat.step(`1. the installed toolchain is ${previous}'s archive, byte for byte, and says so`, async () => {
    await expectInstalledFrom(uat, prevArchive, tool.prefix, previous);
    const v = await tool.bt(['--version'], uat.env.work);
    ok(v, 'beamtalk --version');
    expect(v.stdout.trim(), 'the previous release reports its own version').toMatch(new RegExp(`^beamtalk ${prevVersion.replace(/\./g, '\\.')}\\b`));
  }, SLOW);

  // ── 2. a project, built, tested, released and run by the previous release ────────
  let pinned = '';
  await uat.step('2. with the previous release: deps add a git dependency, pinned in beamtalk.lock', async () => {
    const seeds = join(uat.env.work, 'seeds');
    const bare = join(uat.env.work, 'seeds.git');
    await cp(join(FIXTURES, 'orchard_seeds'), seeds, { recursive: true });
    await cp(join(FIXTURES, 'orchard'), project, { recursive: true });
    await mkdir(join(uat.env.work, 'registry', 'packages'), { recursive: true }); // the empty sandbox registry
    await git(uat, uat.env.work, 'init', '--bare', '-q', bare);
    await git(uat, seeds, 'init', '-q');
    await git(uat, seeds, 'add', '-A');
    await git(uat, seeds, 'commit', '-q', '-m', 'seeds 0.1.0');
    await git(uat, seeds, 'tag', 'v0.1.0');
    await git(uat, seeds, 'push', '-q', fileUrl(bare), 'main', 'v0.1.0');
    pinned = (await git(uat, seeds, 'rev-parse', 'HEAD')).stdout.trim();
    ok(await tool.bt(['deps', 'add', 'seeds', '--git', fileUrl(bare), '--tag', 'v0.1.0'], project), 'deps add (previous)');
    expect(await readFile(join(project, 'beamtalk.lock'), 'utf8'), 'the previous release pins the commit').toContain(`sha = "${pinned}"`);
  }, SLOW);

  await uat.step('2. with the previous release: build, test and release', async () => {
    ok(await tool.bt(['build'], project), 'build (previous)');
    const t = await tool.bt(['test'], project);
    ok(t, 'test (previous)');
    expect(t.stdout + t.stderr).toMatch(/\b1 passed, 0 failed\b/);
    ok(await tool.bt(['release'], project), 'release (previous)');
    // Keep the previous release where an operator keeps it: outside the build tree.
    await cp(join(project, '_build', 'release', 'orchard-1.0.0'), prevRelease, { recursive: true });
  }, SLOW);

  let prevRun: RunResult | undefined;
  let prevStop: RunResult | undefined;
  try {
    prevRun = await uat.step('2. with the previous release: run . starts the workspace', () => tool.bt(['run', '.'], project), SLOW);
  } finally {
    // Best effort, asserted in the next step: a failed `run .` must stay the reported failure.
    oldIds = (await workspaceIds(tool, project)) ?? [];
    prevStop = await uat.step('2. with the previous release: workspace stop', () => tool.bt(['workspace', 'stop'], project), SLOW);
  }

  await uat.step('2. run . and workspace stop exited 0, the node is gone, and the stopped workspace is on disk under ~/.beamtalk', async () => {
    ok(prevRun, 'run . (previous)');
    ok(prevStop, 'workspace stop (previous)');
    expect(oldIds, 'the workspace the previous release started').toHaveLength(1);
    // `workspace stop` can return before the node and its epmd registration are gone. Step 6
    // starts the same workspace again, so it must really be gone first (as J2 checks).
    const { procs, names } = await remainingWorkspaceProcs(uat, 15, oldIds);
    expect(procs, 'processes of the previous release\'s workspace still running').toEqual([]);
    expect(names, 'epmd registrations of the previous release\'s workspace still present').toEqual([]);
    const left = await listFiles(join(uat.env.home, '.beamtalk', 'workspaces'));
    await uat.transcript.write(`~/.beamtalk/workspaces after the previous release:\n${left.join('\n')}\n`);
    expect(left, 'the stopped workspace is on disk, so the next steps meet it').toContain(`${oldIds[0]}/metadata.json`);
  });

  // ── 3. the candidate, installed over it ──────────────────────────────────────
  const candArchive = await verifiedArchive(cand);
  await uat.step(IS_WIN ? '3. extract the candidate\'s zip over it' : `3. install.sh ${installerFlags(cand.tag).join(' ')} over it (the same default prefix)`, async () => {
    if (IS_WIN) return extractOver(uat, candArchive, tool.prefix, 'candidate');
    await runInstaller(uat, installer, installerFlags(cand.tag));
  }, INSTALL);

  await uat.step('3. the installed toolchain is now the candidate, byte for byte', async () => {
    // install.sh downloads the release itself and takes no pin, so on a rolling tag it can install
    // a newer build than the candidate. Only then (the right asset, a newer build, proved by
    // supersededInstall) is the red `superseded`; a pinned or tagged mismatch stays a red (BT-5499).
    const superseded = await supersededInstall(cand, tool.prefix, uat.env.tmp);
    if (superseded) {
      annotateFailureClass(test.info(), 'superseded');
      test.info().annotations.push({ type: 'superseded-reason', description: superseded });
    }
    await expectInstalledFrom(uat, candArchive, tool.prefix, 'candidate');
    const v = await tool.bt(['--version'], uat.env.work);
    ok(v, 'beamtalk --version');
    expect(v.stdout.trim()).toBe(uat.toolchain.version);
  });

  // ── 4. the same project, untouched, with the candidate ─────────────────────────
  await uat.step('4. the candidate builds the project over the previous build, and recompiles it', async () => {
    const r = await tool.bt(['build'], project);
    ok(r, 'build (candidate)');
    // _build holds BEAM files from the previous compiler. Reusing them would ship stale code.
    expect(plain(r.stdout + r.stderr), 'a new compiler must not reuse the previous one\'s output').not.toMatch(/nothing to compile/i);
    expect(plain(r.stdout + r.stderr)).toMatch(/Compiling \d+ files?/);
  }, SLOW);

  await uat.step('4. the candidate tests it, and beamtalk.lock still pins the same commit', async () => {
    const t = await tool.bt(['test'], project);
    ok(t, 'test (candidate)');
    expect(t.stdout + t.stderr).toMatch(/\b1 passed, 0 failed\b/);
    expect(await readFile(join(project, 'beamtalk.lock'), 'utf8')).toContain(`sha = "${pinned}"`);
  }, SLOW);

  await uat.step('4. the candidate releases it, and the release carries the candidate runtime', async () => {
    ok(await tool.bt(['release'], project), 'release (candidate)');
    const provenance = JSON.parse(
      await readFile(join(project, '_build', 'release', 'orchard-1.0.0', 'releases', '1.0.0', 'beamtalk-provenance.json'), 'utf8'),
    ) as { beamtalk_version?: string };
    expectCandidateVersion(provenance.beamtalk_version ?? '', uat.toolchain.version, 'the release\'s beamtalk_version');
  }, SLOW);

  // ── 5. the shape preflight against the previous release ────────────────────────
  await uat.step(`5. release --upgrade-from <the ${previous} release> is clean`, async () => {
    const r = await tool.bt(['release', '--upgrade-from', prevRelease], project);
    const out = plain(r.stdout + r.stderr);
    ok(r, 'release --upgrade-from');
    expect(out).toMatch(/Upgrade check: orchard 1\.0\.0 → 1\.0\.0/);
    expect(out).toMatch(/\b0 errors\b/);
    expect(out, 'the report names the toolchain it upgrades from').toMatch(new RegExp(`beamtalk\\s+${prevVersion.replace(/\./g, '\\.')}\\s+→`));
  }, SLOW);

  // ── 6. the old ~/.beamtalk state is harmless ──────────────────────────────────
  await uat.step('6. the candidate lists the previous release\'s workspace as stopped', async () => {
    const r = await tool.bt(['workspace', 'list', '--format', 'json', '--project', project], project);
    ok(r, 'workspace list (candidate)');
    const rows = JSON.parse(r.stdout) as Array<{ workspace_id: string; status: string }>;
    expect(rows).toEqual([expect.objectContaining({ workspace_id: oldIds[0], status: 'stopped' })]);
  });

  let run: RunResult | undefined;
  let repl: Awaited<ReturnType<typeof runInPty>> | undefined;
  let stop: RunResult | undefined;
  let ids: string[] | undefined;
  try {
    run = await uat.step('6. the candidate: run . on the old workspace state', () => tool.bt(['run', '.'], project), SLOW);
    ids = await workspaceIds(tool, project);
    repl = await uat.step('6. the candidate: a REPL in the workspace evaluates Beamtalk version', () =>
      runInPty(uat.env.tmp, tool.bin, ['repl'], [
        { waitFor: '> ', send: 'Beamtalk version\r', timeoutSeconds: 90 },
        { waitFor: '> ', timeoutSeconds: 30 },
        { send: '\x04', timeoutSeconds: 5 },
      ], { cwd: project, env: uat.env.childEnv(tool.env), transcript: uat.transcript, exitTimeoutSeconds: 30 }), SLOW);
  } finally {
    // Best effort, asserted below: a failed `run .` or REPL must stay the reported failure.
    ids ??= await workspaceIds(tool, project);
    stop = await uat.step('6. the candidate: workspace stop', () => tool.bt(['workspace', 'stop'], project), SLOW);
  }

  await uat.step('6. run . reused the one workspace of the project, and it runs the candidate', async () => {
    ok(run, 'run . (candidate)');
    expect(ids, 'the project still has exactly its one workspace, the previous release\'s').toEqual(oldIds);
    expect(repl?.allWaitsMet, repl?.output).toBe(true);
    expect(repl?.code, repl?.output).toBe(0);
    const reply = replyTo(repl!.output, 'Beamtalk version');
    await uat.transcript.write(`Beamtalk version answered: ${reply}\n`);
    expectCandidateVersion(reply, uat.toolchain.version, 'Beamtalk version, evaluated in the workspace');
    ok(stop, 'workspace stop (candidate)');
  });

  await uat.step('6. nothing is left running: no workspace process and no epmd registration', async () => {
    const own = [...new Set([...oldIds, ...(ids ?? [])])];
    const { procs, names } = await remainingWorkspaceProcs(uat, 15, own);
    expect(procs, 'processes still running').toEqual([]);
    expect(names, 'epmd registrations still present').toEqual([]);
  });
});

// BT-6124 (gap G11 of BT-6049; the BT-5381 regression): on Windows an in-place restart upgrade
// works with no epmd.exe on PATH. The launcher then starts epmd from a per-user copy of the
// release's bundled one, %LOCALAPPDATA%\beamtalk\epmd\erts-<vsn>\, never from <deploy>\erts-*,
// so the next `beamtalk release --output <deploy>` can move the directory aside. J4 has the same
// sequence with whatever PATH the runner has; this one removes every epmd.exe from the PATH
// the launcher runs with, so the per-user copy is the only route. It is not @fast and not
// @max-otp. Listed for windows-x86_64 only (targets.toml), as J1's zip test is: elsewhere it returns.
test('J8: Windows in-place restart upgrade with no epmd.exe on PATH uses the bundled per-user epmd copy (BT-6124)', async ({ uat }) => {
  if (process.platform !== 'win32') return;
  test.setTimeout(10 * 60_000);
  const NAME = 'hello_release';
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const deploy = join(uat.env.work, 'deploy'); // where the operator installs the service
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j8epmd'), RELEASE_COOKIE: uat.env.cookie() };

  // The launcher's PATH: the harness's, minus every directory holding an epmd.exe.
  const base = uat.env.childEnv();
  const pathKey = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = (base[pathKey] ?? '').split(delimiter).filter(Boolean);
  const withEpmd = dirs.filter((d) => existsSync(join(d, 'epmd.exe')));
  env[pathKey] = dirs.filter((d) => !withEpmd.includes(d)).join(delimiter);

  const build = async (args: string[]): Promise<Release> => {
    const { result, built } = await buildRelease(uat, project, args);
    expect(result.code, `beamtalk release ${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
    expect(built!.name).toBe(NAME);
    return new Release(uat, built!, env);
  };
  const start = async (rel: Release) => {
    const proc = await rel.foreground();
    const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${rel.built.name} ${rel.built.vsn}` });
    expect(pong.stdout).toMatch(/is running \(pong\)/);
    return proc;
  };
  const stop = async (rel: Release, proc: Awaited<ReturnType<typeof start>>) => {
    const r = await rel.stop();
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(await waitForExit(proc, 30_000), `${proc.label} exit code`).toBe(0);
  };
  const version = async (rel: Release) => {
    const { result, value } = await rel.rpcTerm('Beamtalk releaseInfo');
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return ReleaseInfo.parse(value).release_version;
  };

  await uat.step('no epmd.exe is on the PATH the launcher runs with', async () => {
    await uat.transcript.write(`PATH directories with an epmd.exe, removed: ${withEpmd.join(', ') || '(none)'}\n`);
    const left = (env[pathKey] ?? '').split(delimiter).filter((d) => d && existsSync(join(d, 'epmd.exe')));
    expect(left, 'epmd.exe still on PATH').toEqual([]);
  });

  const v1 = await uat.step('beamtalk release --output <deploy> (1.0.0)', () => build(['--output', deploy]), { timeoutMs: 180_000 });
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));
  const node1 = await uat.step('start 1.0.0', () => start(v1), { timeoutMs: 120_000 });
  await uat.step('1.0.0 answers', async () => expect(await version(v1)).toBe('1.0.0'));

  await uat.step('epmd runs from a per-user copy under %LOCALAPPDATA%, not from <deploy>', async () => {
    const local = uat.env.childEnv().LOCALAPPDATA!;
    const copies = (await listFiles(join(local, 'beamtalk', 'epmd')).catch(() => [] as string[])).filter((f) => /^erts-[^/]+\/epmd\.exe$/i.test(f));
    await uat.transcript.write(`per-user epmd copies under ${join(local, 'beamtalk', 'epmd')}: ${copies.join(', ') || '(none)'}\n`);
    expect(copies, 'the launcher must put a per-user copy of the bundled epmd.exe in %LOCALAPPDATA%\\beamtalk\\epmd\\erts-<vsn>').not.toEqual([]);
  });
  await uat.step('stop 1.0.0', () => stop(v1, node1));

  const v2 = await uat.step('beamtalk release --output <deploy> (1.1.0, same directory)', async () => {
    await setPackageVersion(project, '1.1.0');
    const rel = await build(['--output', deploy]);
    expect(rel.launcher.path).toBe(v1.launcher.path);
    return rel;
  }, { timeoutMs: 180_000 });
  const node2 = await uat.step('start 1.1.0 in place, under the same node name', () => start(v2), { timeoutMs: 120_000 });
  await uat.step('1.1.0 answers', async () => expect(await version(v2)).toBe('1.1.0'));
  await uat.step('stop 1.1.0', () => stop(v2, node2));
});
