// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the --help surface check (BT-5723): how the command list is read out of
// `beamtalk --help`, and that the owner-gated list (schemas/cli-commands.ts) and the Layer-1
// files under tests/cli/ name the same commands. Hermetic.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { documentedCommands, helpCommands } from '../../lib/cli-help.ts';
import { hasMcpTool, MCP_TOOLS_SINCE, TESTED_MCP_TOOLS } from '../../lib/mcp-coverage.ts';
import { releasedSince } from '../../lib/version.ts';
import { CLAP_HELP_COMMAND, CLI_COMMANDS, CLI_COMMANDS_SINCE, CliCommand } from '../../schemas/cli-commands.ts';

const CLI_TESTS = join(import.meta.dirname, '..', 'cli');
/** Layer-1 files that test a documented command under another name: file -> the command. */
const EXTRA_LAYER1_FILES: Record<string, string> = { 'fmt-corpus': 'fmt' };

const HELP = `Beamtalk compiler command-line interface

Usage: beamtalk [OPTIONS] [COMMAND]

Commands:
  build          Compile Beamtalk source to BEAM bytecode
  fmt-check      Check formatting without changing files; a long description that clap
                 wraps onto a second, deeper-indented line
  type-coverage  Report type coverage
  help           Print this message or the help of the given subcommand(s)

Options:
  -v, --verbose...  Increase logging verbosity (-v: debug, -vv+: trace)
  -h, --help        Print help
`;

test('helpCommands reads every command of the Commands: section, and nothing after it', () => {
  expect(helpCommands(HELP)).toEqual(['build', 'fmt-check', 'type-coverage', 'help']);
  expect(helpCommands(HELP.replace(/\n/g, '\r\n'))).toEqual(['build', 'fmt-check', 'type-coverage', 'help']);
});

test('helpCommands fails loudly on a help text it cannot read, never "no commands"', () => {
  expect(() => helpCommands('Usage: beamtalk\n')).toThrow(/no "Commands:" section/);
  expect(() => helpCommands('Commands:\n\nOptions:\n')).toThrow(/lists no command/);
  expect(() => helpCommands('Commands:\n  build  Compile\n  build  Again\n')).toThrow(/lists build twice/);
  expect(() => helpCommands('Commands:\n  build  Compile\nstray text\n')).toThrow(/unexpected line/);
});

test('a missing or an extra command changes what the help test compares', () => {
  const expected = ['build', 'fmt-check', 'type-coverage', CLAP_HELP_COMMAND].sort();
  expect(helpCommands(HELP).sort()).toEqual(expected);
  expect(helpCommands(HELP.replace(/^ {2}fmt-check.*\n.*\n/m, '')).sort()).not.toEqual(expected);
  expect(helpCommands(HELP.replace('  help ', '  frobnicate  Extra\n  help ')).sort()).not.toEqual(expected);
});

test('the documented command list is well-formed and excludes clap\'s own help', () => {
  expect(new Set(CLI_COMMANDS).size).toBe(CLI_COMMANDS.length);
  expect(CLI_COMMANDS).not.toContain(CLAP_HELP_COMMAND);
  expect(CliCommand.safeParse('frobnicate').success).toBe(false);
  // Each extra Layer-1 file names a documented command, and is not itself one.
  for (const [file, cmd] of Object.entries(EXTRA_LAYER1_FILES)) {
    expect(CLI_COMMANDS as readonly string[], file).toContain(cmd);
    expect(CLI_COMMANDS as readonly string[], file).not.toContain(file);
  }
  for (const c of CLI_COMMANDS) expect(c).toMatch(/^[a-z][a-z0-9-]*$/);
});

test('every documented command has its Layer-1 tests under tests/cli/, and every Layer-1 file is a documented command', () => {
  for (const c of CLI_COMMANDS) {
    expect(existsSync(join(CLI_TESTS, `${c}.test.ts`)) || existsSync(join(CLI_TESTS, c)), `tests/cli/${c}.test.ts or tests/cli/${c}/`).toBe(true);
  }
  const layer1 = readdirSync(CLI_TESTS, { withFileTypes: true })
    .filter((e) => e.isDirectory() || e.name.endsWith('.test.ts'))
    .map((e) => e.name.replace(/\.test\.ts$/, ''))
    .filter((n) => n !== 'help') // help.test.ts covers the global flags, not a command
    .filter((n) => n !== 'errors') // errors.test.ts covers the error messages of many commands (BT-5722)
    // A second file for one command, named here with the command it tests (BT-5719: the fmt corpus).
    .map((n) => EXTRA_LAYER1_FILES[n] ?? n);
  expect(layer1.filter((n) => !(CLI_COMMANDS as readonly string[]).includes(n)), 'Layer-1 tests/cli/ entries that are not documented commands').toEqual([]);
});

test('a command or an MCP tool is expected from the release that introduced it, its pre-releases included', () => {
  for (const [line, has] of [
    ['beamtalk 0.10.0', false],
    ['beamtalk 0.11.0', false],
    ['beamtalk 0.11.1-nightly+abc1234 (2026-12-28)', false],
    ['beamtalk 0.12.0-edge+82e587e (2026-12-28)', true],
    ['beamtalk 0.12.0', true],
    ['beamtalk 1.0.0', true],
  ] as const) {
    expect(releasedSince(line, '0.12.0'), line).toBe(has);
    expect(documentedCommands(line), line).toEqual(CLI_COMMANDS.filter((c) => has || c !== 'ide'));
    expect(hasMcpTool('read_method', line), line).toBe(has);
    expect(hasMcpTool('save_method', line), line).toBe(true);
  }
  // A version that cannot be read is a failure, never "too old to have it".
  expect(() => documentedCommands('beamtalk (unknown)')).toThrow(/cannot read a version/);
  for (const v of [...Object.values(CLI_COMMANDS_SINCE), ...Object.values(MCP_TOOLS_SINCE)]) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  for (const t of Object.keys(MCP_TOOLS_SINCE)) expect(TESTED_MCP_TOOLS).toContain(t);
});
