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
// Which installer: both installs use the DOCUMENTED installer, https://beamtalk.dev/install.sh
// (the Pages copy), with `--version <previous>` and then the candidate's channel flag. That is
// the route docs/installation gives a user to pin a version and to move to another; it is also
// the only one that works for v0.6.0, which attaches no install.sh (BT-5375). The installer
// attached to the candidate is J1's subject. The installer itself verifies each archive's
// .sha256 ("Checksum verified"), and this test checks the installed bytes independently.
//
// "The previous release" is lib/upgrade.ts's: the newest stable release (for edge or
// nightly), or the newest one older than a tagged candidate. BEAMTALK_UAT_PREVIOUS_TAG pins it.
//
// Needs published releases (install.sh downloads them): tagged @install, like J1, so
// `just uat-local` leaves it out.

import { existsSync } from 'node:fs';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { annotateFailureClass, expect, listFiles, plain, remainingWorkspaceProcs, runInPty, test, type RunResult, type Uat } from '../../lib/index.ts';
import { sha256File } from '../../lib/hash.ts';
import { bashExe, bashPath, exe, fetchAsset, installerFlags, loadCandidate, pathWith, verifiedArchive } from '../../lib/install.ts';
import { FIXTURES } from '../../lib/release.ts';
import { hostTarget } from '../../lib/targets.ts';
import { extractArchive } from '../../lib/toolchain.ts';
import { DOCUMENTED_INSTALLER, archiveName, assetUrl, buildSha, findPreviousRelease } from '../../lib/upgrade.ts';
import { IDENT, fileUrl, git } from '../cli/git-support.ts';

const SLOW = { timeoutMs: 240_000 };
const INSTALL = { timeoutMs: 320_000 };
const BINARIES = ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp'];

/** The toolchain installed in the default prefix (~/.beamtalk), run the way a user runs it: by name from PATH. */
function installed(uat: Uat) {
  const prefix = join(uat.env.home, '.beamtalk');
  const binDir = join(prefix, 'bin');
  const bin = join(binDir, exe('beamtalk'));
  const env = { ...pathWith(uat, binDir), ...IDENT };
  const bt = (args: string[], cwd: string, timeoutMs = 180_000): Promise<RunResult> => uat.run(bin, args, { cwd, env, timeoutMs });
  return { prefix, binDir, bin, env, bt };
}

