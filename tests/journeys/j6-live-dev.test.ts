// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 Live development (ADR 0154 § 6, BT-5322): interactive-first, checked from the
// installed artifacts, through the clients a developer or an agent really uses.
//
//  - REPL in a terminal (lib/repl.ts: a pty on POSIX, ConPTY on Windows): spawn a Counter,
//    send it messages, edit its file on disk, `:sync`, and the SAME actor keeps its state
//    and runs the new code. Assertions are on values, never on the REPL's formatting.
//  - MCP through the official MCP TypeScript SDK (lib/mcp.ts) against `beamtalk-mcp
//    --start`: evaluate -> save_method -> test -> flush, results Zod-validated
//    (schemas/mcp.ts), and the change is on disk.
//  - LSP through vscode-jsonrpc (lib/lsp.ts), in WORKSPACE MODE: the project has a running
//    workspace (a user's `beamtalk repl`) and the server attaches to it. The project has a
//    dependency, a first-party PATH dependency (fixtures/j6_shapes), so this needs no
//    registry code and stays out of the @thirdparty lane.
//
// The interim LSP/MCP tests (j6-interim.test.ts) stay, with their hand-rolled framing,
// until these graduate (owner decision; see the PR for the mapping).
//
// Since BT-5396 a workspace node honours `ERL_EPMD_PORT`, so every test that starts a
// workspace runs all its children on its own epmd (`uat.privateEpmdForAll()`). Each stops its
// own workspace, checks it was registered there and not on the shared epmd, and that nothing
// of ITS workspaces is left (ownWorkspaceIds + remainingWorkspaceProcs).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, test, workspaceRegistrations, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { LspClient, positionOf, Severity, type Diagnostic, type Position } from '../../lib/lsp.ts';
import { McpAgent } from '../../lib/mcp.ts';
import { stageFixture } from '../../lib/release.ts';
import { ReplSession } from '../../lib/repl.ts';
import { releasedSince } from '../../lib/version.ts';
import { McpFlushResult, McpKeptTestRun, McpTestRun, toolJson, toolText } from '../../schemas/mcp.ts';

const TAGS = ['@max-otp', '@j6'];
// Step budgets: each a hang guard, kept so a whole test fits Playwright's per-test timeout.
const SLOW = { timeoutMs: 120_000 };
/** The form of a test run that this release answers: from 0.12.0 on the workspace keeps the run (BT-7497). */
const testRunOf = (uat: Uat) => (releasedSince(uat.toolchain.version, '0.12.0') ? McpKeptTestRun : McpTestRun);

/**
 * Stop the workspaces of the project at `dir` (as a user does) and return what is left of
 * them. Best effort: run it in `finally`, and assert only when the journey itself passed,
 * so a real failure stays the reported one.
 */
async function stopWorkspace(uat: Uat, dir: string): Promise<{ stop: RunResult; left: { procs: string[]; names: string[] }; shared: string[] }> {
  const own = await ownWorkspaceIds(uat, dir).catch(() => []);
  // Before the stop: this test's workspaces registered on the shared epmd (BT-5396). None
  // found to look up is itself reported, so the check can never pass by not running.
  const shared = own.length > 0 ? (await workspaceRegistrations(uat, own)).shared : ['no workspace of this project was listed'];
  const stop = await uat.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: 45_000 });
  return { stop, left: await remainingWorkspaceProcs(uat, 15, own), shared };
}

// ── REPL: hot reload of a running actor ─────────────────────────────────────────────

