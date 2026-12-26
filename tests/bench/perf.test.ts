// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// User-level performance (ADR 0154 § 8, BT-5321): the 14 measurements, on the RELEASED
// bundle, the way a user meets each cost. The method is lib/bench.ts (2 warmup + 5 measured
// runs, p50/p75/p95, the gate on the ratio); lib/perf.ts measures the candidate and the previous
// stable release interleaved and writes test-results/bench/<benchmark>.json.
//
// The gate is the candidate's time over the previous release's; its limit is in
// bench/thresholds.toml (BT-5407), for linux-x86_64 and macos-arm64. Every other target is
// `report-only`. Each test is still red when its scenario fails on the candidate.
//
// THIS RUNS THIRD-PARTY CODE: compile.* build hello_web on buccaneer, and registry.resolve.*
// fetch registry packages. It runs only in perf.yml's isolated jobs (`permissions: {}`, no
// secrets, ADR § 7), one per target, selected by `@perf`. Every test carries `@thirdparty`,
// which every other workflow excludes.
//
// Every sample is a duration in ms (lower is better). In-VM measurements (actor.*,
// cluster.send) time themselves on the monotonic clock (fixtures/bench_app), so VM start-up
// is not part of them; the others are wall time of what a user waits for.

import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, writeSource, type StdioRpc } from '../../lib/index.ts';
import { BENCH_TEST_TIMEOUT_MS, CLUSTER_SEND_BASELINE_SINCE, benchMicros, replTimings, runBenchmark, timed, waitForFewer, type Side } from '../../lib/perf.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import type { Proc } from '../../lib/proc.ts';
import { deadProxyEnv } from '../../lib/registry.ts';
import { Release, buildRelease, stageFixture, FIXTURES } from '../../lib/release.ts';

// One benchmark is set-up plus 7 iterations on each of two toolchains; its steps carry
// their own hang guards (lib/perf.ts). This is a new test's own budget, not a widened one.
test.describe.configure({ mode: 'default', timeout: BENCH_TEST_TIMEOUT_MS });

const OFFLINE = deadProxyEnv(9);
const NET = { timeoutMs: 170_000 };
const BUILD = { timeoutMs: 290_000 };

// ── fixtures ───────────────────────────────────────────────────────────────

/** hello_web (J3's fixture) on buccaneer from the real registry, built once. */
async function helloWeb(side: Side): Promise<string> {
  const dir = join(side.work, 'hello_web');
  await side.btOk(['new', 'hello_web', '--app'], { timeoutMs: 60_000 });
  await side.btOk(['deps', 'add', 'buccaneer'], { cwd: dir, ...NET });
  await cp(join(FIXTURES, 'hello_web', 'src'), join(dir, 'src'), { recursive: true, force: true });
  await side.btOk(['build'], { cwd: dir, ...BUILD });
  return dir;
}

/** A copy of fixtures/bench_app, built. */
async function benchApp(side: Side, name = 'bench_app'): Promise<string> {
  const dir = await stageFixture('bench_app', join(side.work, name));
  await side.btOk(['build'], { cwd: dir, ...BUILD });
  return dir;
}

/** `beamtalk run Bench <selector>` in a built bench_app: the in-VM time it reports. */
async function runBench(side: Side, dir: string, selector: string): Promise<number> {
  const { r } = await side.btOk(['run', 'Bench', selector], { cwd: dir, timeoutMs: 120_000 });
  return benchMicros(r.stdout);
}

// ── compile ───────────────────────────────────────────────────────────────

test('compile.cold: build --force of hello_web and its registry deps, offline', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'compile.cold',
    measures: 'wall time of `beamtalk build --force` of hello_web (an app on buccaneer), deps cached, network cut off',
    setup: helloWeb,
    sample: async (side, dir) => (await side.btOk(['build', '--force'], { cwd: dir, env: OFFLINE, ...BUILD })).ms,
  });
});

test('compile.warm: build of hello_web after editing one source file, offline', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'compile.warm',
    measures: 'wall time of `beamtalk build` of hello_web after one source file changed (incremental), network cut off',
    setup: async (side) => {
      const dir = await helloWeb(side);
      return { dir, source: await readFile(join(dir, 'src', 'hello_web.bt'), 'utf8') };
    },
    sample: async (side, c, i) => {
      await writeFile(join(c.dir, 'src', 'hello_web.bt'), `${c.source}\n// perf edit ${i}\n`);
      return (await side.btOk(['build'], { cwd: c.dir, env: OFFLINE, ...BUILD })).ms;
    },
  });
});

// ── lifecycle ─────────────────────────────────────────────────────────────