/** `install.sh <flags>` with no --prefix: the default, ~/.beamtalk under the sandbox HOME. */
async function runInstaller(uat: Uat, installer: string, flags: string[]): Promise<void> {
  const r = await uat.run(bashExe(), [bashPath(installer), ...flags], { timeoutMs: 300_000 });
  expect(r.code, `install.sh ${flags.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0);
  expect(plain(r.stdout + r.stderr), 'install.sh verifies the archive against its .sha256').toContain('Checksum verified');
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

const ok = (r: RunResult, what: string) => expect(r.code, `${what}\n${r.stdout}${r.stderr}`).toBe(0);

/** `version` is the candidate's: the same build sha when it has one, else the same version. */
function expectCandidateVersion(text: string, candidate: string, what: string): void {
  const sha = buildSha(candidate);
  if (sha) expect(buildSha(text), `${what}: ${text.trim()} vs ${candidate}`).toBe(sha);
  else expect(text, what).toContain(candidate.replace(/^beamtalk\s+/, '').split(/\s/)[0]!);
}

test('J8: upgrade from the previous release: same project builds, tests and releases; --upgrade-from is clean; old state is harmless', { tag: ['@install', '@max-otp'] }, async ({ uat }) => {
  test.setTimeout(15 * 60_000); // two installs, two of build+test+release, two workspaces: far over the 5-minute default
  const target = hostTarget();
  const cand = await loadCandidate(target);
  const tool = installed(uat);
  const project = join(uat.env.work, 'orchard');
  const prevRelease = join(uat.env.work, 'previous-release');
  let previous = '';
  let ownIds: string[] = [];

  await uat.step('find the previous release', async () => {
    let tag: string | undefined;
    try {
      tag = await findPreviousRelease({ channel: cand.manifest.channel, tag: cand.tag, version: cand.manifest.version });
    } catch (e) {
      annotateFailureClass(test.info(), 'infra'); // the GitHub API (rate limit, outage), not the toolchain
      throw e;
    }
    expect(tag, `no stable release older than ${cand.tag} to upgrade from`).toBeTruthy();
    previous = tag!;
    await uat.transcript.write(`previous release: ${previous} (candidate ${cand.tag})\n`);
  });
  const prevVersion = previous.slice(1);

  const installer = join(uat.env.tmp, 'install.sh');
  await uat.step(`fetch the documented installer (${DOCUMENTED_INSTALLER})`, async () => {
    await fetchAsset(DOCUMENTED_INSTALLER, installer);
    await uat.transcript.write(`install.sh sha256 ${(await sha256File(installer)).sha256}\n`);
  });

  // ── 1. the previous release, installed and verified ──────────────────────────
  await uat.step(`1. install.sh --version ${previous} (default prefix ~/.beamtalk)`, () => runInstaller(uat, installer, ['--version', previous]), INSTALL);

  await uat.step(`1. the installed toolchain is ${previous}'s published archive, as its .sha256 says`, async () => {
    const name = archiveName(previous, target);
    const archive = join(uat.env.tmp, name);
    const sums = `${archive}.sha256`;
    await fetchAsset(assetUrl(previous, name), archive);
    await fetchAsset(assetUrl(previous, `${name}.sha256`), sums);
    const want = (await readFile(sums, 'utf8')).trim().split(/\s+/)[0];
    expect((await sha256File(archive)).sha256, `${name} must match its published .sha256`).toBe(want);
    await expectInstalledFrom(uat, archive, tool.prefix, previous);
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
    const r = await tool.bt(['release'], project);
    ok(r, 'release (previous)');
    // Keep the previous release where an operator keeps it: outside the build tree.
    await cp(join(project, '_build', 'release', 'orchard-1.0.0'), prevRelease, { recursive: true });
  }, SLOW);

  await uat.step('2. with the previous release: run . starts the workspace, workspace stop stops it', async () => {
    try {
      ok(await tool.bt(['run', '.'], project), 'run . (previous)');
    } finally {
      const l = await tool.bt(['workspace', 'list', '--format', 'json', '--project', project], project);
      ownIds = l.code === 0 ? (JSON.parse(l.stdout) as Array<{ workspace_id: string }>).map((w) => w.workspace_id) : [];
      ok(await tool.bt(['workspace', 'stop'], project), 'workspace stop (previous)');
    }
    expect(ownIds, 'the workspace the previous release started').toHaveLength(1);
  }, SLOW);

  await uat.step('2. the previous release left state under ~/.beamtalk: the stopped workspace', async () => {
    const left = await listFiles(join(tool.prefix, 'workspaces'));
    await uat.transcript.write(`~/.beamtalk/workspaces after the previous release:\n${left.join('\n')}\n`);
    expect(left, 'the stopped workspace is on disk, so the next steps meet it').toContain(`${ownIds[0]}/metadata.json`);
  });

  // ── 3. the candidate, installed over it ──────────────────────────────────────
  await uat.step(`3. install.sh ${installerFlags(cand.tag).join(' ')} over it (the same default prefix)`, () => runInstaller(uat, installer, installerFlags(cand.tag)), INSTALL);

  await uat.step('3. the installed toolchain is now the candidate, byte for byte', async () => {
    await expectInstalledFrom(uat, await verifiedArchive(cand), tool.prefix, 'candidate');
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

  const candRelease = join(project, '_build', 'release', 'orchard-1.0.0');
  await uat.step('4. the candidate releases it, and the release carries the candidate runtime', async () => {
    ok(await tool.bt(['release'], project), 'release (candidate)');
    const provenance = JSON.parse(await readFile(join(candRelease, 'releases', '1.0.0', 'beamtalk-provenance.json'), 'utf8')) as { beamtalk_version?: string };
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
    expect(rows).toContainEqual(expect.objectContaining({ workspace_id: ownIds[0], status: 'stopped' }));
  });

  await uat.step('6. the candidate runs the project in it, and the workspace runs the candidate', async () => {
    try {
      ok(await tool.bt(['run', '.'], project), 'run . (candidate)');
      const r = await runInPty(uat.env.tmp, tool.bin, ['repl'], [
        { waitFor: '> ', send: 'Beamtalk version\r', timeoutSeconds: 90 },
        { waitFor: '> ', timeoutSeconds: 30 },
        { send: '\x04', timeoutSeconds: 5 },
      ], { cwd: project, env: uat.env.childEnv(tool.env), transcript: uat.transcript, exitTimeoutSeconds: 30 });
      expect(r.allWaitsMet, r.output).toBe(true);
      expectCandidateVersion(plain(r.output), uat.toolchain.version, 'Beamtalk version in the workspace');
    } finally {
      ok(await tool.bt(['workspace', 'stop'], project), 'workspace stop (candidate)');
    }
  }, SLOW);

  await uat.step('6. nothing is left running: no workspace process and no epmd registration', async () => {
    const { procs, names } = await remainingWorkspaceProcs(uat, 15, ownIds);
    expect(procs, 'processes still running').toEqual([]);
    expect(names, 'epmd registrations still present').toEqual([]);
  });

});
