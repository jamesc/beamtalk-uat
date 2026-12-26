// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * uat's half of the promotion handshake (ADR 0154 § 10 step 3, BT-5314).
 *
 * When a gate run dispatched by beamtalk (`beamtalk-artifact`) has COMPLETED, uat
 * (handshake.yml, on workflow_run, so promote.yml can verify the run's conclusion)
 *   1. posts a `uat/<channel>/<version>` commit status on the payload's commit in
 *      jamesc/beamtalk: display only, beamtalk does not gate on it;
 *   2. for `channel: release` only, sends `repository_dispatch` `uat-gate` back to
 *      jamesc/beamtalk with {tag, sha, version, assets, ide_image, result, run_id}.
 *      beamtalk's promote.yml (BT-5315) verifies it and promotes only on `success`.
 * A superseded or skipped run sends nothing. A manual run and the weekly run send nothing
 * either: they are not candidates.
 *
 * A release candidate's result also folds in its security verdict, tied to it by the payload's `sha`
 * (BT-5433, lib/security-tie.ts): absent results are a `failure` whatever the tests' status (owner
 * decision 2026-12-26, BT-7006), and a red is one once the test is `blocking`. When they arrive after the candidate's run completed, handshake.yml plans
 * the candidate's handshake again with them and sends a fresh `uat-gate`.
 *
 * Pure: the workflow does the HTTP with tokens read by name (scripts/handshake.ts).
 */
import { z } from 'zod';
import { ArtifactPayload, UatGatePayload, type Channel } from '../schemas/index.ts';
import { RunResult } from './gate-result.ts';
import { combineResults, SecurityDispatch, type SecurityGate } from './security-results.ts';

/**
 * Channels whose gate runs post a `uat/<channel>/<version>` status. Not `edge`: the edge
 * channel's `uat/edge/<version>` context belongs to edge-hourly.yml (its J9 verdict), and
 * two writers on one context would overwrite each other.
 */
export const STATUS_CHANNELS: readonly Channel[] = ['release', 'nightly'];

/** The dispatch event type beamtalk's promote.yml listens for. */
export const UAT_GATE_EVENT = 'uat-gate';

export interface CommitStatus {
  context: string;
  state: 'success' | 'failure' | 'error';
  description: string;
}

/** What the Gate run's `result` job records for handshake.yml (`handshake-input-<attempt>`). */
export const HandshakeInput = z.object({
  event_name: z.string(),
  action: z.string(),
  result: z.string(),
  payload: z.unknown(),
  /** How the job that starts the private security run ended; absent in an input from before BT-7006. */
  security_dispatch: SecurityDispatch.optional().catch('unknown'),
});
export type HandshakeInput = z.infer<typeof HandshakeInput>;

export interface HandshakePlan {
  /** Why nothing is sent (set iff neither status nor dispatch is). */
  skip?: string;
  /** Set with `skip` when the input itself is bad: the workflow fails loudly. */
  error?: string;
  /** Why the sent result differs from the recorded one. */
  note?: string;
  /** The commit in jamesc/beamtalk the status goes on (the payload's `sha`). */
  sha?: string;
  status?: CommitStatus;
  dispatch?: { event_type: typeof UAT_GATE_EVENT; client_payload: UatGatePayload };
}

const DESCRIPTION: Record<RunResult, string> = {
  success: 'UAT gate passed: every blocking test is green',
  failure: 'UAT gate failed: a blocking test is red',
  inconclusive: 'UAT gate inconclusive (infra): re-run pending',
};
const NOT_RUN_DESCRIPTION = 'UAT gate failed: no security results for this candidate';
const STATE: Record<RunResult, CommitStatus['state']> = { success: 'success', failure: 'failure', inconclusive: 'error' };

export function statusContext(channel: Channel, version: string): string {
  return `uat/${channel}/${version}`;
}

/**
 * What a completed run sends. `result` is the `result` job's output: success | failure |
 * inconclusive, or superseded | skipped (nothing decided). Anything else (the job died
 * before writing it) is reported as `inconclusive`: never `success`. `runConclusion` is the
 * Gate run's conclusion: `success` is sent only for a run that concluded `success` (what
 * promote.yml checks), so a run that failed outside the verdict is `inconclusive`.
 */
