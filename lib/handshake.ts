// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * uat's half of the promotion handshake (ADR 0154 § 10 step 3, BT-5314).
 *
 * When a gate run dispatched by beamtalk (`beamtalk-artifact`) is decided, uat
 *   1. posts a `uat/<channel>/<version>` commit status on the payload's commit in
 *      jamesc/beamtalk: display only, beamtalk does not gate on it;
 *   2. for `channel: release` only, sends `repository_dispatch` `uat-gate` back to
 *      jamesc/beamtalk with {tag, sha, version, assets, ide_image, result, run_id}.
 *      beamtalk's promote.yml (BT-5315) verifies it and promotes only on `success`.
 * A superseded or skipped run sends nothing. A legacy `beamtalk-release` dispatch, a
 * manual run and the weekly run send nothing either: they are not candidates.
 *
 * Pure: the workflow does the HTTP with tokens read by name (scripts/handshake.ts).
 */
import { ArtifactPayload, UatGatePayload, type Channel } from '../schemas/index.ts';
import { RunResult } from './gate-result.ts';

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

export interface HandshakePlan {
  /** Why nothing is sent (set iff neither status nor dispatch is). */
  skip?: string;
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
const STATE: Record<RunResult, CommitStatus['state']> = { success: 'success', failure: 'failure', inconclusive: 'error' };

export function statusContext(channel: Channel, version: string): string {
  return `uat/${channel}/${version}`;
}

/**
 * What a decided run sends. `result` is the `result` job's output: success | failure |
 * inconclusive, or superseded | skipped (nothing decided). Anything else (the job died
 * before writing it) is reported as `inconclusive`: never `success`.
 */
export function planHandshake(ev: { eventName: string; action?: string; payload: unknown; result: string; runId: number }): HandshakePlan {
  if (ev.eventName !== 'repository_dispatch' || ev.action !== 'beamtalk-artifact') {
    return { skip: `not a beamtalk-artifact dispatch (${ev.eventName}${ev.action ? ` ${ev.action}` : ''}): nothing to hand back` };
  }
  if (ev.result === 'superseded' || ev.result === 'skipped') return { skip: `the run was ${ev.result}: nothing to hand back` };
  const p = ArtifactPayload.parse(ev.payload);
  const parsed = RunResult.safeParse(ev.result);
  const result: RunResult = parsed.success ? parsed.data : 'inconclusive';
  const plan: HandshakePlan = { sha: p.sha };
  if (STATUS_CHANNELS.includes(p.channel)) {
    plan.status = { context: statusContext(p.channel, p.version), state: STATE[result], description: DESCRIPTION[result] + (parsed.success ? '' : ' (no gate result)') };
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
