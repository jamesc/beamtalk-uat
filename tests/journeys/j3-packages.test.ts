// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J3, registry packages (ADR 0154 § 5, § 6; BT-5317): a newcomer's first service. A
// package from the REAL registry (buccaneer, an HTTP server on catalina) serving HTTP
// from an application scaffold, then the dependency chores around it, then the same
// project with the network gone.
//
//   1. new --app                       5. GET / -> 200 `hello from beamtalk`
//   2. deps add buccaneer; the lock    6. deps update
//      (Zod) pins the closure          7. warm rebuild
//   3. build --warnings-as-errors      8. stop: exits cleanly, nothing left behind
//   4. run . (`Started hello_web v` on stderr, then HTTP polling)
//   offline: HTTPS_PROXY at a dead port; the locked project builds from its cache, and an
//            unlocked `deps add` fails with a message that says why.
//   escript: a command-line tool that uses `http` from the registry, built with
//            `build --escript` and run without beamtalk, fetches from a local server (BT-7271).
//
// Step 8: `run .` starts a background workspace and RETURNS (J2, BT-5372), so the
// documented way to stop the service is `workspace stop`, not Ctrl+C.
//
// The fixture (fixtures/hello_web) overlays the scaffold's src/: `HelloWeb serve` is
// `Buccaneer start:handler:` on $PORT, started by the scaffold's [application] supervisor.
//
// The registry is the LIVE one, as a user's `deps add` sees it: J3 does not pin the index
// commit J9's shards share (BEAMTALK_UAT_REGISTRY_REF). A J3 red names the tag it resolved
// (the lockfile is in the failure bundle's transcripts).
//
// Epmd: `run .` starts a workspace node, and since BT-5396 a workspace node honours
// `ERL_EPMD_PORT`, so the HTTP test runs every child on its own epmd
// (`uat.privateEpmdForAll()`, as J2) and checks its workspace registered there, not on the
// shared epmd. The leak check stays scoped to this test's workspaces as well.
//
// THIS RUNS THIRD-PARTY CODE (buccaneer, catalina, hpack, http and mint are their authors' code). In
// CI it runs only in the isolated job (.github/workflows/j9.yml: `permissions: {}`, no
// secrets, ADR § 7), selected by `@j3`. It carries `@thirdparty`, which every other
// workflow excludes. Never add it to a job that has a token permission or a secret.

