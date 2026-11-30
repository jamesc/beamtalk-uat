// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J9, downstream canaries (ADR 0154 § 6, § 7, § 10; BT-5310).
//
// Every package in the registry index (github.com/jamesc/beamtalk-registry,
// packages/*.toml), at its LATEST TAG and its DEFAULT BRANCH, built and tested by the
// candidate toolchain the way a user's project would, then again with
// --warnings-as-errors the way the package's own CI does. A new package is covered
// with no edit here.
//
//   latest tag     › consumer      build + test red: blocking-class (once graduated)
//   latest tag     › new warnings  red ONLY under --warnings-as-errors: filed, never blocking
//   default branch › consumer      filed, never blocking
//   default branch › new warnings  filed, never blocking
//
// targets.toml makes the last three `advisory` (they never block, and never graduate).
// A tag whose index entry declares `min-beamtalk` newer than the candidate is skipped
// with a note. Each tag's resolved commit is recorded (annotations + test-results/j9).
//
// Permanent regression test for BT-5283 / BT-5290: mint's latest tag uses the
// `x isError ifTrue: [^x]` error-propagation idiom (src/mint_http1.bt) that BT-5283's
// return-type check rejected. A toolchain that rejects it again is red here.
//
// THIS RUNS THIRD-PARTY CODE. In CI it runs only in .github/workflows/j9.yml, whose jobs
// have `permissions: {}` and no secrets (ADR § 7). Never add it to a job that has either.
//
// Env: BEAMTALK_UAT_J9_SHARD=i/n (this job's slice of the index),
//      BEAMTALK_UAT_J9_PACKAGES=a,b (local runs: only these packages),
//      BEAMTALK_UAT_REGISTRY=<git URL | local dir> (default: the public index).

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';
import { evaluateCanary, GIT_SAFE, GIT_TIMEOUT_MS, type CanaryContext } from '../../lib/canary.ts';
import { expect, test, type Uat } from '../../lib/index.ts';
import { candidateVersion, loadIndex, registrySource, shardPackages } from '../../lib/registry.ts';
import type { IndexPackage, PassKind, RefKind } from '../../schemas/index.ts';

// The four tests share per-(package, ref) records on disk and run in order in one worker.
test.describe.configure({ mode: 'default' });

/** Clone the index once per run (cached beside the checkouts), or use a local directory. */
async function indexCheckout(uat: Uat, cacheDir: string): Promise<{ dir: string; commit?: string }> {
  const src = registrySource();
  const git = (args: string[]) => uat.run('git', [...GIT_SAFE, ...args], { cwd: cacheDir, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
  let dir = src;
  if (!existsSync(src)) {
    dir = join(cacheDir, 'registry');
    if (!existsSync(join(dir, 'packages'))) {
      const r = await git(['clone', '--quiet', '--depth', '1', '--', src, dir]);
      expect(r.code, `cloning the registry index ${src}: ${r.stderr}`).toBe(0);
    }
  }
  const head = await git(['-C', dir, 'rev-parse', 'HEAD']);
  return { dir, commit: head.code === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : undefined };
}

async function context(uat: Uat, testInfo: TestInfo): Promise<{ ctx: CanaryContext; packages: IndexPackage[] }> {
  const cacheDir = join(testInfo.project.outputDir, '.j9-cache');
  const recordsDir = join(testInfo.project.outputDir, 'j9');
  await mkdir(cacheDir, { recursive: true });
  return uat.step('read the registry index', async () => {
    const index = await indexCheckout(uat, cacheDir);
    let packages = await loadIndex(index.dir);
    const only = process.env.BEAMTALK_UAT_J9_PACKAGES?.split(',').map((s) => s.trim()).filter(Boolean);
    if (only?.length) packages = packages.filter((p) => only.includes(p.name));
    packages = shardPackages(packages, process.env.BEAMTALK_UAT_J9_SHARD);
    testInfo.annotations.push({
      type: 'j9-index',
      description: `${registrySource()}${index.commit ? ` @ ${index.commit}` : ''}; this shard: ${packages.map((p) => p.name).join(', ') || '(none)'}`,
    });
    const env = { GIT_TERMINAL_PROMPT: '0' };
    const ctx: CanaryContext = {
      exec: {
        git: (args, cwd) => uat.run('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env }),
        bt: (args, cwd, timeoutMs) => uat.bt(args, { cwd, timeoutMs }),
      },
      toolchain: uat.toolchain.version,
      candidate: candidateVersion(uat.toolchain.version),
      indexCommit: index.commit,
      recordsDir,
      cacheDir,
      workDir: uat.env.work,
    };
    return { ctx, packages };
  });
}

const REF_LABEL: Record<RefKind, string> = { tag: 'latest tag', default: 'default branch' };
const PASS_TITLE: Record<PassKind, string> = {
  consumer: 'consumer: build and test',
  werror: 'new warnings: build and test --warnings-as-errors',
};

async function canaries(uat: Uat, testInfo: TestInfo, ref: RefKind, pass: PassKind): Promise<void> {
  const { ctx, packages } = await context(uat, testInfo);
  for (const pkg of packages) {
    await uat.step(
      `${pkg.name} @ ${REF_LABEL[ref]}`,
      async () => {
        const { rec, finding } = await evaluateCanary(ctx, pkg, ref, pass);
        const at = `${rec.package}@${rec.refName}${rec.commit ? ` = ${rec.commit}` : ''}`;
        if (rec.skipped) {
          testInfo.annotations.push({ type: 'j9-skipped', description: `${rec.package}@${rec.refName}: ${rec.skipped}` });
          return;
        }
        testInfo.annotations.push({ type: 'j9-commit', description: at });
        if (pass === 'werror' && rec.werror && !rec.werror.ok && !finding) {
          testInfo.annotations.push({ type: 'j9-note', description: `${at}: also red without --warnings-as-errors (the consumer test reports it)` });
        }
        // Soft: one package's red must not hide the others'. The message names the first
        // (package, file, diagnostic), so triage can tell `toolchain` from `downstream`.
        expect.soft(finding, finding).toBeUndefined();
      },
      // A cold clone, dependency fetch, build and test per pass; each command has its own
      // limit (lib/canary.ts), so this guard only names a step that hangs outside them.
      { timeoutMs: 45 * 60_000 },
    );
  }
}

test.describe('J9 canaries', () => {
  for (const ref of ['tag', 'default'] as const) {
    test.describe(REF_LABEL[ref], () => {
      for (const pass of ['consumer', 'werror'] as const) {
        test(PASS_TITLE[pass], { tag: '@j9' }, async ({ uat }, testInfo) => {
          await canaries(uat, testInfo, ref, pass);
        });
      }
    });
  }
});
