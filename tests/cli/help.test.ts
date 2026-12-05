// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk --help` and the global flags (ADR 0154 § 5). Absorbs the legacy
// `cli_help` scenario.

import { existsSync } from 'node:fs';
import { helpCommands } from '../../lib/cli-help.ts';
import { expect, test } from '../../lib/index.ts';
import { CLAP_HELP_COMMAND, CLI_COMMANDS } from '../../schemas/cli-commands.ts';

// The whole documented surface (owner-gated, schemas/cli-commands.ts), not a sample (BT-5723).
const COMMANDS: readonly string[] = CLI_COMMANDS;
/**
 * The commands the blocking `<cmd> --help` test has always covered. Every other documented
 * command is checked by its own incubating test below, until that graduates (new steps land
 * incubating, CLAUDE.md).
 */
const BLOCKING_HELP_COMMANDS = ['build', 'run', 'new', 'fmt', 'fmt-check', 'lint', 'test', 'doctor', 'type-coverage'];

test('--help lists the command surface on stdout and exits 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['--help', '-h']) {
    await uat.step(`beamtalk ${flag}`, async () => {
      const r = await uat.bt([flag]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('Beamtalk compiler command-line interface');
      expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)?/);
      for (const c of COMMANDS) expect(r.stdout, `${c} missing from --help`).toMatch(new RegExp(`^\\s+${c}\\s`, 'm'));
      // Exactly the documented surface: a missing command and an extra one both fail.
      expect([...helpCommands(r.stdout)].sort(), 'the Commands: section of --help').toEqual([...COMMANDS, CLAP_HELP_COMMAND].sort());
      expect(r.stderr).toBe('');
    });
  }
});

test('--help needs no project and leaves the directory untouched', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk --help in an empty directory', async () => {
    const r = await uat.bt(['--help']);
    expect(r.code).toBe(0);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(uat.env.work)).toEqual([]);
  });
});

test('every covered command answers --help with its usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const c of BLOCKING_HELP_COMMANDS) {
    await uat.step(`beamtalk ${c} --help`, async () => {
      const r = await uat.bt([c, '--help']);
      expect(r.code, r.stderr).toBe(0);
      // The usage line names the program as invoked: `beamtalk.exe` on Windows.
      expect(r.stdout).toMatch(new RegExp(`Usage: beamtalk(\\.exe)? ${c}`));
      expect(r.stdout).toContain('-v, --verbose');
      expect(r.stderr).toBe('');
    });
  }
});

test('every documented command answers --help with its usage on stdout (BT-5723)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const c of COMMANDS.filter((c) => !BLOCKING_HELP_COMMANDS.includes(c))) {
    await uat.step(`beamtalk ${c} --help`, async () => {
      const r = await uat.bt([c, '--help']);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`Usage: beamtalk(\\.exe)? ${c}`));
      expect(r.stdout).toContain('-v, --verbose');
      expect(r.stderr).toBe('');
    });
  }
});

test('--version and -V print the version on stdout and exit 0', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['--version', '-V']) {
    await uat.step(`beamtalk ${flag}`, async () => {
      const r = await uat.bt([flag]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout.trim()).toMatch(/^beamtalk \d+\.\d+\.\d+\S*/);
      expect(r.stdout.trim().split('\n')).toHaveLength(1);
      expect(r.stderr).toBe('');
    });
  }
});

test('--print-sysroot prints an installation prefix that exists', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk --print-sysroot', async () => {
    const r = await uat.bt(['--print-sysroot']);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(r.stdout.trim()), `sysroot ${r.stdout.trim()}`).toBe(true);
  });
});

test('a usage error exits 2 with the message on stderr and nothing on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk bogus', async () => {
    const r = await uat.bt(['bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unrecognized subcommand 'bogus'");
    expect(r.stdout).toBe('');
  });
});
