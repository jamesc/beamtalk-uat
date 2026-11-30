// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The real Linear client for triage (GraphQL over fetch). The key comes from the
// LINEAR_API_KEY secret, which only the triage job sees. Everything is scoped to team BT.
import type { LinearClient, LinearIssue, NewIssue } from '../../lib/triage.ts';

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
        `query($k:String!,$t:String!){issues(first:1,filter:{team:{key:{eq:$k}},description:{contains:$t},state:{type:{nin:["completed","canceled"]}}}){nodes{id identifier url description}}}`,
        { k: TEAM_KEY, t: token },
      );
      return r.issues.nodes[0] ?? null;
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
