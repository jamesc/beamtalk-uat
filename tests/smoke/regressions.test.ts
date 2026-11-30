// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Permanent regression tests (CLAUDE.md rule 4) whose fixture uat owns, so they do not
// depend on a third-party package keeping the shape (J9 covers the same bugs on the
// real packages, but a package can move on).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../lib/index.ts';

// BT-5283 made `^` early returns check against the declared return type; it rejected
// the `x isError ifTrue: [^x]` error-propagation idiom (mint's `connect:port:options:`,
// catalina, buccaneer) until BT-5290. Shape: a Result from a method with a DIFFERENT ok
// type is propagated by an early return.
const PROPAGATE = `/// BT-5283 / BT-5290: the \`x isError ifTrue: [^x]\` error-propagation idiom.
Object subclass: Propagate

  /// The size of \`s\`, or an error for an empty string.
  class parse: s :: String -> Result(Integer, Object) =>
    s isEmpty ifTrue: [^Result error: #empty]
    Result ok: s size

  /// \`parse:\`'s error propagated by an early return from a method whose ok type differs.
  class describe: s :: String -> Result(String, Object) =>
    n := self parse: s
    n isError ifTrue: [^n]
    Result ok: n value printString
`;
const PROPAGATE_TEST = `TestCase subclass: PropagateTest

  testOk => self assert: (Propagate describe: "abc") value equals: "3"

  testPropagatesError => self assert: (Propagate describe: "") isError equals: true
`;

test('BT-5283/BT-5290: x isError ifTrue: [^x] builds and tests with --warnings-as-errors', { tag: '@max-otp' }, async ({ uat }) => {
  const dir = join(uat.env.work, 'bt5283');
  await uat.step('scaffold the fixture', async () => {
    const r = await uat.bt(['new', 'bt5283']);
    expect(r.code, r.stderr).toBe(0);
    await writeFile(join(dir, 'src', 'propagate.bt'), PROPAGATE);
    await writeFile(join(dir, 'test', 'propagate_test.bt'), PROPAGATE_TEST);
  });
  await uat.step('beamtalk build --warnings-as-errors', async () => {
    const r = await uat.bt(['build', '--warnings-as-errors'], { cwd: dir, timeoutMs: 180_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, { timeoutMs: 200_000 });
  await uat.step('beamtalk test --warnings-as-errors', async () => {
    const r = await uat.bt(['test', '--warnings-as-errors'], { cwd: dir, timeoutMs: 240_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/PropagateTest: 2 tests, 2 passed/);
  }, { timeoutMs: 260_000 });
});
