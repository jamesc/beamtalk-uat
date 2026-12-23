// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 (BT-5722): a contract test for every `beamtalk-mcp` tool that j6-live-dev and j6-interim do not
// cover, through the official MCP SDK (lib/mcp.ts). Each tool gets a success case with its result
// checked (a schema where the tool answers JSON, the content where it answers prose) and, where a
// failing input exists, an error case: `isError`, naming what is wrong, and no raw Erlang term
// (`{compile_error,...}`, `{file_not_found,...}`), which is what an agent would be left to parse.
//
// Five tests, one workspace each (a workspace boots in seconds, so one per tool would not fit):
// read-only introspection; code mutation; tracing; stats and profile; and `interrupt` (an evaluation that never ends
// is stopped, and the session still answers). The last test lists the server's tools and fails on
// one that lib/mcp-coverage.ts neither tests nor exempts.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, test, workspaceRegistrations, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { McpAgent } from '../../lib/mcp.ts';
import { EXEMPT_MCP_TOOLS, TESTED_MCP_TOOLS } from '../../lib/mcp-coverage.ts';
import { stageFixture } from '../../lib/release.ts';
import { McpProfile } from '../../schemas/mcp-profile.ts';
import { McpChangeList, McpDiagnosticSummary, McpLintResult, McpStringList, McpSupervisionTree, toolJson, toolText, type McpToolResult } from '../../schemas/mcp.ts';

