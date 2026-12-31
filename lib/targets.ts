// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/** Loader for the owner-gated targets.toml. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { parseIssueRef, SECURITY_REPO } from './issue-ref.ts';
import { Channel, GitUrl, PackageName, TargetName } from '../schemas/index.ts';

/** Where a linked issue may be: triage comments on it, so only where it has a token of its own. */
const LINKED_REPOS: readonly string[] = ['jamesc/beamtalk', 'jamesc/beamtalk-uat', SECURITY_REPO];

/** An issue a test links: `BT-1234`, or on GitHub `owner/repo#123` (BT-7559, lib/issue-ref.ts). */
export const IssueLink = z
  .string()
  .refine((s) => parseIssueRef(s) !== null, 'an issue is BT-1234 or owner/repo#123')
  .refine((s) => {
    const ref = parseIssueRef(s);
    return ref?.where !== 'github' || LINKED_REPOS.includes(ref.repo);
  }, 'a linked issue on GitHub is in the product, this repository or the security repository');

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
  /**
   * The release channels whose runs the test belongs to (default: every channel). For a test of an
   * asset only some channels publish (J7's IDE, the .vsix; owner decision 2026-12-26, BT-7006): in a
   * run of any other channel it does not gate and its result does not count. Narrowing it is
   * weakening. Only for a test of the gate's `[[leg]]`s: an isolated suite's legs have cadences.
   */
  channels: z.array(Channel).min(1).optional(),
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
  /**
   * In the fast set (edge-fast, the macOS hourly fast set) by choice of this file. Only the
   * adversarial layer (BT-5319, ADR 0154 § 7) chooses its fast subset here: such a test is
   * tagged `@fast` exactly when it has `fast = true` (tests/harness/adversarial.test.ts).
   */
  fast: z.boolean().optional(),
  /**
   * A member of a per-test isolated suite ({@link ISOLATED_TEST_SUITES}): it runs only in
   * j9.yml's isolated jobs (`permissions: {}`, no secrets; ADR 0154 § 7), never in a gate leg.
   */
  isolated: z.enum(['adv']).optional(),
  /** Free-form notes: the regression a test guards, context for triage. */
  notes: z.array(z.string()).default([]),
  // Bugs filed by triage.yml for this test while it is incubating (BT-5309).
  issues: z.array(IssueLink).default([]),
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

/**
 * The private security categories (ADR 0154 § 7, BT-5320): distribution security and secret
 * leakage run in the PRIVATE jamesc/beamtalk-uat-security, which reports back only pass, fail or
 * skip per test ID (`security-results`, gate.yml). They are listed here BY ID ONLY: an opaque
 * `SEC-D<nn>` (distribution) or `SEC-L<nn>` (leakage) ID, its category, its status and any linked
 * Bug. The schema is strict: no title, note or other detail can be added, because a description
 * of a security check in this public file can disclose what it found.
 */
export const SECURITY_CATEGORIES = ['distribution', 'leakage'] as const;
export const SecurityTestEntry = z
  .object({
    id: z.string().regex(/^SEC-[DL]\d{2}$/, 'a security test id is SEC-D<nn> or SEC-L<nn>'),
    category: z.enum(SECURITY_CATEGORIES),
    status: z.enum(['incubating', 'blocking']),
    issues: z.array(IssueLink).default([]),
  })
  .strict();
export type SecurityTestEntry = z.infer<typeof SecurityTestEntry>;

/** The runs J9 belongs to (ADR § 10): edge-hourly, nightly, a release candidate, weekly on latest. */
export const Cadence = z.enum(['edge-hourly', 'nightly', 'release', 'weekly']);
export type Cadence = z.infer<typeof Cadence>;

/** One leg of a suite that runs THIRD-PARTY code. */
const IsolatedLeg = z.object({
  target: TargetName,
  otp: z.enum(['min', 'max']),
  cadences: z.array(Cadence).min(1),
  shards: z.number().int().min(1).default(1),
});

/** Legs of a suite that runs THIRD-PARTY code: they run in j9.yml's isolated jobs, never in a gate leg. */
const IsolatedLegs = z
  .object({
    leg: z.array(IsolatedLeg).default([]),
  })
  .default({ leg: [] });

/**
 * An extra J9 canary repository (`[[j9.repo]]`): a repository of several packages that is not
 * in the registry index, such as github.com/jamesc/beamtalk-examples. J9 tests it at its
 * default branch, and builds and tests every top-level directory that holds a `beamtalk.toml`
 * the way it builds and tests a registry package (tests/journeys/j9-canaries.test.ts,
 * "J9 canary repos"). Removing one is weakening, like removing a leg.
 */
export const CanaryRepo = z
  .object({
    // No `--`: a package's record is `<repo>--<dir>`, which must split one way only.
    name: PackageName.refine((n) => !n.includes('--'), { message: 'a [[j9.repo]] name must not contain --' }),
    git: GitUrl,
  })
  .strict();