test('J6: REPL :sync hot-reloads an edited class into the same running actor, which keeps its state', { tag: TAGS }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  const source = join(dir, 'src', 'counter.bt');
  let repl: ReplSession | undefined;
  let done = false;
  try {
    repl = await uat.step('beamtalk repl starts and shows a prompt', async () => ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 }), SLOW);
    const r = repl;

    await uat.step('spawn a Counter and send it messages', async () => {
      await r.eval('c := Counter spawn', 60_000);
      expect(await r.eval('c increment')).toBe('1');
      expect(await r.eval('c increment')).toBe('2');
      expect(await r.eval('c count')).toBe('2');
      // Kept for the identity check after the reload.
      await r.eval('before := c pid');
    }, { timeoutMs: 120_000 });

    await uat.step('edit the source on disk: increment adds 10, and a new method doubled', async () => {
      const text = await readFile(source, 'utf8');
      const edited = text
        .replace('increment -> Integer => self.count := self.count + 1', 'increment -> Integer => self.count := self.count + 10')
        .replace(/\n*$/, '\n\n  /// Twice the current count.\n  doubled -> Integer => self.count * 2\n');
      expect(edited, 'the fixture no longer has the line this test edits').toContain('self.count + 10');
      await writeSource(dir, 'src/counter.bt', edited);
    });

    await uat.step(':sync reloads the edited file', async () => {
      await r.eval(':sync', 90_000);
    }, { timeoutMs: 100_000 });

    await uat.step('the same actor kept its state and runs the new code', async () => {
      expect(await r.eval('c pid =:= before'), 'the actor after :sync is the one spawned before it').toBe('true');
      expect(await r.eval('c isAlive')).toBe('true');
      expect(await r.eval('c count'), 'state survives the reload').toBe('2');
      expect(await r.eval('c increment'), 'the edited method runs in the running actor').toBe('12');
      expect(await r.eval('c doubled'), 'the added method runs in the running actor').toBe('24');
    }, { timeoutMs: 120_000 });

    await uat.step(':exit ends the REPL with exit 0', async () => {
      expect(await r.exit(30_000), r.output.slice(-2000)).toBe(0);
    });
    done = true;
  } finally {
    await repl?.stop();
    const { stop, left, shared } = await uat.step('workspace stop', () => stopWorkspace(uat, dir), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'the workspace registered on the shared epmd, not this test\'s private one (BT-5396)').toEqual([]);
    }
  }
});

// ── MCP: the agent flow, through the official SDK ───────────────────────────────────

const DECREMENT_TEST = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

TestCase subclass: DecrementTest

  testDecrement =>
    c := Counter spawn
    c increment
    c increment
    c decrement
    self assert: c count equals: 1
