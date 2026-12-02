// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The real Linear client for triage (GraphQL over fetch). The key comes from the
// LINEAR_API_KEY secret, which only the triage job sees. Everything is scoped to team BT.
import type { FixEvidence, IssueState, LinearClient, LinearIssue, NewIssue } from '../../lib/triage.ts';

const ENDPOINT = 'https://api.linear.app/graphql';
const TEAM_KEY = 'BT';
/** The only label triage may create when it is missing. The rest are the owner's taxonomy. */
const CREATABLE_LABELS = new Set(['flaky', 'performance', 'docs']);

export function linearClient(apiKey: string, fetchImpl: typeof fetch = fetch): LinearClient {
  async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: apiKey },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Linear HTTP ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (body.errors?.length) throw new Error(`Linear: ${body.errors.map((e) => e.message).join('; ')}`);
    return body.data as T;
  }

  let teamId: string | undefined;
  let viewerId: string | undefined;
  const getTeam = async (): Promise<string> =>
    (teamId ??= (
      await gql<{ teams: { nodes: Array<{ id: string }> } }>(`query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}`, { k: TEAM_KEY })
    ).teams.nodes[0]?.id ?? (() => { throw new Error(`no Linear team ${TEAM_KEY}`); })());
  const getViewer = async (): Promise<string> => (viewerId ??= (await gql<{ viewer: { id: string } }>(`{viewer{id}}`)).viewer.id);

  async function labelId(name: string): Promise<string> {
    // This team's label, else a workspace one; never another team's `M` or `Bug`.
    const found = await gql<{ issueLabels: { nodes: Array<{ id: string; team: { key: string } | null }> } }>(
      `query($n:String!,$k:String!){issueLabels(filter:{name:{eqIgnoreCase:$n},or:[{team:{key:{eq:$k}}},{team:{null:true}}]}){nodes{id team{key}}}}`,
      { n: name, k: TEAM_KEY },
    );
    const hit = found.issueLabels.nodes.find((l) => l.team) ?? found.issueLabels.nodes[0];
    if (hit) return hit.id;
    if (!CREATABLE_LABELS.has(name)) throw new Error(`Linear label "${name}" does not exist (triage only creates: ${[...CREATABLE_LABELS].join(', ')})`);
    const made = await gql<{ issueLabelCreate: { issueLabel: { id: string } } }>(
      `mutation($t:String!,$n:String!){issueLabelCreate(input:{teamId:$t,name:$n}){issueLabel{id}}}`,
      { t: await getTeam(), n: name },
    );
    return made.issueLabelCreate.issueLabel.id;
  }

  return {
    async findOpenByToken(token): Promise<LinearIssue | null> {
      const r = await gql<{ issues: { nodes: LinearIssue[] } }>(
        `query($k:String!,$t:String!){issues(first:1,filter:{team:{key:{eq:$k}},description:{contains:$t},state:{type:{nin:["completed","canceled","duplicate"]}}}){nodes{id identifier url description}}}`,
        { k: TEAM_KEY, t: token },
      );
      return r.issues.nodes[0] ?? null;
    },
    // BT-5449: a linked issue's state, and for a Duplicate the issue it duplicates (the
    // `duplicate` relation this issue holds points at the canonical one).
    async getIssue(identifier): Promise<IssueState | null> {
      type Row = { id: string; identifier: string; url: string; completedAt?: string | null; state: { type: string; name: string }; labels?: { nodes: Array<{ name: string }> }; relations: { nodes: Array<{ type: string; relatedIssue: { identifier: string } | null }> } };
      let r: { issue: Row | null };
      try {
        r = await gql<{ issue: Row | null }>(
          `query($id:String!){issue(id:$id){id identifier url completedAt state{type name} labels{nodes{name}} relations{nodes{type relatedIssue{identifier}}}}}`,
          { id: identifier },
        );
      } catch (e) {
        if (/not found/i.test((e as Error).message)) return null;
        throw e;
      }
      if (!r.issue) return null;
      const { state, relations, labels, ...issue } = r.issue;
      const dup = relations.nodes.find((n) => n.type === 'duplicate' && n.relatedIssue)?.relatedIssue?.identifier ?? null;
      return { issue: { ...issue, labels: labels?.nodes.map((l) => l.name), stateType: state.type }, stateType: state.type, stateName: state.name, duplicateOf: dup };
    },
    // BT-5599: where a Done issue's fix is recorded: an attached PR, or a commit a comment names.
    async fixEvidence(identifier): Promise<FixEvidence> {
      const r = await gql<{ issue: { attachments: { nodes: Array<{ url: string }> }; comments: { nodes: Array<{ body: string; createdAt: string }> } } | null }>(
        // Triage's own comments (uat-run-) never name a fix: filtered here, so a busy issue's
        // human "Fixed in ..." comment is not paged out by them.
        `query($id:String!){issue(id:$id){attachments(first:100){nodes{url}} comments(first:250,filter:{body:{notContains:"uat-run-"}}){nodes{body createdAt}}}}`,
        { id: identifier },
      );
      if (!r.issue) return { links: [], comments: [] };
      const comments = [...r.issue.comments.nodes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((c) => c.body);
      return { links: r.issue.attachments.nodes.map((a) => a.url), comments };
    },
    async createIssue(i: NewIssue): Promise<LinearIssue> {
      const labelIds = await Promise.all(i.labels.map(labelId));
      const r = await gql<{ issueCreate: { success: boolean; issue: LinearIssue } }>(
        `mutation($i:IssueCreateInput!){issueCreate(input:$i){success issue{id identifier url}}}`,
        { i: { teamId: await getTeam(), assigneeId: await getViewer(), title: i.title, description: i.description, priority: i.priority, labelIds } },
      );
      if (!r.issueCreate.success) throw new Error('Linear issueCreate failed');
      return r.issueCreate.issue;
    },
    async hasComment(issueId, token): Promise<boolean> {
      const r = await gql<{ issue: { comments: { nodes: Array<{ id: string }> } } }>(
        `query($id:String!,$t:String!){issue(id:$id){comments(first:1,filter:{body:{contains:$t}}){nodes{id}}}}`,
        { id: issueId, t: token },
      );
      return r.issue.comments.nodes.length > 0;
    },
    async addComment(issueId, body): Promise<void> {
      await gql(`mutation($i:String!,$b:String!){commentCreate(input:{issueId:$i,body:$b}){success}}`, { i: issueId, b: body });
    },
  };
}
