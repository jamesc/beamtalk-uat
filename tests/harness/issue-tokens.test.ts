// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7559: which workflow step holds a token for GitHub issues, and that the switch can be read.
import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueTracker } from '../../lib/issue-tracker.ts';

const DIR = join(import.meta.dirname, '..', '..', '.github', 'workflows');
const code = (f: string) => readFileSync(join(DIR, f), 'utf8').replace(/^\s*#.*$/gm, '');
/** The steps of a workflow whose text holds `secret`: `<file>: <the script it runs>`. */
const holders = (secret: string) =>
  readdirSync(DIR).filter((f) => f.endsWith('.yml')).flatMap((f) => code(f).split(/\n(?= {6}- )/).filter((s) => s.includes(`secrets.${secret} `)).map((s) => `${f}: ${/scripts\/[\w/-]+\.ts(?: --post-analysis)?/.exec(s)?.[0]}`)).sort();

test('the token for the product’s issues is only in the two steps of triage that write', () => {
  expect(holders('ISSUES_TOKEN')).toEqual(['triage.yml: scripts/triage/run.ts', 'triage.yml: scripts/triage/run.ts --post-analysis']);
});

test('the token for security findings is only where one is filed or a link to one is read, never with the analysis notes', () => {
  expect(holders('SECURITY_ISSUES_TOKEN')).toEqual([
    'graduate.yml: scripts/governance/graduate.ts',
    'linked-issues.yml: scripts/governance/check-incubation.ts',
    'linked-issues.yml: scripts/governance/check-linked-issues.ts',
    'triage.yml: scripts/triage/run.ts',
  ]);
});

test('the switch of this repository can be read', () => {
  expect(['linear', 'github']).toContain(issueTracker());
});
