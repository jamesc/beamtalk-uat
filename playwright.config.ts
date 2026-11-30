// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2): do not widen timeouts or add retries to make CI green.

import { defineConfig } from '@playwright/test';

const CI = !!process.env.CI;
const shardLabel = process.env.BEAMTALK_UAT_LEG ?? 'local';

export default defineConfig({
  testDir: 'tests',
  outputDir: 'test-results',
  // A whole run must finish well inside the workflow's job timeout.
  globalTimeout: 25 * 60_000,
  // Per-test budget. Individual steps carry their own, tighter hang guards.
  timeout: 5 * 60_000,
  expect: { timeout: 10_000 },
  // No automatic retries (ADR § 11): a test that passes on a rerun is `flaky`, not green.
  retries: 0,
  forbidOnly: CI,
  fullyParallel: true,
  workers: CI ? 2 : undefined,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
    ['junit', { outputFile: `test-results/junit-${shardLabel}.xml` }],
    ['json', { outputFile: 'test-results/report.json' }],
  ],
  use: { trace: 'off' },
  projects: [
    // Hermetic tests OF the harness. No toolchain, no network.
    {
      name: 'harness',
      testDir: 'tests/harness',
      testMatch: '*.test.ts',
      // The nested-run test drives a POSIX script as a fake toolchain.
      testIgnore: process.platform === 'win32' ? ['**/gate-e2e.test.ts'] : [],
    },
    // Plumbing smoke against the real released bundle. The toolchain is installed
    // by scripts/prepare-toolchain.ts before this runs (`npm run uat`, or the
    // workflow's install step), so every shard sees the same install.
    {
      name: 'smoke',
      testDir: 'tests/smoke',
      testMatch: '*.test.ts',
    },
    // Layer 1: command contracts (ADR 0154 § 5).
    {
      name: 'cli',
      testDir: 'tests/cli',
      testMatch: '*.test.ts',
    },
    // Layer 2: journeys. J9 and J3 (tagged @thirdparty) run THIRD-PARTY code: any run of this project
    // other than j9.yml (permissions: {}, no secrets) must carry `--grep-invert @thirdparty` (ADR § 7). lib/targets.ts GATED_PROJECTS is the list gate.yml runs.
    {
      name: 'journeys',
      testDir: 'tests/journeys',
      testMatch: '*.test.ts',
    },
    // Editors (ADR 0154 § 6, BT-5323): the candidate .vsix in a real VS Code. First-party code, so it
    // runs in the normal gate legs; linux gets a virtual display from the test itself.
    {
      name: 'editors',
      testDir: 'tests/editors',
      testMatch: '*.test.ts',
    },
    // The adversarial layer (BT-5319, ADR 0154 § 7): hostile input to the toolchain, one file
    // per category. Gated like the journeys; its fast subset (`fast = true` in targets.toml,
    // tag `@fast`) runs in edge-fast. The tests that point the toolchain at a malicious
    // registry (`isolated = "adv"`, tagged @thirdparty) run only in j9.yml's isolated jobs.
    {
      name: 'adversarial',
      testDir: 'tests/adversarial',
      testMatch: '*.test.ts',
    },
    // User-level perf (BT-5321, ADR 0154 § 8): runs ONLY in perf.yml's isolated jobs (one per
    // target, `permissions: {}`, no secrets), never a gate project. Every test is @perf and
    // @thirdparty (it builds and runs registry code). Listed in targets.toml (lib/targets.ts
    // LISTED_PROJECTS); perf.yml runs it with --workers=1 so measurements do not contend.
    {
      name: 'bench',
      testDir: 'tests/bench',
      testMatch: '*.test.ts',
    },
    // J1 unflagged after a promotion (BT-5314): runs ONLY in post-promotion.yml, against the
    // promoted tag. Never a gate project: during a candidate's gate `releases/latest` is the
    // previous release. Listed in targets.toml (lib/targets.ts LISTED_PROJECTS) for triage.
    {
      name: 'promotion',
      testDir: 'tests/promotion',
      testMatch: '*.test.ts',
    },
  ],
});
