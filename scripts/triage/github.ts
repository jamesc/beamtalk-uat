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
// only when somebody who may write there, our own workflow or the token's own account wrote it
// (`trusted`). And our own comments quote logs, so "fixed in" and "Duplicate of" count from people only.
import { GITHUB_LABEL, type CommitLookup, type FixEvidence, type IssueState, type LinearClient, type LinearIssue } from '../../lib/triage.ts';
import { githubRef, parseIssueRef, SECURITY_REPO } from '../../lib/issue-ref.ts';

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
  closed_by?: { login: string } | null;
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
  /**
   * The token has to be a person's. An App's own issues would not count as ours (`trusted`), and
   * every run would file them again: refused before the first write.
   */
  personal?: boolean;
  /** Everybody's words count, as before BT-7559: for the switch at `linear`, where only package issues are strangers' ground. */
  trustAll?: boolean;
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

const headersFor = (token: string | undefined): Record<string, string> => ({
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  accept: 'application/vnd.github+json',
  'content-type': 'application/json',
  'x-github-api-version': '2022-11-28',
});

export function githubTracker(repo: string, token: string, opts: GithubTrackerOptions | typeof fetch = {}): LinearClient {
  const o: GithubTrackerOptions = typeof opts === 'function' ? { fetchImpl: opts } : opts;
  const fetchImpl = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  if (!githubRef(`${repo}#1`)) throw new Error(`not a repository: ${JSON.stringify(repo)}`);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const tokenOf = (inRepo: string): string | undefined => (same(inRepo, repo) ? token : o.tokenFor?.(inRepo));
  /** The login of the account each token belongs to; undefined for a workflow's or an App's token, which have none. */
  const logins = new Map<string, Promise<string | undefined>>();
  const ownLogin = (auth: string | undefined): Promise<string | undefined> => {
    if (!auth) return Promise.resolve(undefined);
    if (!logins.has(auth)) {
      logins.set(
        auth,
        fetchImpl('https://api.github.com/user', { headers: headersFor(auth) })
          .then(async (r) => (r.ok ? ((await r.json()) as { login?: string }).login : undefined))
          .catch(() => undefined),
      );
    }
    return logins.get(auth)!;
  };
  const byPerson = (a: Author): boolean => a.user?.type !== 'Bot' && (a.author_association === 'OWNER' || a.author_association === 'COLLABORATOR');
  /** `inRepo` is where the words stand: our own account there is that of the token we use there. */
  const trusted = async (a: Author, inRepo = repo): Promise<boolean> =>
    !!o.trustAll || byPerson(a) || (a.user?.type === 'Bot' && a.user.login === WORKFLOW_BOT) || (!!a.user && a.user.login === (await ownLogin(tokenOf(inRepo))));
  /** Why no further issue is created in this run. */
  let refused: string | undefined;
  /** A person's own words: not a comment of ours that a person's token posted. */
  const said = (c: TimelineRow): boolean => (byPerson(c) || !!o.trustAll) && !/uat-(?:run|analysis|related)-/.test(c.body ?? '');
  let wrote = false;

  async function request(inRepo: string, path: string, init: RequestInit = {}): Promise<Response> {
    const auth = tokenOf(inRepo);
    const write = init.method !== undefined && init.method !== 'GET';
    if (write && !auth) throw new Error(`no token to write to ${inRepo}`);
    if (write) {
      if (wrote) await sleep(WRITE_PAUSE_MS);
      wrote = true;
    }
    for (let tried = 1; ; tried++) {
      const res = await fetchImpl(`https://api.github.com/repos/${inRepo}${path}`, {
        ...init,
        headers: headersFor(auth),
      });
      // A redirect turns a POST into a GET: an answer other than "created" is no written issue.
      if (write && res.ok && res.status !== 201) throw new Error(`GitHub ${inRepo}${path}: HTTP ${res.status} instead of 201; nothing was written`);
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

  /** An issue of our own list. Id and identifier are the same here: `owner/repo#n`. */
  const toIssue = (i: IssueRow): LinearIssue => ({ id: `${repo}#${i.number}`, identifier: `${repo}#${i.number}`, url: i.html_url, description: i.body ?? '' });
  /** `owner/repo#n` of the issue GitHub answered with: a moved issue answers from its new place. */
  const movedTo = (i: IssueRow, asked: string): string => {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(i.html_url);
    return m ? `${m[1]}#${m[2]}` : asked;
  };
  const place = (id: string): { repo: string; number: number } => {
    const ref = githubRef(id);
    if (!ref) throw new Error(`not an issue on GitHub: ${JSON.stringify(id)}`);
    return ref;
  };
  /** A private issue seen by a tracker that writes in public: only what the test's own link says may be repeated. */
  const isSecret = (inRepo: string): boolean => same(inRepo, SECURITY_REPO) && !o.privateOnly;
  async function guardPrivate(inRepo: string): Promise<void> {
    if (!o.privateOnly) return;
    const r = await api<{ private?: boolean }>(inRepo, '');
    if (r.private !== true) throw new Error('refused: a security finding is never filed in a public repository');
  }

  /** What `state_reason: duplicate` does not say: the original, from the newest "Duplicate of" of a person who may write. */
  async function originalOf(at: { repo: string; number: number }): Promise<string | null> {
    let found: string | null = null;
    for await (const c of entries<TimelineRow>(at.repo, `/issues/${at.number}/timeline`)) {
      if (c.event !== 'commented' || !said(c)) continue;
      const m = /^\s*duplicate of\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/im.exec(c.body ?? '');
      if (m) found = `${m[1] ?? m[2] ?? at.repo}#${m[3]}`;
    }
    const ref = found ? parseIssueRef(found) : null;
    // That a public issue is a duplicate of a private one is not for public text.
    return ref?.where === 'github' && !isSecret(ref.repo) ? found : null;
  }

  return {
    async findOpenByToken(t) {
      for (let page = 1; page <= 10; page++) {
        const rows = await api<IssueRow[]>(repo, `/issues?state=open&labels=${GITHUB_LABEL}&per_page=${PER_PAGE}&page=${page}`);
        for (const r of rows) if (!r.pull_request && r.body?.includes(t) && (await trusted(r))) return toIssue(r);
        if (rows.length < PER_PAGE) return null;
      }
      throw new Error(`GitHub ${repo}: more than ${10 * PER_PAGE} open ${GITHUB_LABEL} issues; not all were searched`);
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
      const id = movedTo(row, identifier);
      const secret = isSecret(place(id).repo);
      const closed = row.state === 'closed';
      const fromStranger = !(await trusted(row, at.repo));
      // Its author may close an issue as completed: from a stranger that is no word on a fix.
      const byStranger = closed && fromStranger && !!row.user && row.closed_by?.login === row.user.login;
      const stateType = !closed ? 'unstarted' : byStranger || row.state_reason === 'not_planned' ? 'canceled' : row.state_reason === 'duplicate' ? 'duplicate' : 'completed';
      const stateName = byStranger ? 'closed by its author' : (!secret && row.status?.name) || { unstarted: 'Open', canceled: 'Not planned', duplicate: 'Duplicate', completed: 'Done' }[stateType];
      // A stranger can write a run's token into their text, so it is not handed on.
      const issue: LinearIssue = { id, identifier: id, url: row.html_url, description: fromStranger || secret ? '' : (row.body ?? ''), labels, stateType, completedAt: closed && !secret ? (row.closed_at ?? null) : null };
      return { issue, stateType, stateName, duplicateOf: stateType === 'duplicate' && !secret ? await originalOf(place(id)) : null };
    },
    // Where the fix of a closed issue is: the commit or the merged PR that closed it since it was
    // last opened again, and what people who may write said in comments.
    async fixEvidence(identifier): Promise<FixEvidence> {
      const at = place(identifier);
      if (isSecret(at.repo)) return { links: [], comments: [] };
      let commits: string[] = [];
      let reopened = '';
      const prs: Array<{ merged: string; url: string }> = [];
      const comments: Array<{ at: string; body: string }> = [];
      const closes = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:https://github\.com/([\w.-]+/[\w.-]+)/issues/|([\w.-]+/[\w.-]+)?#)${at.number}\b`, 'gi');
      for await (const e of entries<TimelineRow>(at.repo, `/issues/${at.number}/timeline`)) {
        if (e.event === 'reopened') {
          commits = [];
          reopened = e.created_at ?? '';
        } else if (e.event === 'commented') {
          if (e.body && said(e)) comments.push({ at: e.created_at ?? '', body: e.body });
        } else if (e.event === 'closed' && e.commit_id) {
          const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/commits\//.exec(e.commit_url ?? '');
          if (m) commits.push(`https://github.com/${m[1]}/commit/${e.commit_id}`);
        } else if (e.event === 'cross-referenced') {
          const pr = e.source?.issue;
          const from = pr?.repository?.full_name;
          // `author_association` is that of the PR's own repository, so only ours count.
          if (!pr?.pull_request?.merged_at || !from || !parseIssueRef(`${from}#1`) || !(await trusted(pr, from))) continue;
          // A mention is no fix: the PR has to say that it closes this issue.
          if ([...(pr.body ?? '').matchAll(closes)].some((m) => same(m[1] ?? m[2] ?? from, at.repo))) prs.push({ merged: pr.pull_request.merged_at, url: `https://github.com/${from}/pull/${pr.number}` });
        }
      }
      const links = [...prs.filter((p) => p.merged >= reopened).map((p) => p.url), ...commits];
      return { links: [...new Set(links)], comments: comments.sort((a, b) => b.at.localeCompare(a.at)).map((c) => c.body) };
    },
    async createIssue(i) {
      await guardPrivate(repo);
      const post = (type?: string) => request(repo, `/issues`, { method: 'POST', body: JSON.stringify({ title: i.title, body: i.description, labels: i.labels, ...(type ? { type } : {}) }) });
      if (refused) throw new Error(refused);
      if (o.personal && !(await ownLogin(token))) throw new Error(`GitHub ${repo}: the token is no person's (or GitHub does not say whose); nothing was written`);
      let res = await post(i.type);
      if (res.status === 422 && i.type) res = await post(); // a repository without issue types
      if (!res.ok) throw new Error(`GitHub ${repo}/issues: HTTP ${res.status}`);
      const row = (await res.json()) as IssueRow;
      // What the next run would not find again it would file again, every time: say so now.
      const labelled = !i.labels.includes(GITHUB_LABEL) || (row.labels ?? []).some((l) => (typeof l === 'string' ? l : l.name) === GITHUB_LABEL);
      if (!o.trustAll && (!labelled || !(await trusted(row)))) {
        const why = labelled ? `its author ${row.user?.login} may not write there` : `the label ${GITHUB_LABEL} was dropped`;
        refused = `GitHub ${repo}: nothing more is filed there in this run: ${why}`;
        throw new Error(`filed as ${repo}#${row.number}, but the next run will not know it again: ${why}`);
      }
      return toIssue(row);
    },
    async hasComment(id, t) {
      const at = place(id);
      for await (const c of entries<Author & { body?: string }>(at.repo, `/issues/${at.number}/comments`)) if (c.body?.includes(t) && (await trusted(c, at.repo))) return true;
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
 * issue is read and answered where it lives. Without a Linear client a `BT-…` is one of the old,
 * closed ones: the open ones got a number on GitHub when they moved.
 */
export function withLinear(github: LinearClient, linear: LinearClient | null): LinearClient {
  const isGithub = (id: string) => githubRef(id) !== null;
  const of = (id: string): LinearClient => {
    if (isGithub(id)) return github;
    if (!linear) throw new Error(`${id} is in Linear, and there is no key for it`);
    return linear;
  };
  return {
    ...github,
    getIssue: async (id) => (isGithub(id) ? github.getIssue!(id) : linear ? linear.getIssue!(id) : { issue: { id, identifier: id, stateType: 'canceled' }, stateType: 'canceled', stateName: 'in Linear, not read', duplicateOf: null }),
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
