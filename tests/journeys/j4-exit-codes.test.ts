// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, launcher exit codes (BT-6118, uat gap G5 from BT-6049). Its own file: every test in
// j4-releases.test.ts is a Phase 2 blocking-set member (tests/harness/blocking-set.test.ts), and
// this one lands incubating.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { out } from '../../lib/adversarial.ts';
import { expect, test } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
const NAME = 'hello_release';

// The launcher passes `eval` and `rpc` one argument as text, so each entry point is a unary class
// method with its code written in.
const QUITTER = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Ends the node with a chosen exit code (BT-6118).
Actor subclass: Quitter
  exitWith: n => Program exit: n
  haltWith: n => System halt: n

  /// True when this node's root supervisor started the named Quitter.
  class supervised => (Quitter named: #quitter) isOk

  /// eval: exit 5 when the root supervisor did not start the named Quitter, 9 when it did.
  class evalExit => (Quitter named: #quitter) isOk ifTrue: [Program exit: 9] ifFalse: [Program exit: 5]

  /// An actor ends the node: Program exit: 3, System halt: 4.
  class actorExit => self spawn exitWith: 3
  class actorHalt => self spawn haltWith: 4
`;

test('release eval and foreground exit with Program exit: and System halt: codes (BT-6118)', async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  await writeFile(join(project, 'src', 'quitter.bt'), QUITTER);
  const supPath = join(project, 'src', 'hello_release_app_sup.bt');
  const sup = await readFile(supPath, 'utf8');
  const withChild = sup.replace('childSpecs => #()', 'childSpecs => #((Quitter supervisionSpec withName: #quitter withRestart: #permanent))');
  expect(withChild, 'the fixture supervisor has an empty childSpecs').not.toBe(sup);
  await writeFile(supPath, withChild);
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j4exit'), RELEASE_COOKIE: uat.env.cookie() };
  const rel = await uat.step('beamtalk release (the fixture plus Quitter under the root supervisor)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, out(result)).toBe(0);
    return new Release(uat, built!, env);
  }, BUILD_STEP);
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));

  await uat.step('eval: Program exit: 5 is the launcher exit code, and the root supervisor did not start', async () => {
    // evalExit exits 9 if the throwaway VM had started the root supervisor (and its Quitter).
    const r = await rel.verb('eval', ['Quitter evalExit']);
    expect(r.code, out(r)).toBe(5);
  }, { timeoutMs: 120_000 });

  for (const [selector, code, what] of [
    ['actorExit', 3, 'an actor\'s Program exit: 3'],
    ['actorHalt', 4, 'an actor\'s System halt: 4'],
  ] as const) {
    await uat.step(`foreground: ${what} stops the node with exit code ${code}`, async () => {
      const node = await rel.foreground(`${NAME} foreground (${selector})`);
      try {
        await waitForClient(() => rel.rpc('Quitter supervised'), { proc: node, timeoutMs: 90_000, what: NAME });
        // The node goes down mid-call: the rpc itself fails, its exit code is not the point.
        await rel.rpc(`Quitter ${selector}`);
        expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(code);
      } finally {
        if (!node.exited) {
          await rel.stop();
          await Promise.race([node.done, new Promise((r) => setTimeout(r, 15_000))]);
          await node.stop();
        }
      }
    }, START_STEP);
  }
});