import { existsSync } from 'node:fs';
import { cp, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { externalFailure, hostReachable, looksLikeNetworkFailure } from '../../lib/classify.ts';
import { expect, ownWorkspaceIds, plain, remainingWorkspaceProcs, scaffold, snapshot, test, workspaceRegistrations, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { refusesConnections, waitForHttp, type HttpResponse } from '../../lib/http.ts';
import { pathKey, pathWithout } from '../../lib/otp.ts';
import { findOnPath } from '../../lib/proc.ts';
import { deadProxyEnv, DEFAULT_REGISTRY, parseLockfile } from '../../lib/registry.ts';
import type { Lockfile } from '../../schemas/index.ts';
import { parse } from 'smol-toml';

const NAME = 'hello_web';
const FIXTURE = join(import.meta.dirname, '..', '..', 'fixtures', NAME, 'src');
// What the lockfile must pin at the least (ADR § 6 J3). On top of these, every dependency
// that a fetched package's own beamtalk.toml declares (hpack, for buccaneer 0.1.7) must be
// pinned too: see `required`.
const CLOSURE = ['buccaneer', 'catalina'];
// A privileged port: no worker and no BEAM (whose listeners take ephemeral ports) can bind
// it, and no CI runner serves `discard` on it. The offline steps check it is dead first.
const DEAD_PORT = 9;

// J3's initial budget (a new test, not a widened one): cold clones of three packages, a
// cold build, a service start and a rebuild, each bounded by its own step guard below.
// The test budget sits above the sum of the HTTP journey's step guards (~33.5 min with the default 60 s guards), so a
// slow step is named by its own guard and `workspace stop` still runs; never the test clock.
// The three tests in order (~64 min worst case) stay inside j9.yml's 75-min global timeout.
// `default` mode: the tests run in order in one worker, and a red in one does not skip the next.
test.describe.configure({ mode: 'default', timeout: 36 * 60_000 });
const NET = { timeoutMs: 180_000 };
const BUILD = { timeoutMs: 300_000 };
const SLOW = { timeoutMs: 240_000 };

const out = (r: RunResult) => `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

async function lockfile(dir: string): Promise<Lockfile> {
  return parseLockfile(await readFile(join(dir, 'beamtalk.lock'), 'utf8'));
}

/**
 * After a `deps add` from the live registry: the network under it failing is infra (BT-5723), but
 * only when the harness cannot reach the registry either: the candidate's own TLS or proxy handling
 * failing while the host is up is the candidate's red. A 4xx answer keeps its class too.
 */
async function classifyRegistryNetwork(r: RunResult): Promise<void> {
  if (r.code !== 0 && (r.timedOut || looksLikeNetworkFailure(r.stdout + r.stderr)) && !(await hostReachable(DEFAULT_REGISTRY))) {
    externalFailure(test.info(), 'registry-network');
  }
}

/** `new --app`, `deps add buccaneer` from the real registry, the fixture overlaid on src/. */
async function project(uat: Uat): Promise<string> {
  const dir = await uat.step('new --app', async () => scaffold(uat, NAME, { app: true }));
  await uat.step('deps add buccaneer (the real registry)', async () => {
    const r = await uat.bt(['deps', 'add', 'buccaneer'], { cwd: dir, timeoutMs: NET.timeoutMs - 10_000 });
    await classifyRegistryNetwork(r);
    expect(r.code, out(r)).toBe(0);
    expect(r.stdout + r.stderr).toMatch(/buccaneer/);
    const toml = await readFile(join(dir, 'beamtalk.toml'), 'utf8');
    expect(toml, 'beamtalk.toml [dependencies]').toMatch(/^\s*buccaneer\s*=/m);
  }, NET);
  await uat.step('overlay the hello_web fixture on src/', async () => {
    await cp(FIXTURE, join(dir, 'src'), { recursive: true, force: true });
  });
  return dir;
}

/**
 * The packages the lockfile must pin: {@link CLOSURE}, plus every dependency declared by a
 * package the toolchain has fetched into `_build/deps` (so the whole closure once built).
 */
async function required(dir: string): Promise<string[]> {
  const need = new Set<string>(CLOSURE);
  const deps = join(dir, '_build', 'deps');
  for (const d of existsSync(deps) ? await readdir(deps) : []) {
    const manifest = join(deps, d, 'beamtalk.toml');
    if (!existsSync(manifest)) continue;
    const declared = (parse(await readFile(manifest, 'utf8')) as { dependencies?: Record<string, unknown> }).dependencies ?? {};
    for (const n of Object.keys(declared)) need.add(n);
  }
  return [...need].sort();
}

async function expectClosurePinned(dir: string, soft: boolean): Promise<void> {
  const lock = await lockfile(dir);
  const names = lock.package.map((p) => p.name);
  for (const n of await required(dir)) {
    const msg = `beamtalk.lock pins ${n} (locked: ${names.join(', ') || 'nothing'})`;
    if (soft) expect.soft(names, msg).toContain(n);
    else expect(names, msg).toContain(n);
  }
}

test('J3: a registry package serves HTTP from new --app, through deps update and a warm rebuild, and stops cleanly', { tag: ['@j3', '@thirdparty'] }, async ({ uat }) => {
  const dir = await project(uat);

  await uat.step('the lockfile (Zod) pins buccaneer and catalina', async () => {
    const lock = await lockfile(dir);
    const bucc = lock.package.find((p) => p.name === 'buccaneer');
    expect(bucc?.registry, 'buccaneer resolved through the registry').toBeDefined();
    expect(bucc?.reference).toMatch(/^tag:v/);
    // Soft: `deps add` that leaves the transitive closure unpinned is a finding, and the
    // journey goes on so the steps after it are still observed. The build step below
    // checks the closure again, hard.
    await expectClosurePinned(dir, true);
  });

  await uat.step('the fixture source is fmt- and lint-clean', async () => {
    const f = await uat.bt(['fmt-check', 'src'], { cwd: dir });
    expect(f.code, out(f)).toBe(0);
    const l = await uat.bt(['lint', 'src'], { cwd: dir, timeoutMs: SLOW.timeoutMs - 70_000 });
    expect(l.code, out(l)).toBe(0);
  }, SLOW);

  await uat.step('build --warnings-as-errors', async () => {
    const r = await uat.bt(['build', '--warnings-as-errors'], { cwd: dir, timeoutMs: BUILD.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    expect(r.stdout, 'build progress belongs on stderr').toBe('');
    await expectClosurePinned(dir, false);
  }, BUILD);

  await uat.privateEpmdForAll(); // just before the first node, `run .` (lib/node.ts)
  const port = await uat.env.port();
  const url = `http://127.0.0.1:${port}/`;
  let stop: RunResult | string | undefined;
  let own: string[] = [];
  try {
    await uat.step(`run . with PORT=${port}: the Started banner on stderr`, async () => {
      const r = await uat.bt(['run', '.'], { cwd: dir, env: { PORT: String(port) }, timeoutMs: SLOW.timeoutMs - 10_000 });
      expect(r.code, out(r)).toBe(0);
      expect(plain(r.stderr), 'readiness banner').toMatch(/^Started hello_web v\d+\.\d+\.\d+/m);
    }, SLOW);

    // Soft, like the HTTP check below: the journey goes on to the stop and leak checks.
    await uat.step('the workspace node registered on this test\'s private epmd, not the shared one (BT-5396)', async () => {
      const ids = await ownWorkspaceIds(uat, dir);
      expect.soft(ids, 'workspace list --format json --project <dir>').toHaveLength(1);
      if (ids.length === 0) return;
      const where = await workspaceRegistrations(uat, ids);
      expect.soft(where.private, 'registered on the private epmd').toHaveLength(1);
      expect.soft(where.shared, 'registered on the shared epmd').toEqual([]);
    });

    // Soft, like the closure check: a service that never answers is red, and the stop,
    // leak, update and rebuild steps after it are still observed.
    await uat.step('GET / answers 200 hello from beamtalk', async () => {
      let res: HttpResponse;
      try {
        res = await waitForHttp(url, { timeoutMs: 60_000 });
      } catch (e) {
        expect.soft((e as Error).message, `the service answers on $PORT (${port})`).toBeUndefined();
        return;
      }
      expect.soft(res.status, res.body).toBe(200);
      expect.soft(res.body).toContain('hello from beamtalk');
    }, { timeoutMs: 90_000 });
  } finally {
    // Best effort here: a failed step above must stay the reported failure, so a stop that
    // throws (its hang guard) is recorded and reported by the next step, never rethrown.
    // Scoped to this test's workspaces, so another test's workspace is never this test's leak.
    own = await ownWorkspaceIds(uat, dir).catch(() => []);
    try {
      stop = await uat.step('workspace stop', async () => uat.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: SLOW.timeoutMs - 10_000 }), SLOW);
    } catch (e) {
      stop = (e as Error).message;
    }
  }

  await uat.step('stop exits cleanly, the port closes, and nothing is left behind', async () => {
    if (typeof stop === 'string') expect(stop, 'workspace stop').toBeUndefined();
    const r = stop as RunResult | undefined;
    expect(r?.code, r ? out(r) : 'workspace stop did not run').toBe(0);
    const { procs, names } = await remainingWorkspaceProcs(uat, 15, own);
    expect(procs, 'processes still running').toEqual([]);
    expect(names, 'epmd registrations still present').toEqual([]);
    expect(await refusesConnections(url), `${url} still accepts connections`).toBe(true);
  });

  await uat.step('deps update keeps the closure pinned', async () => {
    const r = await uat.bt(['deps', 'update'], { cwd: dir, timeoutMs: NET.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    for (const n of CLOSURE) expect(r.stdout + r.stderr, `deps update reports ${n}`).toContain(n);
    await expectClosurePinned(dir, false);
  }, NET);

  // With the network cut off, so "fetches nothing" is proved, not read from the output.
  await uat.step('warm rebuild: nothing to fetch (offline), nothing to compile', async () => {
    expect(await refusesConnections(`http://127.0.0.1:${DEAD_PORT}/`), `port ${DEAD_PORT} is dead`).toBe(true);
    const r = await uat.bt(['build', '--warnings-as-errors'], { cwd: dir, env: deadProxyEnv(DEAD_PORT), timeoutMs: BUILD.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    expect(r.stderr, 'a warm rebuild compiles nothing').toMatch(/nothing to compile/);
  }, BUILD);
});

test('J3: offline, a locked project builds from cache and an unlocked deps add fails clearly', { tag: ['@j3', '@thirdparty'] }, async ({ uat }) => {
  const dir = await project(uat);

  await uat.step('build online once (fills the cache, pins the lock)', async () => {
    const r = await uat.bt(['build'], { cwd: dir, timeoutMs: BUILD.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    await expectClosurePinned(dir, false);
  }, BUILD);

  const offline = deadProxyEnv(DEAD_PORT);

  await uat.step('offline: the locked project builds from cache (build --force)', async () => {
    expect(await refusesConnections(`http://127.0.0.1:${DEAD_PORT}/`), `port ${DEAD_PORT} is dead`).toBe(true);
    const lock = await readFile(join(dir, 'beamtalk.lock'), 'utf8');
    const r = await uat.bt(['build', '--force', '--warnings-as-errors'], { cwd: dir, env: offline, timeoutMs: BUILD.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    expect(await readFile(join(dir, 'beamtalk.lock'), 'utf8'), 'an offline build leaves the lockfile alone').toBe(lock);
  }, BUILD);

  await uat.step('offline: an unlocked deps add fails with a clear message and changes nothing', async () => {
    const before = await snapshot(dir, ['_build']);
    // `yaml` is in the registry and not in buccaneer's closure, so nothing has cached it.
    const r = await uat.bt(['deps', 'add', 'yaml'], { cwd: dir, env: offline, timeoutMs: 120_000 });
    expect(r.code, out(r)).not.toBe(0);
    expect(r.stdout, 'the error belongs on stderr').toBe('');
    const err = plain(r.stderr);
    expect(err, 'names the package').toMatch(/\byaml\b/);
    expect(err, 'says the network is why').toMatch(/connect|network|offline|unreachable|unable to access|proxy/i);
    expect(await snapshot(dir, ['_build']), 'a failed deps add leaves beamtalk.toml and beamtalk.lock alone').toEqual(before);
  }, { timeoutMs: 150_000 });
});

// The entry point of the escript test: one GET with the published HTTPClient. `body` is a String
// or, when it is not UTF-8, a Binary, hence `displayString`.
const FETCHER = `/// Entry point: prints the body of one GET to the URL given as the first argument.
Object subclass: Fetcher

  class main: args :: List(String) -> Nil =>
    response := (HTTPClient get: args first) unwrap
    Console printLine: "body: " ++ response body displayString
`;

// BT-7271 (BT-6911: `build --escript` once left every dependency out and said nothing). J2 builds an
// escript without dependencies; this one needs the published `http` and its closure inside the file.
test('J3: an escript that uses http from the registry fetches from a local server with no beamtalk on PATH', { tag: ['@j3', '@thirdparty'] }, async ({ uat }) => {
  const dir = await uat.step('new', async () => scaffold(uat, 'fetcher'));

  await uat.step('deps add http (the real registry)', async () => {
    const r = await uat.bt(['deps', 'add', 'http'], { cwd: dir, timeoutMs: NET.timeoutMs - 10_000 });
    await classifyRegistryNetwork(r);
    expect(r.code, out(r)).toBe(0);
    const http = (await lockfile(dir)).package.find((p) => p.name === 'http');
    expect(http?.registry, 'http resolved through the registry').toBeDefined();
  }, NET);

  const file = join(dir, 'fetch');
  await uat.step('build --escript --entry "Fetcher main:" creates the file', async () => {
    await writeSource(dir, 'src/fetcher.bt', FETCHER);
    const r = await uat.bt(['build', '--escript', '--entry', 'Fetcher main:', '-o', 'fetch'], { cwd: dir, timeoutMs: BUILD.timeoutMs - 10_000 });
    expect(r.code, out(r)).toBe(0);
    expect(existsSync(file), `${file} must exist`).toBe(true);
  }, BUILD);

  await uat.step('run without beamtalk on PATH, it prints the body the server sent', async () => {
    // Everything a user has except the toolchain, as in J2: Erlang stays, beamtalk goes.
    const base = uat.env.childEnv();
    const key = pathKey(base);
    const path = pathWithout('beamtalk', base[key] ?? '');
    expect(findOnPath('beamtalk', path), 'the escript must run without beamtalk on PATH').toBeUndefined();
    expect(findOnPath('escript', path), 'escript (part of Erlang) must stay on PATH').toBeDefined();

    const body = `hello from node ${Date.now()}`;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.end(body);
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/greeting`;
      const r = await uat.run('escript', [file, url], { cwd: uat.env.tmp, env: { [key]: path }, timeoutMs: 80_000 });
      expect(r.code, out(r)).toBe(0);
      expect(r.stdout, out(r)).toContain(`body: ${body}`);
      expect(seen, 'requests the server got').toEqual(['GET /greeting']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, { timeoutMs: 90_000 });
});
