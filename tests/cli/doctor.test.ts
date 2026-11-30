// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk doctor` (ADR 0154 § 5, BT-5316): the environment report goes to
// stdout, the failure summary to stderr. It needs no project and changes nothing.

import { readdirSync } from 'node:fs';
import { delimiter } from 'node:path';
import { expect, findOnPath, test } from '../../lib/index.ts';

test('doctor on a healthy environment reports every check on stdout, nothing on stderr, and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk doctor', async () => {
    const r = await uat.bt(['doctor']);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Erlang\/OTP \d+/);
    expect(r.stdout).toContain('erlc');
    expect(r.stdout).toContain('Beamtalk runtime');
    expect(r.stdout).toMatch(/Stdlib: \d+ modules/);
    expect(r.stderr).toBe('');
  });
});

test('doctor needs no project and leaves the directory untouched', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk doctor in an empty directory', async () => {
    const r = await uat.bt(['doctor']);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(readdirSync(uat.env.work)).toEqual([]);
  });
});

test('doctor --dev adds the developer toolchain checks; a missing tool exits 1 with a summary on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  // The dev tools (rebar3, just, rustc) are optional on a user's machine, so which of
  // exit 0 / exit 1 is right depends on what this machine has: decide that up front.
  const env = uat.env.childEnv();
  const path = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'] ?? '';
  const missing = ['rebar3', 'just', 'rustc'].filter((t) => findOnPath(t, path) === undefined);
  expect(path.split(delimiter).length).toBeGreaterThan(0);
  await uat.step('beamtalk doctor --dev', async () => {
    const r = await uat.bt(['doctor', '--dev']);
    for (const t of ['rebar3', 'just', 'rustc']) expect(r.stdout, `${t} missing from the --dev checks`).toContain(t);
    if (missing.length === 0) {
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).toBe('');
    } else {
      expect(r.code, `missing ${missing.join(', ')}:\n${r.stdout}`).toBe(1);
      expect(r.stderr).toContain('doctor found problems');
    }
  });
});

test('doctor accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk doctor ${flag}`, async () => {
      const r = await uat.bt(['doctor', flag]);
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('Stdlib');
    });
  }
  await uat.step('beamtalk doctor --help', async () => {
    const r = await uat.bt(['doctor', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? doctor/);
    expect(r.stderr).toBe('');
  });
});