`;

test('J6: an agent evaluates, saves a method, tests it and flushes it to disk over MCP (official SDK)', { tag: TAGS }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let agent: McpAgent | undefined;
  let done = false;
  try {
    agent = await uat.step('the SDK client connects to beamtalk-mcp --start', async () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    const a = agent;

    await uat.step('the workspace --start booted already has the project\'s classes', async () => {
      const r = await a.call('evaluate', { code: 'Counter spawn increment' });
      expect(r.isError, toolText(r)).not.toBe(true);
      expect(toolText(r).trim()).toBe('1');
    }, SLOW);

    await uat.step('the agent writes a test, then load_project loads sources and tests', async () => {
      await writeSource(dir, 'test/decrement_test.bt', DECREMENT_TEST);
      const r = await a.call('load_project', { path: '.', include_tests: true });
      expect(r.isError, toolText(r)).not.toBe(true);
    }, SLOW);

    await uat.step('evaluate: spawn a Counter and send it messages', async () => {
      const r = await a.call('evaluate', { code: 'c := Counter spawn. c increment. c increment' });
      expect(r.isError, toolText(r)).not.toBe(true);
      expect(toolText(r).trim()).toBe('2');
    });

    await uat.step('save_method installs Counter>>decrement in the live image', async () => {
      const r = await a.call('save_method', { class: 'Counter', selector: 'decrement', body: 'self.count := self.count - 1' });
      expect(r.isError, toolText(r)).not.toBe(true);
      const ev = await a.call('evaluate', { code: 'c decrement' });
      expect(ev.isError, toolText(ev)).not.toBe(true);
      expect(toolText(ev).trim(), 'the running actor answers the new method').toBe('1');
    });

    await uat.step('test runs the agent\'s test against the patched class, and it passes', async () => {
      const r = await a.call('test', { file: 'test/decrement_test.bt' });
      expect(r.isError, toolText(r)).not.toBe(true);
      const run = testRunOf(uat).parse(toolJson(r));
      expect(run.tests, toolText(r)).toEqual([{ class: 'DecrementTest', name: 'testDecrement', status: 'pass' }]);
      expect(run.failed).toBe(0);
    });

    await uat.step('flush writes the method into src/counter.bt', async () => {
      const r = await a.call('flush', {});
      expect(r.isError, toolText(r)).not.toBe(true);
      const flushed = McpFlushResult.parse(toolJson(r));
      expect(flushed.conflicts).toEqual([]);
      expect(flushed.flushed).toBeGreaterThanOrEqual(1);
      expect(flushed.files.map((f) => f.replace(/\\/g, '/'))).toEqual([expect.stringMatching(/\/src\/counter\.bt$/)]);
      const onDisk = await readFile(join(dir, 'src', 'counter.bt'), 'utf8');
      expect(onDisk).toMatch(/^\s*decrement\b.*=>\s*self\.count := self\.count - 1\s*$/m);
      // The rest of the class is untouched.
      expect(onDisk).toContain('increment -> Integer => self.count := self.count + 1');
    });
    done = true;
  } finally {
    await agent?.close();
    const { stop, left, shared } = await uat.step('workspace stop', () => stopWorkspace(uat, dir), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'the workspace registered on the shared epmd, not this test\'s private one (BT-5396)').toEqual([]);
    }
  }

  await uat.step('the flushed source builds and the test passes from disk (beamtalk test)', async () => {
    const r = await uat.bt(['test'], { cwd: dir, timeoutMs: 90_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }, { timeoutMs: 100_000 });
});

test('J6: the MCP test tool returns its results as structured content', { tag: TAGS }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  // ADR 0154 § 6 J6: "the result is Zod-validated structured content", and the tool says it
  // "Returns structured results with pass/fail counts". An agent's host reads
  // `structuredContent`; today the JSON is only in the text content (see targets.toml issues).
  // `flush` promises only "a FlushResult summary", so J6 asserts its effect on disk instead.
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let agent: McpAgent | undefined;
  let done = false;
  try {
    agent = await uat.step('the SDK client connects to beamtalk-mcp --start', async () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    const a = agent;
    await uat.step('load_project with tests', async () => {
      const r = await a.call('load_project', { path: '.', include_tests: true });
      expect(r.isError, toolText(r)).not.toBe(true);
    }, SLOW);
    await uat.step('test: structuredContent is the test run', async () => {
      const r = await a.call('test', { class: 'CounterTest' });
      expect(r.isError, toolText(r)).not.toBe(true);
      expect(r.structuredContent, `no structuredContent; text was:\n${toolText(r)}`).toBeDefined();
      const run = testRunOf(uat).parse(r.structuredContent);
      expect(run.tests).toEqual([{ class: 'CounterTest', name: 'testIncrement', status: 'pass' }]);
    });
    done = true;
  } finally {
    await agent?.close();
    const { stop, left, shared } = await uat.step('workspace stop', () => stopWorkspace(uat, dir), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'the workspace registered on the shared epmd, not this test\'s private one (BT-5396)').toEqual([]);
    }
  }
});

test('J6: MCP test on a test file that does not exist is an error, not a green run of nothing', { tag: TAGS }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  // An agent reads "0 failed" as "the tests pass". A file that is not there must say so.
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let agent: McpAgent | undefined;
  let done = false;
  try {
    agent = await uat.step('the SDK client connects to beamtalk-mcp --start', async () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    const a = agent;
    await uat.step('test { file: "test/no_such_test.bt" } is an error', async () => {
      const r = await a.call('test', { file: 'test/no_such_test.bt' });
      expect(r.isError, `expected isError; text was:\n${toolText(r)}`).toBe(true);
      expect(toolText(r)).toContain('no_such_test.bt');
    });
    done = true;
  } finally {
    await agent?.close();
    const { stop, left, shared } = await uat.step('workspace stop', () => stopWorkspace(uat, dir), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'the workspace registered on the shared epmd, not this test\'s private one (BT-5396)').toEqual([]);
    }
  }
});

// ── LSP in workspace mode, on a project with a dependency ───────────────────────────

const isProblem = (d: Diagnostic) => d.severity === Severity.Error || d.severity === Severity.Warning;

type Location = { uri: string; range: { start: Position } };
const firstLocation = (res: Location | Location[] | null) => (Array.isArray(res) ? res[0] : res);

/**
 * Hover, completion, documentSymbol and go-to-definition on fixtures/j6_app's geometry.bt
 * (open in `l` as `uri`, content `text`), in whichever mode the server is in. These carry
 * the contracts of j6-interim's four LSP tests (hover says what a class extends, completion
 * offers `self`, definition lands in the defining file, the outline lists the methods), and
 * add the dependency: its class in hover and completion and, with `dependencyDefinition`
 * (workspace mode), definition into its source.
 */
async function editorFeatures(uat: Uat, l: LspClient, uri: string, text: string, opts: { dependencyDefinition: boolean }): Promise<void> {
  const dep = await readFile(join(uat.env.work, 'j6_shapes', 'src', 'square.bt'), 'utf8');

  await uat.step('hover on the dependency\'s class says what it extends and lists its methods', async () => {
    const res = await l.request<{ contents: { value?: string } | string } | null>('textDocument/hover', { textDocument: { uri }, position: positionOf(text, 'Square side:', 2) });
    const value = typeof res?.contents === 'string' ? res.contents : (res?.contents?.value ?? '');
    expect(value, JSON.stringify(res)).toContain('Square');
    expect(value, JSON.stringify(res)).toMatch(/Extends:.*Value/);
    expect(value, JSON.stringify(res)).toContain('area');
  });

  await uat.step('completion offers self and the dependency\'s class', async () => {
    const res = await l.request<{ label: string }[] | { items: { label: string }[] } | null>('textDocument/completion', { textDocument: { uri }, position: positionOf(text, '(Square side:', 1) });
    const labels = (Array.isArray(res) ? res : (res?.items ?? [])).map((i) => i.label);
    expect(labels).toContain('self');
    expect(labels).toContain('Square');
  });

  await uat.step('documentSymbol outlines the class and its method', async () => {
    const res = await l.request<{ name: string; children?: { name: string }[] }[] | null>('textDocument/documentSymbol', { textDocument: { uri } });
    const geo = (res ?? []).find((s) => s.name.startsWith('Geometry'));
    expect(geo, JSON.stringify(res)).toBeDefined();
    expect((geo!.children ?? []).map((c) => c.name)).toContain('area');
  });

  await uat.step('go to definition of the project\'s own class lands in its file', async () => {
    const loc = firstLocation(await l.request<Location | Location[] | null>('textDocument/definition', { textDocument: { uri }, position: positionOf(text, 'subclass: Geometry', 12) }));
    expect(loc?.uri, JSON.stringify(loc)).toMatch(/\/j6_app\/src\/geometry\.bt$/);
    expect(loc!.range.start.line).toBe(positionOf(text, 'subclass: Geometry').line);
  });

  // Into a dependency only where the runtime knows every loaded class (workspace mode): the
  // AST-side index is in-project only.
  if (!opts.dependencyDefinition) return;

  await uat.step('go to definition of the dependency\'s class lands in its source', async () => {
    const loc = firstLocation(await l.request<Location | Location[] | null>('textDocument/definition', { textDocument: { uri }, position: positionOf(text, 'Square side:', 2) }));
    expect(loc?.uri, JSON.stringify(loc)).toMatch(/\/j6_shapes\/src\/square\.bt$/);
    expect(loc!.range.start.line).toBe(positionOf(dep, 'Value subclass: Square').line);
  });

  await uat.step('go to definition of a dependency\'s method lands on it', async () => {
    const loc = firstLocation(await l.request<Location | Location[] | null>('textDocument/definition', { textDocument: { uri }, position: positionOf(text, ') area', 3) }));
    expect(loc?.uri, JSON.stringify(loc)).toMatch(/\/j6_shapes\/src\/square\.bt$/);
    expect(loc!.range.start.line).toBe(positionOf(dep, 'area -> Integer').line);
  });
}

test('J6: the LSP in workspace mode reports a type error, hovers, completes, outlines and goes to a dependency\'s definition', { tag: TAGS }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  await stageFixture('j6_shapes', join(uat.env.work, 'j6_shapes'));
  const dir = await stageFixture('j6_app', join(uat.env.work, 'j6_app'));
  const geometry = join(dir, 'src', 'geometry.bt');
  let lsp: LspClient | undefined;
  let repl: ReplSession | undefined;
  let done = false;
  try {
    await uat.step('the project has a running workspace (beamtalk repl, then :exit), with the dependency loaded', async () => {
      repl = await ReplSession.start(uat, ['repl'], { cwd: dir, timeoutMs: 110_000 });
      expect(await repl.eval('Geometry area', 60_000), 'the dependency\'s Square is loaded in the workspace').toBe('9');
      expect(await repl.exit(30_000)).toBe(0);
    }, { timeoutMs: 180_000 });

    lsp = await LspClient.spawn(uat, dir);
    const l = lsp;

    await uat.step('initialize', async () => {
      const init = await l.initialize(dir);
      for (const cap of ['hoverProvider', 'completionProvider', 'definitionProvider', 'documentSymbolProvider', 'executeCommandProvider'])
        expect(init.capabilities[cap], cap).toBeTruthy();
    });

    await uat.step('workspace mode: the server reaches the running workspace (executeCommand beamtalk.recheckImage)', async () => {
      // Without a workspace this is error -32603 "could not reach a running workspace".
      await l.request('workspace/executeCommand', { command: 'beamtalk.recheckImage', arguments: [] }, 60_000);
    }, { timeoutMs: 90_000 });

    const since = l.published.length;
    const { uri, text } = await l.open(geometry);

    await uat.step('the clean file publishes no problems', async () => {
      await l.waitForDiagnostics(uri, since, (d) => !d.some(isProblem));
    });

    await uat.step('a type error against the dependency\'s signature is reported where it is', async () => {
      const at = l.published.length;
      const broken = text.replace('(Square side: 3) area', '(Square side: "three") area');
      expect(broken).not.toBe(text);
      l.change(uri, broken);
      const diags = await l.waitForDiagnostics(uri, at, (d) => d.some(isProblem));
      const line = positionOf(broken, '(Square side: "three")').line;
      const problem = diags.find(isProblem)!;
      expect(problem.range.start.line, JSON.stringify(problem)).toBe(line);
      expect(problem.message).toContain('Integer');
      expect(problem.message).toContain('String');
    });

    await uat.step('fixing it clears the problem', async () => {
      const at = l.published.length;
      l.change(uri, text);
      await l.waitForDiagnostics(uri, at, (d) => !d.some(isProblem));
    });

    await editorFeatures(uat, l, uri, text, { dependencyDefinition: true });

    await uat.step('shutdown, exit and the end of its input stop the server with code 0 (as an editor stops it)', async () => {
      expect(await l.shutdown({ endInput: true })).toBe(0);
    });
    done = true;
  } finally {
    await lsp?.stop();
    await repl?.stop();
    const { stop, left, shared } = await uat.step('workspace stop', () => stopWorkspace(uat, dir), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'the workspace registered on the shared epmd, not this test\'s private one (BT-5396)').toEqual([]);
    }
  }
});

test('J6: the LSP without a workspace (AST mode) hovers, completes, outlines and goes to a definition in the project', { tag: TAGS }, async ({ uat }) => {
  // What an editor gets before any workspace runs: j6-interim's LSP contracts (which run in
  // this mode), on a project with a dependency.
  await stageFixture('j6_shapes', join(uat.env.work, 'j6_shapes'));
  const dir = await stageFixture('j6_app', join(uat.env.work, 'j6_app'));
  const lsp = await LspClient.spawn(uat, dir);
  try {
    await uat.step('initialize', async () => {
      await lsp.initialize(dir);
    });
    const since = lsp.published.length;
    const { uri, text } = await lsp.open(join(dir, 'src', 'geometry.bt'));
    await uat.step('the clean file publishes no problems', async () => {
      await lsp.waitForDiagnostics(uri, since, (d) => !d.some(isProblem));
    });
    await editorFeatures(uat, lsp, uri, text, { dependencyDefinition: false });
    await uat.step('shutdown, exit and the end of its input stop the server with code 0', async () => {
      expect(await lsp.shutdown({ endInput: true })).toBe(0);
    });
  } finally {
    await lsp.stop();
  }
});

test('J6: the LSP exits on the exit notification after shutdown, as the protocol says', { tag: TAGS }, async ({ uat }) => {
  // LSP 3.17 `exit`: "A notification to ask the server to exit its process", with code 0
  // after a `shutdown`. An editor that waits for it, rather than closing the pipe, must
  // not be left with a server that never goes. Any mode will do; no workspace is needed.
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  const lsp = await LspClient.spawn(uat, dir);
  try {
    await uat.step('initialize', async () => {
      await lsp.initialize(dir);
    });
    await uat.step('shutdown, then exit: the server exits with code 0 (its input left open)', async () => {
      expect(await lsp.shutdown({ endInput: false, timeoutMs: 10_000 }), 'still running 10s after `exit`').toBe(0);
    }, { timeoutMs: 60_000 });
  } finally {
    await lsp.stop();
  }
});
