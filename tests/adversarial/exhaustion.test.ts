// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: exhaustion and corrupt state (ADR 0154 § 7, BT-5319).
//
// Exhaustion, through MCP `evaluate` in a live workspace: 100 MB written to Transcript, a 50 MB
// result, and a recursion 100 million deep. Each must end in a BOUNDED, EXPLAINED error (the
// limit it hit, in words), quickly, and leave the workspace answering.
//
// Corrupt state: a corrupt `beamtalk.lock`, registry cache, `.beam`, workspace `metadata.json`,
// and a read-only project. Each test pins ONE documented behaviour per command (BT-5723): a
// STRUCTURED error with a HINT (what to do about it), or, where the toolchain documents that it
// rebuilds the thing itself, a clean recovery. Never a panic, and never a silent success on
// corrupt input: a test that accepted "recovers OR refuses" passed whichever the toolchain did.
// The documented behaviours (beamtalk CHANGELOG): `build` rebuilds a `.beam` whose hash no longer
// matches (BT-5417); a corrupt `beamtalk.lock` or `metadata.json` gets an error with a hint naming
// what to delete, and a `metadata.json` read failure is a warning naming the file (BT-5416,
// BT-5017); every registry cache read recovers from a corrupt entry by re-cloning (BT-5730).
//
// The registry-cache case uses a local index served from a bare git repository: an isolated
// member (`isolated = "adv"`, @thirdparty @adv), run only in j9.yml's no-secret jobs.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { bareRemote, BUILD, compiledOutput, indexEntry, localRegistry, out, registryEnv } from '../../lib/adversarial.ts';
import { annotateFailureClass } from '../../lib/classify.ts';
import { expect, listFiles, scaffold, test, type RunResult, type Uat } from '../../lib/index.ts';
import { McpSession, type ToolResult } from '../../lib/mcp-session.ts';
import { runningWorkspaces } from '../../lib/signals.ts';

const ISOLATED = { tag: ['@thirdparty', '@adv'] };

/** A toolchain crash, not an error: what a structured error must never look like. */
const PANIC = /panicked at|stack backtrace|RUST_BACKTRACE|internal error: entered unreachable|\bSIGSEGV\b|core dumped/i;
/**
 * What to do about it: an explicit `help:` / `hint:` line (miette's help, the REPL's Hint), or
 * a line that STARTS with an instruction (after miette's box-drawing gutter). Not these words
 * anywhere: "failed to remove ...: Permission denied" describes the failure, it is no hint.
 */
const HINT = /^[\s│├╰─▶×]*(help|hint)\s*:|^[\s│├╰─▶×]*(run|try|delete|remove|re-?run|regenerate|use|check that|make sure)\b/im;

/** A structured error with a hint, naming `what`: exit 1, no panic, on stderr, no crash dump in `cwd`. */
function expectStructured(r: RunResult, what: RegExp, cwd?: string): void {
  expect(r.code, out(r)).toBe(1);
  if (cwd) expect(existsSync(join(cwd, 'erl_crash.dump')), `an erl_crash.dump in ${cwd}`).toBe(false);
  expect(r.stdout + r.stderr, `a panic, not a structured error\n${out(r)}`).not.toMatch(PANIC);
  expect(r.stderr, `the error names what is wrong\n${out(r)}`).toMatch(what);
  expect(r.stderr, `the error says what to do about it (a hint)\n${out(r)}`).toMatch(HINT);
}

/** The evaluate timeout these tests give; a bounded error must come well inside it. */
const EVAL_TIMEOUT_S = 120;

/**
 * An exhaustion outcome: an error (tool or JSON-RPC) that names the limit it hit, in the
 * limit's own words (`limit`), and that came well inside the evaluate timeout: a timeout is
 * not a bound the toolchain enforced.
 */
