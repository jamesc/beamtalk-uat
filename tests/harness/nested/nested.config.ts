// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
// Config for the harness's tests of ITSELF: runs deliberately-red tests against a
// fake toolchain (see ../gate-e2e.test.ts). Not part of any gate project.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: process.env.NESTED_OUT ?? '../../../test-results/nested',
  retries: 0,
  workers: 1,
  reporter: [['json']],
  // The report is read from stdout, and on a PR this plugin prints there when its `git fetch` is slow.
  captureGitInfo: { commit: false, diff: false },
  projects: [
    { name: 'setup', testMatch: 'toolchain.setup.ts' },
    { name: 'nested', testMatch: '*.nested.ts', dependencies: ['setup'] },
  ],
});