const TAGS = ['@max-otp', '@j6'];
const SLOW = { timeoutMs: 120_000 };
/** What an agent must not be handed in a message: an Erlang term. */
const RAW_TERM = /\{[a-z_]+,\s*[<"{#]|<<"|\{error,|#Ref<|\.erl:\d+\)?\s*$/m;

/** The project at `dir` (counter_live) with a running MCP session; the workspace is stopped, and checked, after. */
async function withAgent(uat: Uat, fn: (a: McpAgent, dir: string) => Promise<void>): Promise<void> {
  await uat.privateEpmdForAll();
  const dir = await stageFixture('counter_live', join(uat.env.work, 'counter_live'));
  let agent: McpAgent | undefined;
  let done = false;
  try {
    agent = await uat.step('the SDK client connects to beamtalk-mcp --start', () => McpAgent.connect(uat, dir, { timeoutMs: 110_000 }), SLOW);
    await fn(agent, dir);
    done = true;
  } finally {
    await agent?.close();
    const own = await ownWorkspaceIds(uat, dir).catch(() => []);
    const shared = own.length > 0 ? (await workspaceRegistrations(uat, own)).shared : ['no workspace of this project was listed'];
    const stop: RunResult = await uat.bt(['workspace', 'stop'], { cwd: dir, timeoutMs: 45_000 });
    const left = await remainingWorkspaceProcs(uat, 15, own);
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
      expect(shared, 'registered on the shared epmd, not this test\'s own (BT-5396)').toEqual([]);
    }
  }
}

function okText(r: McpToolResult): string {
  expect(r.isError, toolText(r)).not.toBe(true);
  return toolText(r);
}

/** A tool error: `isError` and the text names `what`. */
function expectErrorNamed(r: McpToolResult, what: RegExp): void {
  const text = toolText(r);
  expect(r.isError, `an error was expected, got:\n${text}`).toBe(true);
  expect(text, 'the error names what is wrong').toMatch(what);
}

/** A tool error that is prose, not an Erlang term: {@link expectErrorNamed}, and no raw term. */
function expectToolError(r: McpToolResult, what: RegExp): void {
  expectErrorNamed(r, what);
  expect(toolText(r), 'the error is a message, not a raw Erlang term').not.toMatch(RAW_TERM);
}

// ── read-only introspection ─────────────────────────────────────────────────────────

test('J6 MCP tools: introspection (describe, classes, packages, actors, docs, complete, diagnostics, codegen)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    await uat.step('describe lists the workspace operations', async () => {
      const t = okText(await a.call('describe', {}));
      expect(t).toMatch(/Workspace: \w+/);
      expect(t).toContain('Supported operations');
    }, SLOW);
    await uat.step('list_classes, search_classes and package_classes find Counter', async () => {
      expect(okText(await a.call('list_classes', { filter: 'Counter' }))).toMatch(/^Counter < Actor/m);
      expect(okText(await a.call('search_classes', { query: 'Count' }))).toMatch(/## Counter < Actor/);
      expect(McpStringList.parse(toolJson(await a.call('package_classes', { package: 'counter_live' })))).toEqual(['Counter']);
      expect(McpStringList.parse(toolJson(await a.call('list_packages', {})))).toEqual(expect.arrayContaining(['stdlib', 'counter_live']));
    });
    await uat.step('list_actors, actor_stats and inspect see a spawned Counter', async () => {
      const pid = okText(await a.call('evaluate', { code: 'c := Counter spawn. c increment. c pid printString' })).replace(/^"|"$/g, '');
      expect(pid).toMatch(/<\d+\.\d+\.\d+>/);
      expect(okText(await a.call('list_actors', {}))).toMatch(/Counter \(<\d+\.\d+\.\d+>\)/);
      expect(okText(await a.call('actor_stats', { actor: pid.match(/<[\d.]+>/)![0] })).length).toBeGreaterThan(0);
      expect(okText(await a.call('inspect', { actor: pid.match(/<[\d.]+>/)![0] }))).toContain('count');
    });
    await uat.step('an actor that is not a pid is a named error, with a hint', async () => {
      for (const tool of ['actor_stats', 'inspect']) {
        const r = await a.call(tool, { actor: 'nope' });
        expectToolError(r, /Invalid actor PID: nope/);
        expect(toolText(r), `${tool} says how to find a valid one`).toMatch(/Hint:/);
      }
    });
    await uat.step('supervision_tree and nodes answer JSON', async () => {
      const tree = McpSupervisionTree.parse(toolJson(await a.call('supervision_tree', {})));
      expect(tree.truncated).toBe(false);
      expect(Array.isArray(toolJson(await a.call('nodes', {})))).toBe(true);
    });
    await uat.step('docs answers a class, and names a class that does not exist', async () => {
      expect(okText(await a.call('docs', { class: 'Counter' }))).toMatch(/Counter < Actor[\s\S]*increment/);
      expectToolError(await a.call('docs', { class: 'NoSuchClass' }), /NoSuchClass.*not found/);
    });
    await uat.step('search_examples and complete answer', async () => {
      expect(okText(await a.call('search_examples', { query: 'actor' }))).toMatch(/^## /m);
      const completions = okText(await a.call('complete', { code: 'Counter sp', cursor: 10 })).split('\n');
      expect(completions).toContain('spawn');
    });
    await uat.step('diagnostic_summary and lint of the clean project: zero findings, schema-checked', async () => {
      const s = McpDiagnosticSummary.parse(toolJson(await a.call('diagnostic_summary', {})));
      expect(s.total).toBe(0);
      expect(s.files_checked).toBeGreaterThan(0);
      const l = McpLintResult.parse(toolJson(await a.call('lint', {})));
      expect(l.total).toBe(0);
    });
    await uat.step('show_codegen shows the generated module of Counter', async () => {
      expect(okText(await a.call('show_codegen', { class: 'Counter' }))).toContain("module 'bt@counter'");
    });
  });
});

// ── mutating tools ─────────────────────────────────────────────────────────────────

