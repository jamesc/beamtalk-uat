// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases (ADR 0154 § 6, BT-5311): what an operator does with a Beamtalk
// service. Build a release from a real application package, start it, talk to it
// with the launcher's client verbs, stop it, and upgrade it.
//
// The launcher is `bin/<name>` on POSIX and `bin/<name>.cmd` on Windows
// (lib/release.ts picks the one a user on this platform runs). "Start" is the
// `foreground` verb in the background: the launcher has no daemon verb.
//
// Every node-starting test runs on its own epmd port (`uat.privateEpmd()`, see
// lib/node.ts), so parallel tests never share an epmd, and teardown checks that port
// for anything left registered.

import { existsSync } from 'node:fs';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Uat } from '../../lib/index.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import type { Proc } from '../../lib/proc.ts';
import { Release, buildRelease, setPackageVersion, stageFixture } from '../../lib/release.ts';
import { generateDistTls } from '../../lib/tls.ts';
import { ReleaseInfo } from '../../schemas/index.ts';

const TAGS = { tag: ['@fast', '@max-otp'] };
const BUILD_STEP = { timeoutMs: 300_000 };
const NAME = 'hello_release';

/** The fixture's actor at shape version 2 (a `total` slot added), with or without its migration. */
const counterV2 = (withMigration: boolean) => `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// A counter actor at shape version 2: v1 had only \`count\`; v2 adds \`total\`.
Actor subclass: Counter
  shapeVersion: 2
  state: count = 0
  state: total = 0
${withMigration ? '\n  class migrateFromV1: old :: Dictionary -> Dictionary =>\n    old at: #total put: 0\n' : ''}
  increment => count := count + 1
  count => count
`;

/** A fresh copy of the fixture, and the launcher environment of one release instance. */
async function setup(uat: Uat): Promise<{ project: string; env: Record<string, string> }> {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const port = await uat.privateEpmd();
  return {
    project,
    env: { RELEASE_NODE: uat.env.nodeName('j4'), RELEASE_COOKIE: uat.env.cookie(), ...epmdPortEnv(port) },
  };
}

