// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, launcher arguments (BT-6114, uat gap G1 from BT-6049). Its own file: every test in
// j4-releases.test.ts is a Phase 2 blocking-set member (tests/harness/blocking-set.test.ts), and
// this one lands incubating.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { out, payload, payloadsThatRan } from '../../lib/adversarial.ts';
import { expect, test } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
const NAME = 'hello_release';

// BT-6114 (uat gap G1, from BT-6049): what the release launcher's `rpc` and `eval` hand to the node.
// adversarial/injection.test.ts only checks that nothing unexpected ran; this test checks the
// argument arrives byte for byte: parentheses, cmd.exe percent sequences (a FOR-variable look-alike
// and a trailing `%`), and, on Windows, non-ASCII text (launcher.cmd round-trips it as UTF-8).
// Each argument carries no whitespace: the launcher splits the entry on it.
const ECHO = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Echoes an rpc argument back, and checks an eval argument (BT-6114).
Object subclass: Echo
  /// The arguments, unchanged.
  class echo: s => s

  /// Exit 7 unless the one argument is $BT_UAT_EXPECT (compared as print strings).
  class check: s =>
    ((s size =:= 1)
      and: [s first printString =:= (System getEnv: "BT_UAT_EXPECT") printString])
        ifFalse: [Program exit: 7]
`;

test('launcher rpc and eval deliver parentheses, percent sequences and non-ASCII text unchanged (BT-6114)', async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  await writeFile(join(project, 'src', 'echo.bt'), ECHO);
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('j4args'), RELEASE_COOKIE: uat.env.cookie() };
  const rel = await uat.step('beamtalk release (the fixture plus Echo)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, out(result)).toBe(0);
    return new Release(uat, built!, env);
  }, BUILD_STEP);
  const p = await payload(uat, 'launcher');
  const cmdPayload = p.command.replace(/^node /, 'node;');
  const args: Record<string, string> = {
    parentheses: `p(a)r)&${cmdPayload}`,
    'plain parentheses': '(a(b)c)',
    'percent sequences': '%Y-%m-%d_%Z%~dpY',
    'trailing percent': 'x%',
  };
  if (process.platform === 'win32') args['non-ASCII'] = '日本語-é-€';
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));

  await uat.step('eval (no node): the argument arrives byte for byte, and nothing runs', async () => {
    for (const [what, arg] of Object.entries(args)) {
      // `Echo check:` exits 7 unless it got exactly `arg`. It reads the expected value with
      // `System getEnv:`, which cannot carry non-ASCII on Windows; there only rpc checks it.
      const selector = /^[\x00-\x7f]*$/.test(arg) ? 'check:' : 'echo:';
      const r = await rel.withEnv({ ...env, BT_UAT_EXPECT: arg }).verb('eval', [`Echo ${selector} ${arg}`]);
      expect(r.code, `eval, ${what}\n${out(r)}`).toBe(0);
      expect(await payloadsThatRan(uat), `eval, ${what}`).toEqual([]);
    }
  }, { timeoutMs: 180_000 });

  const node = await uat.step('start the node, until rpc reaches Echo', async () => {
    const proc = await rel.foreground();
    await waitForClient(() => rel.rpc('Echo echo: ready'), { proc, timeoutMs: 90_000, what: NAME });
    return proc;
  }, START_STEP);
  try {
    await uat.step('rpc: the argument arrives byte for byte, and nothing runs', async () => {
      for (const [what, arg] of Object.entries(args)) {
        const { result, value } = await rel.rpcTerm(`Echo echo: ${arg}`);
        expect(result.code, `rpc, ${what}\n${out(result)}`).toBe(0);
        expect(value, `rpc, ${what}: the argument as the node received it\n${out(result)}`).toEqual([arg]);
        expect(await payloadsThatRan(uat), `rpc, ${what}`).toEqual([]);
      }
    }, { timeoutMs: 180_000 });
  } finally {
    if (!node.exited) {
      await rel.stop();
      await Promise.race([node.done, new Promise((r) => setTimeout(r, 15_000))]);
      await node.stop();
    }
  }
  await uat.step('stop: the node exited cleanly', async () => {
    expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(0);
  });
});
