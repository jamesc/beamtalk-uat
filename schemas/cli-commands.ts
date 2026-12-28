// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The `beamtalk` command surface a user sees in `beamtalk --help` (BT-5723).
 *
 * Owner-gated (CODEOWNERS `schemas/**`): `tests/cli/help.test.ts` requires the `Commands:`
 * section of `--help` to list exactly these, plus clap's own `help`. A command missing from
 * `--help` fails it, and so does an extra one: a new command lands here, with its Layer-1 file
 * under `tests/cli/` (`tests/harness/cli-commands.test.ts` checks the two agree).
 *
 * Hidden commands (`build-stdlib`, `test-script`, ...) are not part of the user's surface and
 * are not listed.
 */
import { z } from 'zod';

export const CLI_COMMANDS = [
  'agents',
  'build',
  'check',
  'clean',
  'deps',
  'doc',
  'doctor',
  'fmt',
  'fmt-check',
  'generate',
  'ide',
  'lint',
  'new',
  'publish',
  'registry',
  'release',
  'repl',
  'run',
  'test',
  'type-coverage',
  'version',
  'workspace',
] as const;

export const CliCommand = z.enum(CLI_COMMANDS);
export type CliCommand = z.infer<typeof CliCommand>;

/** The release that introduced a command, where that is newer than the oldest one uat runs against. */
export const CLI_COMMANDS_SINCE: Readonly<Partial<Record<CliCommand, string>>> = {
  ide: '0.12.0', // BT-7276
};

/** clap's own subcommand, listed in `--help` beside the toolchain's commands. */
export const CLAP_HELP_COMMAND = 'help';
