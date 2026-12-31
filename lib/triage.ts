// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Triage (ADR 0154 § 11, BT-5309): turn the reds of a gate run into Linear Bugs,
 * once per defect.
 *
 * Pure logic lives here and talks to Linear only through {@link LinearClient}, so the
 * self-tests drive it with a fake. scripts/triage/ wires it to the real API.
 *
 * Idempotency. A red's fingerprint is `(layer, test, step, target, otp, normalised
 * first error line)`. The Bug carries `uat-fp-<fingerprint>` and the per-test marker
 * `uat-test-<sha(test, class)>` in its description. Before filing, triage ({@link decide},
 * BT-5449) comments instead on, in order: an OPEN issue the test's targets.toml entry links
 * (toolchain reds, and docs reds for docs-labelled links, BT-5643); the open Bug with this fingerprint; the open Bug for this test and class
 * (another leg or error line). Each comment carries `uat-run-<run>-<attempt>-<fingerprint>`,
 * so triaging the same run again is a no-op.
 */
import { createHash } from 'node:crypto';
import { TargetName as TargetNameSchema, type TargetName } from '../schemas/index.ts';
import { ANSI, PUBLIC_CLASSES, classify, normaliseError, type Annotation, type FailureClass } from './classify.ts';
import { GLOBAL_TIMEOUT_ERROR, NON_FAILING_CLASSES } from './gate-result.ts';
import { SECURITY_REPO } from './issue-ref.ts';
import { gatesOn, statusOn, type TargetsFile } from './targets.ts';

// ───────────────────────────── reds ─────────────────────────────

/** The parts of Playwright's JSON report triage reads (a superset of gate-result's). */
export interface DetailedReport {
  suites?: DetailedSuite[];
  errors?: Array<{ message?: string }>;
}
interface DetailedSuite {
  title?: string;
  file?: string;
  specs?: Array<{
    title: string;
    file?: string;
    tests?: Array<{
      status?: string;
      annotations?: Annotation[];
      results?: Array<{ status?: string; error?: { message?: string; value?: string }; errors?: Array<{ message?: string; value?: string }>; steps?: DetailedStep[] }>;
    }>;
  }>;
  suites?: DetailedSuite[];
}
interface DetailedStep {
  title: string;
  error?: { message?: string; value?: string };
  steps?: DetailedStep[];
}

export interface Leg {
  target: TargetName;
  otp: 'min' | 'max';
}

/** What the gate leg recorded about the toolchain under test (gate-result.json). */
export interface ToolchainFacts {
  channel: string | null;
  version: string;
  tag: string;
  /** The beamtalk commit the candidate was built from (the payload's `sha`), when known (BT-5599). */
  sha?: string;
  /** The toolchain archive's name and sha256 for this leg's target. */
  asset?: string;
  sha256?: string;
}

export type RedStatus = 'blocking' | 'incubating' | 'advisory' | 'unlisted' | 'leg';

export interface Red extends Leg {
  fingerprint: string;
  layer: string;
  /** `<file under tests/>::<title path>`, the id targets.toml uses. */
  test: string;
  /** Title of the innermost step that failed; empty when the test failed outside one. */
  step: string;
  /** Normalised first error line (what the fingerprint hashes). */
  error: string;
  /** The first error line as printed, for the human reading the Bug. */
  errorRaw: string;
  /** Untrusted log excerpt (ANSI stripped, capped) for the analysis agent. Never put it in a prompt as instructions. */
  detail: string;
  cls: FailureClass;
  /** `downstream` only: the package repository (`owner/name`) the red belongs to. */
  repo?: string;
  status: RedStatus;
  /** The issues the test's targets.toml entry links (`issues = [...]`), BT-5449. */
  linked?: string[];
  /** Playwright attempt of the workflow run this red was seen in. */
  attempt: number;
  /**
   * The test's other failing steps, not the failure (BT-5754): mostly errors a step caught and
   * recovered from, such as a perf baseline's set-up. Context for the Bug only: never in the
   * fingerprint. At most 3, each first line capped.
   */
  caught?: Array<{ step: string; line: string }>;
}

export function layerOf(testId: string): string {
  return testId.split('::')[0]!.split('/')[0]! || 'unknown';
}

export function fingerprint(parts: { layer: string; test: string; step: string; target: string; otp: string; error: string }): string {
  const h = createHash('sha256');
  h.update(JSON.stringify([parts.layer, parts.test, parts.step, parts.target, parts.otp, parts.error]));
  return h.digest('hex').slice(0, 16);
}

type DetailedError = { message?: string; value?: string };

/**
 * One walk of a result's steps (linear in their number): the innermost failing steps (no failing
 * step inside them) in report order, and the outermost step of each chain whose error is `own`.
 * Returns whether `steps` holds a failing step.
 */
function walkSteps(steps: DetailedStep[] | undefined, own: string | undefined, inChain: boolean, acc: { inner: DetailedStep[]; heads: DetailedStep[] }): boolean {
  let any = false;
  for (const s of steps ?? []) {
    const matches = own !== undefined && !!s.error && errorText(s.error) === own;
    if (matches && !inChain) acc.heads.push(s);
    const childFailed = walkSteps(s.steps, own, inChain || matches, acc);
    if (s.error && !childFailed) acc.inner.push(s);
    any ||= childFailed || !!s.error;
  }
  return any;
}

const stripAnsi = (m: string | undefined) => (m ?? '').replace(ANSI, '');
/** An error as text to compare: its message, or the value Playwright records for a non-Error throw. */
const errorText = (e: DetailedError | undefined) => stripAnsi(e?.message ?? e?.value).trim();
/** The first non-empty line of a message, ANSI stripped. */
function firstLine(message: string | undefined): string {
  return (
    stripAnsi(message)
      .split(/\r\n|[\r\n\u2028\u2029]/)
      .map((l) => l.trim())
      .find((l) => l) ?? ''
  );
}
/** A step title as one short line, for the Bug body (J9 titles carry registry names). */
const oneLine = (title: string) => title.replace(/\s+/g, ' ').trim().slice(0, 200);
/**
 * Report text as an inline code span: one line, no backtick to end it. A step title (J9's carry
 * registry names) is capped like {@link oneLine}; a test id is never cut (some are 200 chars).
 */
const span = (text: string, cap = true) => `\`${(cap ? oneLine(text) : text.replace(/\s+/g, ' ').trim()).replaceAll('`', "'") || '(untitled)'}\``;
/**
 * A one-line message as a ``` code block. A run of 3+ backticks in it (a toolchain message
 * quoting markdown) would end the block early, so it is shown as quotes; a fence longer than
 * ``` is not used, since not every tracker's markdown honours one.
 */
