// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, host-ERTS releases (BT-6117, gap G4 of BT-6049; in-repo source
// cli_release.rs rows 9, 20 and 22). A release built with `--no-include-erts` carries
// no ERTS: it boots on the host's OTP, and refuses to start when the host OTP is
// outside the range its beamtalk-provenance.json records.
//
// These tests start Erlang nodes on a private epmd port (`uat.privateEpmd()`, lib/node.ts).
// Not `@fast` or `@max-otp`: they land incubating.

import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Uat } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';
import { ReleaseInfo } from '../../schemas/index.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const START_STEP = { timeoutMs: 120_000 };
const NAME = 'hello_release';
const NO_ERTS = ['--no-include-erts'];

async function buildNoErts(uat: Uat): Promise<{ rel: Release; env: Record<string, string> }> {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const env = { RELEASE_NODE: uat.env.nodeName('j4'), RELEASE_COOKIE: uat.env.cookie() };
  const { result, built } = await buildRelease(uat, project, NO_ERTS);
  expect(result.code, `beamtalk release ${NO_ERTS.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  const rel = new Release(uat, built!, env);
  expect(existsSync(rel.launcher.path), `launcher ${rel.launcher.path}`).toBe(true);
  return { rel, env };
}

const provenancePath = (rel: Release) => join(rel.built.dir, 'releases', rel.built.vsn, 'beamtalk-provenance.json');

test('--no-include-erts: the release boots through foreground on the host OTP', async ({ uat }) => {
  const { rel, env } = await uat.step('beamtalk release --no-include-erts', () => buildNoErts(uat), BUILD_STEP);

  await uat.step('the release bundles no ERTS and records the OTP range it needs', async () => {
    const erts = (await readdir(rel.built.dir)).filter((e) => e.startsWith('erts-'));
    expect(erts, `ERTS directories in ${rel.built.dir}`).toEqual([]);
    const provenance = JSON.parse(await readFile(provenancePath(rel), 'utf8'));
    expect(provenance.include_erts).toBe(false);
    expect(provenance.required_otp.min).toBeLessThanOrEqual(provenance.required_otp.max);
  });

  Object.assign(env, epmdPortEnv(await uat.privateEpmd()));
  const node = await uat.step('start: foreground on the host OTP, until ping answers', async () => {
    const proc = await rel.foreground();
    const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${rel.built.name} ${rel.built.vsn}` });
    expect(pong.stdout).toMatch(/is running \(pong\)/);
    return proc;
  }, START_STEP);
  try {
    await uat.step('rpc "Beamtalk releaseInfo" answers from the running node', async () => {
      const { result, value } = await rel.rpcTerm('Beamtalk releaseInfo');
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const info = ReleaseInfo.parse(value);
      expect(info.release).toBe(NAME);
      expect(info.release_version).toBe('1.0.0');
    });
  } finally {
    await uat.step('stop: the node exits cleanly', async () => {
      const r = await rel.stop();
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(await waitForExit(node, 30_000), `${node.label} exit code`).toBe(0);
    });
  }
});

// The out-of-range host is presented the way a user can: the range recorded in the built
// release's own beamtalk-provenance.json is edited to one the host OTP is outside of.
test('--no-include-erts: a host OTP outside the recorded range is refused', async ({ uat }) => {
  const { rel, env } = await uat.step('beamtalk release --no-include-erts', () => buildNoErts(uat), BUILD_STEP);
  const port = await uat.privateEpmd();
  Object.assign(env, epmdPortEnv(port));

  const OUT_OF_RANGE = 99;
  await uat.step(`record required_otp ${OUT_OF_RANGE}-${OUT_OF_RANGE} in the provenance file`, async () => {
    const path = provenancePath(rel);
    const provenance = JSON.parse(await readFile(path, 'utf8'));
    provenance.required_otp = { min: OUT_OF_RANGE, max: OUT_OF_RANGE };
    await writeFile(path, JSON.stringify(provenance, null, 2));
  });

  await uat.step('foreground refuses to start and names the required and found OTP', async () => {
    const r = await rel.verb('foreground', [], { timeoutMs: 60_000 });
    expect(r.code, r.stdout + r.stderr).not.toBe(0);
    expect(r.stderr).toMatch(/cannot start on Erlang\/OTP \d+/);
    expect(r.stderr).toContain(`Required: Erlang/OTP ${OUT_OF_RANGE}-${OUT_OF_RANGE}`);
    expect(r.stderr).toMatch(/Found:\s+Erlang\/OTP \d+/);
  });

  await uat.step('no node was started: nothing is registered on the private epmd', async () => {
    const found = await uat.epmd.names(uat.env.childEnv(epmdPortEnv(port)));
    expect(found.missing, found.raw).toBeFalsy(); // an epmd we could not ask proves nothing
    expect(found.names).not.toContain(env.RELEASE_NODE);
  });
});