test('J6 MCP tools: code mutation (precheck, try, save_class, load_file, reload, rename, remove, unload, changes)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a, dir) => {
    await uat.step('precheck_method accepts a good body and refuses a bad one in words', async () => {
      okText(await a.call('precheck_method', { class: 'Counter', selector: 'twice', body: 'twice -> Integer => self.count * 2' }));
      expectErrorNamed(await a.call('precheck_method', { class: 'Counter', selector: 'bad', body: 'bad => )' }), /Unexpected token/); // prose-ness: the test below
    });
    await uat.step('try_method installs a method for evaluation only, and refuses an unknown class', async () => {
      okText(await a.call('try_method', { class: 'Counter', selector: 'twice', body: 'twice -> Integer => self.count * 2' }));
      expect(okText(await a.call('evaluate', { code: 'c := Counter spawn. c increment. c twice' })).trim()).toBe('2');
      expectToolError(await a.call('try_method', { class: 'NoSuch', selector: 'x', body: 'x => 1' }), /NoSuch.*not found/);
    });
    await uat.step('save_class queues a new class, which evaluates; a bad source and a path outside the project are errors', async () => {
      expect(okText(await a.call('save_class', { path: 'src/widget.bt', source: 'Object subclass: Widget\n  class hi -> String => "hi"\n' }))).toContain('src/widget.bt');
      expect(okText(await a.call('evaluate', { code: 'Widget hi' }))).toBe('"hi"');
      expectToolError(await a.call('save_class', { path: 'src/bad.bt', source: 'Object subclass: Bad\n  class f => )\n' }), /Unexpected token/);
      expectToolError(await a.call('save_class', { path: '../escape.bt', source: 'Object subclass: Esc\n' }), /outside the project/);
    });
    await uat.step('list_changes and dirty_methods report the edits', async () => {
      // One entry per edit that took: try_method's and save_class's. The refused ones leave none.
      const r = await a.call('list_changes', {});
      okText(r);
      const changes = McpChangeList.parse(toolJson(r));
      expect(changes.map(({ className, selector, kind, intent }) => ({ className, selector, kind, intent }))).toEqual([
        { className: 'Counter', selector: 'twice', kind: 'instance', intent: 'ephemeral' },
        { className: 'Widget', selector: undefined, kind: 'new-class', intent: 'durable' },
      ]);
      expect(okText(await a.call('dirty_methods', {}))).toMatch(/Widget/);
    });
    await uat.step('flush writes the queued class to disk, then load_file and reload_class take it from there', async () => {
      okText(await a.call('flush', {}));
      expect(await readFile(join(dir, 'src', 'widget.bt'), 'utf8')).toContain('Object subclass: Widget');
      okText(await a.call('load_file', { path: 'src/widget.bt' }));
      okText(await a.call('reload_class', { class: 'Widget' }));
      expectToolError(await a.call('load_file', { path: 'src/missing.bt' }), /not found.*missing\.bt/i);
      expectToolError(await a.call('reload_class', { class: 'Nope' }), /Nope.*not found/);
    });
    await uat.step('reload_class of a class whose file is gone is a message, not a raw term', async () => {
      await a.call('save_class', { path: 'src/ghost.bt', source: 'Object subclass: Ghost\n  class f => 1\n' });
      expectErrorNamed(await a.call('reload_class', { class: 'Ghost' }), /Ghost|ghost\.bt/); // prose-ness: the test below
    });
    await uat.step('rename_method renames an instance method; one that is not defined is an error with a hint', async () => {
      okText(await a.call('rename_method', { class: 'Counter', selector: 'count', new_selector: 'total' }));
      expect(okText(await a.call('evaluate', { code: 'Counter spawn total' })).trim()).toBe('0');
      const r = await a.call('rename_method', { class: 'Counter', selector: 'nothere', new_selector: 'x' });
      expectToolError(r, /does not define #nothere/);
      expect(toolText(r)).toMatch(/Hint:/);
    });
    await uat.step('remove_method removes it, and removing it again is an error', async () => {
      okText(await a.call('remove_method', { class: 'Counter', selector: 'total' }));
      expectToolError(await a.call('remove_method', { class: 'Counter', selector: 'total' }), /does not define #total/);
    });
    await uat.step('rename_class renames in memory and says it is not flushed; remove_class removes it', async () => {
      expect(okText(await a.call('rename_class', { class: 'Widget', new_name: 'Gadget' }))).toMatch(/Widget renamed to Gadget/);
      expect(okText(await a.call('evaluate', { code: 'Gadget hi' }))).toBe('"hi"');
      expect(okText(await a.call('remove_class', { class: 'Gadget' }))).toMatch(/Gadget.*removed/);
      expectToolError(await a.call('remove_class', { class: 'Gadget' }), /Unknown class: Gadget/);
      expectToolError(await a.call('rename_class', { class: 'Nope', new_name: 'Other' }), /Nope/);
    });
    await uat.step('recheck_image answers its counts; unload takes a class out, and an unknown one is an error', async () => {
      expect(okText(await a.call('recheck_image', {}))).toMatch(/#checked => \d+/);
      expect(okText(await a.call('unload', { class: 'Counter' }))).toMatch(/Counter.*unloaded/);
      expectToolError(await a.call('unload', { class: 'Nope' }), /Nope/);
    });
  });
});

