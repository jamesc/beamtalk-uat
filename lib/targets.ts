// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/** Loader for the owner-gated targets.toml. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { Channel, TargetName } from '../schemas/index.ts';

export const Status = z.enum(['incubating', 'blocking', 'advisory']);
export type Status = z.infer<typeof Status>;

/** What `status_by_target` may say: graduation is per target; `advisory` is per test. */
const TargetStatus = z.enum(['incubating', 'blocking']);

/**
 * One gated test (ADR 0154 § 10). `id` is `<file under tests/>::<title path>`, e.g.
 * `smoke/plumbing.test.ts::the installed bundle reports a version`.
 * A test is declared for `targets` x `otp` (the leg's role, min or max); a leg outside
 * that set does not gate it. `status_by_target` overrides `status` for one target,
 * which is how a test graduates on one target before the others.
 *
 * `advisory` is for a test the ADR says must NEVER block (J9's new-warning and
 * default-branch passes, § 6 and § 10): its red is reported and filed like an incubating
 * one, and it never graduates. It needs an `advisory` reason. Moving a test from
 * `incubating` or `blocking` to `advisory` is weakening (CLAUDE.md rule 2) and needs the owner.
 */
export const TestEntry = z.object({
  id: z.string().min(1),
  status: Status,
  targets: z.array(TargetName).min(1),
  otp: z.array(z.enum(['min', 'max'])).min(1),
  status_by_target: z.partialRecord(TargetName, TargetStatus).default({}),
  /** Why an `advisory` test never blocks (an ADR section or owner decision). */
  advisory: z.string().min(10).optional(),
  /**
   * Membership of a recorded blocking set: `phase2` is the initial release-candidate
   * blocking set (BT-5314, ADR 0154 § 10). A member is `blocking` on every target in scope,
   * unless it is `incubating` with its filed Bug linked in `issues` (a toolchain or
   * downstream Bug keeps it red; it becomes blocking once that is fixed). Self-test:
   * tests/harness/blocking-set.test.ts.
   */
  blocking_set: z.literal('phase2').optional(),
  /** The targets the membership covers (default: all of `targets`). */
  blocking_set_targets: z.array(TargetName).min(1).optional(),
  /** Free-form notes: the regression a test guards, context for triage. */
  notes: z.array(z.string()).default([]),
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

/** The runs J9 belongs to (ADR § 10): edge-hourly, nightly, a release candidate, weekly on latest. */
export const Cadence = z.enum(['edge-hourly', 'nightly', 'release', 'weekly']);
export type Cadence = z.infer<typeof Cadence>;

/** Legs of a suite that runs THIRD-PARTY code: they run in j9.yml's isolated jobs, never in a gate leg. */
const IsolatedLegs = z
  .object({
    leg: z
      .array(
        z.object({
          target: TargetName,
          otp: z.enum(['min', 'max']),
          cadences: z.array(Cadence).min(1),
          shards: z.number().int().min(1).default(1),
        }),
      )
      .default([]),
  })
  .default({ leg: [] });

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
  // J9 (downstream canaries) legs: they run in isolated jobs (j9.yml), so they are not
  // [[leg]]s of the gate job. `cadences` says which runs include the leg (ADR § 10, § 12).
  j9: IsolatedLegs,
  // J3 (registry packages, BT-5317) legs: J3 builds and runs registry packages, so it runs
  // in the same isolated jobs as J9 (ADR § 7), one job per leg.
  j3: IsolatedLegs,
  // User-level perf (BT-5321, ADR § 8) legs: one dedicated job per target in perf.yml, which
  // runs nothing else. The measurements build and run registry code (hello_web on
  // buccaneer, `deps add`), so perf.yml is isolated like j9.yml (ADR § 7). Edge runs skip
  // perf: a perf leg never has the `edge-hourly` cadence.
  perf: IsolatedLegs,
}).superRefine((f, ctx) => {
  for (const l of f.perf.leg) {
    if (l.cadences.includes('edge-hourly')) ctx.addIssue({ code: 'custom', message: `perf leg ${l.target}: edge runs skip perf (no edge-hourly cadence)` });
    if (l.shards !== 1) ctx.addIssue({ code: 'custom', message: `perf leg ${l.target}: one dedicated job per target (shards = 1)` });
  }
  const seen = new Set<string>();
  for (const t of f.test) {
    if (seen.has(t.id)) ctx.addIssue({ code: 'custom', message: `duplicate test id: ${t.id}` });
    seen.add(t.id);
    if ((t.status === 'advisory') !== (t.advisory !== undefined)) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: status "advisory" and an \`advisory\` reason go together` });
    }
    if (t.blocking_set_targets && !t.blocking_set) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: blocking_set_targets without blocking_set` });
    }
    for (const x of t.blocking_set_targets ?? []) {
      if (!t.targets.includes(x)) ctx.addIssue({ code: 'custom', message: `${t.id}: blocking_set_targets names undeclared target ${x}` });
    }
    if (t.status === 'advisory' && Object.keys(t.status_by_target).length) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: an advisory test has no per-target status` });
    }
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
 * the harness self-tests check that they agree. They run them with
 * `--grep-invert @thirdparty`: J9 and J3 (third-party code) run only in j9.yml (ADR 0154 § 7).
 */
export const GATED_PROJECTS = ['smoke', 'cli', 'journeys', 'editors'] as const;

/**
 * The tag on every test that builds or runs THIRD-PARTY code (registry packages). Every
 * workflow but j9.yml (`permissions: {}`, no secrets) runs the gated projects with
 * `--grep-invert @thirdparty` (ADR 0154 § 7).
 */
export const THIRDPARTY_TAG = '@thirdparty';

/**
 * The suites that run third-party code, each in its own isolated j9.yml jobs: the test
 * file (under tests/), and the tag a job greps for. Every test in these files carries
 * {@link THIRDPARTY_TAG}; tests/harness/j9.test.ts checks both ways.
 */
export const ISOLATED_SUITES = {
  j9: { file: 'journeys/j9-canaries.test.ts', grep: '@j9', workflow: 'j9.yml' },
  j3: { file: 'journeys/j3-packages.test.ts', grep: '@j3', workflow: 'j9.yml' },
  perf: { file: 'bench/perf.test.ts', grep: '@perf', workflow: 'perf.yml' },
} as const;
export type IsolatedSuite = keyof typeof ISOLATED_SUITES;

/**
 * J1 unflagged after a promotion (BT-5314). post-promotion.yml runs it, never a gate leg:
 * during a candidate's gate `releases/latest` is still the previous release.
 */
export const PROMOTION_PROJECT = 'promotion';

/**
 * User-level perf (BT-5321): runs ONLY in perf.yml's isolated jobs (one per target), never
 * a gate project. Listed in targets.toml like any gated test.
 */
export const PERF_PROJECT = 'bench';

/** Every project whose tests are listed in targets.toml: the gated ones, `promotion` and `bench`. */
export const LISTED_PROJECTS = [...GATED_PROJECTS, PROMOTION_PROJECT, PERF_PROJECT] as const;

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
