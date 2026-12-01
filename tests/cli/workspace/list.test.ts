// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk workspace list` (ADR 0154 § 5, BT-5316). `--format json` ships on the
// edge build, so it is Zod-validated (schemas/workspace.ts); no feature Bug is needed.

import { expect, scaffold, test } from '../../../lib/index.ts';
import { parseWorkspaceList } from '../../../schemas/index.ts';
import { BUILD, SLOW, nodeEnv, stopQuietly, withRunningWorkspace, names, createStopped, NODE_STEP } from '../support.ts';

test('workspace list with none says so on stdout and exits 0; --format json is an empty array', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace list', async () => {
    const r = await uat.bt(['workspace', 'list']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('No workspaces found');
    expect(r.stderr).toBe('');
  });
  await uat.step('beamtalk workspace list --format json', async () => {
    const r = await uat.bt(['workspace', 'list', '--format', 'json']);
    expect(r.code, r.stderr).toBe(0);
    expect(parseWorkspaceList(r.stdout)).toEqual([]);
    expect(r.stderr).toBe('');
  });
});

test('workspace list shows running and stopped workspaces, with counts, and filters by --status and --project', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot, cold } = names(uat);
  const dir = await scaffold(uat, 'p');
  const env = await nodeEnv(uat);
  try {
    await uat.step('setup: one stopped and one running workspace', async () => {
      await createStopped(uat, cold, dir, env);
      const r = await uat.bt(['workspace', 'create', hot, '--background'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
    }, BUILD);
    await uat.step('beamtalk workspace list', async () => {
      const r = await uat.bt(['workspace', 'list'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`${cold}\\s.*stopped`));
      expect(r.stdout).toMatch(new RegExp(`${hot}\\s.*running`));
      expect(r.stdout).toContain('2 workspace(s) total (1 running, 1 stopped)');
      expect(r.stderr).toBe('');
    });
    await uat.step('--status running / stopped', async () => {
      const run = await uat.bt(['workspace', 'list', '--status', 'running'], { cwd: dir, env });
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout).toContain(hot);
      expect(run.stdout).not.toContain(cold);
      const stop = await uat.bt(['workspace', 'list', '--status', 'stopped'], { cwd: dir, env });
      expect(stop.stdout).toContain(cold);
      expect(stop.stdout).not.toContain(hot);
    });
    await uat.step('--project filters by path substring, case-insensitively', async () => {
      const hit = await uat.bt(['workspace', 'list', '--project', 'P', '--status', 'running'], { cwd: dir, env });
      expect(hit.stdout).toContain(hot);
      const miss = await uat.bt(['workspace', 'list', '--project', 'no-such-project'], { cwd: dir, env });
      expect(miss.code).toBe(0);
      expect(miss.stdout).toContain('No workspaces match the given filters');
    });
  } finally {
    await uat.step('cleanup: workspace stop hot', async () => stopQuietly(uat, hot, dir, env), NODE_STEP);
  }
});

test('workspace list --format json emits Zod-valid records that agree with the text table', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env, port }) => {
    await uat.step('beamtalk workspace list --format json', async () => {
      const r = await uat.bt(['workspace', 'list', '--format', 'json'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      const list = parseWorkspaceList(r.stdout);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ workspace_id: hot, status: 'running', kind: 'workspace', port });
      expect(r.stderr).toBe('');
    });
  });
});

test('workspace list rejects an unknown --format with exit 2 and a usage error on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace list --format xml', async () => {
    const r = await uat.bt(['workspace', 'list', '--format', 'xml']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown format 'xml'");
    expect(r.stdout).toBe('');
  });
});

// Red until BT-5395 ships: an invalid --status value is a usage error (exit 2, as for --format), not exit 1.
test('workspace list rejects an unknown --status with exit 2 like any other usage error (BT-5395)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace list --status bogus', async () => {
    const r = await uat.bt(['workspace', 'list', '--status', 'bogus']);
    expect(r.code).toBe(2);
    // clap's usage error names the value and the flag (owner, BT-5642 #3).
    expect(r.stderr).toMatch(/invalid value 'bogus' for '--status/);
    expect(r.stdout).toBe('');
  });
});

test('workspace list accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk workspace list ${flag}`, async () => {
      const r = await uat.bt(['workspace', 'list', flag]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('No workspaces found');
    });
  }
  await uat.step('beamtalk workspace list --help', async () => {
    const r = await uat.bt(['workspace', 'list', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? workspace list/);
    expect(r.stderr).toBe('');
  });
});

// Red until BT-5371 ships: -v tracing goes to stdout and would corrupt the JSON. Incubating.
test('workspace list --format json -v keeps stdout machine-readable (BT-5371)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.step('beamtalk workspace list --format json -v', async () => {
    const r = await uat.bt(['workspace', 'list', '--format', 'json', '-v']);
    expect(r.code, r.stderr).toBe(0);
    expect(parseWorkspaceList(r.stdout)).toEqual([]);
  });
});

// BT-5423 (rule 4): `--project .` is the current directory's project, as `--project "$PWD"` is.
// It used to compare `.` as given against the stored absolute path and list nothing.
test('workspace list --project . selects the current directory\'s project, as its absolute path does (BT-5423)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const { hot } = names(uat);
  await withRunningWorkspace(uat, hot, async ({ dir, env, port }) => {
    await uat.step('in the project directory: --format json --project . lists its workspace', async () => {
      const dot = await uat.bt(['workspace', 'list', '--format', 'json', '--project', '.'], { cwd: dir, env });
      expect(dot.code, dot.stderr).toBe(0);
      const viaDot = parseWorkspaceList(dot.stdout);
      expect(viaDot).toHaveLength(1);
      expect(viaDot[0]).toMatchObject({ workspace_id: hot, status: 'running', port });
      const abs = await uat.bt(['workspace', 'list', '--format', 'json', '--project', dir], { cwd: dir, env });
      expect(abs.code, abs.stderr).toBe(0);
      expect(viaDot, 'the same rows as --project <absolute path>').toEqual(parseWorkspaceList(abs.stdout));
      expect(dot.stderr).toBe('');
    });
    await uat.step('in the project directory: the text table with --project . lists it too', async () => {
      const r = await uat.bt(['workspace', 'list', '--project', '.'], { cwd: dir, env });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(new RegExp(`${hot}\\s.*running`));
    });
    await uat.step('in another directory: --project . is that directory, which has no workspace', async () => {
      const r = await uat.bt(['workspace', 'list', '--format', 'json', '--project', '.'], { cwd: uat.env.tmp, env });
      expect(r.code, r.stderr).toBe(0);
      expect(parseWorkspaceList(r.stdout)).toEqual([]);
    });
  });
});
