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
 * (toolchain reds); the open Bug with this fingerprint; the open Bug for this test and class
 * (another leg or error line). Each comment carries `uat-run-<run>-<attempt>-<fingerprint>`,
 * so triaging the same run again is a no-op.
 */
import { createHash } from 'node:crypto';
import { TargetName as TargetNameSchema, type TargetName } from '../schemas/index.ts';
import { PUBLIC_CLASSES, classify, normaliseError, type Annotation, type FailureClass } from './classify.ts';
import { GLOBAL_TIMEOUT_ERROR } from './gate-result.ts';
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
      results?: Array<{ status?: string; error?: { message?: string }; errors?: Array<{ message?: string }>; steps?: DetailedStep[] }>;
    }>;
  }>;
  suites?: DetailedSuite[];
}
interface DetailedStep {
  title: string;
  error?: { message?: string };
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
}

export function layerOf(testId: string): string {
  return testId.split('::')[0]!.split('/')[0]! || 'unknown';
}

export function fingerprint(parts: { layer: string; test: string; step: string; target: string; otp: string; error: string }): string {
  const h = createHash('sha256');
  h.update(JSON.stringify([parts.layer, parts.test, parts.step, parts.target, parts.otp, parts.error]));
  return h.digest('hex').slice(0, 16);
}

function failingStep(steps: DetailedStep[] | undefined): DetailedStep | undefined {
  for (const s of steps ?? []) {
    const inner = failingStep(s.steps);
    if (inner) return inner;
    if (s.error) return s;
  }
  return undefined;
}

