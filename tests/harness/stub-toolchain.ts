// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Run REAL gated tests against the stub toolchain (stub/beamtalk.cjs), right or with one fault
// injected (BT-5723). Used by gate-e2e.test.ts (POSIX only: the stub is a script with a shebang).
// Not a test file: Playwright only runs `*.test.ts`.

import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ROOT = join(import.meta.dirname, '..', '..');

export interface StubResult {
  status: string;
  errors: string[];
}

/** A stub install: `bin/beamtalk` (the stub) beside a fake `bin/epmd` that knows no nodes. */
async function stubInstall(): Promise<string> {
  const bin = join(await mkdtemp(join(tmpdir(), 'btuat-stub-')), 'bin');
  await mkdir(bin, { recursive: true });
  await copyFile(join(import.meta.dirname, 'stub', 'beamtalk.cjs'), join(bin, 'beamtalk'));
  await writeFile(
    join(bin, 'epmd'),
    "#!/bin/sh\n[ \"$1\" = -names ] && echo 'epmd: up and running on port 4369 with data:'\nexit 0\n",
  );
  await chmod(join(bin, 'beamtalk'), 0o755);
  await chmod(join(bin, 'epmd'), 0o755);
  return join(bin, 'beamtalk');
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Run the gated tests titled exactly `titles` (soundness.config.ts: the cli project and
 * adversarial/exhaustion.test.ts) against the stub, with `fault` injected ('' = none), and
 * return each test's outcome by title. A title that did not run is `not run`.
 */
export async function runAgainstStub(fault: string, titles: string[]): Promise<Record<string, StubResult>> {
  // Playwright matches --grep against the title path and the tags: a title ends at a tag or the end.
  const grep = `(?:install the fake toolchain|${titles.map((t) => ` ${escape(t)}`).join('|')})(?: @|$)`;
  const bin = await stubInstall();
  const scratch = await mkdtemp(join(tmpdir(), 'btuat-soundness-'));
  try {
    return await runIn(bin, scratch, fault, titles, grep);
  } finally {
    await rm(dirname(dirname(bin)), { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

async function runIn(bin: string, scratch: string, fault: string, titles: string[], grep: string): Promise<Record<string, StubResult>> {
  const env = {
    ...process.env,
    BEAMTALK_UAT_VERSION: `local:${bin}`,
    BEAMTALK_UAT_DIR: join(scratch, 'uat'),
    NESTED_OUT: join(scratch, 'out'),
    STUB_BT_FAULT: fault,
    CI: '',
  };
  const r = await exec(
    process.execPath,
    [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', 'tests/harness/nested/soundness.config.ts', '--grep', grep],
    { cwd: ROOT, env, maxBuffer: 64 * 1024 * 1024 },
  ).catch((e: { stdout: string; stderr: string }) => e); // exits 1 when a test is red, as some must be
  const { stdout, stderr } = r as { stdout: string; stderr: string };
  let report: { suites: unknown[]; errors?: { message: string }[] };
  try {
    report = JSON.parse(stdout) as typeof report;
  } catch {
    throw new Error(`the nested run printed no JSON report:\n${stdout}\n${stderr}`);
  }
  if (report.errors?.length) throw new Error(`the nested run failed outside a test:\n${report.errors.map((e) => e.message).join('\n')}`);
  const results: Record<string, StubResult> = {};
  type Spec = { title: string; tests: { results: { status: string; errors: { message: string }[] }[] }[] };
  const walk = (suites: unknown[]): void => {
    for (const s of suites as { specs?: Spec[]; suites?: unknown[] }[]) {
      for (const spec of s.specs ?? []) {
        const res = spec.tests[0]!.results.at(-1);
        results[spec.title] = { status: res?.status ?? 'not run', errors: (res?.errors ?? []).map((e) => e.message) };
      }
      walk(s.suites ?? []);
    }
  };
  walk(report.suites);
  for (const t of titles) results[t] ??= { status: 'not run', errors: [] };
  return results;
}
