// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Dependency-manifest edge cases (BT-5721; BT-5133, BT-5186): what a user meets when a
// dependency's manifest or source is not the happy path. Path dependencies only, so nothing
// is fetched: every package here is one this test scaffolds with `beamtalk new` and edits.
// (The git cases, diamond, version conflict and a cycle through git dependencies, are in
// tests/cli/deps/update.test.ts, with its local bare repositories.)
//
//   - a dependency's manifest with keys this toolchain does not know: it builds, warning once;
//   - a native dependency constraint with a 4-segment hex version: accepted;
//   - two dependencies, or a dependency and the project, defining one class name: named;
//   - a cycle of path dependencies: the error names the cycle;
//   - an error in a dependency's source: reported against the dependency's file.

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, listFiles, plain, scaffold, test, writeSource, type RunResult, type Uat } from '../../lib/index.ts';

const BUILD = { timeoutMs: 150_000 };
const STEP = { timeoutMs: 180_000 };

const out = (r: RunResult) => `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

/** Add `name = { path = "../<name>" }` under `[dependencies]` of the package at `dir`. */
async function dependOn(dir: string, ...names: string[]): Promise<void> {
  const path = join(dir, 'beamtalk.toml');
  const text = await readFile(path, 'utf8');
  if (!/^\[dependencies\][ \t]*\r?$/m.test(text)) throw new Error(`no [dependencies] table in ${path}`);
  const lines = names.map((n) => `${n} = { path = "../${n}" }`).join('\n');
  await writeFile(path, text.replace(/^\[dependencies\][ \t]*\r?$/m, `[dependencies]\n${lines}`));
}

/** Append `extra` to the manifest of the package at `dir`. */
async function appendManifest(dir: string, extra: string): Promise<void> {
  const path = join(dir, 'beamtalk.toml');
  await writeFile(path, `${await readFile(path, 'utf8')}\n${extra}`);
}

/** Put `key = value` as the first line of the `[package]` table of the package at `dir`. */
async function addPackageKey(dir: string, line: string): Promise<void> {
  const path = join(dir, 'beamtalk.toml');
  const text = await readFile(path, 'utf8');
  if (!/^\[package\][ \t]*\r?$/m.test(text)) throw new Error(`no [package] table in ${path}`);
  await writeFile(path, text.replace(/^\[package\][ \t]*\r?$/m, `[package]\n${line}`));
}

/** A one-class source file: `Object subclass: <cls>` answering `who` with `value`. */
const whoClass = (cls: string, value: string) => `// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// ${cls}.\nObject subclass: ${cls}\n\n  /// Who defined this class.\n  class who => "${value}"\n`;

/** `/`-separated, so a path in a diagnostic reads the same on Windows. */
const slashes = (s: string) => plain(s).replace(/\\/g, '/');

async function build(uat: Uat, dir: string): Promise<RunResult> {
  return uat.bt(['build'], { cwd: dir, ...BUILD });
}

test('a path dependency whose manifest has unknown keys builds, with one warning per key naming the dependency\'s manifest', { tag: '@max-otp' }, async ({ uat }) => {
  const app = await scaffold(uat, 'app');
  const dep = await scaffold(uat, 'newer_dep');
  await uat.step('newer_dep\'s beamtalk.toml: an unknown top-level table and an unknown key in [package]', async () => {
    await addPackageKey(dep, 'future-package-key = "from a newer beamtalk"');
    await appendManifest(dep, '[future-table]\nsetting = 1\n');
    await dependOn(app, 'newer_dep');
  });
  const r = await uat.step('beamtalk build of the dependent', async () => {
    const res = await build(uat, app);
    expect(res.code, out(res)).toBe(0);
    expect(res.stdout).toBe('');
    return res;
  }, STEP);
  await uat.step('stderr warns once for each unknown key, naming the dependency\'s manifest', async () => {
    const lines = slashes(r.stderr).split('\n');
    for (const key of ['future-package-key', 'future-table']) {
      const warned = lines.filter((l) => l.includes(key) && l.includes('newer_dep/beamtalk.toml'));
      expect(warned, `warnings about ${key} naming newer_dep/beamtalk.toml\n${out(r)}`).toHaveLength(1);
    }
  });
  await uat.step('the dependency was compiled: a second build has nothing to do and warns no more than the first', async () => {
    const again = await build(uat, app);
    expect(again.code, out(again)).toBe(0);
    const warned = slashes(again.stderr).split('\n').filter((l) => /future-(package-key|table)/.test(l));
    expect(warned.length, out(again)).toBeLessThanOrEqual(2);
  }, STEP);
});

test('a native dependency constraint with a 4-segment hex version is accepted; five segments are refused, naming the limit', { tag: '@max-otp' }, async ({ uat }) => {
  // Accepted at manifest level (`check` parses [native.dependencies]); resolving it would
  // fetch from hex.pm, which this gated test never does.
  const dir = await scaffold(uat, 'quad');
  await appendManifest(dir, '[native.dependencies]\nquad_native = "1.2.3.4"\n');
  await uat.step('beamtalk check with quad_native = "1.2.3.4"', async () => {
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, out(r)).toBe(0);
    expect(plain(r.stderr)).not.toMatch(/invalid version constraint|too many segments/);
  });
  await uat.step('beamtalk check with quad_native = "~> 1.2.3.4"', async () => {
    const path = join(dir, 'beamtalk.toml');
    await writeFile(path, (await readFile(path, 'utf8')).replace('"1.2.3.4"', '"~> 1.2.3.4"'));
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, out(r)).toBe(0);
    expect(plain(r.stderr)).not.toMatch(/invalid version constraint|too many segments/);
  });
  await uat.step('beamtalk check with quad_native = "1.2.3.4.5": exit 1, naming the dependency and the limit', async () => {
    const path = join(dir, 'beamtalk.toml');
    await writeFile(path, (await readFile(path, 'utf8')).replace('"~> 1.2.3.4"', '"1.2.3.4.5"'));
    const r = await uat.bt(['check'], { cwd: dir });
    expect(r.code, out(r)).toBe(1);
    expect(plain(r.stderr)).toContain("Native dependency 'quad_native'");
    expect(plain(r.stderr)).toMatch(/too many segments/);
    expect(r.stdout).toBe('');
  });
});

