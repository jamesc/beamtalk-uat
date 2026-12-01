// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J2 Project lifecycle (ADR 0154 § 6): new -> fmt-check clean -> build -> test -> edit ->
// lint finds it -> fmt fixes it -> run -> new --app -> run . -> a REPL exits cleanly.
// Absorbs the legacy `smoke` (BUnit) scenario in the `test` step.
//
// The escript step (BT-5318, ADR 0099) is its own test below: `build --escript --entry`, then
// the escript runs with no `beamtalk` on PATH.
//
// The ADR's last step reads "run . -> Ctrl+C exits cleanly". That is not the documented
// contract: `beamtalk run .` starts a background workspace and RETURNS (see
// `beamtalk run --help`), and Ctrl+C in a REPL only clears the line. So the journey
// asserts what is documented: `run .` exits 0 and the workspace is listed; `workspace
// stop` leaves no BEAM process and no epmd registration; and a REPL in a pty exits 0 on
// Ctrl+D. See BT-5305.
//
// Every node the first two J2 tests start (`run`, `test`, the `run .` workspace, the REPL's) is
// on the test's own epmd (`uat.privateEpmdForAll()`): since BT-5396 workspace nodes honour
// `ERL_EPMD_PORT`, and J2 checks its workspace registers there and not on the shared epmd.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, runInPty, scaffold, test, workspaceRegistrations, writeSource, type RunResult } from '../../lib/index.ts';
import { pathKey, pathWithout } from '../../lib/otp.ts';
import { findOnPath } from '../../lib/proc.ts';

const BUILD = { timeoutMs: 200_000 };
const SLOW = { timeoutMs: 180_000 };

// The class the legacy `smoke` scenario carried: a string and arithmetic, asserted by BUnit.
const SMOKE_CLASS = `/// Smoke: arithmetic and strings through the released toolchain.
Object subclass: Smoke

  class greet => "Hello from smoke!"

  class answer => 21 + 21

  class shout => Console printLine: "hello from j2"
`;
const SMOKE_TEST = `TestCase subclass: SmokeTest

  testGreet =>
    self assert: (Smoke greet) equals: "Hello from smoke!"

  testAnswer =>
    self assert: (Smoke answer) equals: 42
`;

