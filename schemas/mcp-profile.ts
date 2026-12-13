// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The `profile` tool's result (BT-6092), as observed on 0.9.0-edge: `{value, wall_ms, methods}`,
 * one entry per `{class, selector}` that ran, the most expensive first. The same document is the
 * text content and the `structuredContent`. OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

const Count = z.number().int().nonnegative();

/** One `{class, selector}` of a profile. */
export const McpMethodProfile = z
  .object({
    class: z.string().min(1),
    selector: z.string().min(1),
    calls: Count,
    total_us: Count,
    mean_us: z.number().nonnegative(),
    errors: Count,
  })
  .strict();

/** What `profile` answers: what the expression answered, its wall time, and the methods it cost. */
export const McpProfile = z
  .object({
    value: z.unknown(),
    wall_ms: z.number().nonnegative(),
    methods: z.array(McpMethodProfile),
  })
  .strict()
  .refine((p) => p.methods.every((m) => m.errors <= m.calls), { message: 'a method cannot err more often than it was called' });
export type McpProfile = z.infer<typeof McpProfile>;
