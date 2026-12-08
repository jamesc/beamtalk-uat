// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Which REPL `:commands` have a contract test (BT-5722). `tests/journeys/j6-repl-commands.test.ts`
 * reads the command list from `:help` and fails on a command that is in neither set.
 */

/** Commands with a test (`:sync` and `:exit`: j6-live-dev; the rest: j6-repl-commands). */
export const TESTED_REPL_COMMANDS: readonly string[] = [
  ':sync', ':exit', ':join',
  ':help', ':clear', ':raw-mfa', ':bindings', ':unload', ':test', ':show-codegen', ':interrupt', ':flush', ':changes', ':dirty', ':recheck',
  ':remove-method', ':remove-class', ':flush-destructive', ':rename-class', ':rename-method',
];

/** Commands exempt from a test, each with the reason. Empty: every command is tested. */
export const EXEMPT_REPL_COMMANDS: Readonly<Record<string, string>> = {};
