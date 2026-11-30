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
// Edge cases (prefix with spaces, two OTPs, OTP 27, install twice) are Phase 3.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { detectOtpMajor, documentedInstall } from '../../lib/otp.ts';
import { expect, listFiles, plain, snapshot, test, type Uat } from '../../lib/index.ts';
import { installerFlags, loadCandidate, verifiedArchive } from '../../lib/install.ts';
import { sha256File } from '../../lib/hash.ts';
import { extractArchive } from '../../lib/toolchain.ts';
import { hostTarget } from '../../lib/targets.ts';

const IS_WIN = process.platform === 'win32';
const exe = (n: string) => (IS_WIN ? `${n}.exe` : n);

/** Git Bash on Windows (WSL's System32\\bash.exe would be the wrong one), plain `bash` elsewhere. */
function bashExe(): string {
  const git = 'C:\\Program Files\\Git\\bin\\bash.exe';
  return IS_WIN && existsSync(git) ? git : 'bash';
}

/** A path as bash sees it: Git Bash wants /c/Users/... for C:\\Users\\... */
function bashPath(p: string): string {
  return IS_WIN ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p;
}

/** `{PATH: dir;...}` using the key this platform's environment already has (`Path` on Windows). */
function pathWith(uat: Uat, dir: string): Record<string, string> {
  const env = uat.env.childEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { [key]: [dir, env[key] ?? ''].join(delimiter) };
}

async function fetchAsset(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

/** install.sh as the release publishes it, checked against its published .sha256. */
async function getInstaller(uat: Uat, local: string | undefined, url: string): Promise<string> {
  const dest = join(uat.env.tmp, 'install.sh');
  if (local) await copyFile(local, dest);
  else await fetchAsset(url, dest);
  const sums = join(uat.env.tmp, 'install.sh.sha256');
  await fetchAsset(`${url}.sha256`, sums);
  const want = (await readFile(sums, 'utf8')).trim().split(/\s+/)[0];
  expect((await sha256File(dest)).sha256, 'install.sh must match its published .sha256').toBe(want);
  return dest;
}

test('J1: install.sh installs the candidate, doctor is healthy, --uninstall removes it', { tag: ['@max-otp', '@install', '@fast'] }, async ({ uat }) => {
  const target = hostTarget();
  const cand = await loadCandidate(target);
  const prefix = join(uat.env.work, 'prefix');
  let installer = '';

  await uat.step('install.sh is the published asset and matches its .sha256', async () => {
    installer = await getInstaller(uat, cand.installerLocal, cand.installerUrl);
  });

  await uat.step(`install.sh ${installerFlags(cand.tag).join(' ')} --prefix`, async () => {
    const r = await uat.run(bashExe(), [bashPath(installer), ...installerFlags(cand.tag), '--prefix', bashPath(prefix)], { timeoutMs: 300_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(plain(r.stdout + r.stderr)).toContain('Checksum verified');
  }, { timeoutMs: 320_000 });

  await uat.step('the installed bytes are the archive the payload vouches for', async () => {
    const archive = await verifiedArchive(cand); // sha256 == the payload's, re-checked here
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

// The documented OTP install per target (ADR § 1). Red until each runner can perform it
// (the Linux route needs asdf, which a stock runner does not have); incubating in
// targets.toml. The apt route is not tested because it cannot give a supported OTP: BT-5374.
test('J1: the documented OTP install provides a supported erl', { tag: ['@max-otp', '@install'] }, async ({ uat }) => {
  const target = hostTarget();
  const major = uat.toolchain.otpMajor ?? (await detectOtpMajor());
  for (const s of documentedInstall(target, major)) {
    await uat.step(s.note, async () => {
      const r = await uat.run(s.cmd, s.args, { timeoutMs: 1_500_000 });
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, { timeoutMs: 1_520_000 });
  }
  await uat.step(`erl reports OTP ${major}`, async () => {
    expect(await detectOtpMajor(uat.env.childEnv())).toBe(major);
  });
});
