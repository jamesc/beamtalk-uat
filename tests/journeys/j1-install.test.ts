// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J1 Install (ADR 0154 § 6): the documented installer, pinned to the candidate with its
// documented channel flag, into a clean HOME; the bytes it installs are the archive the
// payload's sha256 vouches for; `--version` matches; `doctor` is healthy; `--uninstall`.
//
// Needs a PUBLISHED release (install.sh downloads the archive itself), so it cannot run
// against `local:<path>`: leave it out with `--grep-invert @install`.
//
// install.sh facts relied on (docs/beamtalk-installation.md): the release attaches
// `install.sh` + `install.sh.sha256`; flags `--version vX.Y.Z | --nightly | --edge`,
// `--prefix PATH`, `--uninstall`; it prints "Checksum verified" after checking the archive's
// .sha256; it has no mirror variable, so the test cannot see which archive it fetched.
// Instead it proves the INSTALLED bytes equal the verified archive's bytes.
//
// Edge cases (BT-5318): install twice, a prefix with a space, a prefix without write
// permission, two OTPs on PATH, OTP 27 on PATH. The OTP ones need a second, unsupported OTP:
// they look for one the way a user has it (mise, asdf, brew, or BEAMTALK_UAT_OTP27_BIN) and
// otherwise perform the documented install for it.

import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { detectOtpMajor, documentedErlRoots, documentedInstall, documentedPath, documentedStepClass, findOtpBin, isUnderAny, pathKey, prependPath, resolveDocumentedPath, windowsForgetRunnerOtp, windowsOtpInstallReport } from '../../lib/otp.ts';
import { annotateFailureClass, expect, listFiles, plain, provisioning, scaffold, snapshot, test, type Uat } from '../../lib/index.ts';
import { bashExe, bashPath, exe, fetchReleaseAsset, installerFlags, IS_WIN, loadCandidate, pathWith, supersededInstall, supersededInstaller, verifiedArchive, candidateInstaller, type CandidateInstaller } from '../../lib/install.ts';
import { sha256File } from '../../lib/hash.ts';
import { extractArchive } from '../../lib/toolchain.ts';
import { hostTarget } from '../../lib/targets.ts';
import { findOnPath } from '../../lib/proc.ts';

/**
 * install.sh as the release publishes it, checked against its published .sha256. A failed
 * fetch from a rolling release (edge, nightly) is `infra`, not `toolchain` (BT-5586). A
 * mismatch proved to be a newer publish of a rolling release is `superseded` (BT-5589).
 */
async function getInstaller(uat: Uat, tag: string, local: string | undefined, url: string, candidate: CandidateInstaller = {}): Promise<string> {
  const dest = join(uat.env.tmp, 'install.sh');
  if (local) await copyFile(local, dest);
  else await fetchReleaseAsset(test.info(), tag, url, dest);
  const sums = join(uat.env.tmp, 'install.sh.sha256');
  await fetchReleaseAsset(test.info(), tag, `${url}.sha256`, sums);
  const want = (await readFile(sums, 'utf8')).trim().split(/\s+/)[0];
  // Resolve's install.sh (or the one fetched first) and a .sha256 fetched later can straddle
  // a republish of a rolling release. Only a proved newer publish is `superseded`.
  const superseded = await supersededInstaller(tag, dest, candidate, want ?? '', url, uat.env.tmp);
  if (superseded) {
    annotateFailureClass(test.info(), 'superseded');
    test.info().annotations.push({ type: 'superseded-reason', description: superseded });
  }
  expect((await sha256File(dest)).sha256, 'install.sh must match its published .sha256').toBe(want);
  return dest;
}

