// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { assertOtpMajor, documentedInstall } from '../../lib/otp.ts';

test('a leg whose erl is the wrong OTP major fails fast', () => {
  expect(() => assertOtpMajor(27, 28)).toThrow(/expects 28, erl on PATH is 27/);
  expect(() => assertOtpMajor(28, 28)).not.toThrow();
  expect(() => assertOtpMajor(28, undefined)).not.toThrow();
});

test('documented OTP install per target (J1 helper; ADR 0154 § 1)', () => {
  const line = (t: Parameters<typeof documentedInstall>[0]) => documentedInstall(t, 28).map((s) => s.note).join(' && ');
  expect(line('macos-arm64')).toBe('brew install erlang@28');
  expect(line('macos-x86_64')).toBe('brew install erlang@28');
  expect(line('linux-x86_64')).toContain('asdf install erlang latest:28');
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
