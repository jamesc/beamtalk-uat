// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
// Config for the soundness self-test (BT-5723, ../gate-e2e.test.ts via ../stub-toolchain.ts): runs REAL gated tests
// against a stub toolchain (../stub/beamtalk.cjs) that misbehaves in one way, to show each
// strengthened test fails on that behaviour. Not part of any gate project.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: process.env.NESTED_OUT ?? '../../../test-results/soundness',
  timeout: 5 * 60_000,
  retries: 0,
  workers: 1,
  reporter: [['json']],
  // The report is read from stdout, and on a PR this plugin prints there when its `git fetch` is slow.
  captureGitInfo: { commit: false, diff: false },
  projects: [
    { name: 'setup', testMatch: 'toolchain.setup.ts' },
    { name: 'cli', testDir: '../../cli', testMatch: '*.test.ts', dependencies: ['setup'] },
    { name: 'adversarial', testDir: '../../adversarial', testMatch: 'exhaustion.test.ts', dependencies: ['setup'] },
  ],
});
