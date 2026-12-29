// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 (BT-5722): a contract test for the REPL `:commands` that j6-live-dev does not cover, in a
// terminal (lib/repl.ts: a pty, ConPTY on Windows). Assertions are on what each command does
// (bindings listed, a class gone, a file written), never on the REPL's formatting beyond the
// words that name it. The last test reads the command list from `:help` and fails on a command
// that lib/repl-coverage.ts neither tests nor exempts.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, test, workspaceRegistrations, type Uat } from '../../lib/index.ts';
import { EXEMPT_REPL_COMMANDS, TESTED_REPL_COMMANDS } from '../../lib/repl-coverage.ts';
import { stageFixture } from '../../lib/release.ts';
import { plain } from '../../lib/project.ts';
import { ReplSession } from '../../lib/repl.ts';
import { noSuchClass } from '../../lib/error-words.ts';

const TAGS = ['@max-otp', '@j6'];
const SLOW = { timeoutMs: 120_000 };

/** A REPL in the counter_live project; the workspace is stopped, and checked, after. */
async function withRepl(uat: Uat, fn: (r: ReplSession, dir: string) => Promise<void>): Promise<void> {
  await uat.privateEpmdForAll();
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let repl: ReplSession | undefined;
  let done = false;
  try {
    repl = await uat.step('beamtalk repl starts and shows a prompt', () => ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 }), SLOW);
    await fn(repl, dir);
    done = true;
  } finally {
    await repl?.stop();
    const own = await ownWorkspaceIds(uat, dir).catch(() => []);
    const shared = own.length > 0 ? (await workspaceRegistrations(uat, own)).shared : ['no workspace of this project was listed'];
    const stop = await uat.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: 45_000 });
    const left = await remainingWorkspaceProcs(uat, 15, own);
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'registered on the shared epmd, not this test\'s own (BT-5396)').toEqual([]);
    }
  }
}

