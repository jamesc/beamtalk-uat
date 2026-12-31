// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Which tracker triage talks to, by the switch (lib/issue-tracker.ts, BT-7559). At `linear`: the
// product's Bugs go to Linear, and GitHub's trackers are those for harness and package issues.
// At `github`: everything is an issue in the repository whose code changes, and Linear, while it
// has a key, only answers for the `BT-…` numbers that tests still link.
import { offlineTracker, type LinearClient } from '../../lib/triage.ts';
import { SECURITY_REPO } from '../../lib/issue-ref.ts';
import type { Tracker } from '../../lib/issue-tracker.ts';
import { githubTracker, withLinear } from './github.ts';
import { linearClient } from './linear.ts';

export const RELEASE_REPO = 'jamesc/beamtalk';

export interface Trackers {
  /** The product's tracker; one that knows nothing and refuses every write when there is no key for it. */
  main: LinearClient;
  /** The tracker of a repository; null without a token for it. */
  github: (repo: string) => LinearClient | null;
  /** Nothing may be written: the reason, for the log. Undefined: live. */
  dryBecause?: string;
}

type Env = Record<string, string | undefined>;

/**
 * Tokens by name: LINEAR_API_KEY; GH_TOKEN (the job's own, for `uatRepo`); ISSUES_TOKEN
 * (RELEASE_REPO); SECURITY_ISSUES_TOKEN (SECURITY_REPO); DOWNSTREAM_TOKEN (package repositories).
 */
export function trackersFor(tracker: Tracker, uatRepo: string, env: Env, fetchImpl: typeof fetch = fetch): Trackers {
  const linear = env.LINEAR_API_KEY ? linearClient(env.LINEAR_API_KEY, fetchImpl) : null;
  const is = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  // One tracker per repository for the whole run: it keeps two writes a second apart.
  const once = (make: (r: string) => LinearClient | null) => {
    const made = new Map<string, LinearClient | null>();
    return (r: string): LinearClient | null => {
      const key = r.toLowerCase();
      if (!made.has(key)) made.set(key, make(r));
      return made.get(key)!;
    };
  };
  if (tracker === 'linear') {
    const github = once((r) => {
      const token = is(r, uatRepo) ? env.GH_TOKEN : env.DOWNSTREAM_TOKEN;
      return token ? githubTracker(r, token, { fetchImpl, trustAll: true }) : null;
    });
    return { main: linear ?? offlineTracker(), github, dryBecause: linear ? undefined : 'LINEAR_API_KEY is not set' };
  }
  const tokenFor = (r: string): string | undefined =>
    (is(r, uatRepo) ? env.GH_TOKEN : is(r, RELEASE_REPO) ? env.ISSUES_TOKEN : is(r, SECURITY_REPO) ? env.SECURITY_ISSUES_TOKEN : env.DOWNSTREAM_TOKEN) || undefined;
  // A linked issue elsewhere: read with its own token, or with none. A package's token stays with its package.
  const linkedToken = (r: string) => ([uatRepo, RELEASE_REPO, SECURITY_REPO].some((x) => is(r, x)) ? tokenFor(r) : undefined);
  const github = once((r) => {
    const token = tokenFor(r);
    if (!token) return null;
    const t = githubTracker(r, token, { fetchImpl, tokenFor: linkedToken, privateOnly: is(r, SECURITY_REPO), personal: !is(r, uatRepo) });
    return is(r, RELEASE_REPO) ? withLinear(t, linear) : t;
  });
  const anyToken = [env.GH_TOKEN, env.ISSUES_TOKEN, env.SECURITY_ISSUES_TOKEN].some(Boolean);
  return { main: github(RELEASE_REPO) ?? offlineTracker(), github, dryBecause: anyToken ? undefined : 'no token for GitHub issues is set' };
}