test('J6 MCP tools: the precheck_method error for a body that does not parse is a message, not an Erlang term', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    await uat.step('precheck_method of a body that does not parse', async () => {
      expectToolError(await a.call('precheck_method', { class: 'Counter', selector: 'bad', body: 'bad => )' }), /Unexpected token/);
    });
  });
});

test('J6 MCP tools: the reload_class error for a class whose source file is gone is a message, not an Erlang term', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    await uat.step('reload_class of a class whose source file does not exist', async () => {
      await a.call('save_class', { path: 'src/ghost.bt', source: 'Object subclass: Ghost\n  class f => 1\n' });
      expectToolError(await a.call('reload_class', { class: 'Ghost' }), /Ghost|ghost\.bt/);
    });
  });
});

// ── tracing ────────────────────────────────────────────────────────────────────────

test('J6 MCP tools: tracing (enable, get, export, disable)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a, dir) => {
    await uat.step('enable_tracing, run an actor, get_traces returns what ran', async () => {
      expect(okText(await a.call('enable_tracing', {}))).toMatch(/Tracing enabled/);
      okText(await a.call('evaluate', { code: 'c := Counter spawn. c increment. c increment' }));
      const traces = toolJson(await a.call('get_traces', { limit: 50 }));
      expect(Array.isArray(traces), 'get_traces answers a JSON array').toBe(true);
      expect((traces as unknown[]).length, 'two sends to a traced actor leave traces').toBeGreaterThan(0);
    });
    await uat.step('export_traces writes a file inside the project; a path outside it is refused in words', async () => {
      okText(await a.call('export_traces', { path: join(dir, 'traces.json') }));
      JSON.parse(await readFile(join(dir, 'traces.json'), 'utf8'));
      expectToolError(await a.call('export_traces', { path: join(uat.env.work, '..', 'outside-traces.json') }), /outside the project root/);
    });
    await uat.step('disable_tracing stops tracing', async () => {
      expect(okText(await a.call('disable_tracing', {}))).toMatch(/Tracing disabled/);
    });
  });
});

// ── stats and profile ──────────────────────────────────────────────────────────────