const fenced = (text: string): string[] => ['```', text.replace(/`{3,}/g, (m) => "'".repeat(m.length)), '```'];

/**
 * What triage writes, with everything made harmless that a log could have put in it (BT-7559): a
 * marker that is not one of `own` (triage finds its Bugs by them, so a log that quotes another
 * red's would swallow that red), and control characters (markdown ends a line at a lone CR).
 */
const sealed = (text: string, ...own: string[]): string =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/uat-(?=(?:fp|test|run|analysis|related)-)/g, (m, at: number, all: string) => (own.some((o) => all.startsWith(o, at)) ? m : 'uat_'));
/** The leg's facts as text: its report writes them, so only what a version, tag or file name needs stays. */
function factsOf(ctx: Pick<RunContext, 'toolchain'>, red: Pick<Red, 'target'>): ToolchainFacts | null {
  const t = ctx.toolchain(red.target);
  const plain = <T extends string | null | undefined>(v: T): T => (typeof v === 'string' ? v.replace(/[^\w.+-]/g, '?') : v) as T;
  return t && { ...t, channel: plain(t.channel), version: plain(t.version), tag: plain(t.tag), asset: plain(t.asset), sha256: plain(t.sha256) };
}

type DetailedResult = { error?: DetailedError; errors?: DetailedError[]; steps?: DetailedStep[] };

/**
 * What made the test red (BT-5754). A step whose error the test caught and recovered from (a
 * perf baseline that failed to set up) keeps its error in the report, so the first failing step
 * is not always the failure. Playwright records an uncaught step error as the test's own error
 * (`result.error`, else the first of `result.errors`) as well, all the way up its parent steps:
 *  - the failure is a failing step whose error is the test's error (ANSI aside), the innermost
 *    of its chain. With several such chains: the last for a single test error (a caught attempt
 *    comes before the one that ended the test), the first when the test has several errors (soft
 *    assertions: the test's error is the first). A single-error red is unchanged;
 *  - no step has it (a test timeout, an `expect` outside every step): the test's own error, with
 *    no step, since every failing step was caught;
 *  - the test has no error of its own: the first failing step, as before.
 * The message filed is the step's, else the test's (`result.error`, else `result.errors[0]`), as
 * before; a `value` (a non-Error throw) only when there is no message at all. The other failing steps (innermost of each chain) are returned as `caught`, context.
 */
function failure(result: DetailedResult | undefined): { step?: DetailedStep; message?: string; caught: DetailedStep[] } {
  const own = [result?.error, ...(result?.errors ?? [])].map(errorText).find((t) => t);
  const { inner, heads } = { inner: [] as DetailedStep[], heads: [] as DetailedStep[] };
  walkSteps(result?.steps, own, false, { inner, heads });
  let step: DetailedStep | undefined;
  if (own === undefined) step = inner[0];
  else {
    step = (result?.errors?.length ?? 0) > 1 ? heads[0] : heads.at(-1);
    // down the chain to its innermost step with the same error
    for (let next = step; next; ) {
      step = next;
      next = (next.steps ?? []).findLast((c) => !!c.error && errorText(c.error) === own);
    }
  }
  // As before: the step's message, else the test's. A non-Error throw has only a `value`.
  const message = step?.error?.message ?? result?.error?.message ?? result?.errors?.[0]?.message ?? (step?.error?.value || result?.error?.value || undefined);
  return { step, message, caught: inner.filter((s) => s !== step) };
}

function makeRed(leg: Leg, attempt: number, base: Omit<Red, 'fingerprint' | 'layer' | 'error' | 'errorRaw' | 'detail' | keyof Leg | 'attempt'> & { errorMessage?: string }): Red {
  const { errorMessage, ...rest } = base;
  const error = normaliseError(errorMessage);
  const errorRaw = firstLine(errorMessage);
  const layer = layerOf(rest.test);
  return {
    ...rest,
    ...leg,
    attempt,
    layer,
    error,
    errorRaw: errorRaw.slice(0, 300),
    detail: stripAnsi(errorMessage).slice(0, 3000),
    fingerprint: fingerprint({ layer, test: rest.test, step: rest.step, target: leg.target, otp: leg.otp, error }),
  };
}

/**
 * Every red of one leg's report. Mirrors evaluateLeg's view of the gate (a test that
 * does not gate on this leg is not a red) and adds what a Bug needs. `flaky` in
 * Playwright's own status means a retry passed; retries are off, but a red is a red.
 */
export function extractReds(report: DetailedReport, targets: TargetsFile, leg: Leg, attempt: number): Red[] {
  const listed = new Map(targets.test.map((t) => [t.id, t]));
  const reds: Red[] = [];
  const walk = (s: DetailedSuite, file: string, path: string[]) => {
    for (const spec of s.specs ?? []) {
      const id = `${(spec.file ?? file).replaceAll('\\', '/')}::${[...path, spec.title].join(' › ')}`;
      const entry = listed.get(id);
      if (entry && !gatesOn(entry, leg.target, leg.otp)) continue;
      for (const t of spec.tests ?? []) {
        if (t.status === 'expected' || t.status === 'skipped') continue;
        const result = t.results?.at(-1);
        const { step: stepFail, message, caught } = failure(result);
        const pkg = t.annotations?.findLast((a) => a.type === 'downstream-repo')?.description;
        const made = (
          makeRed(leg, attempt, {
            test: id,
            step: stepFail?.title ?? '',
            errorMessage: message,
            cls: entry ? classify(t.annotations) : 'harness',
            status: entry ? statusOn(entry, leg.target) : 'unlisted',
            ...(entry?.issues.length ? { linked: [...entry.issues] } : {}),
            ...(caught.length ? { caught: caught.slice(0, 3).map((c) => ({ step: oneLine(c.title), line: firstLine(c.error?.message ?? c.error?.value).slice(0, 200) })) } : {}),
          })
        );
        reds.push(made.cls === 'downstream' && pkg && /^[\w.-]+\/[\w.-]+$/.test(pkg) ? { ...made, repo: pkg } : made);
      }
    }
    for (const c of s.suites ?? []) walk(c, file, [...path, ...(c.title ? [c.title] : [])]);
  };
  for (const top of report.suites ?? []) walk(top, top.file ?? top.title ?? '', []);
  // Leg-level problems that are not a test: a crashed worker or setup failure is the
  // runner's fault until shown otherwise (`infra`: one re-run, then the owner is told).
  // A globalTimeout (BT-5424) is the leg's budget, not the runner: a re-run hits the same wall,
  // so it is `harness` (filed in this repo), never `infra`.
  for (const e of report.errors ?? []) {
    const cls = GLOBAL_TIMEOUT_ERROR.test(e.message ?? '') ? 'harness' : 'infra';
    reds.push(makeRed(leg, attempt, { test: 'gate::report error', step: '', errorMessage: e.message ?? 'unknown error', cls, status: 'leg' }));
  }
  return reds;
}

/**
 * A red that passed on a later attempt of the same run is `flaky`. `later` holds, per
 * leg, the ids that PASSED in attempts after the one the red came from.
 */
export function markFlaky(reds: Red[], passedLater: (red: Red) => boolean): Array<Red & { flaky: boolean }> {
  return reds.map((r) => ({ ...r, flaky: r.status !== 'leg' && passedLater(r) }));
}

/** Dedupe reds that share a fingerprint, keeping the first. */
export function uniqueByFingerprint<T extends { fingerprint: string }>(reds: T[]): T[] {
  const seen = new Set<string>();
  return reds.filter((r) => (seen.has(r.fingerprint) ? false : (seen.add(r.fingerprint), true)));
}

// ───────────────────────────── plan ─────────────────────────────

export interface RunContext {
  repo: string; // owner/name of beamtalk-uat
  runId: number;
  attempt: number;
  /** How the run concluded, when known: a `success` run has no failed job to re-run. */
  conclusion?: string;
  runUrl: string;
  /** Where the released artifacts live, for the public artifact link. */
  releaseRepo: string;
  /** Where new Bugs go (lib/issue-tracker.ts, BT-7559); unset is `linear`. */
  tracker?: 'linear' | 'github';
  /** With `tracker: 'github'`: the private repository for security findings. */
  securityRepo?: string;
  /** What the leg for `target` installed (null when no leg reported it). */
  toolchain: (target: TargetName) => ToolchainFacts | null;
  /**
   * The Linear priority this run's Bugs get at least (lower is more urgent): 2 for a
   * Post-promotion run, whose red means users already install a broken release
   * (BT-5314). Unset: 3, and `security` is always 2.
   */
  priority?: number;
  /**
   * GitHub reads on `releaseRepo` (BT-5599): a fix PR's merge commit and whether a commit is
   * in the candidate. Unset: no fix can be shown to be in the candidate, so a Done linked
   * issue is never called a regression.
   */
  commits?: CommitLookup;
}

/** GitHub reads triage needs to tell whether a linked issue's fix is in the candidate (BT-5599). */
export interface CommitLookup {
  /** The merge commit of PR `number` in `repo`; null when it is not merged. */
  mergeCommit(repo: string, number: number): Promise<string | null>;
  /**
   * Whether `fix` is in `candidate` (`compare/{fix}...{candidate}` is `ahead` or `identical`);
   * null when GitHub cannot tell (an unknown commit).
   */
  contains(repo: string, fix: string, candidate: string): Promise<boolean | null>;
  /** When `ref` was committed (ISO 8601): the candidate's build date. Null when unknown. */
  commitDate?(repo: string, ref: string): Promise<string | null>;
}

/**
 * Governor's decision on #72 (BT-5599): a Done issue whose fix commit is unknown but which was
 * completed more than this many days before the candidate was built is taken to be fixed in
 * the candidate, so its red is a regression and is filed. Unknown and more recent: comment only.
 */
export const UNKNOWN_FIX_GRACE_DAYS = 3;

/** A new Bug's Linear priority: the run's floor, at most 3; `security` is always 2. */
export function priorityFor(red: Pick<Red, 'cls'>, ctx: Pick<RunContext, 'priority'>): number {
  return Math.min(red.cls === 'security' ? 2 : 3, ctx.priority ?? 3);
}

export type Action =
  | { kind: 'file'; red: Red & { flaky: boolean } }
  /** `infra` on the first attempt: re-run the failed jobs once instead of filing. */
  | { kind: 'rerun'; reds: Red[] }
  /** `infra` that survived its re-run: tell the owner (a Linear issue assigned to them). */
  | { kind: 'notify'; red: Red & { flaky: boolean } }
  | { kind: 'skip'; red: Red; reason: string };

/**
 * Decide what each red needs. `superseded` files nothing; the first `infra` red of a
 * run is re-run once and only a repeat notifies; everything else files (or comments).
 */
export function planTriage(reds: Array<Red & { flaky: boolean }>, ctx: Pick<RunContext, 'attempt' | 'conclusion'>): Action[] {
  const out: Action[] = [];
  const infra: Red[] = [];
  for (const r of uniqueByFingerprint(reds)) {
    if (r.cls === 'superseded') out.push({ kind: 'skip', red: r, reason: 'superseded: the release moved on, nothing is filed' });
    else if (r.cls === 'infra') {
      if (r.flaky) out.push({ kind: 'skip', red: r, reason: 'infra: passed on the re-run, nothing to file' });
      else if (ctx.attempt <= 1) infra.push(r);
      else out.push({ kind: 'notify', red: r });
    } else out.push({ kind: 'file', red: r });
  }
  // BT-5716: a re-run of the failed jobs re-runs EVERY failed leg. So it happens only when no red
  // in the run fails the gate (a blocking, unlisted or leg red of a failing class): then every failed
  // leg failed for infra alone, and a leg with a real blocking red is never re-run. Otherwise
  // the run is already a failure, and its infra reds go to the owner instead.
  // A run that concluded `success` has no failed job (its infra reds are incubating or advisory), and
  // GitHub refuses to re-run it: the refusal failed the triage job and skipped its later jobs.
  if (infra.length && (ctx.conclusion === 'success' || reds.some(failsTheGate))) for (const r of infra) out.push({ kind: 'notify', red: { ...r, flaky: false } });
  else if (infra.length) out.unshift({ kind: 'rerun', reds: infra });
  return out;
}

/** A red that makes the run's gate result `failure` (lib/gate-result.ts runVerdict), whatever re-run follows. */
export function failsTheGate(r: Pick<Red, 'status' | 'cls'>): boolean {
  // `leg` with a failing class is a global timeout (`harness`), which fails the run too.
  return (r.status === 'blocking' || r.status === 'unlisted' || r.status === 'leg') && !NON_FAILING_CLASSES.has(r.cls);
}

// ───────────────────────────── Linear ─────────────────────────────

export interface LinearIssue {
  id: string;
  identifier: string;
  url?: string;
  /** Present when the client has it; the creating run's token lives here, not in a comment. */
  description?: string;
  /** Linear workflow state type, when known (`backlog`, `started`, `completed`, `canceled`, `duplicate`, ...). */
  stateType?: string;
  /** When it was completed (ISO 8601), for a Done issue whose fix commit is unknown (BT-5599). */
  completedAt?: string | null;
  /** Label names, when the client has them (BT-5643: a docs red follows docs-labelled Bugs only). */
  labels?: string[];
}
/** An issue looked up by identifier: its state and, for a Duplicate, the issue it duplicates. */
export interface IssueState {
  issue: LinearIssue;
  /** Linear's state type; `unknown` when it could not be checked (a dry run without a key). */
  stateType: string;
  stateName: string;
  duplicateOf?: string | null;
}
export interface FixEvidence {
  links: string[];
  /** Newest first. */
  comments: string[];
}
export interface NewIssue {
  title: string;
  description: string;
  labels: string[];
  priority: number;
  /** GitHub's issue type (`Bug`), where the repository has types (BT-7559). */
  type?: string;
}
export interface LinearClient {
  /** The OPEN `BT` issue whose description carries `token`, if any (Done, Canceled and Duplicate are closed). */
  findOpenByToken(token: string): Promise<LinearIssue | null>;
  /** One issue by identifier (`BT-123`, `owner/repo#123`), or null when it does not exist (BT-5449). */
  getIssue?(identifier: string): Promise<IssueState | null>;
  /**
   * Where a closed issue's fix is recorded (BT-5599): its attachment URLs (a GitHub PR) and
   * its comment bodies, newest first. On GitHub (BT-7559) only what people who may write there left.
   */
  fixEvidence?(identifier: string): Promise<FixEvidence>;
  createIssue(issue: NewIssue): Promise<LinearIssue>;
  hasComment(issueId: string, token: string): Promise<boolean>;
  addComment(issueId: string, body: string): Promise<void>;
}

export const fpToken = (fp: string): string => `uat-fp-${fp}`;
/**
 * The per-TEST marker (BT-5449): the same test red on another leg, or with another first
 * error line, has another fingerprint but the same test, so it finds the open Bug by this.
 * The class is part of it: a `security` or `performance` red routes and is prioritised
 * differently (CLAUDE.md § Filing a Bug), so it never joins a Bug of another class.
 */
export const testToken = (test: string, cls: FailureClass): string =>
  `uat-test-${createHash('sha256').update(JSON.stringify([test, cls])).digest('hex').slice(0, 16)}`;

/** Linear state types that are not open: Done, Canceled, Duplicate. `unknown` counts as open. */
const CLOSED_STATES = new Set(['completed', 'canceled', 'duplicate']);
export const isOpenState = (type: string | undefined): boolean => !type || !CLOSED_STATES.has(type);
/** Keyed by the attempt the red was SEEN in, so a later attempt does not re-comment an old red. */
export const runToken = (ctx: Pick<RunContext, 'runId'>, red: Pick<Red, 'attempt' | 'fingerprint'>): string => `uat-run-${ctx.runId}-${red.attempt}-${red.fingerprint}`;

const AREAS = ['lsp', 'repl', 'runtime', 'codegen', 'parser', 'stdlib', 'class-system', 'cli'] as const;
/** The Item Area label: a keyword in the test id, else `cli` (the smoke surface). */
export function areaOf(testId: string): string {
  const id = testId.toLowerCase();
  return AREAS.find((a) => id.includes(a)) ?? 'cli';
}

export const SIZE_DEFAULT = 'M';

/**
 * Where a red is filed (ADR 0154 § 11): Linear BT, or a GitHub repository. `product` and `security`
 * are what goes to BT while the switch is at `linear` (BT-7559).
 */
export type Destination = { where: 'linear' } | { where: 'github'; repo: string; role: 'harness' | 'owner' | 'package' | 'product' | 'security' };

/** The product's own tracker: BT, or with the switch at `github` its repository. Never for a security red. */
function productDestination(ctx: Partial<Pick<RunContext, 'tracker' | 'releaseRepo'>>): Destination {
  return ctx.tracker === 'github' ? { where: 'github', repo: ctx.releaseRepo ?? 'jamesc/beamtalk', role: 'product' } : { where: 'linear' };
}

export function destinationOf(red: Red, kind: 'file' | 'notify', ctx: Pick<RunContext, 'repo'> & Partial<Pick<RunContext, 'tracker' | 'releaseRepo' | 'securityRepo'>>): Destination {
  if (kind === 'notify') return { where: 'github', repo: ctx.repo, role: 'owner' }; // infra: nothing in BT; the owner is told here
  if (red.cls === 'harness') return { where: 'github', repo: ctx.repo, role: 'harness' }; // uat's own bug
  // The report names the package. The security repository is none: nobody would see the red there.
  if (red.cls === 'downstream' && red.repo && red.repo.toLowerCase() !== SECURITY_REPO) return { where: 'github', repo: red.repo, role: 'package' };
  if (red.cls === 'security' && ctx.tracker === 'github') {
    // The product's repository is public: without the private one there is no place for it.
    if (!ctx.securityRepo) throw new Error('no private repository for security findings is configured; nothing is filed');
    return { where: 'github', repo: ctx.securityRepo, role: 'security' };
  }
  return productDestination(ctx);
}

export const GITHUB_LABEL = 'uat-triage';

export function labelsFor(red: Red & { flaky: boolean }, dest: Destination = { where: 'linear' }, ctx: Pick<RunContext, 'priority'> = {}): string[] {
  const flaky = red.flaky ? ['flaky'] : [];
  if (dest.where === 'github' && (dest.role === 'product' || dest.role === 'security')) {
    // jamesc/beamtalk's labels (its docs/development/issues.md). `needs-spec`, never `agent-ready`:
    // on GitHub work starts only when a person with write access says so.
    const doc = red.cls === 'docs' ? ['documentation'] : [];
    return [GITHUB_LABEL, red.cls, areaOf(red.test), ...doc, SIZE_DEFAULT, 'needs-spec', `P${priorityFor(red, ctx)}`, ...flaky];
  }
  if (dest.where === 'github') return [GITHUB_LABEL, red.cls, ...flaky];
  // docs files with area docs; performance adds its label (ADR § 11).
  const area = red.cls === 'docs' ? 'docs' : areaOf(red.test);
  return ['Bug', area, SIZE_DEFAULT, 'agent-ready', ...(red.cls === 'performance' ? ['performance'] : []), ...flaky];
}

export function titleFor(red: Red & { flaky: boolean }, kind: 'file' | 'notify'): string {
  // A security red names neither the test nor the error: both can carry the finding.
  if (red.cls === 'security') return `[uat][security] red on ${red.target} OTP ${red.otp}`;
  const head = `[uat][${red.cls}]${red.flaky ? '[flaky]' : ''}${kind === 'notify' ? '[owner]' : ''}`;
  const where = `${red.target} OTP ${red.otp}`;
  return `${head} ${red.test.split('::')[1] ?? red.test} (${where}): ${red.errorRaw || red.error || 'failed'}`.slice(0, 240);
}

function reproFor(red: Red, ctx: RunContext): string {
  const tc = factsOf(ctx, red);
  const sel = tc?.tag ?? tc?.version ?? 'latest';
  const [file = '', path = ''] = red.test.split('::');
  const leaf = (path.split(' › ').at(-1) ?? path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  return `BEAMTALK_UAT_VERSION=${sel} npm run uat -- ${quote(`tests/${file}`)} -g ${quote(leaf)}`;
}

function assetUrl(t: ToolchainFacts | null, ctx: RunContext): string | null {
  return t?.asset && t.tag ? `https://github.com/${ctx.releaseRepo}/releases/download/${encodeURIComponent(t.tag)}/${encodeURIComponent(t.asset)}` : null;
}

export function bodyFor(red: Red & { flaky: boolean }, ctx: RunContext, kind: 'file' | 'notify', related: string[] = [], regressedFrom: string[] = [], fixedIn: string[] = []): string {
  const t = factsOf(ctx, red);
  const lines = [
    `Surfaced by beamtalk-uat (ADR 0154 § 11). Filed by triage.yml; do not weaken the test (CLAUDE.md rule 2).`,
    ``,
    `- Fingerprint: \`${fpToken(red.fingerprint)}\`, test \`${testToken(red.test, red.cls)}\``,
    `- Failure class: \`${red.cls}\`${red.flaky ? ' (flaky: red, then green on a rerun of the same run)' : ''}`,
    `- Test: ${span(red.test, false)}${red.step ? `, step ${span(red.step)}` : ''}`,
    `- Layer: \`${red.layer}\`, status \`${red.status}\``,
    `- Leg: \`${red.target}\`, OTP \`${red.otp}\` major`,
    `- Channel: \`${t?.channel ?? 'unknown'}\`, version \`${t?.version ?? 'unknown'}\`, tag \`${t?.tag ?? 'unknown'}\``,
    `- sha256${t?.asset ? ` of \`${t.asset}\`` : ''}: \`${t?.sha256 ?? 'unknown'}\``,
    `- Run: ${ctx.runUrl} (attempt ${ctx.attempt})`,
  ];
  // The artifact link is for public classes only: a security finding must not point at it.
  const url = PUBLIC_CLASSES.has(red.cls) ? assetUrl(t, ctx) : null;
  if (url) lines.push(`- Artifact: ${url}`);
  if (red.cls !== 'security') {
    lines.push(``, `First error line:`, ``, ...fenced(red.errorRaw || '(none)'));
    if (red.caught?.length) {
      lines.push(``, `Other steps that failed in this test (context only: not the failure filed here):`);
      for (const c of red.caught) lines.push(`- step ${span(c.step)}: \`${(c.line || '(none)').replaceAll('`', "'")}\``);
    }
    lines.push(``, `Repro:`, ``, '```', reproFor(red, ctx), '```');
  } else {
    lines.push(``, `Details withheld: this is a security-class red. Report privately; see the run for the log.`);
  }
  for (const r of related) lines.push(`- Related: ${r}`);
  if (regressedFrom.length)
    lines.push(``, `Regression: every issue targets.toml links for this test is closed or missing (${regressedFrom.join(', ')}), so this is filed again (BT-5449).`);
  for (const f of fixedIn) lines.push(`- Fix in the candidate (BT-5599): ${f}`);
  if (kind === 'notify') lines.push(``, `An \`infra\` red survived its one re-run, so the owner is notified here.`);
  if (red.status === 'incubating') lines.push(``, `This test is \`incubating\`, so it does not fail the gate; the Bug is linked from targets.toml.`);
  if (red.status === 'advisory') lines.push(``, `This test is \`advisory\` (ADR 0154 § 10: it never blocks and never graduates); the Bug is linked from targets.toml.`);
  return lines.join('\n');
}

/**
 * Which match absorbed a red: an open linked issue, the same fingerprint, the same test, or
 * (BT-5599) a Done linked issue whose fix is not in the candidate (`pending-fix`).
 */
export type Via = 'linked' | 'fingerprint' | 'test' | 'pending-fix';

export type Outcome =
  | { kind: 'created'; red: Red; issue: LinearIssue }
  /** `via`: which match absorbed the red (BT-5449); absent for an outcome made before it. */
  | { kind: 'commented'; red: Red; issue: LinearIssue; via?: Via }
  | { kind: 'noop'; red: Red; issue: LinearIssue; via?: Via }
  | { kind: 'skipped'; red: Red; reason: string }
  | { kind: 'rerun'; reds: Red[] }
  /** Linear refused this one; the rest of the plan still ran. */
  | { kind: 'error'; red: Red; message: string };

/**
 * Where a red goes (BT-5449), without writing anything:
 *  1. an OPEN issue the test's targets.toml entry links (a Duplicate followed to the issue it
 *     duplicates): comment there. Every link closed is a regression: file, naming them.
 *     But a Done link is a regression only if its fix is in the candidate (BT-5599): when
 *     the fix is not, or cannot be shown to be, comment on that Done issue and file nothing;
 *  2. the open Bug with this exact fingerprint (an exact repeat): comment;
 *  3. the open Bug for this test (`uat-test-`: another leg or another error line): comment;
 *  4. else create one.
 * Links are followed only for a Bug of the product (`kind: 'file'`; in Linear, or on GitHub in its repository).
 */
export type Decision =
  | { kind: 'comment'; issue: LinearIssue; via: 'linked' | 'fingerprint' | 'test'; from?: string; regressedFrom: string[]; fixedIn?: string[] }
  /** BT-5599: Done linked issues whose fix is not (or not known to be) in the candidate. */
  | { kind: 'pending'; pending: PendingFix[]; regressedFrom: string[] }
  /** `fixedIn`: for a regression, each Done link's fix commit and the candidate it is in. */
  | { kind: 'create'; regressedFrom: string[]; fixedIn?: string[] };

export type PendingReason = 'fix not in candidate' | 'fix commit unknown' | 'candidate commit unknown';
export interface PendingFix {
  /** The Done issue (a Duplicate's canonical one) the comment goes on. */
  issue: LinearIssue;
  /** The id targets.toml links. */
  from: string;
  reason: PendingReason;
  fix?: string[];
  candidate?: string;
  /** Where the fix was found (`jamesc/beamtalk#5937`, `a comment`), or why a lookup failed. */
  note?: string;
}

const MAX_DUPLICATE_HOPS = 5;

/**
 * Whether a red may join the open Bug of its test (another leg or error line). Not for a
 * synthetic leg-level id (`gate::...`, shared by every leg), a `downstream` red (one test,
 * many package repos) or a J9/J3 consumer test (one test id, every registry package):
 * there the test id does not name one defect, so only the fingerprint matches.
 */
export function matchesByTest(red: Pick<Red, 'test' | 'cls' | 'status'>): boolean {
  return red.status !== 'leg' && !red.test.startsWith('gate::') && red.cls !== 'downstream' && !/^journeys\/(j9-canaries|j3-packages)\.test\.ts::/.test(red.test);
}

/**
 * Whether a red may be absorbed by an issue its test links. A `toolchain` red follows any
 * link. A `docs` red follows links to docs-labelled Bugs only (BT-5643, `linkLabelFor`): with
 * only non-docs links it files its own Bug in the `docs` area. A `security` red must get its
 * own priority-2 Bug, a `performance` one its label, and a `downstream` one its package repo
 * (CLAUDE.md § Filing a Bug). Not in a run with a priority floor (Post-promotion, BT-5314):
 * users already have that release, so its red is filed at priority 2 rather than folded into
 * a lower-priority Bug.
 */
export function followsLinks(red: Pick<Red, 'cls'>, ctx: Pick<RunContext, 'priority'>): boolean {
  return (red.cls === 'toolchain' || red.cls === 'docs') && ctx.priority === undefined;
}

/** The label a linked issue must carry for this red to follow it (BT-5643); none for toolchain. */
export const linkLabelFor = (red: Pick<Red, 'cls'>): string | undefined => (red.cls === 'docs' ? 'docs' : undefined);

/** The first OPEN issue among `ids`, following Duplicates; else what each closed one was. */
export async function resolveLinked(
  tracker: LinearClient,
  ids: string[],
  label?: string,
): Promise<{ open: { issue: LinearIssue; from: string; checked: boolean } | null; closed: string[]; done: Array<{ issue: LinearIssue; from: string }> }> {
  const closed: string[] = [];
  /** BT-5599: the Done issues (a Duplicate's canonical one) whose fix decides a regression. */
  const done: Array<{ issue: LinearIssue; from: string }> = [];
  for (const id of ids) {
    let cur = id;
    const seen = new Set<string>();
    for (let hop = 0; ; hop++) {
      seen.add(cur);
      const st = await tracker.getIssue!(cur);
      if (!st) {
        closed.push(cur === id ? `${id} (not found)` : `${id} (Duplicate of ${cur}, not found)`);
        break;
      }
      // BT-5643: the issue the chain ENDS on must carry the label (a Duplicate is followed first);
      // one without it, or whose labels are unknown, is not followed.
      const labelled = !label || !!st.issue.labels?.some((l) => l.toLowerCase() === label);
      if (isOpenState(st.stateType) && !labelled) break;
      if (isOpenState(st.stateType)) return { open: { issue: { ...st.issue, stateType: st.stateType }, from: id, checked: st.stateType !== 'unknown' }, closed, done };
      const next = st.duplicateOf;
      if (next && !seen.has(next) && hop < MAX_DUPLICATE_HOPS) {
        cur = next;
        continue;
      }
      if (!labelled) break;
      closed.push(cur === id ? `${id} (${st.stateName})` : `${id} (Duplicate of ${cur}, ${st.stateName})`);
      if (st.stateType === 'completed' && !done.some((d) => d.issue.identifier === st.issue.identifier)) done.push({ issue: { ...st.issue, stateType: st.stateType }, from: id });
      break;
    }
  }
  return { open: null, closed, done };
}

/**
 * The beamtalk commit the candidate was built from (BT-5599): the payload's `sha`, else the
 * build metadata of a rolling version (`0.6.0-edge+e0ded82`), else a release's version tag.
 * Never a rolling tag (`edge`): it has moved on since the build. Null when unknown.
 */
export function candidateCommit(t: ToolchainFacts | null | undefined): string | null {
  if (!t) return null;
  if (t.sha && /^[0-9a-f]{7,40}$/i.test(t.sha)) return t.sha;
  const meta = /\+([0-9a-f]{7,40})$/i.exec(t.version);
  if (meta) return meta[1]!;
  if (t.channel === 'release' && /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(t.tag)) return t.tag;
  return null;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A Done issue's fix commits (BT-5599): the merge commit of each merged PR of `repo` attached to
 * it, and each attached commit URL of `repo`; else the commit the newest comment names as the
 * fix (`squash 6e0b18c`, `fixed in abc1234`, `merged as ...`, a commit URL of `repo`). A bare
 * "commit abc1234" is not enough: it may be the culprit. Triage's own comments (`uat-run-`)
 * never count. Empty when unknown.
 */
export async function fixCommits(ev: FixEvidence, repo: string, commits: CommitLookup): Promise<{ commits: string[]; note: string }> {
  const pr = new RegExp(`^https://github\\.com/${escapeRe(repo)}/pull/(\\d+)(?:[/?#].*)?$`, 'i');
  const merged: string[] = [];
  const prs: string[] = [];
  const url = new RegExp(`github\\.com/${escapeRe(repo)}/commit/([0-9a-f]{7,40})\\b`, 'i');
  for (const link of ev.links) {
    const c = url.exec(link);
    if (c && !merged.includes(c[1]!)) (merged.push(c[1]!), prs.push(`${repo}@${c[1]!.slice(0, 12)}`));
    const m = pr.exec(link);
    if (!m) continue;
    const sha = await commits.mergeCommit(repo, Number(m[1]));
    if (sha && !merged.includes(sha)) (merged.push(sha), prs.push(`${repo}#${m[1]}`));
  }
  if (merged.length) return { commits: merged, note: prs.join(', ') };
  const named = /\b(?:squash(?:ed)?(?:\s+(?:as|to))?|merged\s+as|landed\s+as|fixed\s+(?:in|by)(?:\s+commit)?)[\s:`(]*([0-9a-f]{7,40})\b/gi;
  // BT-5630: a comment can deny a fix ("not fixed by <sha>", "hasn't been fixed in <url>").
  // A mention is denied when its clause (back to the last . ! ? ; or newline) has a negator
  // right before "fixed"/"resolved". Comments are newest first: a newer denial disowns the
  // same commit in an older comment, never another commit.
  const urls = new RegExp(url.source, 'gi');
  const denial = /(?:\bnot|\bcannot|\bnever|\bno\s+longer|\b\w+n['\u2019]t)\s+(?:(?:yet|actually|really|quite|ever|been|be|being|get|got|gotten)\s+){0,3}(?:fixed|resolved)\b/i;
  const same = (a: string, b: string): boolean => a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase());
  const denied: string[] = [];
  for (const c of ev.comments) {
    if (c.includes('uat-run-')) continue;
    const mentions = [...c.matchAll(urls), ...c.matchAll(named)].sort((x, y) => x.index - y.index);
    for (const m of mentions) {
      // The clause: back from the start of the mention's own token (a "." inside a URL is not
      // a clause end) to the last . ! ? ; or newline before it.
      const before = c.slice(0, m.index).replace(/\S*$/, '');
      const clauseStart = Math.max(...['.', '!', '?', ';', '\n'].map((d) => before.lastIndexOf(d))) + 1;
      const sha = m[1]!;
      if (denial.test(c.slice(clauseStart, m.index + m[0].length))) denied.push(sha);
      else if (!denied.some((d) => same(d, sha))) return { commits: [sha], note: 'a comment' };
    }
  }
  return { commits: [], note: 'no merged PR attached, no commit named in a comment' };
}

/** Whether each Done link's fix is in the candidate; the ones that are not (or not known to be). */
const fixMemo = new WeakMap<object, Map<string, Promise<unknown>>>();
/**
 * One lookup per Done issue and per (fix, candidate) in a run (BT-5599): a mass red must not
 * spend GitHub's rate limit asking the same question once per red and leg. Keyed by the
 * client(s) asked, so another tracker or GitHub never sees a cached answer; a failure is not kept.
 */
function memo<T>(owner: object, key: string, f: () => Promise<T>): Promise<T> {
  let m = fixMemo.get(owner);
  if (!m) fixMemo.set(owner, (m = new Map()));
  if (!m.has(key)) m.set(key, f().catch((e) => (m!.delete(key), Promise.reject(e))));
  return m.get(key) as Promise<T>;
}

async function pendingFixes(
  tracker: LinearClient,
  done: Array<{ issue: LinearIssue; from: string }>,
  red: Red,
  ctx: Partial<Pick<RunContext, 'toolchain' | 'commits' | 'releaseRepo'>>,
): Promise<{ pending: PendingFix[]; fixedIn: string[] }> {
  const pending: PendingFix[] = [];
  const fixedIn: string[] = [];
  const candidate = candidateCommit(ctx.toolchain?.(red.target));
  const repo = ctx.releaseRepo ?? 'jamesc/beamtalk';
  /**
   * A fix commit that cannot be found counts as in the candidate when the issue was completed
   * more than UNKNOWN_FIX_GRACE_DAYS before the candidate's commit date (governor, #72).
   */
  const oldEnough = async (issue: LinearIssue): Promise<string | null> => {
    const commits = ctx.commits;
    if (!issue.completedAt || !candidate || !commits?.commitDate) return null;
    const closed = Date.parse(issue.completedAt);
    let built: string | null = null;
    try {
      built = await memo(commits, `date\u0000${candidate}`, () => commits.commitDate!(repo, candidate));
    } catch {
      return null;
    }
    const at = built ? Date.parse(built) : NaN;
    if (Number.isNaN(closed) || Number.isNaN(at) || at - closed <= UNKNOWN_FIX_GRACE_DAYS * 86_400_000) return null;
    return `${issue.identifier}: fix commit unknown; issue closed ${issue.completedAt.slice(0, 10)}, more than ${UNKNOWN_FIX_GRACE_DAYS} days before the candidate ${candidate} was built (${built!.slice(0, 10)})`;
  };
  const unknownFix = async (p: PendingFix): Promise<void> => {
    const stale = p.reason === 'fix commit unknown' ? await oldEnough(p.issue) : null;
    if (stale) fixedIn.push(stale);
    else pending.push(p);
  };
  for (const d of done) {
    const at = { issue: d.issue, from: d.from };
    if (!ctx.commits || !tracker.fixEvidence) {
      pending.push({ ...at, reason: 'fix commit unknown', note: 'no GitHub or Linear lookup available' });
      continue;
    }
    try {
      const commits = ctx.commits;
      // fix evidence comes from this tracker, merge commits from this GitHub: cached per tracker
      const fix = await memo(tracker, `fix\u0000${repo}\u0000${d.issue.identifier}`, async () => fixCommits(await tracker.fixEvidence!(d.issue.identifier), repo, commits));
      if (!fix.commits.length) {
        await unknownFix({ ...at, reason: 'fix commit unknown', note: fix.note });
        continue;
      }
      if (!candidate) {
        pending.push({ ...at, reason: 'candidate commit unknown', fix: fix.commits, note: fix.note });
        continue;
      }
      const inside = await Promise.all(fix.commits.map((c) => memo(commits, `in\u0000${c}\u0000${candidate}`, () => commits.contains(repo, c, candidate))));
      if (inside.every((x) => x === true)) fixedIn.push(`${d.issue.identifier}: fix ${fix.commits.join(', ')} (${fix.note}) is in the candidate ${candidate}`);
      else if (inside.some((x) => x === false)) pending.push({ ...at, reason: 'fix not in candidate', fix: fix.commits, candidate, note: fix.note });
      else await unknownFix({ ...at, reason: 'fix commit unknown', fix: fix.commits, candidate, note: `${fix.note}; GitHub does not know the commit` });
    } catch (e) {
      // An outage is not evidence of a regression: unknown, so comment and file nothing,
      // unless the issue is old enough (unknownFix), whichever lookup failed (#72 review).
      await unknownFix({ ...at, reason: 'fix commit unknown', candidate: candidate ?? undefined, note: `lookup failed: ${(e as Error).message}` });
    }
  }
  return { pending, fixedIn };
}

export async function decide(
  tracker: LinearClient,
  red: Red,
  kind: 'file' | 'notify',
  dest: Destination = { where: 'linear' },
  ctx: Partial<Pick<RunContext, 'priority' | 'toolchain' | 'commits' | 'releaseRepo' | 'tracker'>> = {},
): Promise<Decision> {
  let regressedFrom: string[] = [];
  let fixedIn: string[] = [];
  const product = dest.where === 'linear' || dest.role === 'product';
  const linked = product && kind === 'file' && tracker.getIssue && followsLinks(red, ctx) ? (red.linked ?? []) : [];
  if (linked.length) {
    const r = await resolveLinked(tracker, linked, linkLabelFor(red));
    if (r.open) return { kind: 'comment', issue: r.open.issue, via: 'linked', from: r.open.from, regressedFrom };
    regressedFrom = r.closed;
    // Linear is not public and a Bug there can be a security one: of a `BT-…` a public issue says
    // the number that targets.toml names, never what it duplicates or where its fix is (BT-7559).
    if (ctx.tracker === 'github') regressedFrom = regressedFrom.map((c) => c.replace(/^(BT-\d+) \(.*$/s, '$1 (in Linear)'));
    // BT-5599: a Done link whose fix is not in the candidate explains the red: not a regression.
    // A private issue withholds its date and its fix: "not yet in the candidate" could never end, so
    // the red is filed.
    const done = r.done.filter((d) => ctx.tracker !== 'github' || d.issue.identifier.startsWith('BT-') || d.issue.completedAt);
    if (done.length) {
      const f = await pendingFixes(tracker, done, red, ctx);
      if (f.pending.length) return { kind: 'pending', pending: f.pending, regressedFrom };
      fixedIn = ctx.tracker === 'github' ? f.fixedIn.map((x) => (x.startsWith('BT-') ? 'the fix of a linked Bug in Linear is in the candidate' : x)) : f.fixedIn;
    }
  }
  const found = fixedIn.length ? { fixedIn } : {};
  const exact = await tracker.findOpenByToken(fpToken(red.fingerprint));
  if (exact) return { kind: 'comment', issue: exact, via: 'fingerprint', regressedFrom, ...found };
  // A Post-promotion run (a priority floor) files rather than joining a lower-priority Bug.
  const sameTest = matchesByTest(red) && ctx.priority === undefined ? await tracker.findOpenByToken(testToken(red.test, red.cls)) : null;
  if (sameTest) return { kind: 'comment', issue: sameTest, via: 'test', regressedFrom, ...found };
  return { kind: 'create', regressedFrom, ...found };
}

/** One line for a dry run: what triage would do with this red. */
export function describeDecision(d: Decision, kind: 'file' | 'notify'): string {
  const regressed = d.regressedFrom.length ? ` (regressed: linked ${d.regressedFrom.join(', ')})` : '';
  if (d.kind === 'create') return `${kind === 'file' ? 'file a Bug' : 'notify the owner'}${regressed}`;
  if (d.kind === 'pending') return d.pending.map((p) => `comment on ${p.issue.identifier} (linked, ${p.issue.stateType === 'completed' ? 'Done' : 'closed'}: ${p.reason}; not a regression)`).join(', ');
  const why = { linked: `linked from targets.toml${d.from && d.from !== d.issue.identifier ? ` as ${d.from}` : ''}`, fingerprint: 'same fingerprint', test: 'same test, another leg or error' }[d.via];
  return `comment on ${d.issue.identifier} (${why}${d.issue.stateType === 'unknown' ? '; state not checked' : ''})`;
}

/** The comment a repeat leaves. A security red names neither the test, the step nor the error. */
export function commentFor(red: Red & { flaky: boolean }, ctx: RunContext, d: Extract<Decision, { kind: 'comment' }>): string {
  const tc = factsOf(ctx, red);
  const lines = [
    `Still red${red.flaky ? ' (flaky: it passed on a later attempt of this run)' : ''}: ${ctx.runUrl} (attempt ${ctx.attempt}).`,
    `- Leg: \`${red.target}\`, OTP \`${red.otp}\`; channel \`${tc?.channel ?? 'unknown'}\`, version \`${tc?.version ?? 'unknown'}\`, sha256 \`${tc?.sha256 ?? 'unknown'}\``,
  ];
  if (d.regressedFrom.length) lines.push(`- Regression: every issue targets.toml links for this test is closed or missing (${d.regressedFrom.join(', ')}).`);
  for (const f of d.fixedIn ?? []) lines.push(`- Fix in the candidate (BT-5599): ${f}`);
  if (red.cls === 'security') lines.push(`- Details withheld: a security-class red.`);
  else {
    if (d.via !== 'fingerprint') lines.push(`- Test: ${span(red.test, false)}${red.step ? `, step ${span(red.step)}` : ''}${d.via === 'linked' ? ' (this issue is linked from its targets.toml entry)' : ''}`);
    lines.push(`- First error line: \`${(red.errorRaw || red.error || '(none)').replaceAll('`', "'")}\``);
  }
  lines.push(``, runToken(ctx, red));
  return lines.join('\n');
}

/**
 * BT-5599: the comment on a Done linked issue whose fix is not (or not known to be) in the
 * candidate. Only toolchain and docs reds get here (followsLinks), so the test and error are named.
 */
export function pendingCommentFor(red: Red & { flaky: boolean }, ctx: RunContext, p: PendingFix): string {
  const tc = factsOf(ctx, red);
  const fix = p.fix?.length ? `\`${p.fix.join('`, `')}\`${p.note ? ` (${p.note})` : ''}` : `unknown${p.note ? ` (${p.note})` : ''}`;
  return [
    `Red on a candidate, not filed as a regression: ${p.reason} (BT-5599).`,
    `- Run: ${ctx.runUrl} (attempt ${ctx.attempt})`,
    `- Leg: \`${red.target}\`, OTP \`${red.otp}\`; channel \`${tc?.channel ?? 'unknown'}\`, version \`${tc?.version ?? 'unknown'}\`, candidate commit \`${p.candidate ?? candidateCommit(tc) ?? 'unknown'}\``,
    `- Fix commit: ${fix}`,
    `- Test: ${span(red.test, false)}${red.step ? `, step ${span(red.step)}` : ''} (linked from its targets.toml entry${p.from !== p.issue.identifier ? ` as ${p.from}` : ''})`,
    `- First error line: \`${(red.errorRaw || red.error || '(none)').replaceAll('`', "'")}\``,
    ``,
    p.reason === 'fix not in candidate'
      ? `The fix merged after this candidate was built; a candidate that contains it decides.`
      : `Triage could not show the fix is in this candidate, so it files nothing (unknown is not a regression).`,
    ``,
    runToken(ctx, red),
  ].join('\n');
}

/**
 * An outcome as the run's artifact shows it, which is public (BT-7559): no text of an issue (a
 * private one's can hold an exploit), and of a security red only that there was one, and where.
 */
export function publicOutcome(o: Outcome): object {
  if (o.kind === 'rerun') return o;
  const { target, otp, attempt, cls, fingerprint } = o.red;
  const red = o.red.cls === 'security' ? { target, otp, attempt, cls, fingerprint } : o.red;
  if (!('issue' in o)) return { ...o, red };
  const { description: _text, ...issue } = o.issue;
  return { ...o, red, issue };
}

/** Create the Bug, or comment on the open one (linked, same fingerprint or same test); never twice for the same run. */
export async function fileRed(linear: LinearClient, red: Red & { flaky: boolean }, ctx: RunContext, kind: 'file' | 'notify', dest: Destination = { where: 'linear' }, related: string[] = []): Promise<Outcome> {
  const d = await decide(linear, red, kind, dest, ctx);
  if (d.kind === 'pending') {
    const rt = runToken(ctx, red);
    let first: Outcome | null = null;
    for (const p of d.pending) {
      const done = p.issue.description?.includes(rt) || (await linear.hasComment(p.issue.id, rt));
      if (!done) await linear.addComment(p.issue.id, sealed(pendingCommentFor(red, ctx, p), rt));
      first ??= { kind: done ? 'noop' : 'commented', red, issue: p.issue, via: 'pending-fix' };
    }
    return first!;
  }
  if (d.kind === 'create') {
    const issue = await linear.createIssue({
      title: sealed(titleFor(red, kind)),
      description: sealed(`${bodyFor(red, ctx, kind, related, d.regressedFrom, d.fixedIn)}\n\n${runToken(ctx, red)}`, fpToken(red.fingerprint), testToken(red.test, red.cls), runToken(ctx, red)),
      labels: labelsFor(red, dest, ctx),
      priority: priorityFor(red, ctx),
      ...(dest.where === 'github' && (dest.role === 'product' || dest.role === 'security') ? { type: 'Bug' } : {}),
    });
    return { kind: 'created', red, issue };
  }
  const open = d.issue;
  const rt = runToken(ctx, red);
  if (open.description?.includes(rt) || (await linear.hasComment(open.id, rt))) return { kind: 'noop', red, issue: open, via: d.via };
  await linear.addComment(open.id, sealed(commentFor(red, ctx, d), rt));
  // A package issue filed since the Bug was created corrects its stale "NOT filed" note.
  // Only real links, and each once (a token per link), never "NOT filed" text.
  for (const r of related.filter((x) => !x.includes('NOT filed') && !open.description?.includes(x))) {
    const tok = `uat-related-${createHash('sha256').update(r).digest('hex').slice(0, 12)}`;
    if (!(await linear.hasComment(open.id, tok))) await linear.addComment(open.id, `Related: ${r}\n\n${tok}`);
  }
  return { kind: 'commented', red, issue: open, via: d.via };
}

/**
 * Whether a red gets no analysis note (BT-5449): postAnalyses finds the Bug by the red's
 * `uat-fp-` token, which a Bug reached through a link (open, or Done with its fix pending,
 * BT-5599) or the same-test marker does not
 * carry, so a note would never be posted. An exact repeat (`fingerprint`) still gets one.
 */
export function skipsAnalysis(o: Outcome): boolean {
  return (o.kind === 'commented' || o.kind === 'noop') && (o.via === 'linked' || o.via === 'test' || o.via === 'pending-fix');
}

/**
 * BT-5810: reds whose Bug an EARLIER attempt of this same run created and that have no analysis
 * note yet. A re-run's `created` is 0 for them (the Bug exists), so `analyse` would be skipped and
 * the Bug never analysed. Counted: an exact repeat (`via: 'fingerprint'`) of a `file`/`notify` red
 * whose Bug's description carries `uat-run-<runId>-` and that has no `uat-analysis-<runId>-<fp>`
 * comment. A security red (never analysed) and a GitHub-filed Bug are not counted. A tracker error counts it (fails toward analysing). A Bug of another run is not
 * counted: a known red repeating on every run must not cost an agent run.
 */
export async function countCarried(outcomes: Outcome[], actions: Action[], linear: LinearClient, runId: number, productRepo?: string): Promise<number> {
  // `productRepo` (BT-7559): with the switch at `github` the product's Bugs are issues there.
  const ours = (id: string): boolean => (productRepo ? id.startsWith(`${productRepo}#`) : /^BT-\d+$/.test(id));
  const analysable = new Set(actions.flatMap((a) => (a.kind === 'file' || a.kind === 'notify') && a.red.cls !== 'security' ? [a.red.fingerprint] : []));
  const seen = new Set<string>();
  let n = 0;
  for (const o of outcomes) {
    if ((o.kind !== 'commented' && o.kind !== 'noop') || o.via !== 'fingerprint') continue;
    const fp = o.red.fingerprint;
    // The product's Bugs only: a harness or downstream one cannot be checked with this client.
    if (!analysable.has(fp) || !ours(o.issue.identifier) || seen.has(o.issue.identifier) || !o.issue.description?.includes(`uat-run-${runId}-`)) continue;
    seen.add(o.issue.identifier);
    try {
      if (await linear.hasComment(o.issue.id, `uat-analysis-${runId}-${fp}`)) continue;
    } catch {
      // unknown: count it
    }
    n++;
  }
  return n;
}

/**
 * A tracker for a dry run with no Linear key: it knows no open Bug and cannot check a state,
 * so a linked issue is assumed open (`unknown`). It refuses every write.
 */
export function offlineTracker(): LinearClient {
  const refuse = async (): Promise<never> => {
    throw new Error('offline tracker: a dry run writes nothing');
  };
  return {
    findOpenByToken: async () => null,
    getIssue: async (identifier) => ({ issue: { id: identifier, identifier, stateType: 'unknown' }, stateType: 'unknown', stateName: 'state not checked' }),
    createIssue: refuse,
    hasComment: async () => false,
    addComment: refuse,
  };
}

/**
 * Run the plan. `linear` is null in dry-run: nothing is looked up or written.
 * `github(repo)` is the GitHub tracker for a repository (null when no token): `harness`
 * reds and the owner notification go to this repo's issues, `downstream` reds to the
 * package's repo with a BT Bug linking it (ADR 0154 § 11). With `ctx.tracker` at `github`
 * (BT-7559) the product's reds go to its repository and a security red to the private one; a red
 * that has no token for its place is an error, so the triage run turns red.
 * `dryRun` with a tracker (BT-5449): look up, decide, and report the decision per red as
 * `skipped` ("dry-run: would ..."), writing nothing.
 */
export async function executeTriage(
  actions: Action[],
  ctx: RunContext,
  linear: LinearClient | null,
  github: (repo: string) => LinearClient | null = () => null,
  opts: { dryRun?: boolean } = {},
): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const a of actions) {
    if (a.kind === 'skip') out.push({ kind: 'skipped', red: a.red, reason: a.reason });
    else if (a.kind === 'rerun') out.push({ kind: 'rerun', reds: a.reds });
    else if (!linear) out.push({ kind: 'skipped', red: a.red, reason: `dry-run: would ${a.kind === 'file' ? 'file a Bug' : 'notify the owner'}` });
    else if (opts.dryRun) {
      try {
        const dest = destinationOf(a.red, a.kind, ctx);
        const tracker = dest.where === 'linear' ? linear : github(dest.repo);
        const where = dest.where === 'github' ? ` in ${dest.repo}` : '';
        out.push({
          kind: 'skipped',
          red: a.red,
          reason: tracker
            ? `dry-run: would ${describeDecision(await decide(tracker, a.red, a.kind, dest, ctx), a.kind)}${where}`
            : `dry-run: would ${a.kind === 'file' ? 'file an issue' : 'notify the owner'}${where} (no tracker to check)`,
        });
      } catch (e) {
        // A dry run never fails the step: a lookup it could not make is reported, not an error.
        out.push({ kind: 'skipped', red: a.red, reason: `dry-run: could not check (${(e as Error).message}); would ${a.kind === 'file' ? 'file or comment' : 'notify the owner'}` });
      }
    } else {
      try {
        const dest = destinationOf(a.red, a.kind, ctx);
        if (dest.where === 'linear') out.push(await fileRed(linear, a.red, ctx, a.kind));
        else {
          const gh = github(dest.repo);
          if (!gh) {
            const product = productDestination(ctx);
            const tracker = product.where === 'linear' ? linear : github(product.repo);
            if (dest.role === 'package' && tracker) out.push(await fileRed(tracker, a.red, ctx, a.kind, product, [`package issue NOT filed in ${dest.repo}: no GitHub token for it`]));
            // Never "skipped": a red of the product that nobody hears of (BT-7559).
            else if (dest.role !== 'harness' && dest.role !== 'owner') out.push({ kind: 'error', red: a.red, message: `no token for issues in ${dest.repo}; nothing is filed` });
            else out.push({ kind: 'skipped', red: a.red, reason: `no GitHub tracker for ${dest.repo}` });
            continue;
          }
          const filed = await fileRed(gh, a.red, ctx, a.kind, dest);
          // On GitHub the package's issue is enough: an issue is where its code changes (BT-7559).
          if (dest.role === 'package' && ctx.tracker !== 'github' && filed.kind !== 'skipped' && filed.kind !== 'rerun' && filed.kind !== 'error') {
            // linked from a BT comment: the BT Bug tracks the package's issue
            const bt = await fileRed(linear, a.red, ctx, a.kind, { where: 'linear' }, [`package issue ${filed.issue.url ?? filed.issue.identifier}`]);
            out.push(filed, bt);
          } else out.push(filed);
        }
      } catch (e) {
        out.push({ kind: 'error', red: a.red, message: (e as Error).message });
      }
    }
  }
  return out;
}

/**
 * The bot link PR's input (BT-5449): incubating and advisory reds whose Bug is a Linear
 * `BT-n`, or with the switch at `github` an issue of one of `repos` (BT-7559), never one the test already lists, never a Duplicate or Canceled Bug, each once.
 */
export function linksFor(outcomes: Outcome[], targets: TargetsFile, repos: readonly string[] = []): Array<{ id: string; issue: string }> {
  const listed = new Map(targets.test.map((t) => [t.id, new Set(t.issues)]));
  const seen = new Set<string>();
  const out: Array<{ id: string; issue: string }> = [];
  for (const o of outcomes) {
    if (o.kind !== 'created' && o.kind !== 'commented' && o.kind !== 'noop') continue;
    if (o.red.status !== 'incubating' && o.red.status !== 'advisory') continue;
    // A harness or package issue on GitHub is not linked from targets.toml.
    if (!/^BT-\d+$/.test(o.issue.identifier) && !repos.some((r) => o.issue.identifier.startsWith(`${r}#`))) continue;
    if (!isOpenState(o.issue.stateType)) continue;
    if (listed.get(o.red.test)?.has(o.issue.identifier)) continue;
    const key = `${o.red.test}\u0000${o.issue.identifier}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: o.red.test, issue: o.issue.identifier });
  }
  return out;
}

// ───────────────────────────── targets.toml link ─────────────────────────────

/**
 * Link a Bug from an incubating test's `[[test]]` block (`issues = ["BT-1"]`),
 * keeping every comment and ignoring a link that is already there.
 */
export function linkIssues(targetsText: string, links: Array<{ id: string; issue: string }>): string {
  const lines = targetsText.split('\n');
  const idOf = (l: string): string | null => {
    const m = /^\s*id\s*=\s*("(?:[^"\\]|\\.)*")/.exec(l);
    return m ? (JSON.parse(m[1]!) as string) : null;
  };
  for (const { id, issue } of links) {
    const start = lines.findIndex((l, i) => l.trim() === '[[test]]' && idOf(lines.slice(i + 1).find((x) => idOf(x) !== null || /^\s*\[/.test(x)) ?? '') === id);
    if (start < 0) throw new Error(`targets.toml: no [[test]] block with id = ${JSON.stringify(id)}`);
    let end = start + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
    // The next block's leading comments and blank lines are not ours.
    while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1]!)) end--;
    const at = lines.slice(start, end).findIndex((l) => /^\s*issues\s*=/.test(l));
    if (at >= 0) {
      const existing = [...lines[start + at]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
      if (existing.includes(issue)) continue;
      lines[start + at] = `issues = [${[...existing, issue].map((x) => JSON.stringify(x)).join(', ')}]`;
    } else {
      lines.splice(end, 0, `issues = [${JSON.stringify(issue)}]`);
    }
  }
  return lines.join('\n');
}

/**
 * Replace issue numbers in every `issues = [...]` of targets.toml (BT-7559): `numbers` says which
 * issue a moved one is now. Everything else, comments included, stays as it is.
 */
export function renumberLinks(targetsText: string, numbers: ReadonlyMap<string, string>): string {
  return targetsText
    .split('\n')
    .map((l) => {
      const m = /^(\s*issues\s*=\s*\[)([^\]]*)(\].*)$/.exec(l);
      if (!m) return l;
      const old = [...m[2]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
      if (!old.some((x) => numbers.has(x))) return l;
      return `${m[1]}${[...new Set(old.map((x) => numbers.get(x) ?? x))].map((x) => JSON.stringify(x)).join(', ')}${m[3]}`;
    })
    .join('\n');
}

/** A run that failed without any leg reporting (a job died before its report was uploaded). */
export function runFailureRed(attempt: number): Red {
  return makeRed({ target: 'linux-x86_64', otp: 'min' }, attempt, {
    test: 'gate::no leg reported',
    step: '',
    errorMessage: 'the gate run failed before any leg uploaded a report',
    cls: 'infra',
    status: 'leg',
  });
}

/**
 * Post the analysis agent's note on the open Bug of each fingerprint, once per run.
 * The note is derived from untrusted logs, so it is labelled and capped.
 */
export async function postAnalyses(trackers: LinearClient | LinearClient[], notes: Array<{ fingerprint: string; text: string }>, runId: number): Promise<Array<{ fingerprint: string; posted: boolean }>> {
  const out: Array<{ fingerprint: string; posted: boolean }> = [];
  for (const n of notes) {
    // The Bug lives in Linear, or (harness and owner notifications) in a GitHub repo: try each.
    let linear: LinearClient | undefined;
    let issue: LinearIssue | null = null;
    for (const t of Array.isArray(trackers) ? trackers : [trackers]) {
      try {
        issue = await t.findOpenByToken(fpToken(n.fingerprint));
      } catch {
        issue = null; // one tracker's outage must not cost the others' notes
      }
      if (issue) {
        linear = t;
        break;
      }
    }
    const token = `uat-analysis-${runId}-${n.fingerprint}`;
    let seen = true;
    try {
      seen = !linear || !issue || (await linear.hasComment(issue.id, token));
    } catch {
      seen = true;
    }
    if (!linear || !issue || seen) {
      out.push({ fingerprint: n.fingerprint, posted: false });
      continue;
    }
    await linear.addComment(issue.id, `Automated analysis (written by an agent from untrusted logs; verify before acting):\n\n${sealed(n.text.trim().slice(0, 6000))}\n\n${token}`);
    out.push({ fingerprint: n.fingerprint, posted: true });
  }
  return out;
}

/**
 * A leg artifact triage could not read as data (BT-5717): not a regular file, too large, or not
 * the shape a leg writes. It is never silently dropped; it is uat's own problem (`harness`),
 * filed in this repository, since a gate leg should never write one.
 */
export function malformedLegRed(name: string, attempt: number, reason: string): Red {
  const m = /^report-(linux-x86_64|macos-arm64|macos-x86_64|windows-x86_64)-/.exec(name);
  const target = m ? TargetNameSchema.parse(m[1]) : 'linux-x86_64';
  return makeRed({ target, otp: 'min' }, attempt, { test: 'gate::malformed leg artifact', step: '', errorMessage: `${name}: ${reason}`, cls: 'harness', status: 'leg' });
}

/** Reds a leg reports that are not a test: a blocking test that never ran. */
export function legProblemReds(leg: Leg & { blocking_not_run?: string[] }, attempt: number): Red[] {
  return (leg.blocking_not_run ?? []).map((id) =>
    makeRed(leg, attempt, { test: id, step: '', errorMessage: 'blocking test did not run (skipped, renamed or removed)', cls: 'harness', status: 'blocking' }),
  );
}

export interface JobRow {
  name: string;
  conclusion: string | null;
}

/**
 * A gate job that failed but left no report (it timed out, or the runner died): the
 * legs' own reports cannot say so, the job list can. `reported` is the names of the
 * `report-*` artifacts of this attempt, `report-<target>-otp<major>-<shard>-<attempt>`.
 */
export function missingLegReds(jobs: JobRow[], reported: string[], attempt: number): Red[] {
  const out: Red[] = [];
  for (const j of jobs) {
    if (!['failure', 'timed_out'].includes(j.conclusion ?? '')) continue;
    // A leg of a reusable workflow (fast-set.yml) is listed as `<caller job> / <leg name>`.
    const m = /^(?:.+ \/ )?(\S+) · OTP (\d+)(?: · (\d+)\/\d+)?$/.exec(j.name);
    const target = m && TargetNameSchema.safeParse(m[1]);
    if (!m || !target || !target.success) continue; // resolve / result jobs
    if (reported.includes(`report-${m[1]}-otp${m[2]}-${m[3] ?? '1'}-${attempt}`)) continue;
    out.push(makeRed({ target: target.data, otp: 'min' }, attempt, { test: 'gate::leg produced no report', step: '', errorMessage: `leg "${j.name}" ${j.conclusion} without a report`, cls: 'infra', status: 'leg' }));
  }
  return out;
}

/**
 * A leg-level red (a crash, a missing report) is cured by a later attempt that re-ran the
 * leg without it. Test reds are not dropped here: `markFlaky` judges those.
 */
export function dropCuredLegReds(reds: Red[], reran: (r: Red) => boolean): Red[] {
  return reds.filter(
    (r) =>
      r.status !== 'leg' ||
      !reran(r) ||
      reds.some((x) => x.attempt > r.attempt && x.target === r.target && x.otp === r.otp && x.fingerprint === r.fingerprint),
  );
}