function makeRed(leg: Leg, attempt: number, base: Omit<Red, 'fingerprint' | 'layer' | 'error' | 'errorRaw' | 'detail' | keyof Leg | 'attempt'> & { errorMessage?: string }): Red {
  const { errorMessage, ...rest } = base;
  const error = normaliseError(errorMessage);
  const errorRaw =
    (errorMessage ?? '')
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l) ?? '';
  const layer = layerOf(rest.test);
  return {
    ...rest,
    ...leg,
    attempt,
    layer,
    error,
    errorRaw: errorRaw.slice(0, 300),
    detail: (errorMessage ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').slice(0, 3000),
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
        const stepFail = failingStep(result?.steps);
        const message = stepFail?.error?.message ?? result?.error?.message ?? result?.errors?.[0]?.message;
        const pkg = t.annotations?.findLast((a) => a.type === 'downstream-repo')?.description;
        const made = (
          makeRed(leg, attempt, {
            test: id,
            step: stepFail?.title ?? '',
            errorMessage: message,
            cls: entry ? classify(t.annotations) : 'harness',
            status: entry ? statusOn(entry, leg.target) : 'unlisted',
            ...(entry?.issues.length ? { linked: [...entry.issues] } : {}),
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
  runUrl: string;
  /** Where the released artifacts live, for the public artifact link. */
  releaseRepo: string;
  /** What the leg for `target` installed (null when no leg reported it). */
  toolchain: (target: TargetName) => ToolchainFacts | null;
  /**
   * The Linear priority this run's Bugs get at least (lower is more urgent): 2 for a
   * Post-promotion run, whose red means users already install a broken release
   * (BT-5314). Unset: 3, and `security` is always 2.
   */
  priority?: number;
}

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
export function planTriage(reds: Array<Red & { flaky: boolean }>, ctx: Pick<RunContext, 'attempt'>): Action[] {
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
  if (infra.length) out.unshift({ kind: 'rerun', reds: infra });
  return out;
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
}
/** An issue looked up by identifier: its state and, for a Duplicate, the issue it duplicates. */
export interface IssueState {
  issue: LinearIssue;
  /** Linear's state type; `unknown` when it could not be checked (a dry run without a key). */
  stateType: string;
  stateName: string;
  duplicateOf?: string | null;
}
export interface NewIssue {
  title: string;
  description: string;
  labels: string[];
  priority: number;
}
export interface LinearClient {
  /** The OPEN `BT` issue whose description carries `token`, if any (Done, Canceled and Duplicate are closed). */
  findOpenByToken(token: string): Promise<LinearIssue | null>;
  /** One issue by identifier (`BT-123`), or null when it does not exist. Linear only (BT-5449). */
  getIssue?(identifier: string): Promise<IssueState | null>;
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

/** Where a red is filed (ADR 0154 § 11): Linear BT, or a GitHub repository. */
export type Destination = { where: 'linear' } | { where: 'github'; repo: string; role: 'harness' | 'owner' | 'package' };

export function destinationOf(red: Red, kind: 'file' | 'notify', ctx: Pick<RunContext, 'repo'>): Destination {
  if (kind === 'notify') return { where: 'github', repo: ctx.repo, role: 'owner' }; // infra: nothing in BT; the owner is told here
  if (red.cls === 'harness') return { where: 'github', repo: ctx.repo, role: 'harness' }; // uat's own bug
  if (red.cls === 'downstream' && red.repo) return { where: 'github', repo: red.repo, role: 'package' };
  return { where: 'linear' };
}

export const GITHUB_LABEL = 'uat-triage';

export function labelsFor(red: Red & { flaky: boolean }, dest: Destination = { where: 'linear' }): string[] {
  const flaky = red.flaky ? ['flaky'] : [];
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
  const tc = ctx.toolchain(red.target);
  const sel = tc?.tag ?? tc?.version ?? 'latest';
  const [file = '', path = ''] = red.test.split('::');
  const leaf = (path.split(' › ').at(-1) ?? path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  return `BEAMTALK_UAT_VERSION=${sel} npm run uat -- ${quote(`tests/${file}`)} -g ${quote(leaf)}`;
}

function assetUrl(t: ToolchainFacts | null, ctx: RunContext): string | null {
  return t?.asset && t.tag ? `https://github.com/${ctx.releaseRepo}/releases/download/${encodeURIComponent(t.tag)}/${encodeURIComponent(t.asset)}` : null;
}

export function bodyFor(red: Red & { flaky: boolean }, ctx: RunContext, kind: 'file' | 'notify', related: string[] = [], regressedFrom: string[] = []): string {
  const t = ctx.toolchain(red.target);
  const lines = [
    `Surfaced by beamtalk-uat (ADR 0154 § 11). Filed by triage.yml; do not weaken the test (CLAUDE.md rule 2).`,
    ``,
    `- Fingerprint: \`${fpToken(red.fingerprint)}\`, test \`${testToken(red.test, red.cls)}\``,
    `- Failure class: \`${red.cls}\`${red.flaky ? ' (flaky: red, then green on a rerun of the same run)' : ''}`,
    `- Test: \`${red.test}\`${red.step ? `, step \`${red.step}\`` : ''}`,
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
    lines.push(``, `First error line:`, ``, '```', red.errorRaw || '(none)', '```', ``, `Repro:`, ``, '```', reproFor(red, ctx), '```');
  } else {
    lines.push(``, `Details withheld: this is a security-class red. Report privately; see the run for the log.`);
  }
  for (const r of related) lines.push(`- Related: ${r}`);
  if (regressedFrom.length)
    lines.push(``, `Regression: every issue targets.toml links for this test is closed or missing (${regressedFrom.join(', ')}), so this is filed again (BT-5449).`);
  if (kind === 'notify') lines.push(``, `An \`infra\` red survived its one re-run, so the owner is notified here.`);
  if (red.status === 'incubating') lines.push(``, `This test is \`incubating\`, so it does not fail the gate; the Bug is linked from targets.toml.`);
  if (red.status === 'advisory') lines.push(``, `This test is \`advisory\` (ADR 0154 § 10: it never blocks and never graduates); the Bug is linked from targets.toml.`);
  return lines.join('\n');
}

export type Outcome =
  | { kind: 'created'; red: Red; issue: LinearIssue }
  /** `via`: which match absorbed the red (BT-5449); absent for an outcome made before it. */
  | { kind: 'commented'; red: Red; issue: LinearIssue; via?: 'linked' | 'fingerprint' | 'test' }
  | { kind: 'noop'; red: Red; issue: LinearIssue; via?: 'linked' | 'fingerprint' | 'test' }
  | { kind: 'skipped'; red: Red; reason: string }
  | { kind: 'rerun'; reds: Red[] }
  /** Linear refused this one; the rest of the plan still ran. */
  | { kind: 'error'; red: Red; message: string };

/**
 * Where a red goes (BT-5449), without writing anything:
 *  1. an OPEN issue the test's targets.toml entry links (a Duplicate followed to the issue it
 *     duplicates): comment there. Every link closed is a regression: file, naming them;
 *  2. the open Bug with this exact fingerprint (an exact repeat): comment;
 *  3. the open Bug for this test (`uat-test-`: another leg or another error line): comment;
 *  4. else create one.
 * Links are followed only for a Bug filed in Linear (`kind: 'file'`, a Linear tracker).
 */
export type Decision =
  | { kind: 'comment'; issue: LinearIssue; via: 'linked' | 'fingerprint' | 'test'; from?: string; regressedFrom: string[] }
  | { kind: 'create'; regressedFrom: string[] };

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
 * Whether a red may be absorbed by an issue its test links. Only the default class: a
 * `security` red must get its own priority-2 Bug, a `performance` one its label, `docs` its
 * area (CLAUDE.md § Filing a Bug), and a linked Bug is a toolchain Bug. Not in a run with a
 * priority floor (Post-promotion, BT-5314): users already have that release, so its red is
 * filed at priority 2 rather than folded into a lower-priority Bug.
 */
export function followsLinks(red: Pick<Red, 'cls'>, ctx: Pick<RunContext, 'priority'>): boolean {
  return red.cls === 'toolchain' && ctx.priority === undefined;
}

/** The first OPEN issue among `ids`, following Duplicates; else what each closed one was. */
export async function resolveLinked(tracker: LinearClient, ids: string[]): Promise<{ open: { issue: LinearIssue; from: string; checked: boolean } | null; closed: string[] }> {
  const closed: string[] = [];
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
      if (isOpenState(st.stateType)) return { open: { issue: { ...st.issue, stateType: st.stateType }, from: id, checked: st.stateType !== 'unknown' }, closed };
      const next = st.duplicateOf;
      if (next && !seen.has(next) && hop < MAX_DUPLICATE_HOPS) {
        cur = next;
        continue;
      }
      closed.push(cur === id ? `${id} (${st.stateName})` : `${id} (Duplicate of ${cur}, ${st.stateName})`);
      break;
    }
  }
  return { open: null, closed };
}

export async function decide(tracker: LinearClient, red: Red, kind: 'file' | 'notify', dest: Destination = { where: 'linear' }, ctx: Pick<RunContext, 'priority'> = {}): Promise<Decision> {
  let regressedFrom: string[] = [];
  const linked = dest.where === 'linear' && kind === 'file' && tracker.getIssue && followsLinks(red, ctx) ? (red.linked ?? []) : [];
  if (linked.length) {
    const r = await resolveLinked(tracker, linked);
    if (r.open) return { kind: 'comment', issue: r.open.issue, via: 'linked', from: r.open.from, regressedFrom };
    regressedFrom = r.closed;
  }
  const exact = await tracker.findOpenByToken(fpToken(red.fingerprint));
  if (exact) return { kind: 'comment', issue: exact, via: 'fingerprint', regressedFrom };
  // A Post-promotion run (a priority floor) files rather than joining a lower-priority Bug.
  const sameTest = matchesByTest(red) && ctx.priority === undefined ? await tracker.findOpenByToken(testToken(red.test, red.cls)) : null;
  if (sameTest) return { kind: 'comment', issue: sameTest, via: 'test', regressedFrom };
  return { kind: 'create', regressedFrom };
}

/** One line for a dry run: what triage would do with this red. */
export function describeDecision(d: Decision, kind: 'file' | 'notify'): string {
  const regressed = d.regressedFrom.length ? ` (regressed: linked ${d.regressedFrom.join(', ')})` : '';
  if (d.kind === 'create') return `${kind === 'file' ? 'file a Bug' : 'notify the owner'}${regressed}`;
  const why = { linked: `linked from targets.toml${d.from && d.from !== d.issue.identifier ? ` as ${d.from}` : ''}`, fingerprint: 'same fingerprint', test: 'same test, another leg or error' }[d.via];
  return `comment on ${d.issue.identifier} (${why}${d.issue.stateType === 'unknown' ? '; state not checked' : ''})`;
}

/** The comment a repeat leaves. A security red names neither the test, the step nor the error. */
export function commentFor(red: Red & { flaky: boolean }, ctx: RunContext, d: Extract<Decision, { kind: 'comment' }>): string {
  const tc = ctx.toolchain(red.target);
  const lines = [
    `Still red${red.flaky ? ' (flaky: it passed on a later attempt of this run)' : ''}: ${ctx.runUrl} (attempt ${ctx.attempt}).`,
    `- Leg: \`${red.target}\`, OTP \`${red.otp}\`; channel \`${tc?.channel ?? 'unknown'}\`, version \`${tc?.version ?? 'unknown'}\`, sha256 \`${tc?.sha256 ?? 'unknown'}\``,
  ];
  if (d.regressedFrom.length) lines.push(`- Regression: every issue targets.toml links for this test is closed or missing (${d.regressedFrom.join(', ')}).`);
  if (red.cls === 'security') lines.push(`- Details withheld: a security-class red.`);
  else {
    if (d.via !== 'fingerprint') lines.push(`- Test: \`${red.test}\`${red.step ? `, step \`${red.step}\`` : ''}${d.via === 'linked' ? ' (this issue is linked from its targets.toml entry)' : ''}`);
    lines.push(`- First error line: \`${(red.errorRaw || red.error || '(none)').replaceAll('`', "'")}\``);
  }
  lines.push(``, runToken(ctx, red));
  return lines.join('\n');
}

/** Create the Bug, or comment on the open one (linked, same fingerprint or same test); never twice for the same run. */
export async function fileRed(linear: LinearClient, red: Red & { flaky: boolean }, ctx: RunContext, kind: 'file' | 'notify', dest: Destination = { where: 'linear' }, related: string[] = []): Promise<Outcome> {
  const d = await decide(linear, red, kind, dest, ctx);
  if (d.kind === 'create') {
    const issue = await linear.createIssue({
      title: titleFor(red, kind),
      description: `${bodyFor(red, ctx, kind, related, d.regressedFrom)}\n\n${runToken(ctx, red)}`,
      labels: labelsFor(red, dest),
      priority: priorityFor(red, ctx),
    });
    return { kind: 'created', red, issue };
  }
  const open = d.issue;
  const rt = runToken(ctx, red);
  if (open.description?.includes(rt) || (await linear.hasComment(open.id, rt))) return { kind: 'noop', red, issue: open, via: d.via };
  await linear.addComment(open.id, commentFor(red, ctx, d));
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
 * `uat-fp-` token, which a Bug reached through a link or the same-test marker does not
 * carry, so a note would never be posted. An exact repeat (`fingerprint`) still gets one.
 */
export function skipsAnalysis(o: Outcome): boolean {
  return (o.kind === 'commented' || o.kind === 'noop') && (o.via === 'linked' || o.via === 'test');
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
 * package's repo with a BT Bug linking it (ADR 0154 § 11).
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
            if (dest.role === 'package') out.push(await fileRed(linear, a.red, ctx, a.kind, { where: 'linear' }, [`package issue NOT filed in ${dest.repo}: no GitHub token for it`]));
            else out.push({ kind: 'skipped', red: a.red, reason: `no GitHub tracker for ${dest.repo}` });
            continue;
          }
          const filed = await fileRed(gh, a.red, ctx, a.kind, dest);
          if (dest.role === 'package' && filed.kind !== 'skipped' && filed.kind !== 'rerun' && filed.kind !== 'error') {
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
 * `BT-n`, never one the test already lists, never a Duplicate or Canceled Bug, each once.
 */
export function linksFor(outcomes: Outcome[], targets: TargetsFile): Array<{ id: string; issue: string }> {
  const listed = new Map(targets.test.map((t) => [t.id, new Set(t.issues)]));
  const seen = new Set<string>();
  const out: Array<{ id: string; issue: string }> = [];
  for (const o of outcomes) {
    if (o.kind !== 'created' && o.kind !== 'commented' && o.kind !== 'noop') continue;
    if (o.red.status !== 'incubating' && o.red.status !== 'advisory') continue;
    if (!/^BT-\d+$/.test(o.issue.identifier)) continue; // GitHub-filed Bugs are not linked from targets.toml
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
    await linear.addComment(issue.id, `Automated analysis (written by an agent from untrusted logs; verify before acting):\n\n${n.text.trim().slice(0, 6000)}\n\n${token}`);
    out.push({ fingerprint: n.fingerprint, posted: true });
  }
  return out;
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