export type CanaryRepo = z.infer<typeof CanaryRepo>;

/** J9's legs, and the extra canary repositories it tests besides the registry index. */
const J9Section = z
  .object({
    leg: z.array(IsolatedLeg).default([]),
    repo: z.array(CanaryRepo).default([]),
  })
  .default({ leg: [], repo: [] });

const TargetsFile = z.object({
  targets: z.partialRecord(
    TargetName,
    z.object({
      runner: z.string().min(1),
      required: z.array(Channel),
      // The channels that must publish this target's LiveView IDE archive (BT-5723): there, a
      // missing archive is red, not a skip. Narrowing it is weakening (the tripwire watches it).
      ide_required: z.array(Channel).default([]),
    }).strict(),
  ),
  // The channels that must publish the VS Code extension (.vsix) (BT-5723): there, a missing
  // .vsix is red, not a skip. Narrowing it is weakening (the tripwire watches it).
  editors: z.object({ vsix_required: z.array(Channel).default([]) }).strict().default({ vsix_required: [] }),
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
  // `[[j9.repo]]`: extra canary repositories, tested besides the registry index.
  j9: J9Section,
  // J3 (registry packages, BT-5317) legs: J3 builds and runs registry packages, so it runs
  // in the same isolated jobs as J9 (ADR § 7), one job per leg.
  j3: IsolatedLegs,
  // User-level perf (BT-5321, ADR § 8) legs: one dedicated job per target in perf.yml, which
  // runs nothing else. The measurements build and run registry code (hello_web on
  // buccaneer, `deps add`), so perf.yml is isolated like j9.yml (ADR § 7). Edge runs skip
  // perf: a perf leg never has the `edge-hourly` cadence.
  perf: IsolatedLegs,
  // Adversarial (BT-5319) legs: the adversarial tests that point the toolchain at a malicious
  // registry or index entry (`isolated = "adv"`) run in the same isolated jobs (ADR § 7).
  adv: IsolatedLegs,
  // The private security tests (BT-5320), by ID only. Their results arrive as a
  // `security-results` dispatch (gate.yml's `security-results` job, lib/security-results.ts).
  security: z.object({ test: z.array(SecurityTestEntry).default([]) }).strict().default({ test: [] }),
}).superRefine((f, ctx) => {
  const secIds = new Set<string>();
  for (const t of f.security.test) {
    if (secIds.has(t.id)) ctx.addIssue({ code: 'custom', message: `duplicate security test id: ${t.id}` });
    secIds.add(t.id);
    const want = t.id.startsWith('SEC-D') ? 'distribution' : 'leakage';
    if (t.category !== want) ctx.addIssue({ code: 'custom', message: `${t.id}: category must be ${want}` });
  }
  for (const l of f.perf.leg) {
    if (l.cadences.includes('edge-hourly')) ctx.addIssue({ code: 'custom', message: `perf leg ${l.target}: edge runs skip perf (no edge-hourly cadence)` });
    if (l.shards !== 1) ctx.addIssue({ code: 'custom', message: `perf leg ${l.target}: one dedicated job per target (shards = 1)` });
  }
  const repoNames = new Set<string>();
  for (const r of f.j9.repo) {
    if (repoNames.has(r.name)) ctx.addIssue({ code: 'custom', message: `duplicate [[j9.repo]] name: ${r.name}` });
    repoNames.add(r.name);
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
    if (t.isolated && !t.id.startsWith(`${ISOLATED_TEST_SUITES[t.isolated].dir}/`)) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: isolated = "${t.isolated}" outside ${ISOLATED_TEST_SUITES[t.isolated].dir}/` });
    }
    if (t.status === 'advisory' && Object.keys(t.status_by_target).length) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: an advisory test has no per-target status` });
    }
    if (t.channels && (t.isolated || t.id.startsWith(`${PROMOTION_PROJECT}/`) || Object.values(ISOLATED_SUITES).some((s) => t.id.startsWith(`${s.file}::`)))) {
      ctx.addIssue({ code: 'custom', message: `${t.id}: \`channels\` is only for a test that runs on the gate's [[leg]]s` });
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
export const GATED_PROJECTS = ['smoke', 'cli', 'journeys', 'editors', 'adversarial'] as const;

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

/**
 * Isolated suites whose members are single TESTS inside a gated project's files, not a whole
 * file: the adversarial layer (BT-5319) keeps one file per category, and only the tests that
 * point the toolchain at a malicious registry or index entry are isolated (ADR 0154 § 7).
 * A member has `isolated = "<suite>"` in targets.toml and carries {@link THIRDPARTY_TAG} and
 * the suite's `grep` tag; tests/harness/adversarial.test.ts checks both ways. j9.yml runs a
 * leg of it with `--project=<project> --grep <grep>`; every gate leg excludes it with
 * `--grep-invert @thirdparty` and never counts it absent ({@link isolatedExclusions}).
 */
export const ISOLATED_TEST_SUITES = {
  adv: { dir: 'adversarial', grep: '@adv', project: 'adversarial' },
} as const;
export type IsolatedTestSuite = keyof typeof ISOLATED_TEST_SUITES;

/** Every isolated suite: the whole-file ones (J9, J3) and the per-test ones (adversarial). */
export type IsolatedSuite = keyof typeof ISOLATED_SUITES | IsolatedTestSuite;

/**
 * The suites' tags, as j9.yml's allow-list must name them: the whole-file suites j9.yml runs
 * (J9, J3) and the per-test ones (adversarial). Perf (BT-5321) runs only in perf.yml, whose
 * allow-list is exactly its own tag (tests/harness/perf.test.ts).
 */
export const isolatedGreps = (): string[] =>
  [...Object.values(ISOLATED_SUITES).filter((s) => s.workflow === 'j9.yml'), ...Object.values(ISOLATED_TEST_SUITES)].map((s) => s.grep);

/** The tag an isolated suite's legs grep. */
export function isolatedGrep(suite: IsolatedSuite): string {
  return suite in ISOLATED_TEST_SUITES ? ISOLATED_TEST_SUITES[suite as IsolatedTestSuite].grep : ISOLATED_SUITES[suite as keyof typeof ISOLATED_SUITES].grep;
}

/** The Playwright project an isolated suite runs in (a whole-file suite: its file's directory, e.g. `journeys`, `bench`). */
export function isolatedProject(suite: IsolatedSuite): string {
  return suite in ISOLATED_TEST_SUITES ? ISOLATED_TEST_SUITES[suite as IsolatedTestSuite].project : ISOLATED_SUITES[suite as keyof typeof ISOLATED_SUITES].file.split('/')[0]!;
}

/** Is `entry` a test of isolated `suite`? A whole-file suite by its file, a per-test one by `isolated`. */
export function inIsolatedSuite(entry: Pick<TestEntry, 'id' | 'isolated'>, suite: IsolatedSuite): boolean {
  if (suite in ISOLATED_TEST_SUITES) return entry.isolated === suite;
  return entry.id.startsWith(`${ISOLATED_SUITES[suite as keyof typeof ISOLATED_SUITES].file}::`);
}

/**
 * The exact ids of the per-test isolated members: a gate leg never runs them, so it never
 * counts them absent. `evaluateLeg` matches exclusions as id prefixes, so each id must not be
 * the prefix of another listed id (checked here).
 */
export function isolatedExclusions(targets: TargetsFile): string[] {
  const ids = targets.test.filter((t) => t.isolated).map((t) => t.id);
  for (const id of ids) {
    const clash = targets.test.find((t) => t.id !== id && t.id.startsWith(id));
    if (clash) throw new Error(`targets.toml: isolated test id ${JSON.stringify(id)} is a prefix of ${JSON.stringify(clash.id)}`);
  }
  return ids;
}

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

/**
 * BT-5891: perf.yml runs two benchmarks in a job of their own. Their measure budgets
 * (lib/perf.ts) are about 149 min and 134 min with a baseline, so they cannot share one
 * `--global-timeout` with the other twelve. A perf leg is one (target, part): `rest` runs the
 * other twelve, the others run exactly the benchmark named here.
 */
export const PERF_SOLO_BENCHMARKS = { 'new-build': 'lifecycle.new_build_test', 'eval-rtt': 'repl.eval_rtt' } as const;
export type PerfPart = 'rest' | keyof typeof PERF_SOLO_BENCHMARKS;
export const PERF_PARTS = ['rest', ...Object.keys(PERF_SOLO_BENCHMARKS)] as PerfPart[];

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

/** `BEAMTALK_UAT_CHANNEL` as a channel; unset or anything else is `undefined` (every test then counts). */
export function channelFrom(value: string | undefined): Channel | undefined {
  return Channel.safeParse(value).data;
}

/** Does `entry` belong to runs of `channel`? An unknown channel counts every test (fail closed). */
export function runsOnChannel(entry: Pick<TestEntry, 'channels'>, channel: Channel | undefined): boolean {
  return channel === undefined || !entry.channels || entry.channels.includes(channel);
}

/** The status of `entry` on `target`: the per-target override, else the test's own. */
export function statusOn(entry: TestEntry, target: TargetName): Status {
  return entry.status_by_target[target] ?? entry.status;
}

/**
 * Why a missing published artifact is a failure, not a skip (BT-5723), or null when skipping is
 * allowed: `loc` is a locate result, `required` the channels targets.toml says must publish it.
 * Skipping is allowed only when it was found, when there is no release to ask (a `local:`
 * toolchain), or when the release's channel is not one that must publish it.
 */
export function requiredButMissing(
  loc: { found: true } | { found: false; reason: string; channel?: Channel },
  required: readonly Channel[],
  what: string,
): string | null {
  if (loc.found || loc.channel === undefined || !required.includes(loc.channel)) return null;
  return `the ${loc.channel} channel must publish ${what} (targets.toml), but: ${loc.reason}`;
}
