// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, the launcher scripts (BT-6125, uat gap G12 from BT-6049; in-repo source
// cli_release.rs row 14). `beamtalk release` writes `bin/<name>` and `bin/<name>.cmd`: the Unix
// launcher is executable (0755), each launcher offers the operator verbs, and neither embeds the
// path the release was built in (a release is relocatable).
//
// No node is started, so no epmd port is needed. The mode check applies where file modes exist: on
// Windows `stat` reports no meaningful Unix mode, so that one step records why and checks nothing,
// while the verbs and the build-path steps still run there.

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../lib/index.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const NAME = 'hello_release';
const VERBS = ['foreground', 'stop', 'ping', 'remote_console', 'eval', 'rpc', 'version'];

/** `text` with every path separator as `/` and in lower case, so a Windows path matches either way. */
const normalise = (text: string): string => text.replace(/\\/g, '/').toLowerCase();

test('release launcher scripts: mode 0755, every verb offered, no build path (BT-6125)', async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const rel = await uat.step('beamtalk release', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
    return new Release(uat, built!, {});
  }, BUILD_STEP);
  const unix = join(rel.built.dir, 'bin', NAME);
  const cmd = join(rel.built.dir, 'bin', `${NAME}.cmd`);

  await uat.step('both launchers exist', async () => {
    expect(existsSync(unix), unix).toBe(true);
    expect(existsSync(cmd), cmd).toBe(true);
  });

  await uat.step('bin/<name> has mode 0755 (Unix; Windows has no file modes, so nothing to check there)', async () => {
    if (process.platform === 'win32') return;
    const mode = (await stat(unix)).mode & 0o777;
    expect(mode.toString(8), `mode of ${unix}`).toBe('755');
  });

  await uat.step('each launcher offers foreground, stop, ping, remote_console, eval, rpc and version', async () => {
    for (const file of [unix, cmd]) {
      const text = await readFile(file, 'utf8');
      for (const verb of VERBS) {
        expect(new RegExp(`(^|[^A-Za-z0-9_])${verb}([^A-Za-z0-9_]|$)`, 'm').test(text), `${verb} in ${file}`).toBe(true);
      }
    }
  });

  await uat.step('neither launcher contains the path the release was built in', async () => {
    // The directory `beamtalk release` ran in, and the release directory it wrote.
    for (const file of [unix, cmd]) {
      const text = normalise(await readFile(file, 'utf8'));
      for (const built of [project, rel.built.dir]) {
        expect(text.includes(normalise(built)), `${file} contains ${built}`).toBe(false);
      }
    }
  });
});
