// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Which `beamtalk-mcp` tools have a contract test (BT-5722). `tests/journeys/j6-mcp-tools.test.ts`
 * lists the server's tools (`tools/list`) and fails on any tool that is in neither set, so a tool
 * added to the server cannot go untested without someone writing it down here.
 */
import { releasedSince } from './version.ts';

/** Tools with a test: j6-live-dev and j6-interim (the first five), j6-mcp-tools (the rest). */
export const TESTED_MCP_TOOLS: readonly string[] = [
  'evaluate', 'save_method', 'flush', 'test', 'load_project',
  'describe', 'list_classes', 'search_classes', 'package_classes', 'list_packages', 'list_actors', 'actor_stats', 'inspect',
  'supervision_tree', 'docs', 'search_examples', 'complete', 'nodes', 'diagnostic_summary', 'lint', 'show_codegen',
  'precheck_method', 'try_method', 'save_class', 'load_file', 'reload_class', 'rename_class', 'rename_method', 'remove_method',
  'remove_class', 'unload', 'list_changes', 'dirty_methods', 'recheck_image', 'interrupt',
  'enable_tracing', 'disable_tracing', 'get_traces', 'export_traces', 'enable_stats', 'disable_stats', 'profile',
  'read_method', 'read_class', 'change_class_comment', 'read_file', 'change_file', 'test_result',
];

/** The release that introduced a tool, where that is newer than the oldest one uat runs against. */
export const MCP_TOOLS_SINCE: Readonly<Record<string, string>> = {
  read_method: '0.12.0', // BT-7274
  read_class: '0.12.0', // BT-7490
  change_class_comment: '0.12.0', // BT-7490
  read_file: '0.12.0', // BT-7490
  change_file: '0.12.0', // BT-7490
  test_result: '0.12.0', // BT-7497
};

/** Is `tool` one that the toolchain of `versionLine` has? */
export function hasMcpTool(tool: string, versionLine: string): boolean {
  return releasedSince(versionLine, MCP_TOOLS_SINCE[tool] ?? '0.0.0');
}

/** Tools exempt from a test, each with the reason. Empty: every tool is tested. */
export const EXEMPT_MCP_TOOLS: Readonly<Record<string, string>> = {};
