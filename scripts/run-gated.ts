// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Run the gated projects (lib/targets.ts GATED_PROJECTS) the way gate.yml does.
 *
 *   tsx scripts/run-gated.ts [--skip-install] [-- <extra playwright args>]
 *
 * J9 is always left out (`--grep-invert @j9`); `--skip-install` also leaves out the J1 tests
 * (`@install`), which need a published release and so cannot run against `local:<path>`.
 */
import { spawnSync } from 'node:child_process';
import { GATED_PROJECTS } from '../lib/targets.ts';

const argv = process.argv.slice(2);
const skipInstall = argv.includes('--skip-install');
const extra = argv.filter((a) => a !== '--skip-install' && a !== '--');
const args = [
  'playwright',
  'test',
  ...GATED_PROJECTS.map((p) => `--project=${p}`),
  '--grep-invert',
  skipInstall ? '@j9|@install' : '@j9',
  ...extra,
];
const r = spawnSync('npx', args, { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
