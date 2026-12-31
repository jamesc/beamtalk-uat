// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The two forms in which an issue is named (BT-7559): `BT-1234` in Linear, `owner/repo#123` on
 * GitHub. A number keeps its form for good: what was filed in Linear stays `BT-…` after the move.
 */
export type IssueRef = { where: 'linear'; id: string } | { where: 'github'; repo: string; number: number };

/** Whose repositories an issue may be named in: an issue elsewhere says nothing about our tests. */
export const ISSUE_OWNERS: readonly string[] = ['jamesc'];

/** Private: a security finding is filed nowhere else, and what is read there goes nowhere else. */
export const SECURITY_REPO = 'jamesc/beamtalk-uat-security';

/** `owner/repo#123` of anybody, taken apart; null for any other text. The one pattern for it. */
export function githubRef(text: string): { repo: string; number: number } | null {
  const m = /^([A-Za-z0-9-]+\/(?!\.{1,2}#)[A-Za-z0-9._-]+)#([1-9]\d{0,8})$/.exec(text);
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

export function parseIssueRef(text: string): IssueRef | null {
  if (/^BT-\d+$/.test(text)) return { where: 'linear', id: text };
  const ref = githubRef(text);
  return ref && ISSUE_OWNERS.includes(ref.repo.split('/')[0]!) ? { where: 'github', ...ref } : null;
}

/** Where a person reads the issue; null when `text` names none. */
export function issueUrl(text: string): string | null {
  const ref = parseIssueRef(text);
  if (!ref) return null;
  return ref.where === 'linear' ? `https://linear.app/beamtalk/issue/${ref.id}` : `https://github.com/${ref.repo}/issues/${ref.number}`;
}
