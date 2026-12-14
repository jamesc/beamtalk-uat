// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, no test-only app (BT-6121, gap G8 of BT-6049; in-repo source cli_release.rs
// row 27). A release built by `beamtalk release` ships the application and its runtime
// dependencies, never an app that exists only for testing (`test_support`, ...). The project
// below has a `test/` directory with a BUnit test, so a toolchain that stages test code into
// the release has something to stage. The release is read three ways: its `lib/` tree, its
// `.rel` file and its tarball.
//
// Nothing is started, so no node (and no epmd) is involved. Not `@fast`: it lands incubating.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../lib/index.ts';
import { buildRelease, stageFixture } from '../../lib/release.ts';
import { listTarGzNames } from '../../lib/tarball.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const NAME = 'hello_release';

/** An application name that only a test would need: `test_support`, `beamtalk_test_support`, `*_tests`, `bunit`, ... */
const TEST_ONLY = /test_support|(^|_)tests?(_|$)|(^|_)bunit(_|$)/;

/** `<app>-<vsn>` or `<app>` to `<app>`. */
const appOf = (entry: string) => entry.replace(/-\d.*$/, '');

test('a release contains no test-only app in lib/, its .rel file or its tarball (BT-6121)', async ({ uat }) => {
  const built = await uat.step('beamtalk release of a project that has tests', async () => {
    const project = await stageFixture(NAME, join(uat.env.work, 'project'));
    await mkdir(join(project, 'test'), { recursive: true });
    await writeFile(join(project, 'test', 'counter_test.bt'), 'TestCase subclass: CounterTest\n  testSpawn => self assert: true\n');
    const { result, built } = await buildRelease(uat, project, ['--no-include-erts']);
    expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
    expect(built!.name).toBe(NAME);
    expect(built!.tarball, 'beamtalk release reported no tarball').toBeTruthy();
    return built!;
  }, BUILD_STEP);

  await uat.step('lib/ has the application and no test-only app', async () => {
    const apps = (await readdir(join(built.dir, 'lib'))).map(appOf);
    expect(apps, `lib/ of ${built.dir}`).toContain(NAME);
    expect(apps.filter((a) => TEST_ONLY.test(a)), 'test-only apps in lib/').toEqual([]);
  });

  await uat.step('the .rel file lists the application and no test-only app', async () => {
    const rel = await readFile(join(built.dir, 'releases', built.vsn, `${NAME}.rel`), 'utf8');
    // Application entries are `{app, "vsn"}` tuples.
    const apps = [...rel.matchAll(/\{\s*([a-z][a-zA-Z0-9_@]*)\s*,\s*"[^"]*"\s*\}/g)].map((m) => m[1]!);
    expect(apps, `applications in ${NAME}.rel`).toContain(NAME);
    expect(apps.filter((a) => TEST_ONLY.test(a)), 'test-only apps in the .rel file').toEqual([]);
  });

  await uat.step('the tarball has the application and no test-only app', async () => {
    // Read in process: GNU tar on Windows takes `C:\...` for a remote host (BT-6204).
    const entries = (await listTarGzNames(built.tarball!)).map((l) => l.trim().replace(/^\.\//, '')).filter(Boolean);
    const apps = new Set(entries.filter((e) => e.startsWith('lib/')).map((e) => appOf(e.split('/')[1] ?? '')));
    expect(apps, 'applications under lib/ in the tarball').toContain(NAME);
    expect([...apps].filter((a) => TEST_ONLY.test(a)), 'test-only apps in the tarball').toEqual([]);
  });
});
