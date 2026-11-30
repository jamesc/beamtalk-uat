// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J2 Project lifecycle (ADR 0154 § 6): new -> fmt-check clean -> build -> test -> edit ->
// lint finds it -> fmt fixes it -> run -> new --app -> run . -> a REPL exits cleanly.
// Absorbs the legacy `smoke` (BUnit) scenario in the `test` step.
//
// Not here (Phase 3, per BT-5305): `build --escript` and running the escript.
//
// The ADR's last step reads "run . -> Ctrl+C exits cleanly". That is not the documented
// contract: `beamtalk run .` starts a background workspace and RETURNS (see
// `beamtalk run --help`), and Ctrl+C in a REPL only clears the line. So the journey
// asserts what is documented: `run .` exits 0 and the workspace is listed; `workspace
// stop` leaves no BEAM process and no epmd registration; and a REPL in a pty exits 0 on
// Ctrl+D. See BT-5305.

import { expect, remainingWorkspaceProcs, runInPty, scaffold, test, writeSource, type RunResult } from '../../lib/index.ts';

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
    stop = await uat.step('workspace stop', async () => uat.bt(['workspace', 'stop'], { cwd: dir, ...SLOW }), { timeoutMs: 200_000 });
  }

  await uat.step('workspace stop exited 0', async () => {
    expect(stop?.code, `${stop?.stdout}${stop?.stderr}`).toBe(0);
  });

  await uat.step('stop left no BEAM process and no epmd registration', async () => {
    const { procs, names } = await remainingWorkspaceProcs(uat);
    expect(procs, 'processes still running').toEqual([]);
    expect(names, 'epmd registrations still present').toEqual([]);
  });

  await uat.step('the workspace is listed as stopped', async () => {
    const r = await uat.bt(['workspace', 'list'], { cwd: dir });
    expect(r.stdout).toMatch(/stopped/);
    expect(r.stdout).toContain('(0 running, 1 stopped)');
  });
});