test('two dependencies defining the same class name: using it is an error naming both packages, never a silent pick', { tag: '@max-otp' }, async ({ uat }) => {
  const app = await scaffold(uat, 'clash_app');
  const one = await scaffold(uat, 'dep_one');
  const two = await scaffold(uat, 'dep_two');
  await writeSource(one, 'src/shared.bt', whoClass('Shared', 'dep_one'));
  await writeSource(two, 'src/shared.bt', whoClass('Shared', 'dep_two'));
  await writeSource(app, 'src/user.bt', '// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// Uses Shared.\nObject subclass: User\n\n  /// Whose Shared answers.\n  class who => Shared who\n');
  await dependOn(app, 'dep_one', 'dep_two');
  await uat.step('beamtalk build', async () => {
    const r = await build(uat, app);
    expect(r.code, out(r)).toBe(1);
    const err = plain(r.stderr);
    expect(err).toContain('is defined by more than one package in the dependency graph');
    expect(err).toContain('dep_one@Shared');
    expect(err).toContain('dep_two@Shared');
    expect(slashes(r.stderr)).toContain('declared in dep_one/src/shared.bt');
    expect(slashes(r.stderr)).toContain('declared in dep_two/src/shared.bt');
    expect(r.stdout).toBe('');
  }, STEP);
});

test('a dependency class with the same name as a project class is a named clash, never a silent override', { tag: '@max-otp' }, async ({ uat }) => {
  const app = await scaffold(uat, 'own_app');
  const dep = await scaffold(uat, 'other_dep');
  await writeSource(dep, 'src/shared.bt', whoClass('Shared', 'other_dep'));
  await writeSource(app, 'src/shared.bt', whoClass('Shared', 'own_app'));
  await dependOn(app, 'other_dep');
  const r = await uat.step('beamtalk build', () => build(uat, app), STEP);
  await uat.step('the clash is named: the class and the dependency that also defines it', async () => {
    expect([0, 1], `a build error or a warning, not a crash\n${out(r)}`).toContain(r.code);
    // One diagnostic (its message and notes) names both the class and the other package.
    const said = plain(r.stdout + r.stderr);
    const named = said.split(/\n(?=\S)/).filter((d) => /\bShared\b/.test(d) && /\bother_dep\b/.test(d));
    expect(named, out(r)).not.toEqual([]);
  });
  if (r.code === 0) {
    // A warning, not an error: then the project's own class must still be the one that runs.
    await uat.step('the build went ahead: the project\'s own Shared answers, not the dependency\'s', async () => {
      await writeSource(app, 'test/sharedtest.bt', '// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\nTestCase subclass: SharedTest\n\n  testOwnClassWins => self assert: (Shared who) equals: "own_app"\n');
      const t = await uat.bt(['test'], { cwd: app, ...BUILD });
      expect(t.code, out(t)).toBe(0);
    }, STEP);
  }
});

test('a cycle of path dependencies is refused, and the error names the cycle', { tag: '@max-otp' }, async ({ uat }) => {
  const x = await scaffold(uat, 'cyc_x');
  const y = await scaffold(uat, 'cyc_y');
  await dependOn(x, 'cyc_y');
  await dependOn(y, 'cyc_x');
  await uat.step('beamtalk build in cyc_x (cyc_x -> cyc_y -> cyc_x)', async () => {
    const r = await build(uat, x);
    expect(r.code, out(r)).toBe(1);
    expect(plain(r.stderr)).toMatch(/[Cc]ircular dependency[^\n]*cyc_x -> cyc_y -> cyc_x/);
    expect(r.stdout).toBe('');
  }, STEP);
  await uat.step('neither package was compiled, wherever its build output would go', async () => {
    for (const dir of [x, y]) {
      const built = existsSync(join(dir, '_build')) ? await listFiles(join(dir, '_build')) : [];
      expect(built.filter((f) => f.endsWith('.beam')), dir).toEqual([]);
    }
  });
});

test('an error in a dependency\'s source is reported against the dependency\'s file, not the project\'s', { tag: '@max-otp' }, async ({ uat }) => {
  const app = await scaffold(uat, 'err_app');
  const dep = await scaffold(uat, 'broken_dep');
  await writeSource(dep, 'src/broken.bt', '// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// Does not parse.\nObject subclass: Broken\n\n  class oops => (1 +\n');
  await dependOn(app, 'broken_dep');
  await uat.step('beamtalk build of the dependent', async () => {
    const r = await build(uat, app);
    expect(r.code, out(r)).toBe(1);
    const err = slashes(r.stderr);
    expect(err, out(r)).toMatch(/broken_dep\/src\/broken\.bt/);
    // Every file a diagnostic points at is the dependency's: none is under the project.
    const pointed = [...err.matchAll(/[─-]\[((?:[A-Za-z]:)?[^\]:]+\.bt):\d+:\d+\]/g)].map((m) => m[1]!);
    expect(pointed.length, out(r)).toBeGreaterThan(0);
    for (const f of pointed) expect(f, out(r)).toMatch(/broken_dep\/src\/broken\.bt$/);
    expect(r.stdout).toBe('');
  }, STEP);
});