async function build(uat: Uat, project: string, env: Record<string, string>, args: string[] = []): Promise<Release> {
  const { result, built } = await buildRelease(uat, project, args);
  expect(result.code, `beamtalk release ${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  const rel = new Release(uat, built!, env);
  expect(existsSync(rel.launcher.path), `launcher ${rel.launcher.path}`).toBe(true);
  return rel;
}

/** Start the node and wait until the launcher's `ping` reaches it. */
async function start(rel: Release): Promise<Proc> {
  const proc = await rel.foreground();
  const pong = await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, what: `${rel.built.name} ${rel.built.vsn}` });
  expect(pong.stdout).toMatch(/is running \(pong\)/);
  return proc;
}

/** `stop`, then the node's own process exits 0 (a clean `init:stop`, not a kill). */
async function stop(rel: Release, proc: Proc): Promise<void> {
  const r = await rel.stop();
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(await waitForExit(proc, 30_000), `${proc.label} exit code`).toBe(0);
}

/** `rpc "Beamtalk releaseInfo"`, validated against the ReleaseInfo contract. */
async function releaseInfo(rel: Release): Promise<ReleaseInfo> {
  const { result, value } = await rel.rpcTerm('Beamtalk releaseInfo');
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return ReleaseInfo.parse(value);
}

/** The `+<sha>` build suffix of a version string, e.g. `0.6.0-edge+4ca00b3` -> `4ca00b3`. */
const buildSha = (v: string) => /\+([0-9a-f]{7,40})\b/.exec(v)?.[1];

test('release, start, ping, rpc releaseInfo, stop', TAGS, async ({ uat }) => {
  const { project, env } = await setup(uat);
  const rel = await uat.step('beamtalk release', () => build(uat, project, env), BUILD_STEP);

  await uat.step('the launcher reports the release version', async () => {
    const r = await rel.version();
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split(/\r?\n/)[0]?.trim()).toBe(`${NAME} 1.0.0`);
  });

  await uat.step('ping before start reports the node down', async () => {
    const r = await rel.ping();
    expect(r.code, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/is not running/);
  });

  const node = await uat.step('start: foreground in the background, until ping answers', () => start(rel), { timeoutMs: 120_000 });

  await uat.step('rpc "Beamtalk releaseInfo" matches the contract and the build', async () => {
    const info = await releaseInfo(rel);
    expect(info.release).toBe(NAME);
    expect(info.release_version).toBe('1.0.0');
    expect(info.apps).toContainEqual({ name: NAME, vsn: '1.0.0' });
    // The runtime in the release is the toolchain under test (same commit).
    const sha = buildSha(uat.toolchain.version);
    if (sha) expect(buildSha(info.beamtalk_version), `${info.beamtalk_version} vs ${uat.toolchain.version}`).toBe(sha);
    // The running node reports exactly what the build recorded on disk.
    const provenance = JSON.parse(await readFile(join(rel.built.dir, 'releases', '1.0.0', 'beamtalk-provenance.json'), 'utf8'));
    expect(info).toEqual(ReleaseInfo.parse(provenance));
  });

  await uat.step('stop: the node exits cleanly', () => stop(rel, node));

  await uat.step('after stop, ping reports the node down and nothing stays registered', async () => {
    const r = await rel.ping();
    expect(r.code, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/is not running/);
    const { names } = await uat.epmd.names(uat.env.childEnv(epmdPortEnv(uat.epmdPorts[0]!)));
    expect(names).not.toContain(env.RELEASE_NODE);
  });
});

// BT-5264's permanent regression test. A node on TLS distribution listening on every
// interface registers with an epmd on every interface. A loopback client verb on the
// same host (here a plain `ping`, which pins epmd to 127.0.0.1) must not start a
// second, loopback epmd on that port: on macOS one can bind beside the wildcard epmd
// and from then on shadow it, so the TLS client verbs report the node down.
test('TLS distribution: a loopback client verb on the same host still finds the node (BT-5264)', TAGS, async ({ uat }) => {
  const { project, env } = await setup(uat);
  const rel = await uat.step('beamtalk release', () => build(uat, project, env), BUILD_STEP);

  const tlsFiles = await uat.step('generate a CA, a node certificate and the ssl_dist option file', () =>
    generateDistTls(join(uat.env.work, 'tls'), (cmd, args, opts) => uat.run(cmd, args, opts)),
  );

  await uat.step('the TLS preflight refuses a half-configured node and names what is missing', async () => {
    const r = await rel.withEnv({ ...env, RELEASE_DISTRIBUTION: 'tls' }).ping();
    expect(r.code, r.stdout + r.stderr).toBe(2);
    for (const v of ['RELEASE_HOST', 'RELEASE_DIST_INTERFACE', 'RELEASE_SSL_DIST_OPTFILE']) expect(r.stderr).toContain(v);
  });

  const tls = rel.withEnv({
    ...env,
    RELEASE_DISTRIBUTION: 'tls',
    RELEASE_HOST: '127.0.0.1',
    RELEASE_DIST_INTERFACE: '0.0.0.0',
    RELEASE_SSL_DIST_OPTFILE: tlsFiles.optfile,
  });

  const node = await uat.step('start over TLS on every interface (0.0.0.0)', async () => {
    const proc = await start(tls);
    expect((await tls.ping()).stdout).toContain(`${env.RELEASE_NODE}@127.0.0.1 is running`);
    return proc;
  }, { timeoutMs: 120_000 });

  await uat.step('a loopback client verb on the same host runs (it looks for the loopback node)', async () => {
    const loopback = rel.withEnv(env); // no RELEASE_DISTRIBUTION: the loopback launcher path
    const r = await loopback.ping();
    expect(r.stdout + r.stderr).toMatch(/is not running/);
    expect(r.code).not.toBe(0);
  });

  await uat.step('the TLS client verbs still find the node: ping', async () => {
    const r = await tls.ping();
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`${env.RELEASE_NODE}@127.0.0.1 is running`);
  });

  await uat.step('the TLS client verbs still find the node: rpc releaseInfo', async () => {
    const info = await releaseInfo(tls);
    expect(info.release).toBe(NAME);
  });

  await uat.step('stop over TLS: the node exits cleanly', () => stop(tls, node));
});

test('--upgrade-from reports an unmigrated shape bump as an error', TAGS, async ({ uat }) => {
  const { project, env } = await setup(uat);
  const v1 = await uat.step('beamtalk release (1.0.0)', () => build(uat, project, env), BUILD_STEP);
  // The previous release as an operator keeps it: a directory of its own, and its tarball.
  const prev = join(uat.env.work, 'prev-1.0.0');
  await cp(v1.built.dir, prev, { recursive: true });
  const prevTarball = v1.built.tarball;

  const upgrade = (from: string) => uat.bt(['release', '--upgrade-from', from], { cwd: project, timeoutMs: 240_000 });

  await uat.step('a 1.1.0 with no shape change passes the preflight', async () => {
    await setPackageVersion(project, '1.1.0');
    const r = await upgrade(prev);
    const out = r.stdout + r.stderr;
    expect(r.code, out).toBe(0);
    expect(out).toMatch(/Upgrade check: hello_release 1\.0\.0 → 1\.1\.0/);
    expect(out).toMatch(/\b0 errors\b/);
  }, BUILD_STEP);

  await uat.step('shapeVersion 2 with no migrateFromV1: is an error (previous release directory)', async () => {
    await writeFile(join(project, 'src', 'counter.bt'), counterV2(false));
    const r = await upgrade(prev);
    const out = r.stdout + r.stderr;
    expect(r.code, out).not.toBe(0);
    expect(out).toMatch(/Counter\s+v1 → v2\s+migrateFromV1: MISSING\s+error/);
    expect(out).toMatch(/\b1 error\b/);
  }, BUILD_STEP);

  await uat.step('the same error against the previous release tarball', async () => {
    expect(prevTarball, 'beamtalk release reported no tarball').toBeTruthy();
    const r = await upgrade(prevTarball!);
    const out = r.stdout + r.stderr;
    expect(r.code, out).not.toBe(0);
    expect(out).toMatch(/migrateFromV1: MISSING/);
  }, BUILD_STEP);

  await uat.step('adding migrateFromV1: clears the error', async () => {
    await writeFile(join(project, 'src', 'counter.bt'), counterV2(true));
    const r = await upgrade(prev);
    const out = r.stdout + r.stderr;
    expect(r.code, out).toBe(0);
    expect(out).toMatch(/\b0 errors\b/);
  }, BUILD_STEP);
});

// Hot relup is not tested (ADR 0125 § 2.1): the supported upgrade is a restart.
// Red on Windows until BT-5381: the epmd the 1.0 node started runs from
// <deploy>\erts-*\bin and keeps the directory locked, so the 1.1 release cannot replace it.
test('restart upgrade: stop 1.0, start 1.1 in place, and the node answers', TAGS, async ({ uat }) => {
  const { project, env } = await setup(uat);
  const deploy = join(uat.env.work, 'deploy'); // where the operator installs the service

  const v1 = await uat.step('beamtalk release --output <deploy> (1.0.0)', () => build(uat, project, env, ['--output', deploy]), BUILD_STEP);
  const node1 = await uat.step('start 1.0.0', () => start(v1), { timeoutMs: 120_000 });
  await uat.step('1.0.0 answers', async () => {
    expect((await releaseInfo(v1)).release_version).toBe('1.0.0');
  });
  await uat.step('stop 1.0.0', () => stop(v1, node1));

  const v2 = await uat.step('beamtalk release --output <deploy> (1.1.0, same directory)', async () => {
    await setPackageVersion(project, '1.1.0');
    const rel = await build(uat, project, env, ['--output', deploy]);
    expect(rel.launcher.path).toBe(v1.launcher.path);
    return rel;
  }, BUILD_STEP);

  const node2 = await uat.step('start 1.1.0 in place, under the same node name', () => start(v2), { timeoutMs: 120_000 });
  await uat.step('1.1.0 answers', async () => {
    expect((await releaseInfo(v2)).release_version).toBe('1.1.0');
    const r = await v2.version();
    expect(r.stdout.split(/\r?\n/)[0]?.trim()).toBe(`${NAME} 1.1.0`);
  });
  await uat.step('stop 1.1.0', () => stop(v2, node2));
});
