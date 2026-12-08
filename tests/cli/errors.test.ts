// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: error-message hygiene (BT-5722, ADR 0154 § 5). Across the failures a user hits, the
// toolchain answers with its own words: stderr names what is wrong (the file, the flag, the
// runtime), says what to do where the contract has a hint, and never shows the internals of the
// layers below it: raw Erlang shapes (`badarg`, `function_clause`, `{error,`, `.erl:`, `#Ref<`), a
// Rust panic or a backtrace. One test per failing command, so a leak in one names itself.

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, scaffold, test, writeSource, type RunResult, type Uat } from '../../lib/index.ts';

/** What a user must never be shown: the BEAM's or Rust's own error shapes. */
const RAW_ERLANG = /\bbadarg\b|\bfunction_clause\b|\bbadmatch\b|\bundef\b|\{error,|\.erl:\d*|#Ref<|\{'EXIT'/;
const RUST_PANIC = /panicked at|stack backtrace|RUST_BACKTRACE|internal error: entered unreachable|thread '.*' panicked/i;
/** An explicit help line, or one that starts with an instruction (after miette's gutter). */
const HINT = /^[\s│├╰─▶×]*(help|hint|tip)\s*:|^[\s│├╰─▶×]*(run|try|delete|remove|re-?run|regenerate|use|check that|make sure)\b|try '--help'/im;

interface Failing {
  name: string;
  /** Build the project; returns the directory to run in. */
  setup: (uat: Uat) => Promise<string>;
  args: string[];
  env?: (uat: Uat, dir: string) => Promise<Record<string, string>>;
  code: number;
  /** What stderr must name. */
  names: RegExp;
  /** The contract gives a hint for this failure. */
  hint: boolean;
}

const plain = (uat: Uat): Promise<string> => scaffold(uat, 'p');

const CASES: Failing[] = [
  {
    name: 'a manifest that is not TOML',
    setup: async (uat) => {
      const dir = await plain(uat);
      await writeSource(dir, 'beamtalk.toml', 'not = [valid\n');
      return dir;
    },
    args: ['build'],
    code: 1,
    names: /beamtalk\.toml/,
    hint: false,
  },
  {
    name: 'a manifest without a version',
    setup: async (uat) => {
      const dir = await plain(uat);
      await writeSource(dir, 'beamtalk.toml', '[package]\nname = "x"\n');
      return dir;
    },
    args: ['build'],
    code: 1,
    names: /beamtalk\.toml[\s\S]*version/,
    hint: false,
  },
  { name: 'check of a file that does not exist', setup: plain, args: ['check', 'src/nope.bt'], code: 1, names: /src[\\/]nope\.bt/, hint: false },
  { name: 'fmt of a file that does not exist', setup: plain, args: ['fmt', 'src/nope.bt'], code: 1, names: /src[\\/]nope\.bt/, hint: false },
  { name: 'test of a file that does not exist', setup: plain, args: ['test', 'test/nope.bt'], code: 1, names: /test[\\/]nope\.bt/, hint: false },
  {
    name: 'a syntax error',
    setup: async (uat) => {
      const dir = await plain(uat);
      await writeSource(dir, 'src/broken.bt', 'Object subclass: Broken\n  class f => )\n');
      return dir;
    },
    args: ['build'],
    code: 1,
    names: /broken\.bt:2:/,
    hint: false,
  },
  {
    name: 'a syntax error in a path dependency',
    setup: async (uat) => {
      const dir = await plain(uat);
      const dep = join(dir, '..', 'dep');
      await mkdir(dep, { recursive: true });
      await writeSource(dep, 'beamtalk.toml', '[package]\nname = "dep"\nversion = "0.1.0"\n');
      await writeSource(dep, 'src/dep.bt', 'Object subclass: Dep\n  class f -> Integer => )\n');
      await writeSource(dir, 'beamtalk.toml', '[package]\nname = "p"\nversion = "0.1.0"\n\n[dependencies]\ndep = { path = "../dep" }\n');
      await writeSource(dir, 'src/app.bt', 'Object subclass: App\n  class g => Dep f\n');
      return dir;
    },
    args: ['build'],
    code: 1,
    names: /dep\.bt:2:/,
    hint: false,
  },
  { name: 'a bad value for --format', setup: plain, args: ['lint', '--format', 'yaml'], code: 2, names: /yaml[\s\S]*(text|json)/, hint: true },
  { name: 'an unknown flag', setup: plain, args: ['build', '--output-dir'], code: 2, names: /--output-dir/, hint: true },
  {
    name: 'a corrupt beamtalk.lock',
    setup: async (uat) => {
      const dir = await plain(uat);
      await writeSource(dir, 'beamtalk.lock', 'garbage\n');
      return dir;
    },
    args: ['build'],
    code: 1,
    names: /beamtalk\.lock/,
    hint: true,
  },
  {
    name: 'no Erlang runtime on PATH',
    setup: plain,
    args: ['build'],
    // An empty directory as the whole PATH: no `erl`, and nothing else to find.
    env: async (uat) => {
      const empty = join(uat.env.work, 'empty-path');
      await mkdir(empty, { recursive: true });
      // Windows spells it `Path`: drop every other casing, so the one key left is the empty one.
      const others = Object.fromEntries(Object.keys(uat.env.childEnv()).filter((k) => k.toUpperCase() === 'PATH' && k !== 'PATH').map((k) => [k, undefined]));
      return { ...others, PATH: empty } as Record<string, string>;
    },
    code: 1,
    names: /Erlang/i,
    hint: false,
  },
];

function show(r: RunResult): string {
  return `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

for (const c of CASES) {
  test(`errors: ${c.name} is reported in the toolchain's own words`, { tag: '@max-otp' }, async ({ uat }) => {
    const dir = await c.setup(uat);
    const r = await uat.step(`beamtalk ${c.args.join(' ')}`, async () => uat.bt(c.args, { cwd: dir, env: c.env ? await c.env(uat, dir) : undefined, timeoutMs: 150_000 }), { timeoutMs: 170_000 });
    await uat.step('it fails with the documented exit code, naming what is wrong', async () => {
      expect(r.signal, show(r)).toBeNull();
      expect(r.code, show(r)).toBe(c.code);
      expect(r.stderr, `stderr does not name what is wrong\n${show(r)}`).toMatch(c.names);
    });
    if (c.hint) {
      await uat.step('stderr says what to do about it (a hint)', async () => {
        expect(r.stderr, show(r)).toMatch(HINT);
      });
    }
    await uat.step('no raw Erlang shape, Rust panic or backtrace in either stream', async () => {
      const text = `${r.stdout}\n${r.stderr}`;
      expect(text, show(r)).not.toMatch(RAW_ERLANG);
      expect(text, show(r)).not.toMatch(RUST_PANIC);
    });
  });
}