test('J6 MCP tools: stats and profile (enable_stats, disable_stats, profile)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    const pid = okText(await a.call('evaluate', { code: 'c := Counter spawn. c pid printString' })).match(/<\d+\.\d+\.\d+>/)![0];
    await uat.step('profile runs an expression once and answers its value and the methods it cost', async () => {
      const r = await a.call('profile', { code: 'c increment. c increment. c count' });
      okText(r);
      const p = McpProfile.parse(toolJson(r));
      expect(p.value, 'the value is what the expression answered').toBe(2);
      expect(p.methods.find((m) => m.class === 'Counter' && m.selector === 'increment')?.calls, 'two increments were counted').toBe(2);
      expect(p.methods.find((m) => m.class === 'Counter' && m.selector === 'count')?.calls, 'one count was counted').toBe(1);
      expect(p.methods.every((m) => m.errors === 0), 'no call failed').toBe(true);
      expect(McpProfile.parse(r.structuredContent), 'structuredContent is the same document').toEqual(p);
    });
    await uat.step('top limits the methods reported, and only the expression\'s own activity is counted', async () => {
      const one = McpProfile.parse(toolJson(await a.call('profile', { code: 'c increment. c count', top: 1 })));
      expect(one.methods, 'top: 1 reports one method').toHaveLength(1);
      expect(one.value, 'the earlier increments are not part of this profile\'s value').toBe(3);
      const quiet = McpProfile.parse(toolJson(await a.call('profile', { code: '1 + 1' })));
      expect(quiet.methods, 'an expression with no actor send costs no methods').toEqual([]);
      expect(quiet.value).toBe(2);
    });
    await uat.step('profile leaves stats off: actor_stats still says so', async () => {
      expect(okText(await a.call('actor_stats', { actor: pid }))).toMatch(/stats are off/);
    });
    await uat.step('profile errors are messages naming what is wrong', async () => {
      expectToolError(await a.call('profile', { code: 'c increment', top: 0 }), /'top' must be a positive integer/);
      expectToolError(await a.call('profile', { code: '1 foo: 2 bar' }), /does not understand 'bar'/);
      expectToolError(await a.call('profile', { code: '' }), /Empty expression/);
      expectToolError(await a.call('profile', {}), /code/);
    });
    await uat.step('enable_stats records, actor_stats answers, disable_stats stops', async () => {
      expect(okText(await a.call('enable_stats', {}))).toMatch(/Stats enabled/);
      okText(await a.call('evaluate', { code: 'c increment. c increment' }));
      const on = okText(await a.call('actor_stats', { actor: pid }));
      expect(on, 'with stats on, actor_stats no longer says they are off').not.toMatch(/stats are off/);
      expect(okText(await a.call('disable_stats', {}))).toMatch(/Stats disabled/);
      expect(okText(await a.call('actor_stats', { actor: pid })), 'with stats off again, actor_stats says so').toMatch(/stats are off/);
      expect(okText(await a.call('disable_stats', {})), 'disabling twice is not an error').toMatch(/Stats disabled/);
    });
  });
});

// ── interrupt ──────────────────────────────────────────────────────────────────────

test('J6 MCP tools: interrupt stops an evaluation that does not end, and the session still answers', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    await uat.step('evaluate an endless loop, interrupt it: the evaluation ends, then `1 + 1` answers', async () => {
      const looping = a.call('evaluate', { code: '[true] whileTrue: [1 + 1]', timeout_secs: 100 }, 110_000);
      await new Promise((r) => setTimeout(r, 2_000));
      expect(okText(await a.call('interrupt', {}))).toMatch(/Interrupt sent/);
      const r = await Promise.race([looping, new Promise<'hung'>((res) => setTimeout(() => res('hung'), 30_000))]);
      expect(r, 'the endless evaluation was still running 30s after interrupt').not.toBe('hung');
      expect(okText(await a.call('evaluate', { code: '1 + 1' })).trim()).toBe('2');
    }, SLOW);
  });
});

// ── coverage ───────────────────────────────────────────────────────────────────────

test('J6 MCP tools: every tool the server lists has a contract test (or an exemption with a reason)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    await uat.step('tools/list against lib/mcp-coverage.ts', async () => {
      const listed = (await a.client.listTools()).tools.map((t) => t.name).sort();
      const known = new Set([...TESTED_MCP_TOOLS, ...Object.keys(EXEMPT_MCP_TOOLS)]);
      expect(listed.filter((t) => !known.has(t)), 'tools with no contract test: add one, and list the tool in lib/mcp-coverage.ts').toEqual([]);
      expect([...known].filter((t) => !listed.includes(t)).sort(), 'tools listed in lib/mcp-coverage.ts that the server no longer has').toEqual([]);
    });
  });
});