test('J2: a library goes from new to run', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await scaffold(uat, 'lifecycle');

  await uat.step('fmt-check is clean on the scaffold', async () => {
    const r = await uat.bt(['fmt-check'], { cwd: dir });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  });

  await uat.step('build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, BUILD);

  await uat.step('test passes on the scaffold', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\b0 failed\b/);
  }, BUILD);

  await uat.step('edit: add a class with a lint finding (a stray `.`), and its BUnit test', async () => {
    await writeSource(dir, 'src/smoke.bt', SMOKE_CLASS + '\n  class tidy =>\n    x := 1.\n    x\n');
    await writeSource(dir, 'test/smoke_test.bt', SMOKE_TEST);
  });

  await uat.step('lint finds it', async () => {
    const r = await uat.bt(['lint'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('unnecessary `.`');
    expect(r.stderr).toContain('smoke.bt');
  });

  await uat.step('fmt-check agrees the file needs formatting', async () => {
    expect((await uat.bt(['fmt-check'], { cwd: dir })).code).toBe(1);
  });

  await uat.step('fmt fixes it; lint and fmt-check are now clean', async () => {
    const f = await uat.bt(['fmt'], { cwd: dir });
    expect(f.code, f.stderr).toBe(0);
    const l = await uat.bt(['lint'], { cwd: dir });
    expect(l.code, l.stderr).toBe(0);
    const c = await uat.bt(['fmt-check'], { cwd: dir });
    expect(c.code, c.stdout + c.stderr).toBe(0);
  });

  await uat.step('test passes with the new BUnit class (the legacy smoke scenario)', async () => {
    const r = await uat.bt(['test'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/SmokeTest: 2 tests, 2 passed/);
    expect(r.stdout).toMatch(/\b0 failed\b/);
  }, BUILD);

  await uat.step('run Smoke shout prints on stdout and exits 0', async () => {
    const r = await uat.bt(['run', 'Smoke', 'shout'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('hello from j2');
  }, BUILD);

  await uat.step('run of a selector that does not exist exits 1 with the error on stderr', async () => {
    const r = await uat.bt(['run', 'Smoke', 'nosuch'], { cwd: dir, ...SLOW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("does not understand 'nosuch'");
  }, BUILD);
});

test('J2: an application starts as a workspace with run . and stops cleanly', { tag: ['@max-otp', '@fast'] }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await scaffold(uat, 'svc', { app: true });

  await uat.step('build', async () => {
    const r = await uat.bt(['build'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, BUILD);

  await uat.step('run Main run prints the greeting', async () => {
    const r = await uat.bt(['run', 'Main', 'run'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Hello from svc!');
  }, BUILD);

  let stop: RunResult | undefined;
  // This test's workspace ids: the epmd checks below are scoped to them, so another test's
  // workspace is never this test's leak. Empty (listing failed): unscoped.
  let own: string[] = [];
  try {
    await uat.step('run . starts the application and returns exit 0 (documented service mode)', async () => {
      const r = await uat.bt(['run', '.'], { cwd: dir, ...SLOW });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).toMatch(/^Started svc v\d+\.\d+\.\d+/m);
      expect(r.stderr).toContain('Supervisor : SvcAppSup');
    }, BUILD);

    await uat.step('the workspace is listed as running', async () => {
      const r = await uat.bt(['workspace', 'list'], { cwd: dir });
      expect(r.code, r.stderr).toBe(0);
      // The summary line counts them, so a dead workspace would still print the word `running`.
      expect(r.stdout).toContain('(1 running, 0 stopped)');
      // `workspace list` elides the front of a long path with an ellipsis, so match the tail.
      expect(r.stdout).toMatch(/work[\\/]svc\s/);
    });

    await uat.step('the workspace node registered on this test\'s private epmd, not the shared one (BT-5396)', async () => {
      const ids = await ownWorkspaceIds(uat, dir);
      expect(ids, 'workspace list --format json --project <dir>').toHaveLength(1);
      const where = await workspaceRegistrations(uat, ids);
      expect(where.private, 'registered on the private epmd').toHaveLength(1);
      expect(where.shared, 'registered on the shared epmd').toEqual([]);
    });

    await uat.step('a REPL in a pty exits 0 on Ctrl+D', async () => {
      const r = await runInPty(
        uat.env.tmp,
        uat.toolchain.bin,
        ['repl'],
        [{ waitFor: '> ', send: '1 + 1\r', timeoutSeconds: 90 }, { send: '\x04', timeoutSeconds: 5 }],
        { cwd: dir, env: uat.env.childEnv(), transcript: uat.transcript, exitTimeoutSeconds: 30 },
      );
      expect(r.allWaitsMet, r.output).toBe(true);
      expect(r.code, r.output).toBe(0);
    }, { timeoutMs: 240_000 });
  } finally {
    // Best effort: a failed `run .` must stay the reported failure, so nothing is asserted here.
    own = await ownWorkspaceIds(uat, dir).catch(() => []);
    stop = await uat.step('workspace stop', async () => uat.bt(['workspace', 'stop'], { cwd: dir, ...SLOW }), { timeoutMs: 200_000 });
  }

  await uat.step('workspace stop exited 0', async () => {
    expect(stop?.code, `${stop?.stdout}${stop?.stderr}`).toBe(0);
  });

  await uat.step('stop left no BEAM process and no epmd registration', async () => {
    const { procs, names } = await remainingWorkspaceProcs(uat, 15, own);
    expect(procs, 'processes still running').toEqual([]);
    expect(names, 'epmd registrations still present').toEqual([]);
  });

  await uat.step('the workspace is listed as stopped', async () => {
    const r = await uat.bt(['workspace', 'list'], { cwd: dir });
    expect(r.stdout).toMatch(/stopped/);
    expect(r.stdout).toContain('(0 running, 1 stopped)');
  });
});

// ADR 0099: `build --escript --entry "<Class> <selector>"` packages the project as one file
// that runs on any machine with Erlang: the runtime and stdlib are inside it.
const ESCRIPT_CLASS = `/// Entry point of the escript step: prints, and echoes how many arguments it got.
Object subclass: Greeter

  class main: args =>
    Console printLine: "escript says hi"
    Console printLine: "args: " ++ args size printString
`;

test('J2: build --escript packages a file that runs with no beamtalk on PATH', { tag: ['@max-otp'] }, async ({ uat }) => {
  const dir = await scaffold(uat, 'esc');
  const out = join(dir, 'greeter');

  await uat.step('add the entry class', async () => {
    await writeSource(dir, 'src/greeter.bt', ESCRIPT_CLASS);
  });

  await uat.step('build --escript --entry "Greeter main:" creates the file', async () => {
    const r = await uat.bt(['build', '--escript', '--entry', 'Greeter main:', '-o', 'greeter'], { cwd: dir, ...SLOW });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain("Created escript 'greeter' (entry: Greeter main:)");
    expect(existsSync(out), `${out} must exist`).toBe(true);
  }, BUILD);

  // Everything a user has except the toolchain: erl stays, beamtalk goes.
  const base = uat.env.childEnv();
  const key = pathKey(base);
  const noBeamtalk = { [key]: pathWithout('beamtalk', base[key] ?? '') };

  await uat.step('beamtalk is not reachable from the run environment', async () => {
    expect(findOnPath('beamtalk', noBeamtalk[key]!), 'the escript must run without beamtalk on PATH').toBeUndefined();
    expect(findOnPath('escript', noBeamtalk[key]!), 'escript (part of Erlang) must stay on PATH').toBeDefined();
  });

  await uat.step('the escript exits 0 with the expected output and its arguments', async () => {
    const r = await uat.run('escript', [out, 'a', 'b'], { cwd: uat.env.tmp, env: noBeamtalk, timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('escript says hi');
    expect(r.stdout).toContain('args: 2');
  }, SLOW);

  await uat.step('without arguments it runs too', async () => {
    const r = await uat.run('escript', [out], { cwd: uat.env.tmp, env: noBeamtalk, timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('args: 0');
  }, SLOW);
});
