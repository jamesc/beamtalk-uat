// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, the staged tree and the tarball (BT-6120, gap G7 of BT-6049; in-repo source
// cli_release.rs rows 7, 8 and 12). `beamtalk release` stages the release the way an operator
// receives it: the `.rel`, `start.boot`, `RELEASES`, `shapes.json` and a bundled ERTS; the
// tarball is the whole release (every staged file except `RELEASES` and `.beamtalk-release`);
// and a booted node already has its root supervisor running.
//
// The boot test starts a node on a private epmd port (`uat.privateEpmd()`, lib/node.ts).
// Not `@fast` or `@max-otp`: they land incubating.

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, test, type Uat } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';
import { listTar } from '../../lib/tarball.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
const NAME = 'hello_release';
const VSN = '1.0.0';

async function build(uat: Uat): Promise<{ rel: Release; env: Record<string, string> }> {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const env = { RELEASE_NODE: uat.env.nodeName('j4'), RELEASE_COOKIE: uat.env.cookie() };
  const { result, built } = await buildRelease(uat, project);
  expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  expect(built!.vsn).toBe(VSN);
  return { rel: new Release(uat, built!, env), env };
}

/** Every non-directory under `root`, as forward-slash paths relative to it. */
async function stagedFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(root, p).split(sep).join('/'));
    }
  };
  await walk(root);
  return out.sort();
}

test('the staged release tree holds the .rel, start.boot, RELEASES, shapes.json and the bundled ERTS (BT-6120)', async ({ uat }) => {
  const { rel } = await uat.step('beamtalk release (bundles ERTS)', () => build(uat), BUILD_STEP);
  const dir = rel.built.dir;
  const version = join(dir, 'releases', VSN);

  await uat.step('releases/<vsn> has the .rel, start.boot and shapes.json', async () => {
    for (const f of [`${NAME}.rel`, 'start.boot', 'shapes.json']) {
      expect(existsSync(join(version, f)), `${f} in ${version}`).toBe(true);
    }
    const shapes = JSON.parse(await readFile(join(version, 'shapes.json'), 'utf8'));
    expect(shapes.release_version).toBe(VSN);
    expect(Object.keys(shapes.shapes), 'classes recorded in shapes.json').toEqual(expect.arrayContaining(['Counter', 'HelloReleaseAppSup']));
    const relText = await readFile(join(version, `${NAME}.rel`), 'utf8');
    expect(relText).toContain(`{"${NAME}","${VSN}"}`);
  });

  await uat.step('releases/RELEASES exists and names this release', async () => {
    const path = join(dir, 'releases', 'RELEASES');
    expect(existsSync(path), path).toBe(true);
    const text = await readFile(path, 'utf8');
    expect(text).toContain(`{release,"${NAME}","${VSN}"`);
  });

  await uat.step('an erts-<vsn> directory is bundled', async () => {
    const erts = (await readdir(dir)).filter((e) => /^erts-\d/.test(e));
    expect(erts, `ERTS directories in ${dir}`).toHaveLength(1);
    const bin = await readdir(join(dir, erts[0]!, 'bin'));
    expect(bin.length, `files in ${erts[0]}/bin`).toBeGreaterThan(0);
  });
});

test('the tarball holds every staged file except RELEASES and .beamtalk-release, vm.args and the .cmd launcher included (BT-6120)', async ({ uat }) => {
  const { rel } = await uat.step('beamtalk release', () => build(uat), BUILD_STEP);
  expect(rel.built.tarball, 'the release reports its tarball').toBeTruthy();

  const staged = await uat.step('list the staged tree', () => stagedFiles(rel.built.dir));
  const tarred = await uat.step('list the tarball', async () => {
    const entries = listTar(gunzipSync(await readFile(rel.built.tarball!)));
    return new Set(entries.filter((e) => e.type !== '5').map((e) => e.name.replace(/^\.\//, '').replace(/\/$/, '')));
  });

  await uat.step('the tarball has every staged file but RELEASES and .beamtalk-release', async () => {
    const excluded = new Set(['releases/RELEASES', '.beamtalk-release']);
    const missing = staged.filter((f) => !excluded.has(f) && !tarred.has(f));
    expect(missing, 'staged files missing from the tarball').toEqual([]);
    for (const f of excluded) expect(tarred.has(f), `${f} is left out of the tarball`).toBe(false);
  });

  await uat.step('vm.args and both launchers are in the tarball', async () => {
    for (const f of [`releases/${VSN}/vm.args`, `bin/${NAME}`, `bin/${NAME}.cmd`]) {
      expect(tarred.has(f), `${f} in the tarball`).toBe(true);
    }
  });
});

test('the root supervisor is running as soon as the node answers, and its class is registered (BT-6120)', async ({ uat }) => {
  const { rel, env } = await uat.step('beamtalk release', () => build(uat), BUILD_STEP);
  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));

  const node = await uat.step('start: foreground in the background, until ping answers', async () => {
    const proc = await rel.foreground();
    const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${NAME} ${VSN}` });
    expect(pong.stdout).toMatch(/is running \(pong\)/);
    return proc;
  }, START_STEP);
  try {
    await uat.step('the first rpc finds the root supervisor running, and its class registered', async () => {
      const sup = await rel.rpc('HelloReleaseAppSup current');
      expect(sup.code, sup.stdout + sup.stderr).toBe(0);
      expect(sup.stdout.trim()).toMatch(/^Supervisor\(HelloReleaseAppSup, <?\d+\.\d+\.\d+>?\)$/);
      const classes = await rel.rpc('Beamtalk allClasses');
      expect(classes.code, classes.stdout + classes.stderr).toBe(0);
      expect(classes.stdout).toMatch(/\bHelloReleaseAppSup\b/);
    });
  } finally {
    const r = await rel.stop();
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(0);
  }
});
