// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Dispatch payload contracts (ADR 0154 § 3).
 *
 * `beamtalk-artifact` is the new `repository_dispatch` payload sent by beamtalk's
 * edge.yml / nightly.yml / release.yml (built by scripts/ci/uat-dispatch-payload.sh).
 * It is the only dispatch type gate.yml accepts: the legacy `beamtalk-release` payload is
 * gone (BT-5335; beamtalk stopped sending it in BT-5313).
 */
import { z } from 'zod';

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase 64-hex sha256');

export const Channel = z.enum(['edge', 'nightly', 'release']);
export type Channel = z.infer<typeof Channel>;

/** An asset file name. It becomes a path on disk, so it must be a bare file name. */
export const AssetName = z
  .string()
  .min(1)
  .refine((n) => !/[\\/]/.test(n) && n !== '.' && n !== '..' && !n.includes('\0'), {
    message: 'asset name must be a bare file name (no path separators)',
  });

/**
 * A version and a release tag, strictly (BT-5716). They reach run titles, step summaries and
 * commit-status descriptions, so a payload must not carry a space, a quote, `$( )` or a newline in
 * them: a semver (`0.7.0`, `0.6.0-rc.1`, `0.6.0-edge+afff161`), and a `v`-semver tag or a rolling
 * one. Workflows still pass them through `env:`, never `${{ }}` in a script (lib/workflow-lint.ts).
 */
const SEMVER = '\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\\+[0-9A-Za-z.-]{1,64})?';
export const VersionString = z.string().regex(new RegExp(`^${SEMVER}$`), 'expected a semver version (e.g. 0.7.0, 0.6.0-rc.1, 0.6.0-edge+afff161)');
export const TagString = z.string().regex(new RegExp(`^(?:edge|nightly|local|v${SEMVER})$`), 'expected a release tag: v<semver>, edge, nightly or local');
/**
 * A version or tag as resolve reports it, whatever selected the candidate (a payload, a selector
 * such as `edge`, or a caller-built archive's name): one plain token, no space, quote, `$`, `(`,
 * backtick or control character, and never a flag.
 */
export const PlainToken = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/, 'expected one plain token (letters, digits and . + _ - only)');

export const OtpWindow = z
  .object({
    'min-major': z.number().int().positive(),
    'max-major': z.number().int().positive(),
  })
  .refine((w) => w['min-major'] <= w['max-major'], {
    message: 'otp min-major must be <= max-major',
  });
export type OtpWindow = z.infer<typeof OtpWindow>;

export const ArtifactPayload = z.object({
  channel: Channel,
  version: VersionString,
  tag: TagString,
  sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a git commit sha'),
  otp: OtpWindow,
  assets: z
    .record(AssetName, Sha256)
    .refine((a) => Object.keys(a).length > 0, { message: 'assets must not be empty' }),
  // Not sent yet (ADR § 10); accepted so the schema doesn't break when it is.
  ide_image: z
    .string()
    .regex(/@sha256:[0-9a-f]{64}$/)
    .optional(),
});
export type ArtifactPayload = z.infer<typeof ArtifactPayload>;

/**
 * `uat-gate`: the repository_dispatch uat sends BACK to jamesc/beamtalk when a release
 * candidate's gate run is decided (ADR 0154 § 10 step 3, BT-5314). beamtalk's promote.yml
 * (BT-5315) verifies it: it re-hashes `assets` against the release and checks `run_id`
 * through the API before promoting. `assets` are the payload's, which this run verified
 * (resolve fails on any mismatch); `ide_image` is echoed, null when the payload had none.
 */
export const UatGatePayload = z
  .object({
    tag: TagString,
    sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a git commit sha'),
    version: VersionString,
    assets: z.record(AssetName, Sha256).refine((a) => Object.keys(a).length > 0, { message: 'assets must not be empty' }),
    ide_image: z.string().regex(/@sha256:[0-9a-f]{64}$/).nullable(),
    // The ADR's vocabulary; promote.yml promotes only on `success`.
    result: z.enum(['success', 'failure', 'inconclusive']),
    run_id: z.number().int().positive(),
  })
  .strict();
export type UatGatePayload = z.infer<typeof UatGatePayload>;

/**
 * `security-results`: the repository_dispatch the PRIVATE jamesc/beamtalk-uat-security sends
 * after each run (BT-5320, ADR 0154 § 7). Exactly `{run_id, sha, results}`: the private run's id,
 * the candidate's commit `sha` echoed from the `beamtalk-artifact` payload gate.yml forwarded to it
 * (BT-5433, owner decision: it ties the results to that candidate; the sha is already public), and
 * pass, fail or skip per security test ID. Strict: nothing else (no names, no messages, no logs)
 * may ride along, because a detail of a security red must never land in a public log.
 */
export const SecurityResultsPayload = z
  .object({
    run_id: z.number().int().positive(),
    sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a git commit sha'),
    results: z.record(z.string().regex(/^SEC-[DL]\d{2}$/, 'a security test id is SEC-D<nn> or SEC-L<nn>'), z.enum(['pass', 'fail', 'skip'])),
  })
  .strict();
export type SecurityResultsPayload = z.infer<typeof SecurityResultsPayload>;
