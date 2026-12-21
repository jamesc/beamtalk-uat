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
// "J9 canary repos" does the same for the extra canary repositories in targets.toml
// (`[[j9.repo]]`, e.g. github.com/jamesc/beamtalk-examples): repositories of several
// packages that are not in the registry index. Each is tested at its DEFAULT BRANCH (they
// have no tags), and every top-level directory with a beamtalk.toml is built and tested,
// both passes, exactly as a registry package is.
//
// Env: BEAMTALK_UAT_J9_SHARD=i/n (this job's slice of the index, and of the canary repos),
//      BEAMTALK_UAT_J9_PACKAGES=a,b (local runs: only these packages / canary repos),
//      BEAMTALK_UAT_REGISTRY=<git URL | local dir> (default: the public index),
//      BEAMTALK_UAT_J9_REPOS=name=<https URL>[#branch],... (local runs: these canary repos
//      instead of targets.toml's, e.g. a branch with a deliberately broken example).

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';
import {
  evaluateCanary,
  evaluateRepoCanary,
  GIT_SAFE,
  GIT_TIMEOUT_MS,
  parseReposOverride,
  repoCheckout,
  repoPackageDirs,
  repoPackageName,
  type CanaryContext,
  type RepoUnderTest,
} from '../../lib/canary.ts';
import { externalGitFailure } from '../../lib/classify.ts';
import { expect, test, type Uat } from '../../lib/index.ts';
import { candidateVersion, loadIndex, parseShard, registryRef, registrySource, shardPackages } from '../../lib/registry.ts';
import { loadTargets } from '../../lib/targets.ts';
import type { IndexPackage, PassKind, RefKind } from '../../schemas/index.ts';

// The four tests share per-(package, ref) records on disk and run in order in one worker.
// Each walks its shard of the registry index, a cold clone + build + test per package and
// pass (each command bounded in lib/canary.ts): this is J9's initial budget, not a widened one.
test.describe.configure({ mode: 'default', timeout: 60 * 60_000 });

