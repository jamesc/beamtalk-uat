// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Issue tracker for a GitHub repository, behind the same interface as Linear's: `harness`
// reds and the owner notification go to beamtalk-uat's issues, `downstream` reds to the
// package's repository (ADR 0154 § 11), and with the switch at `github` (lib/issue-tracker.ts,
// BT-7559) the product's reds to jamesc/beamtalk. Open issues are found by listing the
// `uat-triage` label, not by search, so a Bug just created is found at once.
//
// WHOSE WORDS COUNT. Anybody may open an issue or comment in a public repository. A token
// (`uat-fp-…`), a "fixed in <sha>" or a "Duplicate of #n" decides what triage does, so it counts
// only when somebody who may write there, or our own workflow, wrote it (`trusted`).
import { GITHUB_LABEL, type CommitLookup, type FixEvidence, type IssueState, type LinearClient, type LinearIssue } from '../../lib/triage.ts';
import { parseIssueRef } from '../../lib/issue-ref.ts';

/** The token our workflows' own `GITHUB_TOKEN` writes as. */
const WORKFLOW_BOT = 'github-actions[bot]';

interface Author {
  user?: { login: string; type?: string } | null;
  author_association?: string;
}

interface IssueRow extends Author {
  number: number;
  html_url: string;
  body?: string | null;
  state?: string;
  state_reason?: string | null;
  status?: { name?: string } | null;
  closed_at?: string | null;
  labels?: Array<{ name?: string } | string>;
  pull_request?: { merged_at?: string | null } | null;
  repository?: { full_name?: string };
}

/** The fields read of a timeline entry; which are there depends on `event`. */
interface TimelineRow extends Author {
  event?: string;
  body?: string;
  created_at?: string;
  commit_id?: string | null;
  commit_url?: string | null;
  source?: { issue?: IssueRow };
}

export interface GithubTrackerOptions {
  /** A token for issues of another repository than `repo` (a linked one); undefined: read without a token, write never. */
  tokenFor?: (repo: string) => string | undefined;
  /** Further bots whose words count: the App our token belongs to (`<slug>[bot]`). */
  bots?: readonly string[];
  /** Write only while the repository is private: security findings (BT-7559). */
  privateOnly?: boolean;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}

const PER_PAGE = 100;
/** Pages of an issue's timeline and comments read at most: 3000 entries. Past it the answer is unknown, never "no". */
const MAX_PAGES = 30;
/** GitHub asks for a second between two requests that create content (80 in a minute, 500 in an hour). */
const WRITE_PAUSE_MS = 1000;
const MAX_WAIT_S = 120;