test('lifecycle.new_build_test: new, build and test a fresh project', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'lifecycle.new_build_test',
    measures: 'wall time of `beamtalk new` + `build` + `test` of a fresh library project',
    sample: async (side, _c, i) =>
      timed(async () => {
        const name = `lc${i}`;
        await side.btOk(['new', name], { timeoutMs: 60_000 });
        await side.btOk(['build'], { cwd: join(side.work, name), ...BUILD });
        await side.btOk(['test'], { cwd: join(side.work, name), ...BUILD });
      }),
  });
});

// ── REPL ──────────────────────────────────────────────────────────────────

/**
 * `workspace stop`, then wait for this side's workspace node to be gone: its process AND its
 * epmd registration, which can lag independently (J2 checks both; lib/project.ts
 * remainingWorkspaceProcs gives them 15 s). Without the wait the next cold start races the
 * old node, and teardown sees it. The other side's workspace may legitimately still be
 * registered on the shared epmd (repl.eval_rtt keeps both up), so the check is scoped to this
 * side's own workspace ids: their registrations went, whatever else is registered.
 */
const stopWorkspace = async (side: Side, dir: string) => {
  // Only this side's own workspaces count: another one on the epmd (the other side's, or a
  // local run's next to this one) is neither waited for nor mistaken for a leftover.
  const own = await side.workspaceIds(dir);
  if (own.length === 0) await side.uat.transcript.write(`[${side.role}] workspace list gave no ids: the epmd wait is unscoped\n`);
  const before = await side.workspaceRegistrations(own);
  const r = await side.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: 120_000 });
  const left = await side.processesGone(15);
  if (left.length) throw new Error(`${side.role}: workspace stop (exit ${r.code}) left the workspace running after 15 s:\n${left.join('\n')}\n${r.stdout}${r.stderr}`);
  const regs = await waitForFewer(() => side.workspaceRegistrations(own), before.length, 15);
  if (before.length > 0 && regs.length >= before.length) {
    throw new Error(`${side.role}: workspace stop (exit ${r.code}) left its epmd registration after 15 s: ${regs.join(', ')} (before the stop: ${before.join(', ')})`);
  }
};

/** A REPL sample that stops its workspace after it; a failed sample keeps its own error. */
async function coldSample<T>(side: Side, dir: string, fn: () => Promise<T>): Promise<T> {
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    await stopWorkspace(side, dir).catch(() => {}); // best effort: the sample's error is the finding
    throw e;
  }
  await stopWorkspace(side, dir); // the next sample starts cold again
  return out;
}

test('repl.startup: from `beamtalk repl` to the first prompt, no workspace running', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'repl.startup',
    measures: 'from starting `beamtalk repl` in a project with no workspace running (so it boots one) to the first prompt',
    setup: async (side) => {
      await side.btOk(['new', 'rs'], { timeoutMs: 60_000 });
      return join(side.work, 'rs');
    },
    sample: (side, dir) =>
      coldSample(side, dir, async () => {
        const marks = await replTimings(side, dir, [{ waitFor: '> ', send: '\x04', timeoutSeconds: 120 }]);
        return marks[0]!.met!;
      }),
    teardown: stopWorkspace,
  });
});

test('repl.eval_rtt: one evaluation in a REPL on a running workspace', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'repl.eval_rtt',
    measures: 'from sending `<n> + 1` to a REPL attached to a running workspace (after one warmup eval in the session) to its result',
    setup: async (side) => {
      await side.btOk(['new', 're'], { timeoutMs: 60_000 });
      return join(side.work, 're');
    },
    sample: async (side, dir, i) => {
      // Distinct numbers, so neither the echo of the input nor an earlier result can match.
      const warm = 1_000_000 + i * 2;
      const timed = 3_000_000 + i * 2;
      const marks = await replTimings(side, dir, [
        { waitFor: '> ', send: `${warm} + 1\r`, timeoutSeconds: 120 },
        { waitFor: String(warm + 1) },
        { waitFor: '> ', send: `${timed} + 1\r` },
        { waitFor: String(timed + 1) },
        { waitFor: '> ', send: '\x04' },
      ]);
      return marks[3]!.met! - marks[2]!.sent!;
    },
    teardown: stopWorkspace,
  });
});

// ── releases and actors ───────────────────────────────────────────────────

interface Rel {
  rel: Release;
  dir: string;
}

/** bench_app's release, and the launcher environment of one instance on the test's private epmd. */
async function benchRelease(side: Side, epmd: number, label: string, extra: Record<string, string> = {}): Promise<Rel> {
  const dir = await benchApp(side);
  const { result, built } = await buildRelease(side.releaseHost(), dir, [], BUILD);
  if (!built) throw new Error(`${side.role}: beamtalk release exited ${result.code}\n${result.stdout}\n${result.stderr}`);
  const env = { RELEASE_NODE: side.uat.env.nodeName(`${side.role}${label}`), RELEASE_COOKIE: COOKIE, ...epmdPortEnv(epmd), ...extra };
  return { rel: new Release(side.releaseHost(), built, env), dir };
}