function expectBoundedError(r: ToolResult & { ms: number }, limit: RegExp): void {
  expect(r.isError, `no error: the toolchain did it, unbounded (${r.ms} ms)\n${r.raw.slice(0, 2000)}`).toBe(true);
  expect(r.text, `a timeout, not a limit (${r.ms} ms)\n${r.raw.slice(0, 2000)}`).not.toMatch(/timed? ?out/i);
  expect(r.ms, 'the error came only near the evaluate timeout').toBeLessThan((EVAL_TIMEOUT_S * 1000) / 2);
  expect(r.text, `the error does not explain the limit it hit\n${r.raw.slice(0, 2000)}`).toMatch(limit);
}

/** evaluate `code` with the standard timeout, timed. */
async function timedEval(mcp: McpSession, code: string): Promise<ToolResult & { ms: number }> {
  const t = Date.now();
  const r = await mcp.call('evaluate', { code, timeout_secs: EVAL_TIMEOUT_S }, (EVAL_TIMEOUT_S + 30) * 1000);
  return { ...r, ms: Date.now() - t };
}

// ── exhaustion ────────────────────────────────────────────────────────────

/** An MCP session on a fresh project with `src` added, run `fn`, stop it, check nothing is left. */
async function withWorkspace(uat: Uat, src: Record<string, string>, fn: (mcp: McpSession) => Promise<void>): Promise<void> {
  // Every child, the MCP workspace included, on this test's own epmd (BT-5396 shipped).
  await uat.privateEpmdForAll();
  const project = await scaffold(uat, 'exhaust');
  for (const [f, text] of Object.entries(src)) await writeFile(join(project, 'src', f), text);
  const mcp = await uat.step('beamtalk-mcp --start', () => McpSession.start(uat, project), { timeoutMs: 150_000 });
  try {
    await fn(mcp);
    await uat.step('the workspace still answers, and left no crash dump', async () => {
      expect(existsSync(join(project, 'erl_crash.dump')), 'an erl_crash.dump in the project').toBe(false);
      const r = await mcp.call('evaluate', { code: '1 + 1' }, 60_000);
      expect(r.isError, r.raw).toBe(false);
      expect(r.text).toMatch(/\b2\b/);
    });
  } finally {
    await uat.step('stop the server and the workspace', () => mcp.stop(), { timeoutMs: 90_000 });
  }
  expect(await runningWorkspaces(uat.env.home)).toEqual([]);
}

test('100 MB to Transcript: a bounded, explained error, and the workspace keeps answering', async ({ uat }) => {
  await withWorkspace(uat, {}, async (mcp) => {
    const r = await uat.step('evaluate: 1,000,000 lines of 100 bytes to Transcript', async () => {
      const res = await timedEval(mcp, 'line := "x" repeat: 99. 1 to: 1000000 do: [:i | Transcript showCr: line]. #done');
      test.info().annotations.push({ type: 'transcript', description: `${res.ms} ms, isError=${res.isError}, ${res.raw.length} bytes back` });
      return res;
    }, { timeoutMs: 180_000 });
    await uat.step('it stopped at a limit, and said so', async () => {
      expectBoundedError(r, /(transcript|output)[^\n]*(limit|truncat|dropp)|(limit|truncat|dropp)[^\n]*(transcript|output)/i);
    });
  });
});

test('a 50 MB MCP result: a bounded, explained error, and the server keeps answering', async ({ uat }) => {
  await withWorkspace(uat, {}, async (mcp) => {
    const r = await uat.step('evaluate: a 50,000,000-character string', () => timedEval(mcp, '"x" repeat: 50000000'), { timeoutMs: 180_000 });
    await uat.step('it stopped at a limit, and said so (the size and the limit)', async () => {
      expectBoundedError(r, /too (large|long|big)|size limit|\b\d{7,} ?> ?\d{6,}\b/i);
      expect(r.raw.length, 'the 50 MB came back anyway').toBeLessThan(1_000_000);
    });
  });
});