export function githubTracker(repo: string, token: string, opts: GithubTrackerOptions | typeof fetch = {}): LinearClient {
  const o: GithubTrackerOptions = typeof opts === 'function' ? { fetchImpl: opts } : opts;
  const fetchImpl = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const bots = new Set([WORKFLOW_BOT, ...(o.bots ?? [])]);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const trusted = (a: Author): boolean => (a.user?.type === 'Bot' ? bots.has(a.user.login) : a.author_association === 'OWNER' || a.author_association === 'COLLABORATOR');
  let wrote = false;

  async function request(inRepo: string, path: string, init: RequestInit = {}): Promise<Response> {
    const auth = same(inRepo, repo) ? token : o.tokenFor?.(inRepo);
    const write = init.method !== undefined && init.method !== 'GET';
    if (write && !auth) throw new Error(`no token to write to ${inRepo}`);
    if (write) {
      if (wrote) await sleep(WRITE_PAUSE_MS);
      wrote = true;
    }
    for (let tried = 1; ; tried++) {
      const res = await fetchImpl(`https://api.github.com/repos/${inRepo}${path}`, {
        ...init,
        headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      });
      // A secondary rate limit says how long to wait; the request did nothing.
      const wait = Number(res.headers?.get('retry-after') ?? NaN);
      if ((res.status !== 403 && res.status !== 429) || !(wait >= 0 && wait <= MAX_WAIT_S) || tried >= 3) return res;
      await sleep(wait * 1000);
    }
  }
  async function api<T>(inRepo: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await request(inRepo, path, init);
    if (!res.ok) throw new Error(`GitHub ${inRepo}${path.split('?')[0]}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  /** Every entry of a list; it throws when the list is longer than what is read. */
  async function* entries<T>(inRepo: string, path: string): AsyncGenerator<T> {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const rows = await api<T[]>(inRepo, `${path}?per_page=${PER_PAGE}&page=${page}`);
      yield* rows;
      if (rows.length < PER_PAGE) return;
    }
    throw new Error(`GitHub ${inRepo}${path}: more than ${MAX_PAGES * PER_PAGE} entries`);
  }

  /** `owner/repo#n` of the issue GitHub answered with: a moved issue answers from its new place. */
  const identifierOf = (i: IssueRow, fallback: string): string => {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)$/.exec(i.html_url);
    return m ? `${m[1]}#${m[2]}` : `${fallback}#${i.number}`;
  };
  const toIssue = (i: IssueRow): LinearIssue => {
    const identifier = identifierOf(i, repo);
    return { id: identifier, identifier, url: i.html_url, description: i.body ?? '' };
  };
  /** The issue an id or an identifier names; both are `owner/repo#n` here. */
  const place = (id: string): { repo: string; number: number } => {
    const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(id);
    if (!m) throw new Error(`not an issue on GitHub: ${JSON.stringify(id)}`);
    return { repo: m[1]!, number: Number(m[2]) };
  };
  async function guardPrivate(inRepo: string): Promise<void> {
    if (!o.privateOnly) return;
    const r = await api<{ private?: boolean }>(inRepo, '');
    if (r.private !== true) throw new Error('refused: a security finding is never filed in a public repository');
  }

  /** What `state_reason: duplicate` does not say: the original, from the newest "Duplicate of" of somebody who may write. */
  async function originalOf(at: { repo: string; number: number }): Promise<string | null> {
    let found: string | null = null;
    for await (const c of entries<TimelineRow>(at.repo, `/issues/${at.number}/timeline`)) {
      if (c.event !== 'commented' || !trusted(c)) continue;
      const m = /^\s*duplicate of\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/im.exec(c.body ?? '');
      if (m) found = `${m[1] ?? m[2] ?? at.repo}#${m[3]}`;
    }
    return found && parseIssueRef(found) ? found : null;
  }

  return {
    async findOpenByToken(t) {
      for (let page = 1; page <= 10; page++) {
        const rows = await api<IssueRow[]>(repo, `/issues?state=open&labels=${GITHUB_LABEL}&per_page=${PER_PAGE}&page=${page}`);
        const hit = rows.find((r) => !r.pull_request && trusted(r) && r.body?.includes(t));
        if (hit) return toIssue(hit);
        if (rows.length < PER_PAGE) break;
      }
      return null;
    },
    async getIssue(identifier): Promise<IssueState | null> {
      const at = place(identifier);
      const res = await request(at.repo, `/issues/${at.number}`);
      if (res.status === 404 || res.status === 410) return null; // unknown (or not for this token), deleted
      if (!res.ok) throw new Error(`GitHub ${at.repo}/issues/${at.number}: HTTP ${res.status}`);
      const row = (await res.json()) as IssueRow;
      if (row.pull_request) return null; // a pull request shares the numbers, and is no issue
      const names = (row.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')));
      // The area `docs` of Linear is the label `documentation` on GitHub.
      const labels = names.includes('documentation') && !names.includes('docs') ? [...names, 'docs'] : names;
      const closed = row.state === 'closed';
      const stateType = !closed ? 'unstarted' : row.state_reason === 'not_planned' ? 'canceled' : row.state_reason === 'duplicate' ? 'duplicate' : 'completed';
      const stateName = row.status?.name ?? { unstarted: 'Open', canceled: 'Not planned', duplicate: 'Duplicate', completed: 'Done' }[stateType];
      const issue: LinearIssue = { ...toIssue(row), labels, stateType, completedAt: closed ? (row.closed_at ?? null) : null };
      return { issue, stateType, stateName, duplicateOf: stateType === 'duplicate' ? await originalOf(place(issue.identifier)) : null };
    },
    // Where the fix of a closed issue is: the commit or the merged PR that closed it since it was
    // last opened again, and what people who may write said in comments.
    async fixEvidence(identifier): Promise<FixEvidence> {
      const at = place(identifier);
      let links: string[] = [];
      const comments: Array<{ at: string; body: string }> = [];
      const closes = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:https://github\.com/([\w.-]+/[\w.-]+)/issues/|([\w.-]+/[\w.-]+)?#)${at.number}\b`, 'gi');
      for await (const e of entries<TimelineRow>(at.repo, `/issues/${at.number}/timeline`)) {
        if (e.event === 'reopened') links = [];
        else if (e.event === 'commented') {
          if (trusted(e) && e.body && !e.body.includes('uat-run-')) comments.push({ at: e.created_at ?? '', body: e.body });
        } else if (e.event === 'closed' && e.commit_id) {
          const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/commits\//.exec(e.commit_url ?? '');
          if (m) links.push(`https://github.com/${m[1]}/commit/${e.commit_id}`);
        } else if (e.event === 'cross-referenced') {
          const pr = e.source?.issue;
          const from = pr?.repository?.full_name;
          if (!pr?.pull_request?.merged_at || !from || !trusted(pr)) continue;
          // A mention is no fix: the PR has to say that it closes this issue.
          if ([...(pr.body ?? '').matchAll(closes)].some((m) => same(m[1] ?? m[2] ?? from, at.repo))) links.push(`https://github.com/${from}/pull/${pr.number}`);
        }
      }
      return { links: [...new Set(links)], comments: comments.sort((a, b) => b.at.localeCompare(a.at)).map((c) => c.body) };
    },
    async createIssue(i) {
      await guardPrivate(repo);
      return toIssue(await api(repo, `/issues`, { method: 'POST', body: JSON.stringify({ title: i.title, body: i.description, labels: i.labels, ...(i.type ? { type: i.type } : {}) }) }));
    },
    async hasComment(id, t) {
      const at = place(id);
      for await (const c of entries<Author & { body?: string }>(at.repo, `/issues/${at.number}/comments`)) if (trusted(c) && c.body?.includes(t)) return true;
      return false;
    },
    async addComment(id, body) {
      const at = place(id);
      await guardPrivate(at.repo);
      await api(at.repo, `/issues/${at.number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    },
  };
}

/**
 * GitHub's tracker, and Linear for what is named `BT-…` (BT-7559): a test may link either, and an
 * issue is read and answered where it lives. Without a Linear client a `BT-…` is not found.
 */
export function withLinear(github: LinearClient, linear: LinearClient | null): LinearClient {
  const isGithub = (id: string) => /^[\w.-]+\/[\w.-]+#\d+$/.test(id);
  const of = (id: string): LinearClient => {
    if (isGithub(id)) return github;
    if (!linear) throw new Error(`${id} is in Linear, and there is no key for it`);
    return linear;
  };
  return {
    ...github,
    getIssue: async (id) => (isGithub(id) ? github.getIssue!(id) : linear ? linear.getIssue!(id) : null),
    fixEvidence: async (id) => of(id).fixEvidence!(id),
    hasComment: async (id, t) => of(id).hasComment(id, t),
    addComment: async (id, body) => of(id).addComment(id, body),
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
