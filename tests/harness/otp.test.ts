// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertOtpMajor, documentedInstall } from '../../lib/otp.ts';

test('a leg whose erl is the wrong OTP major fails fast', () => {
  expect(() => assertOtpMajor(27, 28)).toThrow(/expects 28, erl on PATH is 27/);
  expect(() => assertOtpMajor(28, 28)).not.toThrow();
  expect(() => assertOtpMajor(28, undefined)).not.toThrow();
});

test('documented OTP install per target (J1 helper; ADR 0154 § 1)', () => {
  const line = (t: Parameters<typeof documentedInstall>[0]) => documentedInstall(t, 28).map((s) => s.note).join(' && ');
  expect(line('macos-arm64')).toBe('brew install erlang@28');
  expect(line('macos-x86_64')).toContain('erlef/otp_builds'); // BT-5876: no brew bottles on Intel; BT-5965: the docs' prebuilt archive
  expect(line('macos-x86_64')).not.toContain('brew');
  expect(line('macos-x86_64')).not.toContain('asdf');
  expect(line('linux-x86_64')).toContain('builds.hex.pm'); // BT-6428: the docs' prebuilt archive, not the asdf source build
  expect(line('linux-x86_64')).not.toContain('asdf');
  expect(line('linux-x86_64')).not.toContain('apt'); // apt gives an OTP older than the window
  expect(line('windows-x86_64')).toContain('erlang.org installer');
});

test('pathWithout drops the directories that hold the named executable (J2 escript, no beamtalk on PATH)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { delimiter, join } = await import('node:path');
  const { pathWithout } = await import('../../lib/otp.ts');
  const exe = (n: string) => (process.platform === 'win32' ? `${n}.exe` : n);
  const root = mkdtempSync(join(tmpdir(), 'btuat-path-'));
  const withBt = join(root, 'a');
  const without = join(root, 'b');
  const missing = join(root, 'nonexistent-dir');
  mkdirSync(withBt);
  mkdirSync(without);
  writeFileSync(join(withBt, exe('beamtalk')), '');
  writeFileSync(join(withBt, exe('erl')), '');
  // The host's own separator and platform: temp paths on Windows contain `:`.
  const path = (...d: string[]) => d.join(delimiter);
  expect(pathWithout('beamtalk', path(withBt, without, missing))).toBe(path(without, missing));
  expect(pathWithout('nosuchtool', path(withBt, without))).toBe(path(withBt, without));
  // A directory named like the tool is not the tool.
  mkdirSync(join(without, 'beamtalk'));
  expect(pathWithout('beamtalk', path(without))).toBe(path(without));
});

test('prependPath keeps the PATH key the environment already has', async () => {
  const { prependPath } = await import('../../lib/otp.ts');
  expect(prependPath({ Path: 'C:\\x' }, ['C:\\a', 'C:\\b'], 'win32')).toEqual({ Path: 'C:\\a;C:\\b;C:\\x' });
  expect(prependPath({ PATH: '/x' }, ['/a'], 'linux')).toEqual({ PATH: '/a:/x' });
  expect(prependPath({}, ['/a'], 'linux')).toEqual({ PATH: '/a' });
});

test('otpBinCandidates finds a versioned OTP under a version manager, newest first, and only existing ones', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { otpBinCandidates } = await import('../../lib/otp.ts');
  const home = mkdtempSync(join(tmpdir(), 'btuat-otp-'));
  const root = join(home, '.asdf', 'installs', 'erlang');
  for (const v of ['27.3.4.9', '27.3.4.20', '28.1', '27']) {
    mkdirSync(join(root, v, 'bin'), { recursive: true });
    if (v !== '27') writeFileSync(join(root, v, 'bin', 'erl'), '');
  }
  const got = otpBinCandidates(27, { home, env: {}, platform: 'linux', extraRoots: [] }).filter((d) => d.startsWith(home));
  expect(got).toEqual([join(root, '27.3.4.20', 'bin'), join(root, '27.3.4.9', 'bin')]);
  expect(otpBinCandidates(29, { home, env: {}, platform: 'linux' }).filter((d) => d.startsWith(home))).toEqual([]);
  expect(otpBinCandidates(27, { home, env: { BEAMTALK_UAT_OTP27_BIN: root }, platform: 'linux' })[0]).toBe(root);
});

// ── BT-5450: J1's second OTP is provisioned, and provisioning reds are `infra` ──────────