/** All the nodes of one test share this cookie (the cluster pair must). */
const COOKIE = 'BTUATPERF' + Math.random().toString(36).slice(2, 10).toUpperCase();

/** Start a node and wait for its first answered ping. A node that never answers is stopped. */
async function startNode(rel: Release): Promise<Proc> {
  const proc = await rel.foreground();
  try {
    await waitForClient(() => rel.ping(), { proc, timeoutMs: 90_000, intervalMs: 50, what: `${rel.built.name} ${rel.env.RELEASE_NODE}` });
  } catch (e) {
    await proc.stop();
    throw e;
  }
  return proc;
}

async function stopNode(rel: Release, proc: Proc): Promise<void> {
  if (proc.exited) return;
  const r = await rel.stop();
  if (r.code !== 0) throw new Error(`stop ${rel.env.RELEASE_NODE} exited ${r.code}: ${r.stdout}${r.stderr}`);
  await waitForExit(proc, 30_000);
  proc.stopped = true;
}

test('release.start: from bin/<name> foreground to the first answered ping', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  const epmd = await uat.privateEpmd();
  await runBenchmark(uat, info, {
    benchmark: 'release.start',
    measures: 'from starting a built release (bin/<name> foreground) to the first `ping` that answers, polled every 50 ms',
    setup: (side) => benchRelease(side, epmd, 'rs'),
    sample: async (_side, { rel }) => {
      let proc: Proc | undefined;
      try {
        return await timed(async () => {
          proc = await startNode(rel);
        });
      } finally {
        if (proc) await stopNode(rel, proc);
      }
    },
  });
});

test('actor.throughput: 100000 casts to one actor, then a sync send', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'actor.throughput',
    measures: 'in-VM time of 100000 `!` casts to one actor plus one sync send that answers once they are handled (`run Bench throughput`)',
    setup: (side) => benchApp(side),
    sample: (side, dir) => runBench(side, dir, 'throughput'),
  });
});

test('actor.latency: 10000 sync sends to one actor', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'actor.latency',
    measures: 'in-VM time of 10000 sequential sync sends (round trips) to one actor (`run Bench latency`)',
    setup: (side) => benchApp(side),
    sample: (side, dir) => runBench(side, dir, 'latency'),
  });
});

test('cluster.send: 1000 sync sends to an actor on another node', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  const epmd = await uat.privateEpmd();
  interface Pair {
    a: Release;
    b: Release;
    procs: Array<[Release, Proc]>;
  }
  await runBenchmark<Pair>(uat, info, {
    benchmark: 'cluster.send',
    measures: 'in-VM time on node A of 1000 sync sends to an actor it spawned on node B (two release instances, same host and cookie), via `rpc "Bench clusterSend"`',
    // Owner decision on BT-5657 (option a): a baseline release without the BT-5408 fix cannot set up.
    baselineSince: CLUSTER_SEND_BASELINE_SINCE,
    setup: async (side) => {
      const { rel: b } = await benchRelease(side, epmd, 'b');
      const procs: Array<[Release, Proc]> = [];
      const pair = { b, procs } as Partial<Pair> & { procs: Array<[Release, Proc]> };
      try {
        procs.push([b, await startNode(b)]);
        const named = await b.rpc('Bench nodeName');
        const node = /bench_node=([A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+)/.exec(named.stdout + named.stderr)?.[1];
        if (named.code !== 0 || !node) throw new Error(`${side.role}: rpc "Bench nodeName" on B: exit ${named.code}\n${named.stdout}${named.stderr}`);
        // A second instance of the same release, in its own directory, told where B is.
        const aDir = join(side.work, 'node_a');
        await cp(b.built.dir, aDir, { recursive: true });
        const a = new Release(side.releaseHost(), { ...b.built, dir: aDir }, { ...b.env, RELEASE_NODE: side.uat.env.nodeName(`${side.role}a`), BENCH_PEER: node });
        pair.a = a;
        procs.push([a, await startNode(a)]);
        return pair as Pair;
      } catch (e) {
        for (const [rel, proc] of procs.reverse()) await stopNode(rel, proc).catch(() => {});
        throw e;
      }
    },
    sample: async (side, { a }) => {
      const r = await a.verb('rpc', ['Bench clusterSend'], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`${side.role}: rpc "Bench clusterSend" exited ${r.code}\n${r.stdout}${r.stderr}`);
      return benchMicros(r.stdout);
    },
    teardown: async (_side, { procs }) => {
      for (const [rel, proc] of [...procs].reverse()) await stopNode(rel, proc);
    },
  });
});

// ── the registry ──────────────────────────────────────────────────────────

