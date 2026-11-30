// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * `beamtalk lint --format json` (ADR 0154 § 5). One JSON object per line on stdout:
 * zero or more diagnostics, then one summary record.
 * OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

export const LintSeverity = z.enum(['error', 'warning', 'hint', 'lint']);

export const LintDiagnostic = z
  .object({
    file: z.string().min(1),
    message: z.string().min(1),
    hint: z.string().nullable(),
    notes: z.array(z.string()),
    severity: LintSeverity,
    span_start: z.number().int().nonnegative(),
    span_end: z.number().int().nonnegative(),
  })
  .strict()
  .refine((d) => d.span_end >= d.span_start, { message: 'span_end must not precede span_start' });

const SeverityCounts = z
  .object({
    error: z.number().int().nonnegative(),
    warning: z.number().int().nonnegative(),
    hint: z.number().int().nonnegative(),
    lint: z.number().int().nonnegative(),
  })
  .strict();

export const LintSummary = z
  .object({
    type: z.literal('summary'),
    files_checked: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    totals_by_severity: SeverityCounts,
    totals_by_category: z.record(z.string().min(1), SeverityCounts.extend({ total: z.number().int().nonnegative() }).strict()),
  })
  .strict();

/** Parse the whole stdout of `lint --format json`: diagnostics, then exactly one summary last. */
export function parseLintOutput(stdout: string): { diagnostics: z.infer<typeof LintDiagnostic>[]; summary: z.infer<typeof LintSummary> } {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) throw new Error('lint --format json printed nothing on stdout');
  const records = lines.map((l, i) => {
    try {
      return JSON.parse(l) as unknown;
    } catch {
      throw new Error(`stdout line ${i + 1} is not JSON: ${l.slice(0, 120)}`);
    }
  });
  const summary = LintSummary.parse(records[records.length - 1]);
  const diagnostics = records.slice(0, -1).map((r) => LintDiagnostic.parse(r));
  return { diagnostics, summary };
}