export function planHandshake(ev: {
  eventName: string;
  action?: string;
  payload: unknown;
  result: string;
  runId: number;
  runConclusion: string;
  /** The candidate's security verdict (lib/security-results.ts securityGate); release only. */
  security?: SecurityGate;
}): HandshakePlan {
  if (ev.eventName !== 'repository_dispatch' || ev.action !== 'beamtalk-artifact') {
    return { skip: `not a beamtalk-artifact dispatch (${ev.eventName}${ev.action ? ` ${ev.action}` : ''}): nothing to hand back` };
  }
  if (ev.result === 'superseded' || ev.result === 'skipped') return { skip: `the run was ${ev.result}: nothing to hand back` };
  if (!['success', 'failure'].includes(ev.runConclusion)) return { skip: `the run concluded ${ev.runConclusion || 'unknown'}: nothing to hand back` };
  const pp = ArtifactPayload.safeParse(ev.payload);
  if (!pp.success) {
    const why = `the beamtalk-artifact payload is malformed, so there is no commit to report on: ${pp.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`;
    return { skip: why, error: why };
  }
  const p = pp.data;
  const parsed = RunResult.safeParse(ev.result);
  let result: RunResult = parsed.success ? parsed.data : 'inconclusive';
  const plan: HandshakePlan = { sha: p.sha };
  if (!parsed.success) plan.note = `no gate result recorded (${JSON.stringify(ev.result)}): sent as inconclusive`;
  if (result === 'success' && ev.runConclusion !== 'success') {
    result = 'inconclusive';
    plan.note = `the gate result is success but the run concluded ${ev.runConclusion}: sent as inconclusive`;
  }
  if (p.channel === 'release' && ev.security?.gating) {
    const combined = combineResults(result, ev.security);
    if (combined !== result) plan.note = [plan.note, `the gate result is ${result}, but ${ev.security.why}: sent as ${combined}`].filter(Boolean).join('; ');
    result = combined;
  }
  if (STATUS_CHANNELS.includes(p.channel)) {
    plan.status = { context: statusContext(p.channel, p.version), state: STATE[result], description: p.channel === 'release' && ev.security?.notRun ? NOT_RUN_DESCRIPTION : DESCRIPTION[result] };
  }
  if (p.channel === 'release') {
    plan.dispatch = {
      event_type: UAT_GATE_EVENT,
      client_payload: UatGatePayload.parse({
        tag: p.tag,
        sha: p.sha,
        version: p.version,
        assets: p.assets,
        ide_image: p.ide_image ?? null,
        result,
        run_id: ev.runId,
      }),
    };
  }
  if (!plan.status && !plan.dispatch) return { skip: `channel ${p.channel}: no status and no dispatch` };
  return plan;
}

/** One artifact of a run, as `GET /actions/runs/{id}/artifacts` lists it. */
export interface RunArtifact {
  name: string;
  expired?: boolean;
}

/** GitHub's page size cap; a full page may have a successor. */
export const ARTIFACT_PAGE_SIZE = 100;
/** A run with more artifacts than this is an error, never "nothing to send". */
export const MAX_ARTIFACT_PAGES = 50;

/**
 * The newest `handshake-input-<n>` with n <= `attempt` across ALL pages of the run's
 * artifacts (BT-5385: one page of 100 missed it silently, so a `success` was never sent).
 * `undefined` when the run recorded none (not a candidate run). Throws if the listing does
 * not end within MAX_ARTIFACT_PAGES, so a truncated lookup is red, not quiet.
 */
export async function findHandshakeAttempt(
  fetchPage: (page: number) => Promise<RunArtifact[]>,
  attempt: number,
): Promise<number | undefined> {
  let best: number | undefined;
  for (let page = 1; page <= MAX_ARTIFACT_PAGES; page++) {
    const artifacts = await fetchPage(page);
    for (const a of artifacts) {
      const m = /^handshake-input-(\d+)$/.exec(a.name);
      if (!m || a.expired) continue;
      const n = Number(m[1]);
      if (n <= attempt && (best === undefined || n > best)) best = n;
    }
    if (artifacts.length < ARTIFACT_PAGE_SIZE) return best;
  }
  throw new Error(`the run lists more than ${MAX_ARTIFACT_PAGES * ARTIFACT_PAGE_SIZE} artifacts; refusing to guess that no handshake input exists`);
}
