// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Release contracts (ADR 0125, J4 in ADR 0154 § 6).
 *
 * `ReleaseInfo` is what `bin/<name> rpc "Beamtalk releaseInfo"` returns from a running
 * release (printed as an Erlang map; `lib/erlterm.ts` reads it). The same record is
 * written at build time to `releases/<vsn>/beamtalk-provenance.json`.
 */
import { z } from 'zod';

const NonEmpty = z.string().min(1);

export const ReleaseApp = z.object({ name: NonEmpty, vsn: NonEmpty });

export const ReleaseInfo = z.object({
  schema: z.literal(1),
  release: NonEmpty,
  release_version: NonEmpty,
  beamtalk_version: z.string().regex(/^\d+\.\d+\.\d+/, 'expected a semver beamtalk version'),
  // "<major>-<erts vsn>", e.g. "28-16.4.0.8".
  otp_release: z.string().regex(/^\d+-\d+(\.\d+)*$/, 'expected <otp major>-<erts version>'),
  include_erts: z.boolean(),
  erts_version: z.string().regex(/^\d+(\.\d+)*$/),
  platform: z.string().regex(/^(linux|macos|windows)\/(x86_64|aarch64)$/, 'expected <os>/<arch>'),
  built_at: z.iso.datetime(),
  required_otp: z
    .object({ min: z.number().int().positive(), max: z.number().int().positive() })
    .refine((r) => r.min <= r.max, { message: 'required_otp.min must be <= max' }),
  apps: z.array(ReleaseApp).min(1),
});
export type ReleaseInfo = z.infer<typeof ReleaseInfo>;

/** `releases/<vsn>/shapes.json`: the per-class state shapes the upgrade preflight compares. */
export const ShapesManifest = z.object({
  schema: z.literal(1),
  release_version: NonEmpty,
  shapes: z.record(
    NonEmpty,
    z.object({
      version: z.number().int().positive(),
      fields: z.record(z.string(), z.unknown()),
      module_abi: z.number().int().nonnegative(),
      migrations: z.record(z.string(), z.unknown()),
    }),
  ),
});
export type ShapesManifest = z.infer<typeof ShapesManifest>;
