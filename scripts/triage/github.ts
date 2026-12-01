// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Issue tracker for a GitHub repository, behind the same interface as Linear's: `harness`
// reds and the owner notification go to beamtalk-uat's issues, `downstream` reds to the
// package's repository (ADR 0154 § 11). Open issues are found by listing the `uat-triage`
// label, not by search, so a Bug just created is found at once.
import { GITHUB_LABEL, type CommitLookup, type LinearClient, type LinearIssue } from '../../lib/triage.ts';

export function githubTracker(repo: string, token: string, fetchImpl: typeof fetch = fetch): LinearClient {
  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
    });
    if (!res.ok) throw new Error(`GitHub ${repo}${path.split('?')[0]}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  const toIssue = (i: { number: number; html_url: string; body?: string | null }): LinearIssue => ({ id: String(i.number), identifier: `${repo}#${i.number}`, url: i.html_url, description: i.body ?? '' });
  return {
    async findOpenByToken(t) {
      for (let page = 1; page <= 10; page++) {
        const rows = await api<Array<{ number: number; html_url: string; body?: string | null; pull_request?: unknown }>>(`/issues?state=open&labels=${GITHUB_LABEL}&per_page=100&page=${page}`);
        const hit = rows.find((r) => !r.pull_request && r.body?.includes(t));
        if (hit) return toIssue(hit);
        if (rows.length < 100) break;
      }
      return null;
    },
    async createIssue(i) {
      return toIssue(await api(`/issues`, { method: 'POST', body: JSON.stringify({ title: i.title, body: i.description, labels: i.labels }) }));
    },
    async hasComment(id, t) {
      for (let page = 1; page <= 20; page++) {
        const rows = await api<Array<{ body?: string }>>(`/issues/${id}/comments?per_page=100&page=${page}`);
        if (rows.some((r) => r.body?.includes(t))) return true;
        if (rows.length < 100) break;
      }
      return false;
    },
    async addComment(id, body) {
      await api(`/issues/${id}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    },
  };
}

/** A commit-ish that may go in a URL path: a hex sha or a semver tag, never `..` or `/`. */
const REF = /^(?!.*\.\.)(?:[0-9a-f]{7,40}|v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/i;

/**
 * Read-only GitHub lookups for BT-5599 (is a linked issue's fix in the candidate?). They read
 * jamesc/beamtalk's public REST API: with the job's GITHUB_TOKEN when there is one, else
 * unauthenticated. No new secret.
 */
export function commitLookup(token: string | undefined, fetchImpl: typeof fetch = fetch): CommitLookup {
  async function get<T>(path: string): Promise<{ status: number; body: T | null }> {
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(`https://api.github.com/repos/${path}`, { headers });
    if (res.status === 404 || res.status === 422) return { status: res.status, body: null }; // an unknown commit or PR
    if (!res.ok) throw new Error(`GitHub ${path.split('?')[0]}: HTTP ${res.status}`);
    return { status: res.status, body: (await res.json()) as T };
  }
  const repoOk = (repo: string) => /^[\w.-]+\/[\w.-]+$/.test(repo);
  return {
    async mergeCommit(repo, number) {
      if (!repoOk(repo) || !Number.isInteger(number) || number <= 0) return null;
      const r = await get<{ merged_at?: string | null; merge_commit_sha?: string | null }>(`${repo}/pulls/${number}`);
      return r.body?.merged_at && r.body.merge_commit_sha ? r.body.merge_commit_sha : null;
    },
    async contains(repo, fix, candidate) {
      if (!repoOk(repo) || !REF.test(fix) || !REF.test(candidate)) return null;
      const r = await get<{ status?: string }>(`${repo}/compare/${fix}...${candidate}`);
      const s = r.body?.status;
      if (s === 'ahead' || s === 'identical') return true;
      if (s === 'behind' || s === 'diverged') return false;
      return null;
    },
    async commitDate(repo, ref) {
      if (!repoOk(repo) || !REF.test(ref)) return null;
      const r = await get<{ commit?: { committer?: { date?: string } } }>(`${repo}/commits/${ref}`);
      return r.body?.commit?.committer?.date ?? null;
    },
  };
}
