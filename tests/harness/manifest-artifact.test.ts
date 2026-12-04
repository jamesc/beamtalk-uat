// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5759: beamtalk's promote.yml (promote_verify.py) reads the gate run's manifest.json. It
// used to download resolve's whole bundle artifact (every target's archives, 508 MB for v0.7.0)
// just for that file, and GitHub's artifact egress limit refused it twice. resolve therefore
// also uploads manifest.json alone, as `beamtalk-manifest-<run_id>-<attempt>`. That name, the
// job that uploads it and its contents are promote.yml's contract: these tests pin them.
// The retention is pinned to the bundle's (7 days), the window documented for promote.yml.

import { expect, test } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from '../../lib/resolve.ts';
import { ArtifactPayload } from '../../schemas/dispatch.ts';
import { Manifest } from '../../schemas/manifest.ts';
import { FakeSource, bundleSet, payloadFor } from './fake-source.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = join(ROOT, '.github', 'workflows');
const MANIFEST_ARTIFACT = 'beamtalk-manifest-${{ github.run_id }}-${{ github.run_attempt }}';
const BUNDLE_ARTIFACT = 'beamtalk-artifact-${{ github.run_id }}-${{ github.run_attempt }}';

/** gate.yml without comments. */
const gateYml = () => readFileSync(join(WF, 'gate.yml'), 'utf8').replace(/^\s*#.*$/gm, '');

/** A top-level job's block (from `  <name>:` to the next job). */
function job(yml: string, name: string): string {
  const start = yml.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(0);
  const rest = yml.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/** The steps of a job block, each as its own text (from `      - ` to the next one). */
function steps(block: string): string[] {
  const at = block.indexOf('\n    steps:\n');
  expect(at).toBeGreaterThan(0);
  return block.slice(at).split(/\n {6}- /).slice(1);
}

/** The value of `key:` at the step's own level or under its `with:` (the first match). */
function field(step: string, key: string): string | undefined {
  return step.match(new RegExp(`(?:^|\\n) *${key}: *([^\\n]+)`))?.[1]?.trim();
}

/** The value of `key:` under the step's `with:`. */
function withField(step: string, key: string): string | undefined {
  const at = step.indexOf('\n        with:\n');
  return at < 0 ? undefined : field(step.slice(at + '\n        with:\n'.length), key);
}

const uploadOf = (block: string, name: string) => steps(block).filter((s) => /uses: actions\/upload-artifact@/.test(s) && withField(s, 'name') === name);

test('resolve uploads manifest.json alone as beamtalk-manifest-<run_id>-<attempt> (BT-5759)', () => {
  const resolveJob = job(gateYml(), 'resolve');
  const [bundle] = uploadOf(resolveJob, BUNDLE_ARTIFACT);
  expect(bundle, 'the bundle upload').toBeDefined();
  const manifestUploads = uploadOf(resolveJob, MANIFEST_ARTIFACT);
  expect(manifestUploads, 'exactly one manifest upload in resolve').toHaveLength(1);
  const m = manifestUploads[0]!;

  // The same file the bundle artifact holds at its top level: the bundle is the whole OUT_DIR.
  const resolveStep = steps(resolveJob).find((s) => field(s, 'run') === 'npx tsx scripts/resolve.ts');
  expect(resolveStep, 'the resolve step').toBeDefined();
  const outDir = field(resolveStep!, 'OUT_DIR');
  expect(outDir).toBe('resolved');
  expect(withField(bundle!, 'path')).toBe(outDir);
  expect(withField(m, 'path')).toBe(`${outDir}/manifest.json`);

  // Uploaded whenever the bundle is (never for a superseded or skipped run), after resolve wrote it,
  // and a missing file fails the job rather than leaving promote.yml an empty artifact.
  expect(field(m, 'if')).toBe(field(bundle!, 'if'));
  expect(withField(m, 'if-no-files-found')).toBe('error');
  expect(withField(m, 'retention-days')).toBe(withField(bundle!, 'retention-days'));
  expect(resolveJob.indexOf(m)).toBeGreaterThan(resolveJob.indexOf(resolveStep!));
  // The same pinned action as the bundle upload.
  expect(field(m, 'uses')).toBe(field(bundle!, 'uses'));
});

test('only gate.yml\'s resolve job uploads a beamtalk-manifest artifact (BT-5759)', () => {
  // No leg (which runs the candidate) and no other workflow (j9.yml and perf.yml run inside the
  // Gate run) may even name it, however the name is spelled or built.
  const yml = gateYml();
  const jobsAt = yml.indexOf('\njobs:\n');
  const jobs = [...yml.slice(jobsAt).matchAll(/\n {2}([\w-]+):\n/g)].map((x) => x[1]!);
  expect(jobs).toContain('resolve');
  for (const n of jobs) if (n !== 'resolve') expect(job(yml, n), n).not.toContain('beamtalk-manifest');
  for (const f of readdirSync(WF).filter((x) => x.endsWith('.yml') && x !== 'gate.yml')) {
    expect(readFileSync(join(WF, f), 'utf8').replace(/^\s*#.*$/gm, ''), f).not.toContain('beamtalk-manifest');
  }
});

test('the manifest artifact\'s file is the bundle\'s top-level manifest.json, and parses as a Manifest (BT-5759)', async () => {
  // Run a real resolve into a stand-in for OUT_DIR, then take the file the workflow's `path:`
  // names, relative to OUT_DIR: it must be the manifest resolve wrote at the bundle's top level.
  const resolveJob = job(gateYml(), 'resolve');
  const outDir = field(steps(resolveJob).find((s) => field(s, 'run') === 'npx tsx scripts/resolve.ts')!, 'OUT_DIR')!;
  const path = withField(uploadOf(resolveJob, MANIFEST_ARTIFACT)[0]!, 'path')!;
  expect(path.startsWith(`${outDir}/`)).toBe(true);
  const rel = path.slice(outDir.length + 1);
  const assets = bundleSet();
  const out = await mkdtemp(join(tmpdir(), 'btuat-manifest-'));
  try {
    const written = await resolve({ kind: 'payload', payload: ArtifactPayload.parse(payloadFor('release', assets)) }, new FakeSource({ 'v1.0.0': assets }), out);
    expect(rel).toBe('manifest.json');
    expect(Manifest.parse(JSON.parse(await readFile(join(out, rel), 'utf8')))).toEqual(written);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