test('registry.resolve.cold: deps add buccaneer with an empty cache', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'registry.resolve.cold',
    measures: 'wall time of `beamtalk deps add buccaneer` (the real registry) in a fresh app project with a fresh, empty HOME',
    sample: async (side, _c, i) => {
      const home = join(side.uat.env.root, `home-${side.role}-cold${i}`);
      const name = `rc${i}`;
      await side.btOk(['new', name, '--app'], { home, timeoutMs: 60_000 });
      return (await side.btOk(['deps', 'add', 'buccaneer'], { cwd: join(side.work, name), home, ...NET })).ms;
    },
  });
});

test('registry.resolve.warm: deps add buccaneer with the cache already filled', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'registry.resolve.warm',
    measures: 'wall time of `beamtalk deps add buccaneer` in a fresh app project, after one earlier `deps add buccaneer` in the same HOME',
    setup: async (side) => {
      await side.btOk(['new', 'primer', '--app'], { timeoutMs: 60_000 });
      await side.btOk(['deps', 'add', 'buccaneer'], { cwd: join(side.work, 'primer'), ...NET });
    },
    sample: async (side, _c, i) => {
      const name = `rw${i}`;
      await side.btOk(['new', name, '--app'], { timeoutMs: 60_000 });
      return (await side.btOk(['deps', 'add', 'buccaneer'], { cwd: join(side.work, name), ...NET })).ms;
    },
  });
});

// ── LSP ───────────────────────────────────────────────────────────────────

// The interim LSP tests' fixture (tests/journeys/j6-interim.test.ts); positions are 0-based.
const LSP_SOURCE = (cls: string) =>
  `// Copyright 2026 James Casey\n// SPDX-License-Identifier: Apache-2.0\n\n/// A fixture class for the perf LSP measurements.\nObject subclass: ${cls}\n\n  /// Return the initial value.\n  class start => 0\n\n  /// Add one to n.\n  increment: n => n + 1\n`;

interface Lsp {
  server: StdioRpc;
  uri: string;
}

/** A project with one source file open in a running beamtalk-lsp (AST mode, as the editor starts it). */
async function openLsp(side: Side, cls: string): Promise<Lsp> {
  await side.btOk(['new', 'lsp'], { timeoutMs: 60_000 });
  const root = join(side.work, 'lsp');
  const text = LSP_SOURCE(cls);
  const path = await writeSource(root, `src/${cls}.bt`, text);
  const uri = pathToFileURL(path).href;
  const server = side.startLsp(root);
  try {
    const init = await server.request('initialize', { processId: null, rootUri: pathToFileURL(root).href, capabilities: {} }, 60_000);
    if (init.json.error) throw new Error(`initialize: ${init.raw}`);
    server.notify('initialized', {});
    server.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text } });
    return { server, uri };
  } catch (e) {
    await server.stop();
    throw e;
  }
}

/** One request's round trip, checked: no error, and the answer says `expect`. */
async function lspRtt(side: Side, l: Lsp, method: string, position: { line: number; character: number }, expect: string): Promise<number> {
  const t0 = performance.now();
  const res = await l.server.request(method, { textDocument: { uri: l.uri }, position }, 30_000);
  const ms = performance.now() - t0;
  if (res.json.error) throw new Error(`${side.role}: ${method}: ${res.raw}`);
  if (!res.raw.includes(expect)) throw new Error(`${side.role}: ${method} answered without ${JSON.stringify(expect)}: ${res.raw.slice(0, 500)}`);
  return ms;
}

test('lsp.hover: hover on a class name', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'lsp.hover',
    measures: 'round trip of textDocument/hover on a class name in an open file (beamtalk-lsp over stdio)',
    setup: (side) => openLsp(side, 'PerfHover'),
    sample: (side, l) => lspRtt(side, l, 'textDocument/hover', { line: 4, character: 18 }, 'Extends:'),
    teardown: async (_side, l) => l.server.stop(),
  });
});

test('lsp.completion: completion inside a method body', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'lsp.completion',
    measures: 'round trip of textDocument/completion inside a method body in an open file (beamtalk-lsp over stdio)',
    setup: (side) => openLsp(side, 'PerfCompletion'),
    sample: (side, l) => lspRtt(side, l, 'textDocument/completion', { line: 10, character: 18 }, '"self"'),
    teardown: async (_side, l) => l.server.stop(),
  });
});

test('lsp.definition: go to the definition of a class', { tag: ['@perf', '@thirdparty'] }, async ({ uat }, info) => {
  await runBenchmark(uat, info, {
    benchmark: 'lsp.definition',
    measures: 'round trip of textDocument/definition on a class name in an open file (beamtalk-lsp over stdio)',
    setup: (side) => openLsp(side, 'PerfDefinition'),
    sample: (side, l) => lspRtt(side, l, 'textDocument/definition', { line: 4, character: 18 }, 'PerfDefinition.bt'),
    teardown: async (_side, l) => l.server.stop(),
  });
});
