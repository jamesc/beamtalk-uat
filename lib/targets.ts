// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/** Loader for the owner-gated targets.toml. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { Channel, TargetName } from '../schemas/index.ts';

export const Status = z.enum(['incubating', 'blocking']);
export type Status = z.infer<typeof Status>;

/**
 * One gated test (ADR 0154 § 10). `id` is `<file under tests/>::<title path>`, e.g.
 * `smoke/plumbing.test.ts::the installed bundle reports a version`.
 * A test is declared for `targets` x `otp` (the leg's role, min or max); a leg outside
 * that set does not gate it. `status_by_target` overrides `status` for one target,
 * which is how a test graduates on one target before the others.
 */
export const TestEntry = z.object({
  id: z.string().min(1),
  status: Status,
  targets: z.array(TargetName).min(1),
  otp: z.array(z.enum(['min', 'max'])).min(1),
  status_by_target: z.partialRecord(TargetName, Status).default({}),
  // Linear Bugs filed by triage.yml for this test while it is incubating (BT-5309).
  issues: z.array(z.string().regex(/^BT-\d+$/)).default([]),
  // An exclusion is a (target, otp) the test does not run on, and the PRODUCT reason.
  // "CI is flaky" is not a reason; adding one is weakening and needs the owner.
  exclude: z
    .array(
      z.object({
        target: TargetName,
        otp: z.enum(['min', 'max']).optional(),
        reason: z.string().min(10),
      }),
    )
    .default([]),
});
export type TestEntry = z.infer<typeof TestEntry>;

const TargetsFile = z.object({
  targets: z.partialRecord(
    TargetName,
    z.object({ runner: z.string().min(1), required: z.array(Channel) }),
  ),
  leg: z.array(
    z.object({
      target: TargetName,
      otp: z.enum(['min', 'max']),
      channels: z.array(Channel).min(1),
      grep: z.string().optional(),
      shards: z.number().int().min(1).default(1),
    }),
  ),
  test: z.array(TestEntry).default([]),
}).superRefine((f, ctx) => {
  const seen = new Set<string>();
  for (const t of f.test) {
    if (seen.has(t.id)) ctx.addIssue({ code: 'custom', message: `duplicate test id: ${t.id}` });
    seen.add(t.id);
    for (const x of t.exclude) {
      if (!t.targets.includes(x.target)) {
        ctx.addIssue({ code: 'custom', message: `${t.id}: exclusion for undeclared target ${x.target}` });
      }
    }
  }
});
export type TargetsFile = z.infer<typeof TargetsFile>;

/**
 * The Playwright projects whose tests are gated by targets.toml (everything but
 * `harness`). gate.yml, the fast-set workflow and `npm run uat` run exactly these;
 * the harness self-tests check that they agree.
 */
export const GATED_PROJECTS = ['smoke', 'cli', 'journeys'] as const;

export const TARGETS_TOML = fileURLToPath(new URL('../targets.toml', import.meta.url));

export function parseTargets(text: string): TargetsFile {
  return TargetsFile.parse(parse(text));
}

export function loadTargets(path = TARGETS_TOML): TargetsFile {
  return parseTargets(readFileSync(path, 'utf8'));
}

/** The target the current machine is. */
export function hostTarget(): TargetName {
  const key = `${process.platform}-${process.arch}`;
  switch (key) {
    case 'linux-x64':
      return 'linux-x86_64';
    case 'darwin-arm64':
      return 'macos-arm64';
    case 'darwin-x64':
      return 'macos-x86_64';
    case 'win32-x64':
      return 'windows-x86_64';
    default:
      throw new Error(`unsupported platform for the Beamtalk bundle: ${key}`);
  }
}

export function archiveExt(target: TargetName): 'tar.gz' | 'zip' {
  return target === 'windows-x86_64' ? 'zip' : 'tar.gz';
}

/** Does `entry` gate on this leg? Declared target and OTP role, and not excluded. */
export function gatesOn(entry: TestEntry, target: TargetName, otp: 'min' | 'max'): boolean {
  if (!entry.targets.includes(target) || !entry.otp.includes(otp)) return false;
  return !entry.exclude.some((x) => x.target === target && (x.otp === undefined || x.otp === otp));
}

/** The status of `entry` on `target`: the per-target override, else the test's own. */
export function statusOn(entry: TestEntry, target: TargetName): Status {
  return entry.status_by_target[target] ?? entry.status;
}