/** Clone the index once per run (cached beside the checkouts), or use a local directory. */
async function indexCheckout(uat: Uat, cacheDir: string): Promise<{ dir: string; commit?: string }> {
  const src = registrySource();
  const git = (args: string[]) => uat.run('git', [...GIT_SAFE, ...args], { cwd: cacheDir, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
  let dir = src;
  if (!existsSync(src)) {
    dir = join(cacheDir, 'registry');
    if (!existsSync(join(dir, 'packages'))) {
      const r = await git(['clone', '--quiet', '--depth', '1', '--', src, dir]);
      // The live registry index is not the candidate: the network failing to fetch it is infra
      // (BT-5723). Any other failure (a stale cache, a bad source) keeps its class.
      externalGitFailure(test.info(), 'registry-index', r);
      expect(r.code, `cloning the registry index ${src}: ${r.stderr}`).toBe(0);
    }
  }
  // The run's pinned index commit (resolve job), so every shard splits the same list.
  const ref = registryRef();
  if (ref && dir !== src) {
    const cur = await git(['-C', dir, 'rev-parse', 'HEAD']);
    if (cur.stdout.trim() !== ref) {
      const f = await git(['-C', dir, 'fetch', '--quiet', '--depth', '1', 'origin', ref]);
      externalGitFailure(test.info(), 'registry-index', f);
      expect(f.code, `fetching registry commit ${ref}: ${f.stderr}`).toBe(0);
      const c = await git(['-C', dir, 'checkout', '--quiet', '--detach', ref]);
      expect(c.code, `checking out registry commit ${ref}: ${c.stderr}`).toBe(0);
    }
  }
  const head = await git(['-C', dir, 'rev-parse', 'HEAD']);
  return { dir, commit: head.code === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : undefined };
}

interface J9Run {
  ctx: CanaryContext;
  packages: IndexPackage[];
  /** Index entries J9 cannot read, reported by this shard (shard 1 of n). */
  invalid: { file: string; error: string }[];
}

async function context(uat: Uat, testInfo: TestInfo): Promise<J9Run> {
  const cacheDir = join(testInfo.project.outputDir, '.j9-cache');
  const recordsDir = join(testInfo.project.outputDir, 'j9');
  await mkdir(cacheDir, { recursive: true });
  return uat.step('read the registry index', async () => {
    const index = await indexCheckout(uat, cacheDir);
    const loaded = await loadIndex(index.dir);
    let packages = loaded.packages;
    const only = process.env.BEAMTALK_UAT_J9_PACKAGES?.split(',').map((s) => s.trim()).filter(Boolean);
    if (only?.length) packages = packages.filter((p) => only.includes(p.name));
    packages = shardPackages(packages, process.env.BEAMTALK_UAT_J9_SHARD);
    const invalid = parseShard(process.env.BEAMTALK_UAT_J9_SHARD).index === 1 ? loaded.invalid : [];
    for (const i of invalid) testInfo.annotations.push({ type: 'j9-invalid-index-entry', description: `packages/${i.file}: ${i.error}` });
    testInfo.annotations.push({
      type: 'j9-index',
      description: `${registrySource()}${index.commit ? ` @ ${index.commit}` : ''}; this shard: ${packages.map((p) => p.name).join(', ') || '(none)'}`,
    });
    const ctx = canaryContext(uat, { cacheDir, recordsDir, indexCommit: index.commit });
    return { ctx, packages, invalid };
  }, { timeoutMs: 5 * 60_000 }); // the index clone alone may take GIT_TIMEOUT_MS
}

/** How the canaries reach git and the toolchain, and where they keep records and checkouts. */
function canaryContext(uat: Uat, dirs: { cacheDir: string; recordsDir: string; indexCommit?: string }): CanaryContext {
  const env = { GIT_TERMINAL_PROMPT: '0' };
  return {
    exec: {
      git: (args, cwd) => uat.run('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env }),
      bt: (args, cwd, timeoutMs) => uat.bt(args, { cwd, timeoutMs }),
    },
    toolchain: uat.toolchain.version,
    candidate: candidateVersion(uat.toolchain.version),
    indexCommit: dirs.indexCommit,
    recordsDir: dirs.recordsDir,
    cacheDir: dirs.cacheDir,
    workDir: uat.env.work,
  };
}

const REF_LABEL: Record<RefKind, string> = { tag: 'latest tag', default: 'default branch' };
const PASS_TITLE: Record<PassKind, string> = {
  consumer: 'consumer: build and test',
  werror: 'new warnings: build and test --warnings-as-errors',
};

async function canaries(uat: Uat, testInfo: TestInfo, ref: RefKind, pass: PassKind): Promise<void> {
  const { ctx, packages, invalid } = await context(uat, testInfo);
  // An index entry J9 cannot read is a finding, but never a blocking one: reported by the
  // advisory default-branch consumer test only.
  if (ref === 'default' && pass === 'consumer') {
    for (const i of invalid) expect.soft(`packages/${i.file}: ${i.error}`, `registry index entry J9 cannot read`).toBeUndefined();
  }
  for (const pkg of packages) {
    try {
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
        // Worst case for one package: a clone, then a --warnings-as-errors pass and the
        // consumer pass it needs for classification, each a build and a test bounded in
        // lib/canary.ts (3 + 2 x (10 + 15) min). The guard sits above that sum.
        { timeoutMs: 60 * 60_000 },
      );
    } catch (e) {
      // A step that throws (a hang guard) must not stop the packages after it.
      expect.soft(`${pkg.name} @ ${REF_LABEL[ref]}: ${(e as Error).message}`, 'the package step failed').toBeUndefined();
    }
  }
}

test.describe('J9 canaries', () => {
  for (const ref of ['tag', 'default'] as const) {
    test.describe(REF_LABEL[ref], () => {
      for (const pass of ['consumer', 'werror'] as const) {
        test(PASS_TITLE[pass], { tag: ['@j9', '@thirdparty'] }, async ({ uat }, testInfo) => {
          await canaries(uat, testInfo, ref, pass);
        });
      }
    });
  }
});

// ── [[j9.repo]]: extra canary repositories (several packages each, default branch) ──

async function repoCanaries(uat: Uat, testInfo: TestInfo, pass: PassKind): Promise<void> {
  const override = process.env.BEAMTALK_UAT_J9_REPOS?.trim();
  let repos: RepoUnderTest[] = override ? parseReposOverride(override) : loadTargets().j9.repo;
  const only = process.env.BEAMTALK_UAT_J9_PACKAGES?.split(',').map((s) => s.trim()).filter(Boolean);
  if (only?.length) repos = repos.filter((r) => only.includes(r.name));
  repos = shardPackages(repos, process.env.BEAMTALK_UAT_J9_SHARD);
  testInfo.annotations.push({ type: 'j9-repos', description: `this shard: ${repos.map((r) => `${r.name} (${r.git}${r.branch ? ` #${r.branch}` : ''})`).join(', ') || '(none)'}` });
  const cacheDir = join(testInfo.project.outputDir, '.j9-cache');
  const recordsDir = join(testInfo.project.outputDir, 'j9');
  await mkdir(cacheDir, { recursive: true });
  const ctx = canaryContext(uat, { cacheDir, recordsDir });

  for (const repo of repos) {
    let co: { dir: string; commit: string };
    let dirs: string[];
    try {
      co = await uat.step(`clone ${repo.name}`, async () => {
        // A branch comes only from a local run's override (never from targets.toml).
        const c = await repoCheckout(ctx, repo);
        testInfo.annotations.push({ type: 'j9-commit', description: `${repo.name}@${repo.branch ?? 'HEAD'} = ${c.commit}` });
        return c;
      }, { timeoutMs: GIT_TIMEOUT_MS + 60_000 });
      const found = await repoPackageDirs(repo.name, co.dir);
      for (const d of found.invalid) {
        expect.soft(`${repo.name}/${d}`, `a package directory whose name J9 cannot use as a record name`).toBeUndefined();
      }
      dirs = found.dirs;
      // A canary repository with no packages tests nothing: that is a finding, not a green.
      expect.soft(dirs.length, `${repo.name} (${co.commit}): no top-level directory with a beamtalk.toml`).toBeGreaterThan(0);
    } catch (e) {
      expect.soft(`${repo.name}: could not be tested: ${(e as Error).message}`, 'the canary repository could not be cloned').toBeUndefined();
      continue;
    }
    for (const dir of dirs) {
      try {
        await uat.step(
          `${repoPackageName(repo.name, dir)} @ default branch`,
          async () => {
            const { rec, finding } = await evaluateRepoCanary(ctx, repo, co, dir, pass);
            const at = `${rec.package}@${rec.refName}${rec.commit ? ` = ${rec.commit}` : ''}`;
            if (pass === 'werror' && rec.werror && !rec.werror.ok && !finding) {
              testInfo.annotations.push({ type: 'j9-note', description: `${at}: also red without --warnings-as-errors (the consumer test reports it)` });
            }
            // Soft: one package's red must not hide the others'.
            expect.soft(finding, finding).toBeUndefined();
          },
          // As for a registry package: the passes are bounded in lib/canary.ts.
          { timeoutMs: 60 * 60_000 },
        );
      } catch (e) {
        expect.soft(`${repoPackageName(repo.name, dir)} @ default branch: ${(e as Error).message}`, 'the package step failed').toBeUndefined();
      }
    }
  }
}

test.describe('J9 canary repos', () => {
  test.describe(REF_LABEL.default, () => {
    for (const pass of ['consumer', 'werror'] as const) {
      test(PASS_TITLE[pass], { tag: ['@j9', '@thirdparty'] }, async ({ uat }, testInfo) => {
        await repoCanaries(uat, testInfo, pass);
      });
    }
  });
});