test('provisioning() classes a failed provisioning step infra and rethrows it unchanged (BT-5450)', async () => {
  const { provisioning } = await import('../../lib/classify.ts');
  const { classify } = await import('../../lib/classify.ts');
  const ok = { annotations: [] as { type: string; description?: string }[] };
  expect(await provisioning(ok, async () => 'bin')).toBe('bin');
  expect(classify(ok.annotations)).toBe('toolchain'); // nothing failed: no class added

  const boom = new Error('spawn asdf ENOENT');
  const thrown = { annotations: [] as { type: string; description?: string }[] };
  await expect(provisioning(thrown, () => Promise.reject(boom))).rejects.toBe(boom);
  expect(classify(thrown.annotations)).toBe('infra');

  // A failing assertion inside (a non-zero exit from `brew install`) is still the red, classed infra.
  const asserted = { annotations: [] as { type: string; description?: string }[] };
  await expect(provisioning(asserted, () => expect(1, 'brew install erlang@27').toBe(0))).rejects.toThrow(/brew install erlang@27/);
  expect(classify(asserted.annotations)).toBe('infra');
});

test('every target has a pinned, hash-checked OTP 27 build for J1, laid out off PATH (BT-5450)', async () => {
  const { SECOND_OTP, otpBuildSteps } = await import('../../lib/otp.ts');
  const { TargetName } = await import('../../schemas/manifest.ts');
  for (const target of TargetName.options) {
    const b = SECOND_OTP[27]?.[target];
    expect(b, target).toBeDefined();
    expect(b!.version, target).toMatch(/^27\.\d+(\.\d+)*$/);
    expect(b!.url, target).toMatch(/^https:\/\/(builds\.hex\.pm|github\.com\/(erlef\/otp_builds|erlang\/otp)\/releases\/download)\//);
    expect(b!.url, target).toContain(b!.version);
    expect(b!.sha256, target).toMatch(/^[0-9a-f]{64}$/);
  }
  const dir = '/r/otp27';
  const hex = otpBuildSteps(SECOND_OTP[27]!['linux-x86_64'], '/r/a.tar.gz', dir);
  expect(hex.map((s) => [s.cmd, ...s.args].join(' '))).toEqual([
    `tar xzf /r/a.tar.gz --strip-components=1 -C ${dir}`,
    `${join(dir, 'Install')} -minimal ${dir}`,
  ]);
  const mac = otpBuildSteps(SECOND_OTP[27]!['macos-arm64'], '/r/a.tar.gz', dir);
  expect(mac.map((s) => [s.cmd, ...s.args].join(' '))).toEqual([`tar xzf /r/a.tar.gz -C ${dir}`]);
  const win = otpBuildSteps(SECOND_OTP[27]!['windows-x86_64'], 'C:\\r\\otp.exe', 'C:\\r\\otp27');
  expect(win).toEqual([expect.objectContaining({ cmd: 'C:\\r\\otp.exe', args: ['/S', '/D=C:\\r\\otp27'] })]);
  // NSIS takes /D raw and Node would quote a spaced path, so the installer would ignore it.
  expect(() => otpBuildSteps(SECOND_OTP[27]!['windows-x86_64'], 'C:\\r\\otp.exe', 'C:\\r\\otp 27')).toThrow(/space/);
});

test('documentedStepClass: a missing installer or a timeout is infra, a failing documented step is docs, never toolchain (BT-5450)', async () => {
  const { documentedStepClass } = await import('../../lib/otp.ts');
  const r = (code: number | null, stderr = '', timedOut = false) => ({ code, stderr, timedOut });
  expect(documentedStepClass(r(0))).toBeUndefined();
  expect(documentedStepClass(r(127, 'spawn error: spawn asdf ENOENT\n'))).toBe('infra');
  expect(documentedStepClass(r(null, '', true))).toBe('infra');
  expect(documentedStepClass(r(1, "Error: No available formula with the name \"erlang@27\".\n"))).toBe('docs');
  expect(documentedStepClass(r(2, 'kerl: configure failed\n'))).toBe('docs');
});

test("documentedStepClass: Homebrew's own download losing the network is infra; an HTTP answer or any other brew error is docs (BT-7210)", async () => {
  const { documentedStepClass } = await import('../../lib/otp.ts');
  const curl = (code: number) =>
    `\u001b[31mError:\u001b[0m Failure while executing; \`/usr/bin/env /opt/homebrew/Library/Homebrew/shims/shared/curl --disable --fail --speed-limit 100 --speed-time 5 https://formulae.brew.sh/api/internal/packages.arm64_sequoia.jws.json\` exited with ${code}. Here's the output:\n`;
  const cls = (stderr: string) => documentedStepClass({ code: 1, stderr, timedOut: false });
  for (const code of [6, 7, 28, 52, 56]) expect(cls(`Warning: The following taps are not trusted:\n${curl(code)}`), `curl ${code}`).toBe('infra');
  expect(cls(curl(22)), 'an HTTP error is an answer').toBe('docs');
  expect(cls(curl(286)), 'not a prefix match').toBe('docs');
  expect(cls(`${curl(28)}Error: No available formula with the name "erlang@29".\n`), 'another error beside it').toBe('docs');
  expect(cls('Error: Failure while executing; `/usr/bin/make install` exited with 28.\n'), 'not a download').toBe('docs');
});

test('J1 classes its OTP provisioning: the documented install by documentedStepClass, the second OTP infra (BT-5450)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const documented = /test\('J1: the documented OTP install provides a supported erl'[\s\S]*?\n\}\);/.exec(src)?.[0] ?? '';
  expect(documented).toMatch(
    /for \(const s of documentedInstall\([\s\S]*?const r = await uat\.run\(s\.cmd[^\n]*\n\s*const cls = documentedStepClass\(r\);\n\s*if \(cls\) annotateFailureClass\(test\.info\(\), cls\);\n\s*expect\(r\.code/,
  );
  expect(documented).not.toContain('provisioning('); // the documented install is under test: a broken one still files
  expect(src).toMatch(/function otherOtp\(uat: Uat, major: number\): Promise<string> \{\s*return provisioning\(test\.info\(\), \(\) => findOrInstallOtp\(uat, major\)\);/);
  // Both OTP-27 tests get their second OTP only through otherOtp.
  expect(src.match(/otherOtp\(uat, 27\)/g)).toHaveLength(2);
});

test('documentedErlRoots / isUnderAny: the erl on PATH must be the documented install, not the runner OTP (BT-5450, BT-5513)', async () => {
  const { documentedErlRoots, isUnderAny } = await import('../../lib/otp.ts');
  const { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  expect(documentedErlRoots('linux-x86_64', '/h')).toEqual([join('/h', '.otp')]); // BT-6428: builds.hex.pm into ~/.otp
  expect(documentedErlRoots('linux-x86_64', '/h', { ASDF_DATA_DIR: '/d' })).toEqual([join('/h', '.otp')]);
  expect(documentedErlRoots('macos-arm64', '/h')).toEqual(['/opt/homebrew', '/usr/local']);
  expect(documentedErlRoots('windows-x86_64', 'C:\\h', { ProgramFiles: 'C:\\Program Files' })[0]).toMatch(/Program Files[\\/]Erlang OTP$/);

  // asdf's shim and brew's bin are under their roots; setup-beam's erl and a sibling prefix are not.
  expect(isUnderAny('/h/.asdf/shims/erl', ['/h/.asdf'], 'linux')).toBe(true);
  expect(isUnderAny('/opt/homebrew/bin/erl', ['/opt/homebrew', '/usr/local'], 'darwin')).toBe(true);
  expect(isUnderAny('/home/runner/work/_temp/.setup-beam/otp/bin/erl', ['/h/.asdf'], 'linux')).toBe(false);
  expect(isUnderAny('/h/.asdf-other/bin/erl', ['/h/.asdf'], 'linux')).toBe(false);
  expect(isUnderAny('C:\\PROGRAM FILES\\Erlang OTP\\bin\\erl.exe', ['C:\\Program Files\\Erlang OTP'], 'win32')).toBe(true);
  expect(isUnderAny('D:\\a\\_temp\\.setup-beam\\otp\\bin\\erl.exe', ['C:\\Program Files\\Erlang OTP'], 'win32')).toBe(false);

  // A symlink on PATH that resolves into the root counts (brew links bin/erl into its Cellar).
  if (process.platform !== 'win32') {
    const root = mkdtempSync(join(tmpdir(), 'btuat-erlroot-'));
    mkdirSync(join(root, 'cellar', 'bin'), { recursive: true });
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'cellar', 'bin', 'erl'), '');
    symlinkSync(join(root, 'cellar', 'bin', 'erl'), join(root, 'elsewhere', 'erl'));
    expect(isUnderAny(join(root, 'elsewhere', 'erl'), [join(root, 'cellar')])).toBe(true);
  }
});

// BT-5736: BT-5513 is Done and the test is still red, so the entry links the open Bugs triage filed
// for that red (BT-5654, BT-5655) in its place. Those and the later ones are Done or Canceled; the
// open Bug that keeps it red is BT-6271 (the owner replaced the links, 2026-12-15).
test('J1 checks the erl on PATH is the documented install, classed docs, linked to its open Bugs (BT-5450, BT-5736)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const documented = /test\('J1: the documented OTP install provides a supported erl'[\s\S]*?\n\}\);/.exec(src)?.[0] ?? '';
  expect(documented).toMatch(
    /uat\.step\('the erl on PATH is the documented install\\'s'[\s\S]*?documentedErlRoots\(target, uat\.env\.home, env\)[\s\S]*?if \(!ok\) annotateFailureClass\(test\.info\(\), 'docs'\);\s*expect\(ok, /,
  );
  const toml = readFileSync(join(import.meta.dirname, '..', '..', 'targets.toml'), 'utf8');
  const entry = /id = "journeys\/j1-install\.test\.ts::J1: the documented OTP install provides a supported erl"[\s\S]*?(?=\n\[\[)/.exec(toml)?.[0] ?? '';
  expect(entry).toMatch(/^status = "(incubating|blocking)"$/m); // it may graduate (BT-7006)
  // The entry must keep linking these open Bugs. triage.yml's bot may link more (an added link never
  // weakens the gate), so the list is checked to contain them, not to equal them.
  const issues = /^issues = \[(.*)\]$/m.exec(entry)?.[1] ?? '';
  const linked = [...issues.matchAll(/"(BT-\d+)"/g)].map((m) => m[1]);
  expect(linked).toEqual(expect.arrayContaining(['BT-6271']));
});

// ── BT-5636: the documented install's PATH, as docs/beamtalk-installation.md gives it ──────

test('documented install mirrors the docs: Ubuntu 24.04 extracts the builds.hex.pm archive, then Install -minimal (BT-6428)', () => {
  const steps = documentedInstall('linux-x86_64', 28);
  expect(steps).toHaveLength(1);
  const [cmd, flag, script] = [steps[0]!.cmd, ...steps[0]!.args];
  expect([cmd, flag]).toEqual(['sh', '-c']);
  expect(script).toContain('curl -fsSL https://builds.hex.pm/builds/otp/ubuntu-24.04/builds.txt');
  expect(script).toContain('curl -fsSL "https://builds.hex.pm/builds/otp/ubuntu-24.04/OTP-$v.tar.gz" | tar xz -C "$d"');
  expect(script).toContain('"$d/OTP-$v/Install" -minimal "$d/OTP-$v"');
  expect(script).toContain('d="$HOME/.otp/otp-$v"');
  expect(script).not.toMatch(/\bapt\b|\basdf\b/);
});

test('documentedPath: the builds.hex.pm OTP bin on Linux, the keg-only formula prefix on macOS, the installer bin on Windows (BT-5636, BT-5738)', async () => {
  const { documentedPath } = await import('../../lib/otp.ts');
  expect(documentedPath('linux-x86_64', 28, '/h')).toEqual([expect.objectContaining({ cmd: 'sh', suffix: 'bin', note: '$HOME/.otp/otp-$OTP_VERSION/OTP-$OTP_VERSION/bin' })]); // BT-6428
  expect(documentedPath('macos-x86_64', 28, '/h')).toEqual([expect.objectContaining({ cmd: 'sh', suffix: 'bin', note: '$HOME/.otp/otp-$OTP_VERSION/bin' })]); // BT-5965
  expect(documentedPath('macos-arm64', 28, '/h')).toEqual([expect.objectContaining({ cmd: 'brew', args: ['--prefix', 'erlang@28'], suffix: 'bin' })]);
  // Windows (BT-5738): the installer leaves PATH alone and the docs add its bin. It goes FIRST, so the
  // runner's setup-beam erl (ahead of it on PATH, which a user never has) is not the one found.
  expect(documentedPath('windows-x86_64', 28, 'C:\\h', { ProgramFiles: 'D:\\PF' })).toEqual([{ dir: join('D:\\PF', 'Erlang OTP', 'bin') }]);
  expect(documentedPath('windows-x86_64', 28, 'C:\\h')).toEqual([{ dir: join('C:\\Program Files', 'Erlang OTP', 'bin') }]);
});

test('resolveDocumentedPath: fixed dirs as given, a command entry is its output plus the suffix; a failure carries its result (BT-5636)', async () => {
  const { resolveDocumentedPath } = await import('../../lib/otp.ts');
  const calls: string[] = [];
  const ok = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(' '));
    return { code: 0, stdout: '/opt/homebrew/opt/erlang@28\n', stderr: '', timedOut: false };
  };
  const brew = { cmd: 'brew', args: ['--prefix', 'erlang@28'], suffix: 'bin', note: '$(brew --prefix erlang@28)/bin' };
  expect(await resolveDocumentedPath([{ dir: '/h/.asdf/shims' }, brew], ok)).toEqual(['/h/.asdf/shims', join('/opt/homebrew/opt/erlang@28', 'bin')]);
  expect(calls).toEqual(['brew --prefix erlang@28']);
  const failing = async () => ({ code: 1, stdout: '', stderr: 'Error: No available formula with the name "erlang@28"', timedOut: false });
  const err = await resolveDocumentedPath([brew], failing).catch((e: Error & { result?: { code: number } }) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(/brew --prefix erlang@28/);
  expect((err as { result?: { code: number } }).result?.code).toBe(1);
  // Exit 0 with no output is no directory either.
  await expect(resolveDocumentedPath([brew], async () => ({ code: 0, stdout: '\n', stderr: '', timedOut: false }))).rejects.toThrow();
});

test('J1 applies the documented PATH before its erl checks, which are unchanged (BT-5636)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'journeys', 'j1-install.test.ts'), 'utf8');
  const documented = /test\('J1: the documented OTP install provides a supported erl'[\s\S]*?\n\}\);/.exec(src)?.[0] ?? '';
  const apply = documented.indexOf('uat.env.addToPath(...(await resolveDocumentedPath(pathEntries,');
  const reports = documented.indexOf('expect(await detectOtpMajor(uat.env.childEnv(), { cwd: uat.env.work })).toBe(major);');
  const onPath = documented.indexOf("expect(ok, `erl on PATH is ${erl ?? 'missing'}; the documented install puts it under ${roots.join(' or ')}`).toBe(true);");
  expect(apply).toBeGreaterThan(0);
  expect(reports).toBeGreaterThan(apply);
  expect(onPath).toBeGreaterThan(reports);
  expect(documented).toContain('const pathEntries = documentedPath(target, major, uat.env.home, uat.env.childEnv());');
});

test('detectOtpMajor runs erl from the given cwd, so a version manager reads that dir\'s .tool-versions (BT-5636)', async () => {
  // A fake `erl` that reports a release from the nearest marker above its cwd, as asdf's shim
  // resolves .tool-versions. POSIX shell only: the shim semantics are what is under test.
  const { detectOtpMajor } = await import('../../lib/otp.ts');
  const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { delimiter } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'btuat-cwd-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const erl = join(bin, 'erl');
    writeFileSync(erl, '#!/bin/sh\nif [ -f pinned ]; then cat pinned; else printf 28; fi\n');
    chmodSync(erl, 0o755);
    const repo = join(root, 'repo');
    const home = join(root, 'home');
    mkdirSync(repo);
    mkdirSync(home);
    writeFileSync(join(repo, 'pinned'), '27');
    const env = { ...process.env, PATH: [bin, process.env.PATH ?? ''].join(delimiter) };
    if (process.platform === 'win32') return; // a sh script cannot stand in for erl.exe there
    expect(await detectOtpMajor(env, { cwd: repo })).toBe(27);
    expect(await detectOtpMajor(env, { cwd: home })).toBe(28);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── BT-5655: the Windows OTP install is what the docs say, not winget ─────────────────────

test('the documented Windows OTP install downloads the installer erlang.org/downloads/<major> links and runs it with its defaults (BT-5655)', async () => {
  const { erlangOrgDownloads, windowsInstallerLink, windowsInstallerPattern } = await import('../../lib/otp.ts');
  const steps = documentedInstall('windows-x86_64', 29);
  const scripts = steps.map((s) => {
    expect(s.cmd).toBe('powershell');
    expect(s.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    return Buffer.from(s.args[3]!, 'base64').toString('utf16le');
  });
  // docs/beamtalk-installation.md: "Windows: download from erlang.org/downloads". No winget,
  // which the docs never mention (and the runner does not have).
  for (const t of [...scripts, ...steps.map((s) => s.note)]) expect(t).not.toMatch(/winget/i);
  expect(scripts[0]).toContain(`-Uri '${erlangOrgDownloads(29)}'`);
  expect(erlangOrgDownloads(29)).toBe('https://www.erlang.org/downloads/29');
  expect(scripts[0]).toContain("$ErrorActionPreference = 'Stop'");
  expect(scripts[1]).toMatch(/Start-Process -FilePath \(.*'otp_win64_29\.exe'\) -ArgumentList '\/S' -Wait -PassThru/);
  expect(scripts[1]).toContain('exit $p.ExitCode');
  // The installer link, as erlang.org/downloads/<major> printed it (2026-12-02).
  const page = `<a href="https://github.com/erlang/otp/releases/download/OTP-28.5.0.9/otp_win64_28.5.0.9.exe">Windows installer</a>
    <a href="https://github.com/erlang/otp/releases/download/OTP-28.5.0.9/otp_win64_28.5.0.9.zip">zip</a>`;
  expect(windowsInstallerLink(page, 28)).toBe('https://github.com/erlang/otp/releases/download/OTP-28.5.0.9/otp_win64_28.5.0.9.exe');
  expect(windowsInstallerLink(page, 29)).toBeUndefined(); // another major's installer is never taken
  expect(windowsInstallerLink('href="https://x/otp_win64_290.1.exe"', 29)).toBeUndefined();
  expect(windowsInstallerLink('href="https://x/otp_win32_29.1.exe"', 29)).toBeUndefined();
  // The same link twice is one installer; two distinct installers are refused, never guessed between.
  expect(windowsInstallerLink(page + page, 28)).toBe('https://github.com/erlang/otp/releases/download/OTP-28.5.0.9/otp_win64_28.5.0.9.exe');
  expect(() => windowsInstallerLink(page + 'href="https://x/otp_win64_28.4.exe"', 28)).toThrow(/2 OTP 28 Windows installers/);
  // The same pattern, and the same exactly-one rule, in the PowerShell step (single quotes doubled).
  expect(scripts[0]).toContain(`[regex]::Matches($page, '${windowsInstallerPattern(29).replace(/'/g, "''")}')`);
  expect(scripts[0]).toContain('Sort-Object -Unique');
  expect(scripts[0]).toMatch(/if \(\$links\.Count -gt 1\) \{ throw/);
});

// ── BT-5965: Intel macOS follows the documented prebuilt route (erlef/otp_builds) ─────────

test('macos-x86_64 installs the newest prebuilt OTP of the major from erlef/otp_builds, never brew or asdf (BT-5876, BT-5965)', async () => {
  const { documentedPath, documentedErlRoots } = await import('../../lib/otp.ts');
  const steps = documentedInstall('macos-x86_64', 28);
  expect(steps).toHaveLength(1);
  const [cmd, flag, script] = [steps[0]!.cmd, ...steps[0]!.args];
  expect([cmd, flag]).toEqual(['sh', '-c']);
  // The docs' commands: the release's macos-amd64 archive, extracted into $HOME/.otp/otp-$OTP_VERSION.
  expect(script).toContain('git ls-remote --tags --refs https://github.com/erlef/otp_builds');
  expect(script).toContain('mkdir -p "$d"');
  expect(script).toContain('curl -fsSL "https://github.com/erlef/otp_builds/releases/download/OTP-$v/OTP-$v-macos-amd64.tar.gz" | tar xz -C "$d"');
  expect(script).not.toMatch(/\bbrew\b|\basdf\b/);
  expect(documentedPath('macos-x86_64', 28, '/h', { ASDF_DATA_DIR: '/d' })).toHaveLength(1);
  expect(documentedErlRoots('macos-x86_64', '/h')).toEqual([join('/h', '.otp')]);
  // Apple Silicon keeps Homebrew, which does have bottles there; Linux uses builds.hex.pm (BT-6428).
  expect(documentedInstall('macos-arm64', 28).map((s) => [s.cmd, ...s.args].join(' '))).toEqual(['brew install erlang@28']);
  expect(documentedInstall('linux-x86_64', 28).map((s) => s.note)).toEqual(['prebuilt OTP 28 (newest) from builds.hex.pm into ~/.otp/otp-<version>/OTP-<version>']);
});

test('the Intel macOS install script picks the newest release of the major (numerically, no rc), lays it out where the PATH step finds it (BT-5965)', async () => {
  if (process.platform === 'win32') return; // a sh script with fake git and curl
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { documentedPath, otpBinCandidates } = await import('../../lib/otp.ts');
  const root = mkdtempSync(join(tmpdir(), 'btuat-otpbuilds-'));
  const bin = join(root, 'fakebin');
  const home = join(root, 'home');
  const payload = join(root, 'payload');
  mkdirSync(join(payload, 'bin'), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(payload, 'bin', 'erl'), '#!/bin/sh\n');
  chmodSync(join(payload, 'bin', 'erl'), 0o755);
  const tgz = join(root, 'otp.tar.gz');
  execFileSync('tar', ['czf', tgz, '-C', payload, '.']);
  const log = join(root, 'curl.log');
  const tags = ['28.0-rc1', '28.0', '28.9', '28.10.1-rc2', '28.10', '280.1', '29.0'].map((v) => `0000\trefs/tags/OTP-${v}`).join('\n');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' '${tags.replace(/\t/g, '\\t')}' | sed 's/\\\\t/\t/'\n`);
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nfor a; do u=$a; done\necho "$u" >> '${log}'\ncat '${tgz}'\n`);
  chmodSync(join(bin, 'git'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home };
  const [step] = documentedInstall('macos-x86_64', 28);
  const r = spawnSync(step!.cmd, step!.args, { env, encoding: 'utf8' });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).toContain('OTP_VERSION=28.10');
  const { readFileSync: read } = await import('node:fs');
  expect(read(log, 'utf8').trim()).toBe('https://github.com/erlef/otp_builds/releases/download/OTP-28.10/OTP-28.10-macos-amd64.tar.gz');
  expect(existsSync(join(home, '.otp', 'otp-28.10', 'bin', 'erl'))).toBe(true);
  // The PATH step finds that one directory, and a second OTP finder looks there too.
  const [entry] = documentedPath('macos-x86_64', 28, home);
  if (!entry || 'dir' in entry) throw new Error('expected a command PATH entry');
  const p = spawnSync(entry.cmd, entry.args, { env, encoding: 'utf8' });
  expect(p.status, p.stderr).toBe(0);
  expect(join(p.stdout.trim(), entry.suffix)).toBe(join(home, '.otp', 'otp-28.10', 'bin'));
  expect(otpBinCandidates(28, { home, env: {}, platform: 'linux', extraRoots: [] })).toContain(join(home, '.otp', 'otp-28.10', 'bin'));
  // No release of the major: the step fails, saying so, and downloads nothing.
  const none = spawnSync('sh', ['-c', documentedInstall('macos-x86_64', 31)[0]!.args[1]!], { env, encoding: 'utf8' });
  expect(none.status).not.toBe(0);
  expect(none.stderr).toContain('no OTP 31 release on erlef/otp_builds');
  // git cannot list the tags (a network failure): its own message, never "no release".
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "fatal: unable to access" >&2\nexit 128\n');
  const down = spawnSync(step!.cmd, step!.args, { env, encoding: 'utf8' });
  expect(down.status).not.toBe(0);
  expect(down.stderr).toContain('could not list the erlef/otp_builds tags');
  expect(down.stderr).not.toContain('no OTP 28 release');
  // Two directories of the major: the PATH step refuses to guess.
  mkdirSync(join(home, '.otp', 'otp-28.9'));
  const two = spawnSync(entry.cmd, entry.args, { env, encoding: 'utf8' });
  expect(two.status).not.toBe(0);
  expect(two.stderr).toContain('expected one ~/.otp/otp-28.* directory');
});

// ── BT-6271: J1 on Windows must not inherit the runner's setup-beam install dir ───────────

test("Windows J1 forgets the runner's registered setup-beam OTP before the documented install (BT-6271)", async () => {
  const { readFileSync } = await import('node:fs');
  const { WINDOWS_OTP_REGISTRY_KEYS, windowsForgetRunnerOtp, windowsOtpInstallReport } = await import('../../lib/otp.ts');
  const script = (s: { args: string[] }) => Buffer.from(s.args[3]!, 'base64').toString('utf16le');
  const forget = script(windowsForgetRunnerOtp());
  // Both registry views the installer's default directory can come from are printed, then removed.
  expect(WINDOWS_OTP_REGISTRY_KEYS).toHaveLength(2);
  for (const k of WINDOWS_OTP_REGISTRY_KEYS) {
    expect(k).toMatch(/^HKLM:\\SOFTWARE\\(WOW6432Node\\)?Ericsson\\Erlang$/);
    expect(forget).toContain(`'${k}'`);
  }
  expect(forget).toContain('Remove-Item -LiteralPath $key -Recurse -Force');
  expect(forget).toContain("Write-Output ('registered: '");
  // The report never fails the test: it only says where the installer went.
  const report = script(windowsOtpInstallReport({ ProgramFiles: 'C:\\Program Files' }));
  expect(report).toContain('Erlang OTP');
  expect(report).toContain('exit 0');
  // The test runs the forget step first, on Windows only, ahead of every documented install step.
  const src = readFileSync(new URL('../journeys/j1-install.test.ts', import.meta.url), 'utf8');
  expect(src).toMatch(/if \(target === 'windows-x86_64'\) \{\n\s+const f = windowsForgetRunnerOtp\(\);[\s\S]*?\n  for \(const s of documentedInstall\(target, major\)\) \{/);
  // The documented steps themselves are unchanged: the forget step is not part of the documented install.
  expect(documentedInstall('windows-x86_64', 29).map((s) => s.note).join()).not.toMatch(/forget/);
});

// ── BT-6428: Ubuntu 24.04 follows the documented prebuilt route (builds.hex.pm) ─────────

test('the Linux install script picks the newest release of the major (numerically, no rc), runs Install -minimal, lays it out where the PATH step finds it (BT-6428)', async () => {
  if (process.platform === 'win32') return; // a sh script with a fake curl
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync: read } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { documentedPath, otpBinCandidates } = await import('../../lib/otp.ts');
  const root = mkdtempSync(join(tmpdir(), 'btuat-hexotp-'));
  const bin = join(root, 'fakebin');
  const home = join(root, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  // The archive: OTP-<v>/Install, which makes bin/erl as the real one does (no bin/ before it).
  const payload = join(root, 'payload', 'OTP-28.10');
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, 'Install'), '#!/bin/sh\n[ "$1" = "-minimal" ] || exit 2\nmkdir -p "$2/bin" && printf "#!/bin/sh\\n" > "$2/bin/erl" && chmod +x "$2/bin/erl"\n');
  chmodSync(join(payload, 'Install'), 0o755);
  const tgz = join(root, 'otp.tar.gz');
  execFileSync('tar', ['czf', tgz, '-C', join(root, 'payload'), 'OTP-28.10']);
  const builds = ['OTP-28.0-rc1 a 1', 'OTP-28.0 a 1', 'OTP-28.9 a 1', 'OTP-28.10.1-rc2 a 1', 'OTP-28.10 a 1', 'OTP-280.1 a 1', 'OTP-29.0 a 1', 'master a 1'].join('\n');
  const log = join(root, 'curl.log');
  writeFileSync(join(root, 'builds.txt'), builds + '\n');
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nfor a; do u=$a; done\necho "$u" >> '${log}'\ncase "$u" in */builds.txt) cat '${join(root, 'builds.txt')}';; *) cat '${tgz}';; esac\n`);
  chmodSync(join(bin, 'curl'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home };
  const [step] = documentedInstall('linux-x86_64', 28);
  const r = spawnSync(step!.cmd, step!.args, { env, encoding: 'utf8' });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).toContain('OTP_VERSION=28.10');
  expect(read(log, 'utf8').trim().split('\n')).toEqual([
    'https://builds.hex.pm/builds/otp/ubuntu-24.04/builds.txt',
    'https://builds.hex.pm/builds/otp/ubuntu-24.04/OTP-28.10.tar.gz',
  ]);
  const erl = join(home, '.otp', 'otp-28.10', 'OTP-28.10', 'bin', 'erl');
  expect(existsSync(erl)).toBe(true);
  // The PATH step finds that one directory.
  const [entry] = documentedPath('linux-x86_64', 28, home);
  if (!entry || 'dir' in entry) throw new Error('expected a command PATH entry');
  const p = spawnSync(entry.cmd, entry.args, { env, encoding: 'utf8' });
  expect(p.status, p.stderr).toBe(0);
  expect(join(p.stdout.trim(), entry.suffix)).toBe(join(home, '.otp', 'otp-28.10', 'OTP-28.10', 'bin'));
  // No release of the major: the step fails, saying so, and downloads no archive.
  writeFileSync(join(root, 'builds.txt'), 'OTP-27.3 a 1\n');
  writeFileSync(log, '');
  const none = spawnSync(step!.cmd, step!.args, { env: { ...env, HOME: join(root, 'home2') }, encoding: 'utf8' });
  expect(none.status).not.toBe(0);
  expect(none.stderr).toContain('no OTP 28 release');
  expect(read(log, 'utf8').trim().split('\n')).toEqual(['https://builds.hex.pm/builds/otp/ubuntu-24.04/builds.txt']);
  // A failed list download stops the script with its own message.
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 22\n');
  const down = spawnSync(step!.cmd, step!.args, { env, encoding: 'utf8' });
  expect(down.status).not.toBe(0);
  expect(down.stderr).toContain('could not fetch builds.hex.pm builds.txt');
});
