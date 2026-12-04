// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Failure classes (ADR 0154 § 11, BT-5309). Every red carries exactly one. A test or
 * step sets it when it can tell, by pushing a `failure-class` annotation; otherwise it
 * is `toolchain`, the default: the toolchain is assumed wrong until shown otherwise
 * (CLAUDE.md rule 1).
 *
 *   toolchain    the released toolchain misbehaves (the default)
 *   performance  a perf threshold was missed
 *   security     a security finding (filed minimally; details go through private reporting)
 *   downstream   a downstream package broke against the release
 *   docs         the published docs disagree with the toolchain
 *   infra        the runner, network or a dependency failed, not the toolchain
 *   superseded   the release moved on mid-run; files nothing
 *   harness      the harness itself is wrong (unlisted test, bad annotation, crashed worker)
 */
export const FAILURE_CLASSES = [
  'toolchain',
  'performance',
  'security',
  'downstream',
  'docs',
  'infra',
  'superseded',
  'harness',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const DEFAULT_CLASS: FailureClass = 'toolchain';

/** Classes whose Bug may link the released artifact. `security` never does. */
export const PUBLIC_CLASSES: ReadonlySet<FailureClass> = new Set(['toolchain', 'performance', 'downstream', 'docs', 'harness']);

export const FAILURE_CLASS_ANNOTATION = 'failure-class';

export interface Annotation {
  type: string;
  description?: string;
}

export function isFailureClass(v: unknown): v is FailureClass {
  return typeof v === 'string' && (FAILURE_CLASSES as readonly string[]).includes(v);
}

/**
 * Mark the running test (or, from inside a step, the test it is in) with a class:
 * `annotateFailureClass(test.info(), 'performance')`. The last annotation wins, so a
 * step that learns more can refine an earlier guess.
 */
export function annotateFailureClass(info: { annotations: Annotation[] }, cls: FailureClass): void {
  info.annotations.push({ type: FAILURE_CLASS_ANNOTATION, description: cls });
}

/**
 * The class of a red. No annotation is `toolchain`. An annotation naming an unknown
 * class is a harness bug (a typo must not silently become `toolchain` or hide a red).
 */
export function classify(annotations: Annotation[] | undefined): FailureClass {
  const marks = (annotations ?? []).filter((a) => a.type === FAILURE_CLASS_ANNOTATION);
  const last = marks.at(-1);
  if (!last) return DEFAULT_CLASS;
  return isFailureClass(last.description) ? last.description : 'harness';
}

/** A `downstream` red: the package repository (`owner/name`) its issue is filed in. */
export function annotateDownstream(info: { annotations: Annotation[] }, repo: string): void {
  annotateFailureClass(info, 'downstream');
  info.annotations.push({ type: 'downstream-repo', description: repo });
}

export const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * The first error line, made stable across runs so one defect keeps one fingerprint:
 * ANSI stripped, temp paths, hex ids and digit runs (pids, ports, durations, counters)
 * replaced by placeholders. Versions are digits too, so the same bug on two releases
 * is one fingerprint on purpose.
 */
export function normaliseError(message: string | undefined): string {
  const first =
    (message ?? '')
      .replace(ANSI, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  return first
    .replace(/(?:[A-Za-z]:)?[\\/](?:tmp|var[\\/]folders|Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp|home[\\/]runner[\\/]work)[^\s'"`)]*/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

/**
 * Run `fn`, which PROVISIONS something a test needs (an OTP, a version manager) rather
 * than exercising the toolchain, and class the test `infra` if it fails (BT-5450): a
 * runner that cannot install a fixture is not a toolchain regression. The error is
 * rethrown unchanged, so the red still files and the assertion inside `fn` still decides.
 */
export async function provisioning<T>(info: { annotations: Annotation[] }, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    annotateFailureClass(info, 'infra');
    throw e;
  }
}

/**
 * A red found AFTER a test was classed `superseded` (BT-5499) is its own finding, so it
 * must not inherit a class that files nothing. Re-class the test as `cls` (default
 * `toolchain`), but ONLY when its current class is `superseded`: every other class keeps
 * the usual last-wins rule. The checked teardown (lib/index.ts) calls it when its leak
 * check goes red.
 */
export function reclassAfterSuperseded(info: { annotations: Annotation[] }, cls: FailureClass = DEFAULT_CLASS): void {
  if (classify(info.annotations) === 'superseded') annotateFailureClass(info, cls);
}
