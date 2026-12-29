// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, rpc to an unknown class (BT-6123, uat gap G10 from BT-6049). Its own file: every
// test in j4-releases.test.ts is a Phase 2 blocking-set member (tests/harness/blocking-set.test.ts),
// and this one lands incubating.

import { join } from 'node:path';
import { out } from '../../lib/adversarial.ts';
import { expect, test } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';
import { noSuchClass } from '../../lib/error-words.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
const NAME = 'hello_release';

// BT-5408: a release launcher is not a workspace, so the hint for an unknown class must not send
// the operator to a REPL (or to `beamtalk run`, or to a workspace or `--connect`).
const REPL_ADVICE = /\brepl\b|beamtalk run\b|--connect|workspace/i;

test('release rpc to an unknown class hints without pointing at a REPL (BT-6123)', async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j4unk'), RELEASE_COOKIE: uat.env.cookie() };
  const rel = await uat.step('beamtalk release (the fixture)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, out(result)).toBe(0);
    return new Release(uat, built!, env);
  }, BUILD_STEP);
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));

  await uat.step('rpc to a class that does not exist: a hint, and no REPL advice', async () => {
    const node = await rel.foreground(`${NAME} foreground`);
    try {
      // A stdlib class answers once the node has booted (as in j4-releases).
      await waitForClient(() => rel.rpc('Beamtalk releaseInfo'), { proc: node, timeoutMs: 90_000, what: NAME });
      const r = await rel.rpc('NoSuchClassBt6123 run');
      const text = `${r.stdout}\n${r.stderr}`;
      expect(r.code, out(r)).not.toBe(0);
      expect(text, out(r)).toMatch(new RegExp(noSuchClass(uat.toolchain.version, 'NoSuchClassBt6123')));
      expect(text, out(r)).toMatch(/Hint:/i);
      expect(text, `the hint points at a REPL or workspace:\n${out(r)}`).not.toMatch(REPL_ADVICE);
    } finally {
      await rel.stop();
      await Promise.race([node.done, new Promise((r) => setTimeout(r, 15_000))]);
      await node.stop();
    }
  }, START_STEP);
});
