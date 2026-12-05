// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// A project in a directory with spaces and parentheses (BT-5721): `my dir (1)`, the name a
// file manager gives a second copy. Every other test works in `btuat-xxxx/work`, which has
// neither. `new`, `build`, `test`, `release`, then the release's launcher started, pinged,
// called and stopped, on every target. On Windows this is the `.cmd` launcher's handling of
// `(`, `)` and the space in its own path (lib/release.ts quotes the path for real).

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, plain, test, type RunResult } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease } from '../../lib/release.ts';

const SPACED = 'my dir (1)';
const NAME = 'spaced';
const STEP = { timeoutMs: 180_000 };

const out = (r: RunResult) => `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

test('new, build, test, release and the launcher all work in a directory named "my dir (1)"', { tag: '@max-otp' }, async ({ uat }) => {
  const parent = join(uat.env.work, SPACED);
  const project = join(parent, NAME);
  await uat.step(`beamtalk new ${NAME} --app, in "${SPACED}"`, async () => {
    await mkdir(parent, { recursive: true });
    const r = await uat.bt(['new', NAME, '--app'], { cwd: parent });
    expect(r.code, out(r)).toBe(0);
    expect(existsSync(join(project, 'beamtalk.toml'))).toBe(true);
  });
  await uat.step('beamtalk build', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
    expect(existsSync(join(project, '_build', 'dev', 'ebin', `${NAME}.app`))).toBe(true);
  }, STEP);
  await uat.step('beamtalk test: the scaffolded test passes', async () => {
    const r = await uat.bt(['test'], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, out(r)).toBe(0);
    expect(plain(r.stdout + r.stderr)).toMatch(/\b1 passed, 0 failed\b/);
  }, STEP);
  const env: Record<string, string> = { RELEASE_NODE: uat.env.nodeName('spaced'), RELEASE_COOKIE: uat.env.cookie() };
  const rel = await uat.step('beamtalk release: the release and its launcher are under "my dir (1)"', async () => {
    const { result, built } = await buildRelease(uat, project, [], { timeoutMs: 150_000 });
    expect(result.code, out(result)).toBe(0);
    expect(built!.name).toBe(NAME);
    expect(built!.dir).toContain(SPACED);
    const release = new Release(uat, built!, env);
    expect(existsSync(release.launcher.path), release.launcher.path).toBe(true);
    return release;
  }, STEP);
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));
  await uat.step('the launcher reports the release version', async () => {
    const r = await rel.version();
    expect(r.code, out(r)).toBe(0);
    expect(r.stdout.split(/\r?\n/)[0]?.trim()).toBe(`${NAME} 0.1.0`);
  });
  const node = await uat.step('start: foreground in the background, until ping answers', async () => {
    const proc = await rel.foreground();
    const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${NAME} in "${SPACED}"` });
    expect(pong.stdout).toMatch(/is running \(pong\)/);
    return proc;
  }, { timeoutMs: 120_000 });
  await uat.step('rpc "Beamtalk releaseInfo" names the release', async () => {
    const { result, value } = await rel.rpcTerm('Beamtalk releaseInfo');
    expect(result.code, out(result)).toBe(0);
    expect((value as { release?: unknown }).release, result.stdout).toBe(NAME);
  });
  await uat.step('stop: the node exits cleanly', async () => {
    const r = await rel.stop();
    expect(r.code, out(r)).toBe(0);
    expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(0);
  });
});
