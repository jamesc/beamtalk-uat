// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Read the command list out of `beamtalk --help` (BT-5723), so the Layer-1 help test compares
 * the WHOLE surface with `schemas/cli-commands.ts` instead of probing for a few names.
 *
 * clap prints one `Commands:` section: each command on a line of its own, indented two
 * spaces, then its one-line description (a wrapped description continues on lines indented
 * further). The section ends at the first blank line. Anything else is a contract change, so
 * a missing or empty section throws rather than reading as "no commands".
 */
import { CLI_COMMANDS, CLI_COMMANDS_SINCE, type CliCommand } from '../schemas/cli-commands.ts';
import { releasedSince } from './version.ts';

/** The commands that the toolchain of `versionLine` documents: all but those a later release introduced. */
export function documentedCommands(versionLine: string): CliCommand[] {
  return CLI_COMMANDS.filter((c) => releasedSince(versionLine, CLI_COMMANDS_SINCE[c] ?? '0.0.0'));
}

/** The command names in the `Commands:` section of `help`, in the order printed. */
export function helpCommands(help: string): string[] {
  const lines = help.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^Commands:\s*$/.test(l));
  if (start < 0) throw new Error(`--help has no "Commands:" section:\n${help}`);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') break;
    const m = /^ {2}([a-z][a-z0-9-]*)(?: {2,}\S|\s*$)/.exec(line);
    if (m) names.push(m[1]!);
    else if (!/^ {3,}\S/.test(line)) throw new Error(`unexpected line in the "Commands:" section of --help: ${JSON.stringify(line)}`);
  }
  if (names.length === 0) throw new Error(`the "Commands:" section of --help lists no command:\n${help}`);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`--help lists ${dup} twice`);
  return names;
}
