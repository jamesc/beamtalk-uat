// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (BT-7559). The state of an issue that targets.toml links, read where the issue lives:
// `BT-1234` in Linear, `owner/repo#123` on GitHub. Reads only. For check-linked-issues.ts,
// check-incubation.ts and graduate.ts, so that the three can't differ.
import { parseIssueRef, SECURITY_REPO } from '../../lib/issue-ref.ts';
import type { IssueState } from '../../lib/triage.ts';
import { githubTracker } from '../triage/github.ts';
import { linearClient } from '../triage/linear.ts';

type Env = Record<string, string | undefined>;

/** The name of the token without which `id` can't be read; null when it can. */
export function missingToken(id: string, env: Env): string | null {
  const ref = parseIssueRef(id);
  if (!ref) return null;
  if (ref.where === 'linear') return env.LINEAR_API_KEY ? null : 'LINEAR_API_KEY';
  if (ref.repo === SECURITY_REPO) return env.SECURITY_ISSUES_TOKEN ? null : 'SECURITY_ISSUES_TOKEN';
  return env.GH_TOKEN ? null : 'GH_TOKEN';
}

/** Null: no such issue. It throws when the answer is not known (no token, an outage), so a check fails closed. */
export function issueLookup(env: Env, fetchImpl: typeof fetch = fetch): (id: string) => Promise<IssueState | null> {
  const linear = env.LINEAR_API_KEY ? linearClient(env.LINEAR_API_KEY, fetchImpl) : null;
  return async (id) => {
    const ref = parseIssueRef(id);
    if (!ref) return null;
    const missing = missingToken(id, env);
    if (missing) throw new Error(`${id} is linked from targets.toml and can't be read: ${missing} is not set`);
    if (ref.where === 'linear') return linear!.getIssue!(id);
    // The job's own token reads every public repository; the private one needs its own.
    const token = ref.repo === SECURITY_REPO ? env.SECURITY_ISSUES_TOKEN! : env.GH_TOKEN!;
    return githubTracker(ref.repo, token, { fetchImpl, tokenFor: (r) => (r === SECURITY_REPO ? env.SECURITY_ISSUES_TOKEN : env.GH_TOKEN) }).getIssue!(id);
  };
}

/**
 * Why a check does nothing at all: with the switch at `linear`, no key for Linear, as before
 * BT-7559 (a local run, a fork). At `github` there is no such way out: null.
 */
export const skipsWithoutKey = (tracker: 'linear' | 'github', env: Env): string | null => (tracker === 'linear' && !env.LINEAR_API_KEY ? 'LINEAR_API_KEY is not set' : null);
