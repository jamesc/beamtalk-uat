// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * `beamtalk type-coverage --format json` (ADR 0154 § 5): one JSON document on stdout.
 * OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

const Percent = z.number().min(0).max(100);
const Count = z.number().int().nonnegative();

export const TypeCoverageClass = z
  .object({
    name: z.string().min(1),
    file: z.string().min(1),
    typed: Count,
    total: Count,
    narrowing_casts: Count,
    coverage_percent: Percent,
  })
  .strict()
  .refine((c) => c.typed <= c.total, { message: 'typed must not exceed total' });

export const TypeCoverageReport = z
  .object({
    classes: z.array(TypeCoverageClass),
    typed_expressions: Count,
    total_expressions: Count,
    narrowing_casts: Count,
    coverage_percent: Percent,
  })
  .strict()
  .refine((r) => r.typed_expressions <= r.total_expressions, { message: 'typed_expressions must not exceed total_expressions' });