test('J1: install.sh installs the candidate, doctor is healthy, --uninstall removes it', { tag: ['@max-otp', '@install', '@fast'] }, async ({ uat }) => {
  const target = hostTarget();
  const cand = await loadCandidate(target);
  const prefix = join(uat.env.work, 'prefix');
  let installer = '';

  await uat.step('install.sh is the published asset and matches its .sha256', async () => {
    installer = await getInstaller(uat, cand.tag, cand.installerLocal, cand.installerUrl, await candidateInstaller(cand));
  });

  await uat.step(`install.sh ${installerFlags(cand.tag).join(' ')} --prefix`, async () => {
    const r = await uat.run(bashExe(), [bashPath(installer), ...installerFlags(cand.tag), '--prefix', bashPath(prefix)], { timeoutMs: 300_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(plain(r.stdout + r.stderr)).toContain('Checksum verified');
  }, { timeoutMs: 320_000 });

  await uat.step('the installed bytes are the archive the payload vouches for', async () => {
    const archive = await verifiedArchive(cand); // sha256 == the payload's, re-checked here
    // install.sh downloads the release itself and takes no pin, so on a rolling tag it can
    // install a newer build than the candidate. Only then (the right asset, a newer build,
    // proved below) is the red `superseded`; any other mismatch stays a red (BT-5499).
    const superseded = await supersededInstall(cand, prefix, uat.env.tmp);
    if (superseded) {
      annotateFailureClass(test.info(), 'superseded');
      test.info().annotations.push({ type: 'superseded-reason', description: superseded });
    }
    const out = join(uat.env.tmp, 'expected');
    await extractArchive(archive, out);
    const top = (await listFiles(out)).map((f) => f.split('/')[0]!).find(Boolean)!;
    for (const bin of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) {
      const installed = join(prefix, 'bin', exe(bin));
      expect(existsSync(installed), `${installed} must exist`).toBe(true);
      const want = (await sha256File(join(out, top, 'bin', exe(bin)))).sha256;
      expect((await sha256File(installed)).sha256, `${bin} differs from the verified archive`).toBe(want);
    }
  });

  const bin = join(prefix, 'bin', exe('beamtalk'));
  const withPrefixOnPath = pathWith(uat, join(prefix, 'bin'));

  await uat.step('--version matches the release under test', async () => {
    const r = await uat.run(bin, ['--version'], { env: withPrefixOnPath });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(uat.toolchain.version);
  });

  await uat.step('doctor is healthy', async () => {
    const r = await uat.run(bin, ['doctor'], { env: withPrefixOnPath });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('All checks passed');
    expect(r.stdout).not.toContain('❌');
  });

  await uat.step('--uninstall removes what it installed', async () => {
    const r = await uat.run(bashExe(), [bashPath(installer), '--uninstall', '--prefix', bashPath(prefix)], { timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(existsSync(bin), 'beamtalk must be gone').toBe(false);
    const left = (await listFiles(prefix).catch(() => [] as string[])).filter((f) => /beamtalk/.test(f));
    expect(left, 'files of the install left behind').toEqual([]);
  }, { timeoutMs: 140_000 });
});

test('J1: the Windows zip plus PATH is the documented install', { tag: ['@max-otp', '@install', '@fast'] }, async ({ uat }) => {
  // Listed for windows-x86_64 only in targets.toml; elsewhere there is no zip route to test.
  if (process.platform !== 'win32') return;
  const cand = await loadCandidate(hostTarget());
  const prefix = join(uat.env.work, 'beamtalk');

  await uat.step('extract the verified zip', async () => {
    const archive = await verifiedArchive(cand);
    const staging = join(uat.env.tmp, 'zip');
    await extractArchive(archive, staging);
    const top = (await listFiles(staging)).map((f) => f.split('/')[0]!)[0]!;
    await mkdir(prefix, { recursive: true });
    // The documented route: extract, then put bin\ on PATH. A copy of the extracted tree.
    const files = await listFiles(join(staging, top));
    for (const f of files) {
      await mkdir(join(prefix, f, '..'), { recursive: true });
      await copyFile(join(staging, top, f), join(prefix, f));
    }
    expect(Object.keys(await snapshot(prefix)).length).toBeGreaterThan(0);
  });

  const path = pathWith(uat, join(prefix, 'bin'));
  const bt = join(prefix, 'bin', exe('beamtalk'));
  await uat.step('--version matches and doctor is healthy with bin on PATH', async () => {
    const v = await uat.run(bt, ['--version'], { env: path });
    expect(v.code, v.stderr).toBe(0);
    expect(v.stdout.trim()).toBe(uat.toolchain.version);
    const d = await uat.run(bt, ['doctor'], { env: path });
    expect(d.code, d.stdout + d.stderr).toBe(0);
    expect(d.stdout).toContain('All checks passed');
  });
});

// The documented OTP install per target (ADR § 1); incubating in targets.toml. The Linux
// route is a prebuilt OTP from builds.hex.pm (BT-6428); Intel macOS needs asdf, which gate.yml
// installs the way asdf-vm.com documents (BT-5450). No
// beamtalk runs here, so a red is never `toolchain`: a runner without the installer is
// `infra`, a documented step that runs and fails is `docs` (lib/otp.ts documentedStepClass).
// The apt route is not tested because it cannot give a supported OTP: BT-5374.
test('J1: the documented OTP install provides a supported erl', { tag: ['@max-otp', '@install'] }, async ({ uat }) => {
  const target = hostTarget();
  const major = uat.toolchain.otpMajor ?? (await detectOtpMajor());
  // Windows: the runner's setup-beam OTP registered its install dir, which the erlang.org installer
  // then takes as its default; a user has no such key (BT-6271).
  if (target === 'windows-x86_64') {
    const f = windowsForgetRunnerOtp();
    await uat.step(f.note, async () => {
      const r = await uat.run(f.cmd, f.args, { timeoutMs: 60_000 });
      if (r.code !== 0) annotateFailureClass(test.info(), 'infra');
      expect(r.code, r.stdout + r.stderr).toBe(0);
    });
  }
  for (const s of documentedInstall(target, major)) {
    await uat.step(s.note, async () => {
      const r = await uat.run(s.cmd, s.args, { timeoutMs: 1_500_000 });
      const cls = documentedStepClass(r);
      if (cls) annotateFailureClass(test.info(), cls);
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, { timeoutMs: 1_520_000 });
  }
  if (target === 'windows-x86_64') {
    const r = windowsOtpInstallReport(uat.env.childEnv());
    await uat.step(r.note, async () => {
      await uat.run(r.cmd, r.args, { timeoutMs: 60_000 });
    });
  }
  // The docs' shell-profile line: what the install puts first on PATH (BT-5636). Every later
  // child, the two checks below included, then sees the PATH a user following the docs has.
  const pathEntries = documentedPath(target, major, uat.env.home, uat.env.childEnv());
  if (pathEntries.length) {
    await uat.step(`documented PATH: ${pathEntries.map((e) => ('dir' in e ? e.dir : e.note)).join(', ')} first`, async () => {
      try {
        uat.env.addToPath(...(await resolveDocumentedPath(pathEntries, (cmd, args) => uat.run(cmd, args, { timeoutMs: 60_000 }))));
      } catch (e) {
        const r = (e as { result?: Parameters<typeof documentedStepClass>[0] }).result;
        annotateFailureClass(test.info(), r ? (documentedStepClass(r) ?? 'docs') : 'infra');
        throw e;
      }
    });
  }
  await uat.step(`erl reports OTP ${major}`, async () => {
    // From the sandbox's work dir, as a user's shell would be: run from the repo, the shims
    // would take the repo's own .tool-versions instead of the version `asdf set -u` chose.
    // No beamtalk runs here: a red is the documented install not giving that erl (`docs`).
    try {
      expect(await detectOtpMajor(uat.env.childEnv(), { cwd: uat.env.work })).toBe(major);
    } catch (e) {
      annotateFailureClass(test.info(), 'docs');
      throw e;
    }
  });
  // The runner already has an OTP of this major (setup-beam), so the step above alone cannot
  // tell the documented install from it: the erl a user's PATH finds must be the documented
  // install's. A red here is the docs not leaving a usable erl on PATH (`docs`; BT-5513).
  await uat.step('the erl on PATH is the documented install\'s', async () => {
    const env = uat.env.childEnv();
    const erl = findOnPath('erl', env[pathKey(env)] ?? '');
    const roots = documentedErlRoots(target, uat.env.home, env);
    const ok = erl !== undefined && isUnderAny(erl, roots);
    if (!ok) annotateFailureClass(test.info(), 'docs');
    expect(ok, `erl on PATH is ${erl ?? 'missing'}; the documented install puts it under ${roots.join(' or ')}`).toBe(true);
  });
});

// ── Edge cases (BT-5318) ────────────────────────────────────────────────────

/** The published installer and the candidate, as the first J1 test gets them. */
async function withInstaller(uat: Uat): Promise<{ cand: Awaited<ReturnType<typeof loadCandidate>>; installer: string }> {
  const cand = await loadCandidate(hostTarget());
  return { cand, installer: await getInstaller(uat, cand.tag, cand.installerLocal, cand.installerUrl, await candidateInstaller(cand)) };
}

/** `install.sh <channel flag> --prefix <prefix>`; the caller asserts on the result. */
function runInstaller(uat: Uat, installer: string, tag: string, prefix: string) {
  return uat.run(bashExe(), [bashPath(installer), ...installerFlags(tag), '--prefix', bashPath(prefix)], { timeoutMs: 300_000 });
}

/** The three installed binaries are byte for byte the verified archive's. */
async function expectArchiveBytes(uat: Uat, cand: Awaited<ReturnType<typeof loadCandidate>>, prefix: string): Promise<void> {
  const out = join(uat.env.tmp, `expected-${Date.now()}`);
  await extractArchive(await verifiedArchive(cand), out);
  const top = (await listFiles(out)).map((f) => f.split('/')[0]!).find(Boolean)!;
  for (const bin of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) {
    const installed = join(prefix, 'bin', exe(bin));
    expect(existsSync(installed), `${installed} must exist`).toBe(true);
    const want = (await sha256File(join(out, top, 'bin', exe(bin)))).sha256;
    expect((await sha256File(installed)).sha256, `${bin} differs from the verified archive`).toBe(want);
  }
}

async function expectHealthy(uat: Uat, prefix: string): Promise<void> {
  const bin = join(prefix, 'bin', exe('beamtalk'));
  const env = pathWith(uat, join(prefix, 'bin'));
  const v = await uat.run(bin, ['--version'], { env });
  expect(v.code, v.stderr).toBe(0);
  expect(v.stdout.trim()).toBe(uat.toolchain.version);
  const d = await uat.run(bin, ['doctor'], { env });
  expect(d.code, d.stdout + d.stderr).toBe(0);
  expect(d.stdout).toContain('All checks passed');
}

const INSTALL_STEP = { timeoutMs: 320_000 };

test('J1: installing twice into the same prefix leaves one healthy install', { tag: ['@max-otp', '@install'] }, async ({ uat }) => {
  const { cand, installer } = await withInstaller(uat);
  const prefix = join(uat.env.work, 'prefix');
  let first: string[] = [];

  await uat.step('the first install succeeds', async () => {
    const r = await runInstaller(uat, installer, cand.tag, prefix);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    first = await listFiles(prefix);
  }, INSTALL_STEP);

  await uat.step('the second install over it exits 0 and changes the file set by nothing', async () => {
    const r = await runInstaller(uat, installer, cand.tag, prefix);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(await listFiles(prefix)).toEqual(first);
    const staging = (await listFiles(prefix)).filter((f) => /\.beamtalk-(stage|old)\./.test(f));
    expect(staging, 'staging directories left behind').toEqual([]);
  }, INSTALL_STEP);

  await uat.step('the bytes are the archive\'s and doctor is healthy', async () => {
    await expectArchiveBytes(uat, cand, prefix);
    await expectHealthy(uat, prefix);
  });

  await uat.step('--uninstall after two installs removes everything', async () => {
    const r = await uat.run(bashExe(), [bashPath(installer), '--uninstall', '--prefix', bashPath(prefix)], { timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const left = (await listFiles(prefix).catch(() => [] as string[])).filter((f) => /beamtalk/.test(f));
    expect(left, 'files of the install left behind').toEqual([]);
  }, { timeoutMs: 140_000 });
});

test('J1: a --prefix containing a space installs and works', { tag: ['@max-otp', '@install'] }, async ({ uat }) => {
  const { cand, installer } = await withInstaller(uat);
  const prefix = join(uat.env.work, 'pre fix', 'bt');

  await uat.step('install.sh --prefix "<dir with a space>" succeeds', async () => {
    const r = await runInstaller(uat, installer, cand.tag, prefix);
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, INSTALL_STEP);

  await uat.step('the bytes are the archive\'s, --version and doctor are healthy', async () => {
    await expectArchiveBytes(uat, cand, prefix);
    await expectHealthy(uat, prefix);
  });

  await uat.step('the installed toolchain builds a project from the spaced path', async () => {
    const env = pathWith(uat, join(prefix, 'bin'));
    const n = await uat.run(join(prefix, 'bin', exe('beamtalk')), ['new', 'spaced'], { env });
    expect(n.code, n.stdout + n.stderr).toBe(0);
    const b = await uat.run(join(prefix, 'bin', exe('beamtalk')), ['build'], { env, cwd: join(uat.env.work, 'spaced'), timeoutMs: 180_000 });
    expect(b.code, b.stdout + b.stderr).toBe(0);
  }, { timeoutMs: 240_000 });

  await uat.step('--uninstall with the same prefix removes it', async () => {
    const r = await uat.run(bashExe(), [bashPath(installer), '--uninstall', '--prefix', bashPath(prefix)], { timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(prefix, 'bin', exe('beamtalk'))), 'beamtalk must be gone').toBe(false);
  }, { timeoutMs: 140_000 });
});

test('J1: a --prefix without write permission fails with a clear error', { tag: ['@max-otp', '@install'] }, async ({ uat }) => {
  const { cand, installer } = await withInstaller(uat);
  const locked = join(uat.env.work, 'locked');
  await mkdir(locked, { recursive: true });
  await chmod(locked, 0o555);
  // A read-only directory where chmod can model it. root can write anywhere, and Windows ACLs
  // are not chmod, so there the prefix lies below a regular file: it cannot be created either.
  const asRoot = process.getuid?.() === 0 || process.platform === 'win32';
  const blocker = join(uat.env.work, 'a-file');
  await writeFile(blocker, 'not a directory');
  const prefix = join(asRoot ? blocker : locked, 'bt');

  try {
    await uat.step('install.sh --prefix <unwritable> exits non-zero and names the prefix and the problem', async () => {
      const r = await runInstaller(uat, installer, cand.tag, prefix);
      const text = plain(r.stdout + r.stderr);
      expect(r.code, text).not.toBe(0);
      expect(text, 'the error must name the prefix').toContain(prefix);
      expect(text, 'the error must say what is wrong').toMatch(/cannot create|permission denied|not writable|read-only|not a directory/i);
    }, INSTALL_STEP);

    await uat.step('nothing was installed', async () => {
      expect(existsSync(join(prefix, 'bin')), 'no bin dir under the failed prefix').toBe(false);
    });
  } finally {
    await chmod(locked, 0o755);
  }
});

/**
 * An installed OTP of `major` that is not the one in use: found (gate.yml provisions one and
 * exports BEAMTALK_UAT_OTP27_BIN, BT-5450), or installed the documented way. Provisioning
 * runs no beamtalk, so a failure here is classed `infra`, never `toolchain`.
 */
function otherOtp(uat: Uat, major: number): Promise<string> {
  return provisioning(test.info(), () => findOrInstallOtp(uat, major));
}

async function findOrInstallOtp(uat: Uat, major: number): Promise<string> {
  const found = await findOtpBin(major);
  if (found) return found;
  for (const s of documentedInstall(hostTarget(), major)) {
    const r = await uat.run(s.cmd, s.args, { timeoutMs: 1_500_000 });
    expect(r.code, `${s.note}\n${r.stdout}${r.stderr}`).toBe(0);
  }
  // The install ran under the sandbox HOME, so that is where a version manager put it.
  const after = (await findOtpBin(major, { home: uat.env.home, env: uat.env.childEnv() })) ?? (await findOtpBin(major));
  if (!after) throw new Error(`OTP ${major} is not installed and the documented install did not provide one (set BEAMTALK_UAT_OTP${major}_BIN to its bin directory)`);
  return after;
}

/** The directory of the `erl` a user's PATH finds first. */
function inUseOtpBin(uat: Uat): string {
  const env = uat.env.childEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const erl = findOnPath('erl', env[key] ?? '');
  if (!erl) throw new Error('no erl on PATH');
  return dirname(erl);
}

const OTP_STEP = { timeoutMs: 1_520_000 };

test('J1: with two OTPs on PATH, doctor names the one in use', { tag: ['@max-otp'] }, async ({ uat }) => {
  const supported = inUseOtpBin(uat);
  const other = await uat.step('a second OTP (27) is installed', () => otherOtp(uat, 27), OTP_STEP);
  const bt = uat.toolchain.bin;

  await uat.step('supported OTP first: doctor is healthy and names it, not the other', async () => {
    const r = await uat.bt(['doctor'], { env: prependPath(uat.env.childEnv(), [supported, other]) });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(supported);
    expect(r.stdout + r.stderr).not.toContain(other);
  });

  await uat.step('the other OTP first: doctor names that one instead', async () => {
    const r = await uat.run(bt, ['doctor'], { env: prependPath(uat.env.childEnv(), [other, supported]) });
    expect(r.stdout + r.stderr, 'doctor must name the erl it found first').toContain(other);
  });
});

test('J1: OTP 27 on PATH gives a structured error from doctor and build', { tag: ['@max-otp'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'otp27');
  const other = await uat.step('OTP 27 is installed', () => otherOtp(uat, 27), OTP_STEP);
  const env = prependPath(uat.env.childEnv(), [other]);

  await uat.step('doctor exits 1 and says OTP 27 is unsupported, naming the erl it found', async () => {
    const r = await uat.bt(['doctor'], { env });
    const text = plain(r.stdout + r.stderr);
    expect(r.code, text).toBe(1);
    expect(text).toMatch(/OTP 27 is unsupported/);
    expect(text).toContain(other);
  });

  await uat.step('build exits 1 with the same error on stderr and points at doctor', async () => {
    const r = await uat.bt(['build'], { cwd: dir, env, timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(1);
    expect(plain(r.stderr)).toMatch(/OTP 27 is unsupported/);
    expect(plain(r.stderr)).toContain('beamtalk doctor');
  }, { timeoutMs: 140_000 });
});

// ── Installed layout (BT-6127, from `just test-install` in jamesc/beamtalk) ──────────────────
// What a user's install.sh prefix must hold beyond the three binaries: the stdlib class beams
// agree with beamtalk_stdlib.app, the runtime header native Erlang includes, and the share/
// data the LSP and MCP server read.

const LAYOUT_TAGS = { tag: ['@max-otp', '@install'] };

/** install.sh into a fresh prefix of this test's work dir. */
async function installForLayout(uat: Uat): Promise<{ prefix: string; env: Record<string, string> }> {
  const { cand, installer } = await withInstaller(uat);
  const prefix = join(uat.env.work, 'prefix');
  await uat.step('install.sh installs the candidate', async () => {
    const r = await runInstaller(uat, installer, cand.tag, prefix);
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, INSTALL_STEP);
  return { prefix, env: pathWith(uat, join(prefix, 'bin')) };
}

test('J1: the installed stdlib class beams match beamtalk_stdlib.app', LAYOUT_TAGS, async ({ uat }) => {
  const { prefix } = await installForLayout(uat);
  const ebin = join(prefix, 'lib', 'beamtalk', 'lib', 'beamtalk_stdlib', 'ebin');

  await uat.step('the stdlib and runtime ebin directories are installed', async () => {
    expect(existsSync(ebin), `${ebin} must exist`).toBe(true);
    const runtime = join(prefix, 'lib', 'beamtalk', 'lib', 'beamtalk_runtime', 'ebin');
    expect(existsSync(runtime), `${runtime} must exist`).toBe(true);
  });

  await uat.step('the bt@*.beam files are exactly the modules the installed .app activates and lists', async () => {
    // A class beam missing from the classes/protocol_modules env is never activated; an env
    // entry with no beam fails activation at startup; the modules list must match the beams.
    const script = [
      '[Ebin] = init:get_plain_arguments(),',
      '{ok, [{application, beamtalk_stdlib, Props}]} = file:consult(filename:join(Ebin, "beamtalk_stdlib.app")),',
      'Env = proplists:get_value(env, Props),',
      'Activated = lists:usort([maps:get(module, C) || C <- proplists:get_value(classes, Env)] ++ proplists:get_value(protocol_modules, Env)),',
      'Listed = lists:usort(proplists:get_value(modules, Props)),',
      'Beams = lists:usort([list_to_atom(filename:basename(F, ".beam")) || F <- filelib:wildcard("*.beam", Ebin)]),',
      'ClassBeams = [M || M <- Beams, lists:prefix("bt@", atom_to_list(M))],',
      'Checks = [{"class beams missing from the classes/protocol_modules env", ClassBeams -- Activated},',
      '          {"classes/protocol_modules env entries with no installed beam", Activated -- ClassBeams},',
      '          {"installed beams missing from the modules list", Beams -- Listed},',
      '          {"modules list entries with no installed beam", Listed -- Beams}],',
      'Failed = [{What, Mods} || {What, Mods} <- Checks, Mods =/= []],',
      '[io:format("MISMATCH ~s: ~p~n", [What, Mods]) || {What, Mods} <- Failed],',
      'io:format("COUNT ~b~n", [length(ClassBeams)]),',
      'halt(case Failed of [] -> 0; _ -> 1 end).',
    ].join('\n');
    const r = await uat.run('erl', ['-noshell', '-eval', script, '-extra', ebin], { env: uat.env.childEnv() });
    expect(r.code, `installed beamtalk_stdlib.app and its class beams disagree:\n${r.stdout}${r.stderr}`).toBe(0);
    const count = Number(/COUNT (\d+)/.exec(r.stdout)?.[1] ?? 0);
    expect(count, 'no bt@*.beam installed: the stdlib beams are not where the installer puts them').toBeGreaterThan(0);
  });
});

test('J1: the installed runtime header is present and native Erlang using it builds', LAYOUT_TAGS, async ({ uat }) => {
  const { prefix, env } = await installForLayout(uat);
  const bt = join(prefix, 'bin', exe('beamtalk'));
  const hrl = join(prefix, 'lib', 'beamtalk', 'lib', 'beamtalk_runtime', 'include', 'beamtalk.hrl');

  await uat.step('include/beamtalk.hrl is installed', async () => {
    expect(existsSync(hrl), `${hrl} must exist`).toBe(true);
  });

  await uat.step('a native Erlang file with -include_lib builds from the installed bundle', async () => {
    const n = await uat.run(bt, ['new', 'native_smoke'], { env });
    expect(n.code, n.stdout + n.stderr).toBe(0);
    const project = join(uat.env.work, 'native_smoke');
    await mkdir(join(project, 'native'), { recursive: true });
    await writeFile(join(project, 'native', 'smoke_native.erl'), [
      '-module(smoke_native).',
      '-include_lib("beamtalk_runtime/include/beamtalk.hrl").',
      '-export([ok/0]).',
      'ok() -> ok.',
      '',
    ].join('\n'));
    const b = await uat.run(bt, ['build'], { env, cwd: project, timeoutMs: 180_000 });
    expect(b.code, b.stdout + b.stderr).toBe(0);
  }, { timeoutMs: 240_000 });
});

test('J1: the installed stdlib sources and example corpus are present', LAYOUT_TAGS, async ({ uat }) => {
  const { prefix } = await installForLayout(uat);

  await uat.step('share/beamtalk/corpus.json is installed and non-empty (beamtalk-mcp reads it)', async () => {
    const f = join(prefix, 'share', 'beamtalk', 'corpus.json');
    expect(existsSync(f), `${f} must exist`).toBe(true);
    expect((await readFile(f)).length, `${f} is empty`).toBeGreaterThan(0);
  });

  await uat.step('share/beamtalk/stdlib/src holds the stdlib sources the LSP navigates into', async () => {
    const f = join(prefix, 'share', 'beamtalk', 'stdlib', 'src', 'integer.bt');
    expect(existsSync(f), `${f} must exist`).toBe(true);
    expect((await readFile(f)).length, `${f} is empty`).toBeGreaterThan(0);
  });
});
