// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Results of the `beamtalk-mcp` tools that J6's agent flow reads (ADR 0154 § 6, BT-5322),
 * as observed on 0.6.0-edge. A tool answers with an MCP `CallToolResult`; `test` and
 * `flush` put a JSON document in its text content (`flush` follows it with a
 * `Workspace: <id>` line), and the same document is expected as `structuredContent`.
 * OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

/** One content block of a tool result. J6 reads only `text` blocks. */
export const McpTextContent = z.object({ type: z.literal('text'), text: z.string() });

/** The parts of an MCP `CallToolResult` J6 relies on (the SDK validates the envelope). */
export const McpToolResult = z.object({
  // A `text` block must be a well-formed text block; any other block type is kept as is.
  content: z.array(z.union([McpTextContent, z.object({ type: z.string().refine((t) => t !== 'text', { message: 'a text block needs a string `text`' }) }).loose()])).min(1),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolResult = z.infer<typeof McpToolResult>;

const Count = z.number().int().nonnegative();

/** One BUnit test in a `test` result. */
export const McpTestCase = z
  .object({
    class: z.string().min(1),
    name: z.string().min(1),
    status: z.string().min(1),
  })
  .strict();

/** The `test` tool's result: counts, and one entry per test that ran. */
export const McpTestRun = z
  .object({
    duration: z.number().nonnegative(),
    total: Count,
    passed: Count,
    failed: Count,
    skipped: Count,
    tests: z.array(McpTestCase),
  })
  .strict()
  .refine((r) => r.total === r.tests.length, { message: 'total must count the tests listed' })
  .refine((r) => r.passed === r.tests.filter((t) => t.status === 'pass').length, { message: 'passed must count the tests with status "pass"' });
export type McpTestRun = z.infer<typeof McpTestRun>;

/**
 * What `test` and `test_result` answer from 0.12.0 on, where the workspace keeps a run (BT-7497): the counts
 * and tests of {@link McpTestRun}, and the run's number, its state and how many tests it was started for.
 */
export const McpKeptTestRun = z
  .object({
    duration: z.number().nonnegative(),
    total: Count,
    passed: Count,
    failed: Count,
    skipped: Count,
    tests: z.array(McpTestCase),
    run: z.number().int().positive(),
    state: z.enum(['running', 'finished', 'stopped', 'failed']),
    planned: Count,
  })
  .strict()
  .refine((r) => r.total === r.tests.length, { message: 'total must count the tests listed' })
  .refine((r) => r.passed === r.tests.filter((t) => t.status === 'pass').length, { message: 'passed must count the tests with status "pass"' })
  .refine((r) => r.state !== 'finished' || r.planned === r.total, { message: 'a finished run has ended all tests it was started for' });
export type McpKeptTestRun = z.infer<typeof McpKeptTestRun>;

/** The `flush` tool's result: what was written back to disk. */
export const McpFlushResult = z
  .object({
    flushed: Count,
    files: z.array(z.string().min(1)),
    conflicts: z.array(z.unknown()),
    skipped: z.array(z.unknown()),
    newClasses: Count,
    removedClasses: Count,
  })
  .strict();
export type McpFlushResult = z.infer<typeof McpFlushResult>;

/** The text of every text block of a tool result, joined by newlines. */
export function toolText(result: McpToolResult): string {
  return result.content.flatMap((c) => (c.type === 'text' && 'text' in c ? [String(c.text)] : [])).join('\n');
}

/**
 * The JSON document a tool printed as its text: the whole text, or the text before a
 * trailing `Workspace: <id>` line (which `flush` appends). Throws, quoting the text, when
 * it is not JSON.
 */
export function toolJson(result: McpToolResult): unknown {
  const text = toolText(result);
  const body = text.replace(/\r?\nWorkspace: \S+\s*$/, '');
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`the tool result's text is not a JSON document:\n${text}`);
  }
}

// ── BT-5722: the read-only and mutating tools of the MCP contract tests (j6-mcp-tools) ──

/** `list_packages`, `package_classes`, `nodes`, `get_traces` when empty: a JSON array of strings. */
export const McpStringList = z.array(z.string().min(1));

/** `diagnostic_summary`: counts by severity and the type coverage. */
export const McpDiagnosticSummary = z
  .object({
    files_checked: Count,
    total: Count,
    totals_by_category: z.record(z.string(), Count),
    totals_by_severity: z.object({ error: Count, hint: Count, lint: Count, warning: Count }).strict(),
    type_coverage: z
      .object({ dynamic_percent: z.number().min(0).max(100), total: Count, typed: Count })
      .strict()
      .refine((c) => c.typed <= c.total, { message: 'typed cannot exceed total' }),
  })
  .strict();

/** `lint`: the findings and the counts. */
export const McpLintResult = z
  .object({ warnings: z.array(z.unknown()), errors: z.array(z.unknown()), total: Count, lint_failures: Count, live_recheck_failures: Count })
  .strict();

/** `supervision_tree`. */
export const McpSupervisionTree = z.object({ nodes: z.array(z.unknown()), truncated: z.boolean() }).strict();

/**
 * `list_changes`: the ChangeLog, one entry per unflushed change (jamesc/beamtalk#7069;
 * earlier builds answered a count in prose). A new class names no `selector` and no `side`.
 */
export const McpChangeList = z.array(
  z
    .object({
      seq: Count,
      kind: z.string().min(1),
      className: z.string().min(1),
      selector: z.string().min(1).optional(),
      side: z.enum(['instance', 'class']).optional(),
      intent: z.enum(['ephemeral', 'durable']),
      authorKind: z.string().min(1),
      diff: z.string().min(1),
      flushable: z.boolean(),
      sourceFile: z.string().min(1),
    })
    .strict(),
);
