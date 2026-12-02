// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5715: the required Claude review cannot be skipped into a pass, and a PR touching a status,
// threshold or other owner-gated file never goes to the smaller model.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');



const REVIEW = readFileSync(join(ROOT, '.github', 'workflows', 'claude-review.yml'), 'utf8');

test('claude-review.yml: the job has no `if:`, so it is never skipped; drafts and forks fail it', () => {
  const job = REVIEW.slice(REVIEW.indexOf('  review:'), REVIEW.indexOf('    steps:'));
  expect(job).not.toMatch(/^\s+if:/m);
  expect(REVIEW).not.toMatch(/user\.login\s*==/);
  const first = REVIEW.slice(REVIEW.indexOf('    steps:'), REVIEW.indexOf('actions/checkout'));
  expect(first).toContain('Refuse a PR the review cannot run for');
  expect(first).toMatch(/DRAFT" = "true" \]; then[\s\S]*?exit 1/);
  expect(first).toMatch(/HEAD_REPO" != "\$GITHUB_REPOSITORY" \]; then[\s\S]*?exit 1/);
});

test('claude-review.yml: a PR touching a status, threshold or other owner-gated file never gets the smaller model', () => {
  const ere = (name: string) => new RegExp(/(?:^|\n)\s*NAME='([^']+)'/.source.replace('NAME', name)).exec(REVIEW)![1]!;
  const config = new RegExp(ere('config_re'));
  const governed = new RegExp(ere('governed_re'));
  const small = (files: string[]) => files.every((f) => config.test(f)) && !files.some((f) => governed.test(f));
  for (const f of ['targets.toml', 'bench/thresholds.toml', 'package.json', 'package-lock.json', '.github/workflows/gate.yml', 'schemas/x.json', 'fixtures/a/beamtalk.toml']) {
    expect(small([f]), f).toBe(false);
    expect(small(['tsconfig.json', f]), f).toBe(false);
  }
  expect(small(['tsconfig.json'])).toBe(true); // an ungoverned config-only PR may still use it
  expect(REVIEW).toContain("governed_re='");
  expect(REVIEW).toMatch(/grep -qE "\$\{governed_re\}"/);
});

test('README "Governance" says the review is never skipped', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const gov = readme.slice(readme.indexOf('## Governance'), readme.indexOf('\n## ', readme.indexOf('## Governance') + 5));
  expect(gov).toContain('never skipped');
});
