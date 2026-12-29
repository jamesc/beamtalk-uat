// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk run` (ADR 0154 § 5, BT-5316). Script mode (`run Class selector`) runs
// to completion and exits; service mode (`run .`) starts a background workspace and
// returns (J2 walks that journey; this is the command's contract). Program output goes to
// stdout; build progress and errors to stderr.

import { expect, remainingWorkspaceProcs, scaffold, test, writeSource } from '../../lib/index.ts';
import { BUILD, SLOW, nodeEnv } from './support.ts';
import { noSuchClass, noSuchMethod } from '../../lib/error-words.ts';

const ARGS_MAIN = `Object subclass: Echo

  class main: args => Console printLine: "args: " ++ args size printString
`;

test('run Class selector runs the program: output on stdout, progress on stderr, exit 0, no node left', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  const env = await nodeEnv(uat);
  await uat.step('beamtalk run Main run', async () => {
    const r = await uat.bt(['run', 'Main', 'run'], { cwd: dir, env, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('Hello from app!');
    expect(r.stderr).toContain('Building...');
    expect(r.stderr).toContain('Running Main>>run');
  }, BUILD);
  await uat.step('script mode leaves no node and no registered workspace', async () => {
    const { procs } = await remainingWorkspaceProcs(uat);
    expect(procs).toEqual([]);
    expect((await uat.bt(['workspace', 'list'], { cwd: dir, env })).stdout).toContain('No workspaces found');
  });
});

test('run Class main: delivers the program arguments as a List(String)', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  await writeSource(dir, 'src/echo.bt', ARGS_MAIN);
  const env = await nodeEnv(uat);
  await uat.step('beamtalk run Echo main: a b c', async () => {
    const r = await uat.bt(['run', 'Echo', 'main:', 'a', 'b', 'c'], { cwd: dir, env, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('args: 3');
  }, BUILD);
  await uat.step('flag-shaped tokens after -- are program arguments, not beamtalk flags', async () => {
    const r = await uat.bt(['run', 'Echo', 'main:', '--', '--verbose', '-x'], { cwd: dir, env, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('args: 2');
  }, BUILD);
});

test('run with an unknown selector or class exits 1 with the error on stderr and nothing on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  const env = await nodeEnv(uat);
  await uat.step('beamtalk run Main bogus', async () => {
    const r = await uat.bt(['run', 'Main', 'bogus'], { cwd: dir, env, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(noSuchMethod(uat.toolchain.version, 'bogus', 'Main')));
    expect(r.stdout).toBe('');
  }, BUILD);
  await uat.step('beamtalk run Nope run', async () => {
    const r = await uat.bt(['run', 'Nope', 'run'], { cwd: dir, env, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(noSuchClass(uat.toolchain.version, 'Nope', "class 'Nope' not found")));
    expect(r.stdout).toBe('');
  }, BUILD);
});

test('run . starts the application as a workspace and returns 0; workspace stop ends it cleanly', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'svc', { app: true });
  const env = await nodeEnv(uat);
  try {
    await uat.step('beamtalk run .', async () => {
      const r = await uat.bt(['run', '.'], { cwd: dir, env, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).toMatch(/^Started svc v\d+\.\d+\.\d+/m);
      expect(r.stderr).toContain('Supervisor : SvcAppSup');
      expect(r.stderr).toMatch(/REPL port\s+: \d+/);
      expect(r.stdout).toBe('');
    }, BUILD);
    await uat.step('the workspace is running', async () => {
      const r = await uat.bt(['workspace', 'list'], { cwd: dir, env });
      expect(r.stdout).toContain('(1 running, 0 stopped)');
    });
  } finally {
    await uat.step('cleanup: workspace stop', async () => uat.bt(['workspace', 'stop', '--force'], { cwd: dir, env, ...SLOW }), BUILD);
  }
  await uat.step('stop left nothing running', async () => {
    const { procs } = await remainingWorkspaceProcs(uat);
    expect(procs).toEqual([]);
  });
});

test('run --connect without a running workspace, and run outside a project, exit 1 with the reason on stderr', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'app', { app: true });
  const env = await nodeEnv(uat);
  await uat.step('beamtalk run --connect Main run', async () => {
    const r = await uat.bt(['run', '--connect', 'Main', 'run'], { cwd: dir, env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No workspace is registered for this project');
    expect(r.stdout).toBe('');
  });
  await uat.step('beamtalk run Main run in an empty directory', async () => {
    const r = await uat.bt(['run', 'Main', 'run'], { env });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('No beamtalk.toml found');
    expect(r.stdout).toBe('');
  });
});

test('run accepts -v and -vv, and --help prints usage on stdout', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  for (const flag of ['-v', '-vv']) {
    await uat.step(`beamtalk run Main run ${flag} outside a project still fails cleanly`, async () => {
      const r = await uat.bt(['run', 'Main', 'run', flag]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('No beamtalk.toml found');
    });
  }
  await uat.step('beamtalk run --help', async () => {
    const r = await uat.bt(['run', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? run/);
    expect(r.stdout).toContain('--connect');
    expect(r.stderr).toBe('');
  });
});
