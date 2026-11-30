// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The registry index (github.com/jamesc/beamtalk-registry, `packages/<name>.toml`) as
 * J9 reads it, and the per-package record J9 writes for the report job (ADR 0154 § 6
 * J9, § 7).
 *
 * The index is third-party data: names and refs become paths and git arguments, so
 * they are constrained here. Unknown keys are tolerated (the index format allows them,
 * which is what makes `min-beamtalk` safe to add, BT-5308).
 */
import { z } from 'zod';

/** A package name. It becomes a directory name, so: no separators, no dots-only. */
export const PackageName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'package name must be [A-Za-z0-9_-], starting alphanumeric');

/** A plain https git URL. No `ext::`, `file://`, ssh, option-looking or credentialed URLs. */
export const GitUrl = z
  .string()
  .regex(/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]+$/, 'git must be a plain https URL')
  .refine((u) => !u.includes('..'), { message: 'git URL must not contain ..' });

/** A git tag name. Never option-looking, never a path escape. */
export const GitTag = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._\/+-]{0,127}$/, 'tag must be a plain ref name').refine((t) => !t.includes('..'), {
  message: 'tag must not contain ..',
});

/** `major.minor.patch` with an optional pre-release (no build metadata in the index). */
export const SemverString = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'expected major.minor.patch');

export const IndexVersion = z.object({
  version: SemverString,
  git: GitUrl,
  tag: GitTag,
  'min-beamtalk': SemverString.optional(),
});
export type IndexVersion = z.infer<typeof IndexVersion>;

export const IndexPackage = z.object({
  name: PackageName,
  description: z.string().optional(),
  versions: z.array(IndexVersion).min(1),
});
export type IndexPackage = z.infer<typeof IndexPackage>;

/** Which ref of a package a J9 record is about. */
export const RefKind = z.enum(['tag', 'default']);
export type RefKind = z.infer<typeof RefKind>;

/** Which J9 pass. `consumer` is `build` + `test`; `werror` adds `--warnings-as-errors`. */
export const PassKind = z.enum(['consumer', 'werror']);
export type PassKind = z.infer<typeof PassKind>;

/** The first thing that went wrong in a pass: enough for triage to pick `toolchain` or `downstream`. */
export const Diagnostic = z.object({
  /** `build` or `test`. */
  command: z.enum(['build', 'test']),
  /** Project-relative file the diagnostic points at, when the toolchain named one. */
  file: z.string().max(512).optional(),
  line: z.number().int().optional(),
  message: z.string().max(2000),
});
export type Diagnostic = z.infer<typeof Diagnostic>;

export const PassResult = z.object({
  ok: z.boolean(),
  /** `build` then `test` exit codes; `test` is null when the build already failed. */
  build: z.number().int().nullable(),
  test: z.number().int().nullable(),
  /** The package has no `test/` directory, so there was nothing for `beamtalk test` to run. */
  noTests: z.boolean().default(false),
  first: Diagnostic.optional(),
  /** Tail of the failing command's combined output (bounded). */
  tail: z.string().max(8000).optional(),
});
export type PassResult = z.infer<typeof PassResult>;

/** One J9 record: one package at one ref. Written by the J9 job, read as DATA by the report job. */
export const CanaryRecord = z.object({
  schemaVersion: z.literal(1),
  package: PackageName,
  ref: RefKind,
  git: GitUrl,
  /** The index version (tag records only). */
  version: SemverString.optional(),
  /** The tag (tag records) or `HEAD` (default branch). */
  refName: z.string().max(200),
  /** The commit the ref resolved to, recorded for the run (ADR § 6 J9). */
  commit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  /** Set when the ref was not tested; e.g. `min-beamtalk` newer than the candidate. */
  skipped: z.string().max(500).optional(),
  /** The registry index commit the package list came from. */
  indexCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  /** `beamtalk --version` of the candidate. */
  toolchain: z.string().max(200),
  consumer: PassResult.optional(),
  werror: PassResult.optional(),
  /** The ref could not be checked out or a pass could not run (clone failed, guard fired). */
  error: z.string().max(2000).optional(),
});
export type CanaryRecord = z.infer<typeof CanaryRecord>;