test('J6 REPL commands: bindings, clear, raw-mfa, show-codegen, interrupt, changes, dirty, recheck, flush, test, unload, help', { tag: TAGS }, async ({ uat }) => {
  await withRepl(uat, async (r) => {
    await uat.step(':bindings lists the names bound, :clear forgets them', async () => {
      await r.eval('x := 41');
      await r.eval('y := 2');
      const listed = await r.eval(':bindings');
      expect(listed).toMatch(/\bx\b/);
      expect(listed).toMatch(/\by\b/);
      expect(await r.eval(':clear')).toMatch(/cleared/i);
      expect(await r.eval(':bindings')).toMatch(/No bindings/i);
      expect(await r.eval('x'), 'a cleared binding is gone').toMatch(/^Error: Undefined variable: x/);
    });
    await uat.step(':raw-mfa switches the raw frames on and off', async () => {
      expect(await r.eval(':raw-mfa')).toMatch(/Raw frames on/i);
      expect(await r.eval(':raw-mfa off')).toMatch(/Raw frames off/i);
    });
    await uat.step(':show-codegen prints Core Erlang for an expression, and does not evaluate it', async () => {
      const out = await r.eval(':show-codegen 1 + 2');
      expect(out).toContain("call 'erlang':'+'");
      expect(out).toMatch(/\(1, 2\)|\b1,\s*2\b/);
    });
    await uat.step(':interrupt with nothing running answers and the REPL carries on', async () => {
      expect(await r.eval(':interrupt')).toMatch(/Interrupt/i);
      expect(await r.eval('1 + 1')).toBe('2');
    });
    await uat.step(':changes, :dirty and :recheck answer on a clean workspace', async () => {
      expect(await r.eval(':changes')).toMatch(/ChangeLog with 0 entries/);
      expect(await r.eval(':dirty')).toMatch(/#\{\}|no .*dirty/i);
      expect(await r.eval(':recheck image', 90_000)).toMatch(/#checked => \d+/);
      expect(await r.eval(':recheck'), 'without its argument the usage is shown').toMatch(/Usage: :recheck image/);
      expect(await r.eval(':flush')).not.toMatch(/error/i);
    }, SLOW);
    await uat.step(':test runs the project\'s tests, and names a class that does not exist', async () => {
      expect(await r.eval(':test', 90_000)).toMatch(/TestResult\(\d+ tests?, \d+ passed/);
      expect(await r.eval(':test NoSuchTestClass', 90_000)).toMatch(new RegExp(noSuchClass(uat.toolchain.version, 'NoSuchTestClass', "Class 'NoSuchTestClass' not found")));
    }, { timeoutMs: 200_000 });
    await uat.step(':unload takes a class out; an unknown class is an error with a hint', async () => {
      expect(await r.eval(':unload NoSuchClass')).toMatch(new RegExp(`${noSuchClass(uat.toolchain.version, 'NoSuchClass')}[\\s\\S]*Hint:`));
      expect(await r.eval(':unload Counter')).toMatch(/Counter.*removed/);
      expect(await r.eval('Counter spawn'), 'an unloaded class no longer spawns').toMatch(/^Error: |Unresolved class|not found/);
    });
    await uat.step(':help lists the commands, and :help <Class> documents one', async () => {
      expect(await r.eval(':help')).toContain(':remove-class');
      expect(await r.eval(':help Integer')).toMatch(/Integer/);
      expect(await r.eval(':help NoSuchClass')).toMatch(new RegExp(noSuchClass(uat.toolchain.version, 'NoSuchClass', "Class 'NoSuchClass' not found")));
    });
  });
});

test('J6 REPL commands: an unknown :command says so, it is not a parse error', { tag: TAGS }, async ({ uat }) => {
  await withRepl(uat, async (r) => {
    await uat.step(':bogus', async () => {
      const out = await r.eval(':bogus');
      expect(out, 'the REPL says the command is unknown').toMatch(/unknown command|not a command|no such command/i);
      expect(out, 'a parse error about `:` is what an expression gets').not.toMatch(/Unexpected token/);
    });
  });
});

test('J6 REPL commands: remove, rename and flush-destructive ask first, change the image, and write the disk only on :flush-destructive', { tag: TAGS }, async ({ uat }) => {
  await withRepl(uat, async (r, dir) => {
    const srcHas = async (text: string): Promise<boolean> => {
      for (const f of await readdir(join(dir, 'src'))) if ((await readFile(join(dir, 'src', f), 'utf8')).includes(text)) return true;
      return false;
    };
    await uat.step(':remove-method of a method the class does not define is an error with a hint', async () => {
      expect(await r.eval(':remove-method Counter nope')).toMatch(/does not define #nope[\s\S]*Hint:/);
    });
    await uat.step(':rename-method asks; n leaves the method, y renames it in the image only', async () => {
      expect(await r.confirm(':rename-method Counter increment bump', 'n')).toMatch(/Aborted/);
      expect(await r.eval('Counter spawn increment')).toBe('1');
      expect(await r.confirm(':rename-method Counter increment bump', 'y')).not.toMatch(/Aborted|Error/);
      expect(await r.eval('Counter spawn bump')).toBe('1');
      expect(await srcHas('increment ->'), 'the file still has the old selector before the flush').toBe(true);
    });
    await uat.step(':flush-destructive asks; n changes nothing, y writes the renamed method to the file', async () => {
      expect(await r.confirm(':flush-destructive', 'n')).toMatch(/Aborted/);
      expect(await srcHas('increment ->'), 'n changed nothing').toBe(true);
      const out = await r.confirm(':flush-destructive', 'y');
      expect(out, 'no conflict').not.toMatch(/conflict/i);
      expect(await srcHas('bump ->'), 'the method is renamed in the source').toBe(true);
      expect(await srcHas('increment ->'), 'and no longer has the old selector').toBe(false);
    });
    await uat.step(':rename-class asks; y renames it in the image, and :flush-destructive writes it to disk', async () => {
      expect(await r.confirm(':rename-class Counter Tally', 'n')).toMatch(/Aborted/);
      expect(await r.confirm(':rename-class Counter Tally', 'y')).not.toMatch(/Aborted|Error/);
      expect(await r.eval('Tally spawn bump')).toBe('1');
      expect(await srcHas('Actor subclass: Counter'), 'the file still has the old class before the flush').toBe(true);
      expect(await r.eval(':changes')).toMatch(/ChangeLog with [1-9]\d* entr(y|ies)/);
      expect(await r.eval(':dirty')).toMatch(/Tally/);
      const out = await r.confirm(':flush-destructive', 'y');
      expect(out, 'no conflict').not.toMatch(/conflict/i);
      expect(await srcHas('Actor subclass: Tally'), 'the class is renamed in the source').toBe(true);
      expect(await srcHas('Actor subclass: Counter'), 'and no longer has the old name').toBe(false);
    });
    await uat.step(':remove-class asks; y removes it from the image, and :flush-destructive deletes the file', async () => {
      expect(await r.confirm(':remove-class Tally', 'n')).toMatch(/Aborted/);
      expect(await r.eval('Tally spawn'), 'after n the class still spawns').toMatch(/^Actor\(Tally, [\d.]+\)/);
      await r.confirm(':remove-class Tally', 'y');
      expect(await r.eval('Tally spawn'), 'a removed class is gone').toMatch(/^Error: |Unresolved class|not found/);
      await r.confirm(':flush-destructive', 'y');
      expect(await srcHas('subclass: Tally'), 'the file is deleted').toBe(false);
    });
  });
});

test('J6 REPL commands: :join shares another shell\'s session, and a bad id is reported', { tag: TAGS }, async ({ uat }) => {
  await withRepl(uat, async (r, dir) => {
    await uat.step(':join without an id shows the usage; an unknown id is an error and this shell keeps its own bindings', async () => {
      await r.eval('mine := 5');
      expect(await r.eval(':join')).toMatch(/Usage: :join <session-id>/);
      expect(await r.eval(':join session_no_such_session')).toMatch(/Error/i);
      expect(await r.eval('mine'), 'a failed :join leaves this shell on its own session').toBe('5');
    });
    await uat.step(':join <id> in a second shell shares the first shell\'s bindings', async () => {
      await r.eval('shared := 41');
      const status = await uat.bt(['workspace', 'status'], { cwd: dir, timeoutMs: 45_000 });
      expect(status.code, status.stdout + status.stderr).toBe(0);
      // The shell that holds `shared` is the session with a live connection.
      const ids = [...status.stdout.matchAll(/^\s+(session_\w+)\s+[1-9]\d* connections?\s*$/gm)].map((m) => m[1]!);
      expect(ids.length, `no connected session in workspace status\n${status.stdout}`).toBeGreaterThan(0);
      let joined: ReplSession | undefined;
      try {
        joined = await ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 });
        let seen = false;
        for (const id of ids) {
          const out = await joined.eval(`:join ${id}`);
          if (/Joined session/i.test(out) && (await joined.eval('shared')) === '41') {
            seen = true;
            break;
          }
        }
        expect(seen, `:join of one of ${ids.join(', ')} must share the first shell's bindings`).toBe(true);
        expect(await joined.eval('shared + 1'), 'the joined shell can use the shared binding').toBe('42');
      } finally {
        await joined?.stop();
      }
    }, { timeoutMs: 180_000 });
  });
});

test('J6 REPL commands: every command `:help` lists has a contract test (or an exemption with a reason)', { tag: TAGS }, async ({ uat }) => {
  await withRepl(uat, async (r) => {
    await uat.step(':help against lib/repl-coverage.ts', async () => {
      const help = plain(await r.eval(':help'));
      // The first name of a row is the command, the rest are its aliases.
      const commands = help
        .split('\n')
        .map((l: string) => /^\s{2}(:[\w-]+)/.exec(l)?.[1])
        .filter((c: string | undefined): c is string => !!c);
      expect(commands.length, `no commands read from :help\n${help}`).toBeGreaterThan(10);
      const known = new Set([...TESTED_REPL_COMMANDS, ...Object.keys(EXEMPT_REPL_COMMANDS)]);
      expect(commands.filter((c) => !known.has(c)), 'commands with no contract test: add one, and list the command in lib/repl-coverage.ts').toEqual([]);
      expect([...known].filter((c) => !commands.includes(c)).sort(), 'commands in lib/repl-coverage.ts that :help no longer lists').toEqual([]);
    });
  });
});
