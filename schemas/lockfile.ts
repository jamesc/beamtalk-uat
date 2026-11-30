// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * `beamtalk.lock`, as `beamtalk deps add`/`build`/`update` write it (J3, ADR 0154 § 6).
 * One `[[package]]` per resolved dependency, direct or transitive: the lockfile pins the
 * closure, each entry to an exact commit. This covers registry and git dependencies (what
 * J3 writes); a `path` dependency has no url or commit, so a test that adds one extends the
 * schema with that variant (an addition, not a loosening).
 *
 * ```toml
 * [[package]]
 * name = "buccaneer"
 * version = "0.1.7"
 * registry = "https://github.com/jamesc/beamtalk-registry"
 * url = "https://github.com/jamesc/beamtalk-buccaneer.git"
 * reference = "tag:v0.1.7"
 * sha = "6acfc24baba900ebd00b3c5673053d11cdc6a7a2"
 * ```
 */
import { z } from 'zod';
import { GitUrl, PackageName, SemverString } from './registry.ts';

export const LockedPackage = z.object({
  name: PackageName,
  version: SemverString,
  /** The index a registry dependency was resolved through; absent for a plain git or path dep. */
  registry: z.string().regex(/^https:\/\/\S+$/, 'registry must be an https URL').optional(),
  url: GitUrl,
  /** What the dependency tracks: `tag:<t>`, `branch:<b>` or `rev:<sha>`. */
  reference: z.string().regex(/^(tag|branch|rev):\S+$/, 'reference must be tag:, branch: or rev:'),
  /** The exact commit: a lockfile that does not pin one does not lock anything. */
  sha: z.string().regex(/^[0-9a-f]{40}$/, 'sha must be a full 40-hex commit'),
});
export type LockedPackage = z.infer<typeof LockedPackage>;

export const Lockfile = z
  .object({ package: z.array(LockedPackage).default([]) })
  .superRefine((l, ctx) => {
    const seen = new Set<string>();
    for (const p of l.package) {
      if (seen.has(p.name)) ctx.addIssue({ code: 'custom', message: `package ${p.name} is locked twice` });
      seen.add(p.name);
    }
  });
export type Lockfile = z.infer<typeof Lockfile>;
