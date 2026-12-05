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
import { writeFile } from 'node:fs/promises';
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

/**
 * The services outside the candidate that a gated test reaches (BT-5723, ADR 0154 § 11): a
 * failure to reach one is not the candidate's fault, so it is classed `infra` (one re-run, then
 * the owner is told; nothing is filed in BT). README § "External dependencies" lists each, with
 * the tests that use it; `tests/harness/external.test.ts` keeps the two in step.
 */
export const EXTERNAL_SERVICES = {
  'github-previous-release': 'GitHub: the assets of the release BEFORE the candidate (J8)',
  'registry-index': 'the live package registry index, github.com/jamesc/beamtalk-registry (J9)',
  'registry-network': 'the network under a `deps add` from the live registry (J3)',
  'vscode-download': 'the pinned VS Code download, update.code.visualstudio.com (editors)',
  ghcr: 'ghcr.io, for the candidate IDE image (J7)',
} as const;
export type ExternalService = keyof typeof EXTERNAL_SERVICES;

/** Class the test `infra` because `service` failed, and say which (an `external` annotation). */
export function externalFailure(info: { annotations: Annotation[] }, service: ExternalService): void {
  annotateFailureClass(info, 'infra');
  info.annotations.push({ type: 'external', description: service });
}

/**
 * Run `fn`, which only reaches `service` (it exercises nothing of the candidate), and class the
 * test `infra` if it fails. The error is rethrown unchanged: the red still happens.
 */
export async function external<T>(info: { annotations: Annotation[] }, service: ExternalService, fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    externalFailure(info, service);
    throw e;
  }
}

/**
 * Does a command's output say the NETWORK failed (a name that did not resolve, a connection
 * refused, reset or timed out, a rate limit, a 5xx), rather than the service answering? An HTTP
 * 4xx other than 408 and 429 is an answer (a package or asset that is not there), so it never
 * counts. Text alone cannot tell a broken CA store in the CANDIDATE from an outage: where the
 * candidate made the request, also check {@link hostReachable} from the harness.
 */
export function looksLikeNetworkFailure(text: string): boolean {
  if (/returned error: 4(?!08|29)\d\d|\b40[0-7] (?:Not Found|Forbidden|Unauthorized|Bad Request)\b/i.test(text)) return false;
  return /could not resolve host|temporary failure in name resolution|name or service not known|no such host|failed to connect to|connection (?:timed out|refused|reset)|operation timed out|i\/o timeout|network is unreachable|tls handshake timeout|early eof|the remote end hung up unexpectedly|toomanyrequests|returned error: (?:5\d\d|408|429)/i.test(text);
}

/** Can the harness itself reach `url` (any HTTP answer below 500 within `ms`)? */
export async function hostReachable(url: string, ms = 10_000): Promise<boolean> {
  return fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(ms) })
    .then((r) => r.status < 500)
    .catch(() => false);
}

/**
 * GET `url` to `dest` for an asset of a release that is NOT the candidate, aborted after `ms`.
 * No answer, a 5xx, a 408 or a 429 classes the test `infra` (`service` named); any other status
 * is an answer and keeps the default class. The error is thrown either way.
 */
export async function fetchExternalAsset(info: { annotations: Annotation[] }, service: ExternalService, url: string, dest: string, ms: number): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(ms) });
  } catch (e) {
    externalFailure(info, service);
    throw new Error(`GET ${url}: ${(e as Error).message}`, { cause: e });
  }
  if (!res.ok) {
    if (res.status >= 500 || res.status === 408 || res.status === 429) externalFailure(info, service);
    throw new Error(`GET ${url}: ${res.status}`);
  }
  try {
    await writeFile(dest, Buffer.from(await res.arrayBuffer()));
  } catch (e) {
    externalFailure(info, service); // a reset mid-body is the network
    throw e;
  }
}

/**
 * After a git command THE HARNESS ran (never the candidate) against `service` failed: class the
 * test `infra` when it timed out or its stderr says the network failed (DNS, connect, reset,
 * timeout, 5xx); anything else (a missing ref, a stale cache, a bad source) keeps the default
 * class. Returns whether it classed it. J9 uses it for its own clone/fetch of the registry index
 * only (tests/harness/external.test.ts checks that).
 */
export function externalGitFailure(
  info: { annotations: Annotation[] },
  service: ExternalService,
  r: { code: number | null; timedOut: boolean; stderr: string },
): boolean {
  if (r.code === 0 || !(r.timedOut || looksLikeNetworkFailure(r.stderr))) return false;
  externalFailure(info, service);
  return true;
}
