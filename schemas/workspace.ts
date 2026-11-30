// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * `beamtalk workspace list --format json` (ADR 0154 § 5): one JSON array on stdout.
 * OWNER-GATED: add to it, never loosen it (CLAUDE.md rule 2).
 */
import { z } from 'zod';

export const WorkspaceEntry = z
  .object({
    workspace_id: z.string().min(1),
    project_path: z.string().min(1),
    kind: z.enum(['workspace', 'release']),
    status: z.enum(['running', 'stopped']),
    /** Set while the workspace runs, null once stopped. */
    port: z.number().int().positive().nullable(),
    pid: z.number().int().positive().nullable(),
    created_at: z.number().int().nonnegative(),
  })
  .strict()
  .refine((w) => (w.status === 'running' ? w.port !== null && w.pid !== null : w.port === null && w.pid === null), {
    message: 'a running workspace has a port and a pid; a stopped one has neither',
  });
export type WorkspaceEntry = z.infer<typeof WorkspaceEntry>;

export const WorkspaceList = z.array(WorkspaceEntry);
export type WorkspaceList = z.infer<typeof WorkspaceList>;

/** Parse the stdout of `workspace list --format json`. */
export function parseWorkspaceList(stdout: string): WorkspaceList {
  return WorkspaceList.parse(JSON.parse(stdout));
}