const DEEP = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Recursion that is not a tail call (BT-5319 exhaustion fixture).
Object subclass: Deep
  /// n frames deep, then back up.
  class down: n => n =:= 0 ifTrue: [0] ifFalse: [1 + (Deep down: n - 1)]
`;

test('recursion 100 million deep: a bounded, explained error, and the workspace keeps answering', async ({ uat }) => {
  await withWorkspace(uat, { 'deep.bt': DEEP }, async (mcp) => {
    const r = await uat.step('evaluate: Deep down: 100000000 (not a tail call)', async () => {
      const res = await timedEval(mcp, 'Deep down: 100000000');
      test.info().annotations.push({ type: 'recursion', description: `${res.ms} ms, isError=${res.isError}: ${res.text.slice(0, 200)}` });
      return res;
    }, { timeoutMs: 180_000 });
    await uat.step('it stopped at a limit, and said so', async () =>
      expectBoundedError(r, /recursion|too deep|heap (size )?limit|max_heap_size|stack (overflow|limit)|memory limit/i));
  });
});

// ── corrupt state ─────────────────────────────────────────────────────────

test('a corrupt beamtalk.lock: a structured error with a hint', { tag: '@fast' }, async ({ uat }) => {
  const project = await scaffold(uat, 'locked');
  for (const [what, bytes] of [
    ['not TOML', '[[package]\nname = "x\n'],
    ['not UTF-8', Buffer.from([0x5b, 0x5b, 0x00, 0xff, 0xfe, 0x0a])],
    ['the wrong shape', '[[package]]\nname = 42\nsha = []\n'],
  ] as const) {
    await uat.step(`beamtalk.lock is ${what}: build refuses it, naming the file, saying what to do`, async () => {
      await writeFile(join(project, 'beamtalk.lock'), bytes);
      const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
      expectStructured(r, /beamtalk\.lock/, project);
    }, BUILD);
  }
});

test('a corrupt .beam in _build: the next build notices and rebuilds it', { tag: '@fast' }, async ({ uat }) => {
  const project = await scaffold(uat, 'beamy');
  await uat.step('build', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
  }, BUILD);
  const clean = await compiledOutput(project);
  const beam = Object.keys(clean).find((f) => f.endsWith('.beam') && f.includes('beamy'));
  expect(beam, `a compiled .beam for the scaffold among ${Object.keys(clean).join(', ')}`).toBeDefined();
  await uat.step(`overwrite ${beam} with garbage`, async () => {
    await writeFile(join(project, '_build', 'dev', 'ebin', beam!), Buffer.alloc(512, 0xab));
  });
  // One behaviour (BT-5417: build rebuilds a .beam whose hash no longer matches), not "rebuilds
  // or refuses": a refusal is not what the toolchain documents, so it is red too.
  await uat.step('build again: it rebuilds the .beam, exit 0, and the output is a clean build\'s', async () => {
    const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
    expect(r.code, `build did not rebuild the corrupt ${beam}\n${out(r)}`).toBe(0);
    expect(r.stdout + r.stderr, `a panic\n${out(r)}`).not.toMatch(PANIC);
    expect(await compiledOutput(project), `build exited 0 but kept the corrupt ${beam}\n${out(r)}`).toEqual(clean);
  }, BUILD);
});

test('a corrupt workspace metadata.json: list warns with a hint, status refuses with a hint, run . recovers', async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await scaffold(uat, 'meta_app', { app: true });
  await uat.step('start the workspace once (run .) and stop it, so it has metadata', async () => {
    const r = await uat.bt(['run', '.'], { cwd: project, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(0);
    const s = await uat.bt(['workspace', 'stop'], { cwd: project, timeoutMs: 60_000 });
    expect(s.code, out(s)).toBe(0);
  }, BUILD);
  // The workspace's metadata.json, by its project_path (a stopped workspace's has no node_name).
  const meta = await uat.step('find the workspace\'s metadata.json', async () => {
    const dir = join(uat.env.home, '.beamtalk', 'workspaces');
    for (const id of await readdir(dir)) {
      const f = join(dir, id, 'metadata.json');
      try {
        const m = JSON.parse(await readFile(f, 'utf8')) as { project_path?: string };
        if (m.project_path?.replace(/\\/g, '/').endsWith('/meta_app')) return f;
      } catch {
        // not a workspace directory
      }
    }
    throw new Error(`no metadata.json under ${dir} names the project`);
  });
  await uat.step('cut metadata.json short (a write that never finished)', async () => {
    const text = await readFile(meta, 'utf8');
    await writeFile(meta, text.slice(0, Math.floor(text.length / 3)));
  });
  const metaPattern = new RegExp(basename(meta).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  try {
    // One documented behaviour per command (BT-5416, BT-5017), never a silent success.
    await uat.step('beamtalk workspace list: lists, and warns on stderr naming metadata.json, with a hint', async () => {
      const r = await uat.bt(['workspace', 'list'], { cwd: project, timeoutMs: 120_000 });
      expect(r.code, out(r)).toBe(0);
      expect(r.stdout + r.stderr, `a panic\n${out(r)}`).not.toMatch(PANIC);
      expect(r.stderr, `workspace list skipped the corrupt workspace silently\n${out(r)}`).toMatch(metaPattern);
      expect(r.stderr, `the warning says what to do about it (a hint)\n${out(r)}`).toMatch(HINT);
    }, BUILD);
    await uat.step('beamtalk workspace status: a structured error naming metadata.json, with a hint', async () => {
      const r = await uat.bt(['workspace', 'status'], { cwd: project, timeoutMs: 120_000 });
      expectStructured(r, metaPattern, project);
    }, BUILD);
    await uat.step('beamtalk run .: recovers, and metadata.json is whole again', async () => {
      const r = await uat.bt(['run', '.'], { cwd: project, timeoutMs: 120_000 });
      expect(r.stdout + r.stderr, `a panic\n${out(r)}`).not.toMatch(PANIC);
      expect(r.code, `run . did not recover from the corrupt metadata.json\n${out(r)}`).toBe(0);
      // Read it once the node is stopped: a running node is a second writer of the file.
      const s = await uat.bt(['workspace', 'stop'], { cwd: project, timeoutMs: 60_000 });
      expect(s.code, out(s)).toBe(0);
      const text = await readFile(meta, 'utf8');
      let healed: { project_path?: unknown } = {};
      expect(() => (healed = JSON.parse(text) as typeof healed), `run . left metadata.json unreadable:\n${text}`).not.toThrow();
      expect(String(healed.project_path).replace(/\\/g, '/'), 'the rewritten metadata.json names the project').toMatch(/\/meta_app$/);
    }, BUILD);
  } finally {
    await uat.bt(['workspace', 'stop'], { cwd: project, timeoutMs: 60_000 });
  }
  expect(await runningWorkspaces(uat.env.home)).toEqual([]);
});

test('a read-only project: build gives a structured error with a hint, and changes nothing', { tag: '@fast' }, async ({ uat }) => {
  const project = await scaffold(uat, 'readonly');
  const before = await listFiles(project);
  // Read-only the way a user meets it: a checkout on a read-only mount, or a permissions slip.
  const lock = async () => {
    // Only the write rights (not `W`, whose FILE_GENERIC_WRITE also denies SYNCHRONIZE and reads).
    if (process.platform === 'win32') execFileSync('icacls', [project, '/deny', '*S-1-1-0:(OI)(CI)(WD,AD,WEA,WA,DC)', '/T', '/Q']);
    else execFileSync('chmod', ['-R', 'a-w', project]);
  };
  const unlock = async () => {
    if (process.platform === 'win32') execFileSync('icacls', [project, '/remove:d', '*S-1-1-0', '/T', '/Q']);
    else execFileSync('chmod', ['-R', 'u+w', project]);
  };
  if (process.platform !== 'win32' && process.getuid?.() === 0) {
    // root writes through any mode bits: the case cannot be set up here (CI runners are not root).
    annotateFailureClass(test.info(), 'harness');
    throw new Error('running as root: a read-only project cannot be made read-only for this process');
  }
  try {
    await lock(); // inside the try: a lock that fails half way is still undone
    await uat.step('build: exit 1, names the path it could not write, and says what to do', async () => {
      const r = await uat.bt(['build'], { cwd: project, timeoutMs: 120_000 });
      expectStructured(r, /read-only|permission|denied|cannot write|not writable/i, project);
    }, BUILD);
  } finally {
    await unlock();
  }
  expect(await listFiles(project), 'files a refused build left behind').toEqual(before);
});

test('a corrupt registry cache: deps update recovers it', ISOLATED, async ({ uat }) => {
  const pkg = await uat.step('a package as a local git remote', () => bareRemote(uat, 'goodpkg'));
  const index = await uat.step('a local index served from a bare git repository', () =>
    localRegistry(uat, [{ file: 'goodpkg.toml', toml: indexEntry('goodpkg', { git: pkg.url, tag: pkg.tag }) }], { git: true }),
  );
  const env = registryEnv(uat, index);
  const cache = env.BEAMTALK_REGISTRY_CACHE_DIR!;
  const project = await uat.step('a project that depends on goodpkg (the cache is filled)', async () => {
    const dir = await scaffold(uat, 'cached');
    const r = await uat.bt(['deps', 'add', 'goodpkg'], { cwd: dir, env, timeoutMs: 60_000 });
    expect(r.code, out(r)).toBe(0);
    return dir;
  });
  const entry = (await listFiles(cache)).find((f) => /(^|\/)index\/packages\/goodpkg\.toml$/.test(f));
  expect(entry, 'the cached index entry').toBeDefined();
  const indexDir = join(cache, entry!.replace(/\/?packages\/goodpkg\.toml$/, ''));
  const pristine = join(uat.env.root, 'cache-pristine');
  await cp(cache, pristine, { recursive: true });
  const corruptions: [string, () => Promise<void>][] = [
    ['the cached entry is garbage', () => writeFile(join(cache, entry!), 'garbage\n\u0000ÿ')],
    ['the cached index has lost its git objects', async () => {
      await rm(join(indexDir, '.git', 'objects'), { recursive: true, force: true });
    }],
    ['the cached index is a file, not a directory', async () => {
      await rm(indexDir, { recursive: true, force: true });
      await writeFile(indexDir, 'not a directory');
    }],
  ];
  for (const [what, corrupt] of corruptions) {
    await uat.step(`${what}: deps update recovers it`, async () => {
      await rm(cache, { recursive: true, force: true });
      await cp(pristine, cache, { recursive: true });
      await rm(join(project, 'beamtalk.lock'), { force: true }); // make it resolve through the cache
      await corrupt();
      const r = await uat.bt(['deps', 'update'], { cwd: project, env, timeoutMs: 120_000 });
      expect(r.stdout + r.stderr, `a panic\n${out(r)}`).not.toMatch(PANIC);
      // One behaviour (BT-5730: a corrupt registry cache entry is recovered by re-cloning), not
      // "recovers or refuses": a refusal is red too.
      expect(r.code, `deps update did not recover the corrupt cache\n${out(r)}`).toBe(0);
      const lock = await readFile(join(project, 'beamtalk.lock'), 'utf8');
      expect(lock, 'recovered: goodpkg is locked again').toMatch(/name = "goodpkg"/);
      expect(await readFile(join(cache, entry!), 'utf8'), 'recovered: the cache holds the real entry').toContain('goodpkg');
    }, BUILD);
  }
  expect((await readdir(cache)).length, 'the registry cache').toBeGreaterThan(0);
});
