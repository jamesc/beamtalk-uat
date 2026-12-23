// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7006: the graduation PR's description stays under GitHub's limit however many tests
// graduate (on 2026-12-18, one line per graduation went over it and no PR was opened), and a
// failed graduation run shows on the status page.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { graduationBody, graduationList, GRADUATION_BODY_MAX_FILES, type Graduation } from '../../lib/graduation.ts';
import { renderStatusPage, type StatusData } from '../../lib/status-page.ts';
import { loadTargets } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const GITHUB_BODY_LIMIT = 65536;
const TARGETS = ['linux-x86_64', 'macos-arm64', 'macos-x86_64', 'windows-x86_64'] as const;

/** `tests` tests on every target, spread over `files` files, with names as long as real ones. */
const grads = (tests: number, files: number): Graduation[] =>
  Array.from({ length: tests }, (_, i) => `journeys/file-${i % files}.test.ts::${'a long test title '.repeat(8)}${i}`).flatMap((id) => TARGETS.map((target) => ({ id, target })));

test('600 graduations: the description counts them by target and file, the list has every one', () => {
  const all = grads(150, 30);
  expect(all).toHaveLength(600);
  const body = graduationBody(all, ['SEC-D01']);
  expect(body.length).toBeLessThan(5000);
  expect(body).toContain('600 (test, target) pairs across 150 tests, and 1 security IDs.');
  for (const t of TARGETS) expect(body).toContain(`| ${t} | 150 |`);
  expect(body).toContain('| journeys/file-0.test.ts | 20 |');
  expect(body).not.toContain('a long test title');

  const list = graduationList(all, ['SEC-D01']);
  for (const g of all) expect(list).toContain(`- \`${g.id}\` on ${g.target}\n`);
  expect(list).toContain('- SEC-D01 (security)');
});

test('the description stays bounded however many files graduate', () => {
  const body = graduationBody(grads(5000, 5000));
  expect(body.length).toBeLessThan(GITHUB_BODY_LIMIT / 2);
  const left = 5000 - GRADUATION_BODY_MAX_FILES;
  expect(body).toContain(`… and ${left} more files with ${left * TARGETS.length} graduations.`);
});

test('graduate.yml puts the counts in the description, not the list', () => {
  const yml = readFileSync(join(ROOT, '.github', 'workflows', 'graduate.yml'), 'utf8');
  expect(yml).toContain('--body "$RUNNER_TEMP/graduation-body.md"');
  expect(yml).toContain('cat "$RUNNER_TEMP/graduation-body.md"');
  expect(yml).not.toContain("grep '^graduate:'");
});

test('the status page shows a failed graduation run', () => {
  const data: StatusData = {
    repo: 'jamesc/beamtalk-uat',
    generatedAt: '2026-12-23T12:00:00Z',
    channels: {},
    history: [],
    graduation: { runId: 50325158461, conclusion: 'failure', createdAt: '2026-12-18T15:19:43Z' },
  };
  const body = renderStatusPage(loadTargets(), data);
  expect(body).toMatch(/## Graduation workflow on main\n\n❌ failure \(\[[^\]]*\]\(https:\/\/github\.com\/jamesc\/beamtalk-uat\/actions\/runs\/50325158461\)/);
});

for (const [file, needs] of [['graduate.yml', 'graduate'], ['linked-issues.yml', 'linked-issues']] as const) {
  test(`${file}: a failed run files one [harness] issue, from a job that alone may write issues`, () => {
    const yml = readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8').replace(/\r\n/g, '\n').replace(/^\s*#.*\n/gm, '');
    const [before, job] = yml.split('\n  report-failure:\n') as [string, string];
    expect(before).not.toContain('issues: write');
    expect(job).toContain(`needs: ${needs}\n`);
    expect(job).toContain("if: failure() && github.ref == 'refs/heads/main'\n");
    expect(job).toContain('    permissions:\n      issues: write\n    steps:\n');
    expect(job).toContain('export TITLE="[harness] The ${GITHUB_WORKFLOW} workflow is failing"');
    expect(job).toContain('.title == env.TITLE');
    expect(job).toContain('/issues/${number}/comments"');
    expect(job).not.toContain('assignee');
  });
}
