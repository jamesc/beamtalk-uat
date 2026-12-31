// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6 (BT-5722): a contract test for every `beamtalk-mcp` tool that j6-live-dev and j6-interim do not
// cover, through the official MCP SDK (lib/mcp.ts). Each tool gets a success case with its result
// checked (a schema where the tool answers JSON, the content where it answers prose) and, where a
// failing input exists, an error case: `isError`, naming what is wrong, and no raw Erlang term
// (`{compile_error,...}`, `{file_not_found,...}`), which is what an agent would be left to parse.
//
// One workspace per test (a workspace boots in seconds, so one per tool would not fit):
// read-only introspection; code mutation; an unknown class; method versions; class comments; text files; kept test runs; `--access read`; tracing; stats and profile; and `interrupt` (an evaluation that never ends
// is stopped, and the session still answers). The last test lists the server's tools and fails on
// one that lib/mcp-coverage.ts neither tests nor exempts.

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, test, workspaceRegistrations, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { McpAgent } from '../../lib/mcp.ts';
import { EXEMPT_MCP_TOOLS, hasMcpTool, TESTED_MCP_TOOLS } from '../../lib/mcp-coverage.ts';
import { stageFixture } from '../../lib/release.ts';
import { releasedSince } from '../../lib/version.ts';
import { McpProfile } from '../../schemas/mcp-profile.ts';
import { McpChangeList, McpDiagnosticSummary, McpLintResult, McpStringList, McpSupervisionTree, McpKeptTestRun, toolJson, toolText, type McpToolResult } from '../../schemas/mcp.ts';
import { noSuchClass, noSuchClassWithHelp, noSuchMethod } from '../../lib/error-words.ts';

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

/**
 * What a tool answers for a class that does not exist: from 0.12.0 on the same words from every tool,
 * naming the class, and a hint (BT-7298) or the near names (BT-7377). An older
 * release is held to `old`, what it said then.
 */
function unknownClass(uat: Uat, name: string, old: RegExp): RegExp {
  return releasedSince(uat.toolchain.version, '0.12.0') ? new RegExp(`^Error: ${noSuchClassWithHelp(uat.toolchain.version, name)}`) : old;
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
      expectToolError(await a.call('docs', { class: 'NoSuchClass' }), unknownClass(uat, 'NoSuchClass', /NoSuchClass.*not found/));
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
      expectToolError(await a.call('try_method', { class: 'NoSuch', selector: 'x', body: 'x => 1' }), unknownClass(uat, 'NoSuch', /NoSuch.*not found/));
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
      expectToolError(await a.call('reload_class', { class: 'Nope' }), unknownClass(uat, 'Nope', /Nope.*not found/));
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
      expectToolError(await a.call('remove_class', { class: 'Gadget' }), new RegExp(noSuchClass(uat.toolchain.version, 'Gadget')));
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

// ── a class that does not exist (BT-7298) ──────────────────────────────────────────

test('J6 MCP tools: every tool that takes a class says the same of one that does not exist, with a hint (BT-7298)', { tag: TAGS }, async ({ uat }) => {
  const x = { class: 'NoSuch', selector: 'x' };
  const calls: [string, Record<string, unknown>][] = [
    ['docs', { class: 'NoSuch' }],
    ['docs', x],
    ['read_method', x],
    ['read_class', { class: 'NoSuch' }],
    ['change_class_comment', { class: 'NoSuch', comment: 'A comment.', base_version: 'none' }],
    ['save_method', { ...x, body: 'x => 1' }],
    ['save_method', { ...x, body: 'x => 1', base_version: 'none' }],
    ['try_method', { ...x, body: 'x => 1' }],
    ['try_method', { ...x, body: 'x => 1', side: 'class' }],
    ['precheck_method', { ...x, body: 'x => 1' }],
    ['remove_method', x],
    ['rename_method', { ...x, new_selector: 'y' }],
    ['reload_class', { class: 'NoSuch' }],
    ['remove_class', { class: 'NoSuch' }],
    ['rename_class', { class: 'NoSuch', new_name: 'Other' }],
    ['unload', { class: 'NoSuch' }],
    ['show_codegen', { class: 'NoSuch' }],
    ['test', { class: 'NoSuch' }],
    ['flush', { class: 'NoSuch' }],
  ];
  // Before 0.12.0 these gave an empty answer and no error.
  const since012: typeof calls = [
    ['flush', x],
    ['get_traces', { class: 'NoSuch' }],
    ['export_traces', { class: 'NoSuch' }],
  ];
  await withAgent(uat, async (a) => {
    await uat.step('these calls cover every tool with a "class" input', async () => {
      const takesClass = (await a.client.listTools()).tools.filter((t) => 'class' in (t.inputSchema.properties ?? {})).map((t) => t.name);
      expect(takesClass.sort()).toEqual([...new Set([...calls, ...since012].map(([tool]) => tool))].filter((t) => hasMcpTool(t, uat.toolchain.version)).sort());
    });
    await uat.step('each names the class and gives a hint, in the same words', async () => {
      const said: string[] = [];
      const asked = [...calls, ...(releasedSince(uat.toolchain.version, '0.12.0') ? since012 : [])];
      for (const [tool, args] of asked.filter(([t]) => hasMcpTool(t, uat.toolchain.version))) {
        const r = await a.call(tool, args);
        // Every tool that differs, not only the first.
        if (r.isError !== true || !unknownClass(uat, 'NoSuch', /NoSuch/).test(toolText(r))) said.push(`${tool} ${JSON.stringify(args)}: ${toolText(r)}`);
      }
      expect(said, 'tools that say something else of an unknown class').toEqual([]);
    });
  });
});

// ── method versions (BT-7274) ──────────────────────────────────────────────────────

/** A release from before `read_method` (lib/mcp-coverage.ts) must not list it; false then. */
async function hasReadMethod(uat: Uat, a: McpAgent): Promise<boolean> {
  const has = hasMcpTool('read_method', uat.toolchain.version);
  await uat.step(`tools/list ${has ? 'has' : 'does not have'} read_method (${uat.toolchain.version})`, async () => {
    expect((await a.client.listTools()).tools.some((t) => t.name === 'read_method')).toBe(has);
  });
  return has;
}

/** The method version a reply ends with, on a `Version:` line of its own. */
function versionIn(text: string): string {
  const found = [...text.matchAll(/^Version: (\S+)$/gm)];
  expect(found, `one "Version:" line in:\n${text}`).toHaveLength(1);
  return found[0]![1]!;
}

test('J6 MCP tools: method versions (read_method, and save_method with base_version refuses to replace a change made meanwhile)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    if (!(await hasReadMethod(uat, a))) return;
    const count = { class: 'Counter', selector: 'count' };
    const read = async (args: Record<string, unknown> = count) => okText(await a.call('read_method', args));
    const value = async () => okText(await a.call('evaluate', { code: 'Counter spawn count' })).trim();
    let first = '';

    await uat.step('read_method answers the source and a version, the same one until the method changes', async () => {
      const text = await read();
      expect(text).toContain('/// The current count.\ncount -> Integer => self.count\n');
      first = versionIn(text);
      expect(first, 'a method that exists has a version').not.toBe('none');
      expect(versionIn(await read({ class: 'Counter', selector: '#count' })), 'with a leading #').toBe(first);
    });
    await uat.step('save_method takes that version, and answers the new one', async () => {
      const saved = versionIn(okText(await a.call('save_method', { ...count, body: 'count -> Integer => self.count + 10', base_version: first })));
      expect(saved).not.toBe(first);
      const text = await read();
      expect(text, 'the live edit is what read_method shows').toContain('count -> Integer => self.count + 10');
      expect(versionIn(text)).toBe(saved);
      expect(await value()).toBe('10');
    });
    await uat.step('somebody changes the method after the agent read it: the save is refused, and their change goes on running', async () => {
      const stale = versionIn(await read());
      okText(await a.call('evaluate', { code: 'Counter compile: #count source: "count -> Integer => self.count + 20"' }));
      const refused = await a.call('save_method', { ...count, body: 'count -> Integer => self.count + 30', base_version: stale });
      expectToolError(refused, /Counter>>count has changed/);
      expect(toolText(refused), 'it says what to do').toMatch(/read_method/);
      expect(await read()).toContain('count -> Integer => self.count + 20');
      expect(await value()).toBe('20');
    });
    await uat.step('after reading again the save goes through', async () => {
      okText(await a.call('save_method', { ...count, body: 'count -> Integer => self.count + 30', base_version: versionIn(await read()) }));
      expect(await value()).toBe('30');
    });
    await uat.step('try_method gives the method a new version, so a save from before it is refused', async () => {
      const before = versionIn(await read());
      okText(await a.call('try_method', { ...count, body: 'count -> Integer => self.count + 40' }));
      expect(versionIn(await read())).not.toBe(before);
      expectToolError(await a.call('save_method', { ...count, body: 'count -> Integer => 0', base_version: before }), /Counter>>count has changed/);
      expect(await value()).toBe('40');
    });
    await uat.step('a save without base_version replaces the method, and says that nothing was checked', async () => {
      const text = okText(await a.call('save_method', { ...count, body: 'count -> Integer => self.count + 50' }));
      expect(text).toMatch(/without 'base_version'/);
      expect(versionIn(text)).toBe(versionIn(await read()));
      expect(await value()).toBe('50');
    });
    await uat.step('"none" is the version of a method that is not there: it saves a new one, once', async () => {
      const fresh = { class: 'Counter', selector: 'fresh' };
      expect(versionIn(await read(fresh))).toBe('none');
      okText(await a.call('save_method', { ...fresh, body: 'fresh -> Integer => 1', base_version: 'none' }));
      expectToolError(await a.call('save_method', { ...fresh, body: 'fresh -> Integer => 2', base_version: 'none' }), /Counter>>fresh has changed/);
      expect(okText(await a.call('evaluate', { code: 'Counter spawn fresh' })).trim()).toBe('1');
    });
    await uat.step('side "class" reads and saves the class-side method of that name, not the instance-side one', async () => {
      const made = { class: 'Counter', selector: 'made', side: 'class' };
      const saved = versionIn(okText(await a.call('save_method', { ...made, body: 'class made -> Integer => 7', base_version: 'none' })));
      const text = await read(made);
      expect(text).toContain('class made -> Integer => 7');
      expect(versionIn(text)).toBe(saved);
      expect(versionIn(await read({ class: 'Counter', selector: 'made' })), 'the instance side has none').toBe('none');
    });
    await uat.step('read_method errors name what is wrong', async () => {
      expectToolError(await a.call('read_method', { class: 'NoSuch', selector: 'x' }), new RegExp(noSuchClass(uat.toolchain.version, 'NoSuch')));
      expectToolError(await a.call('read_method', { class: 'Counter' }), /selector/);
      await expect(a.call('read_method', { class: 'Counter', selector: 'two words' })).rejects.toThrow(/invalid selector: 'two words'/);
    });
    await uat.step('remove_method and rename_method refuse a side, which they would not follow, and change nothing', async () => {
      const before = await read();
      expectToolError(await a.call('remove_method', { ...count, side: 'class' }), /side/);
      expectToolError(await a.call('rename_method', { ...count, new_selector: 'total', side: 'class' }), /side/);
      expect(await read()).toBe(before);
    });
  });
});

// ── class comments (BT-7490) ───────────────────────────────────────────────────────

/** The comment of the fixture's Counter, as `read_class` answers it. */
const COUNTER_COMMENT = "J6's live counter: one actor whose state must survive a hot reload.";

/** The version of a class's comment, which `read_class` ends with. */
function classVersionIn(text: string): string {
  const found = /^Comment version: (\S+)$/m.exec(text);
  expect(found, `a "Comment version:" line in:\n${text}`).not.toBeNull();
  return found![1]!;
}

test('J6 MCP tools: class comments (read_class, and change_class_comment refuses to replace a change made meanwhile)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a, dir) => {
    if (!hasMcpTool('read_class', uat.toolchain.version)) return;
    const of = { class: 'Counter' };
    const read = async () => okText(await a.call('read_class', of));
    const change = (comment: string, base_version: string) => a.call('change_class_comment', { ...of, comment, base_version });
    let first = '';

    await uat.step('read_class answers the header, the fields, the comment and its version', async () => {
      const text = await read();
      expect(text).toContain('Actor subclass: Counter');
      expect(text).toContain('state: count :: Integer = 0');
      expect(text).toContain(`Comment:\n${COUNTER_COMMENT}`);
      first = classVersionIn(text);
      expect(classVersionIn(await read()), 'the same version until the comment changes').toBe(first);
    });
    await uat.step('change_class_comment takes that version and answers the new one; the class goes on working', async () => {
      const saved = versionIn(okText(await change('Counts clicks.', first)));
      expect(saved).not.toBe(first);
      const text = await read();
      expect(text).toContain('Comment:\nCounts clicks.');
      expect(text, 'the old comment is gone').not.toContain(COUNTER_COMMENT);
      expect(classVersionIn(text)).toBe(saved);
      expect(okText(await a.call('evaluate', { code: 'Counter spawn increment' })).trim()).toBe('1');
    });
    await uat.step('a change on an old version is refused, says what to do, and changes nothing', async () => {
      const refused = await change('Counts something else.', first);
      expectToolError(refused, /Counter/);
      expect(toolText(refused)).toMatch(/read_class/);
      expect(await read()).toContain('Comment:\nCounts clicks.');
    });
    await uat.step('the file changes only with flush, and only in the comment', async () => {
      const file = join(dir, 'src', 'counter.bt');
      const before = await readFile(file, 'utf8');
      expect(before).toContain(`/// ${COUNTER_COMMENT}\n`);
      okText(await a.call('flush', {}));
      expect(await readFile(file, 'utf8')).toBe(before.replace(`/// ${COUNTER_COMMENT}\n`, '/// Counts clicks.\n'));
    });
  });
});

// ── files that are not code (BT-7490) ───────────────────────────────────────────────

test('J6 MCP tools: text files (read_file, and change_file refuses to replace a change made meanwhile, code, and files that hold keys)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a, dir) => {
    if (!hasMcpTool('read_file', uat.toolchain.version)) return;
    const path = 'docs/notes.md';
    const read = async () => okText(await a.call('read_file', { path }));
    const change = (args: Record<string, unknown>) => a.call('change_file', { path, ...args });
    let first = '';

    await uat.step('change_file makes a new file, which is not on disk before a flush', async () => {
      first = versionIn(okText(await change({ new_text: 'one\ntwo\nthree\n' })));
      const text = await read();
      expect(text).toContain('one\ntwo\nthree');
      expect(versionIn(text)).toBe(first);
      expect(existsSync(join(dir, path)), 'written before the flush').toBe(false);
    });
    await uat.step('it replaces one passage, and answers the new version', async () => {
      const second = versionIn(okText(await change({ old_text: 'two', new_text: 'TWO', base_version: first })));
      expect(second).not.toBe(first);
      expect(await read()).toContain('one\nTWO\nthree');
      expect(await a.call('read_file', { path, from_line: 3 }).then(okText)).not.toContain('TWO');
    });
    await uat.step('a change on an old version, or on none, is refused, says what to do, and changes nothing', async () => {
      for (const base of [{ base_version: first }, {}]) expectToolError(await change({ new_text: 'mine\n', ...base }), /read_file/);
      expect(await read()).toContain('one\nTWO\nthree');
    });
    await uat.step('a flush writes it', async () => {
      okText(await a.call('flush', {}));
      expect(await readFile(join(dir, path), 'utf8')).toBe('one\nTWO\nthree\n');
    });
    await uat.step('a missing file, code, and a file that holds keys are refused, and the key is in no answer', async () => {
      expectToolError(await a.call('read_file', { path: 'docs/none.md' }), /docs\/none\.md/);
      await writeFile(join(dir, '.env'), 'KEY=uat-planted-key\n');
      for (const closed of ['src/counter.bt', '.env']) {
        for (const r of [await a.call('read_file', { path: closed }), await a.call('change_file', { path: closed, new_text: 'x\n' })]) {
          expectToolError(r, new RegExp(closed.replace('.', '\\.')));
          expect(toolText(r)).not.toContain('uat-planted-key');
        }
      }
      expect(await readFile(join(dir, '.env'), 'utf8')).toBe('KEY=uat-planted-key\n');
    });
  });
});

// ── kept test runs (BT-7497) ───────────────────────────────────────────────────────

test('J6 MCP tools: the workspace keeps test runs (test answers a number, test_result reads the run again)', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a) => {
    if (!hasMcpTool('test_result', uat.toolchain.version)) return;
    await uat.step('before any test ran, test_result says so', async () => {
      expect(okText(await a.call('test_result', {}))).toBe('The workspace has run no tests yet.');
    });
    await uat.step('load_project with tests', async () => {
      okText(await a.call('load_project', { path: '.', include_tests: true }));
    }, SLOW);
    let ran: McpKeptTestRun | undefined;
    await uat.step('test answers the finished run with its number', async () => {
      ran = McpKeptTestRun.parse((await a.call('test', { class: 'CounterTest' })).structuredContent);
      expect(ran).toMatchObject({ state: 'finished', planned: 1, passed: 1, tests: [{ class: 'CounterTest', name: 'testIncrement', status: 'pass' }] });
    });
    await uat.step('test_result with that number answers the same run, and without one lists it', async () => {
      const number = ran!.run!;
      expect(McpKeptTestRun.parse(toolJson(await a.call('test_result', { run: number })))).toEqual(ran);
      expect(okText(await a.call('test_result', {}))).toMatch(new RegExp(`^Run ${number}: CounterTest\\. Finished, 1 of 1 tests ended, 0 failed, \\d+ s$`));
      expect(McpKeptTestRun.parse(toolJson(await a.call('test_result', { run: number, tests_of: 'CounterTest' }))).tests).toEqual(ran!.tests);
    });
    await uat.step('a run or a class that is not there is an error that names it', async () => {
      expectToolError(await a.call('test_result', { run: 999 }), /999/);
      expectToolError(await a.call('test_result', { run: ran!.run!, tests_of: 'NoSuchTest' }), /NoSuchTest/);
      expectToolError(await a.call('test_result', { tests_of: 'CounterTest' }), /run/);
    });
  });
});

test('J6 MCP tools: with --access read the reading tools work, and nothing can be run, changed or written', { tag: TAGS }, async ({ uat }) => {
  await withAgent(uat, async (a, dir) => {
    if (!(await hasReadMethod(uat, a))) return;
    let reader: McpAgent | undefined;
    try {
      reader = await uat.step('a second client connects to beamtalk-mcp --access read, on the same workspace', () => McpAgent.connect(uat, dir, { args: ['--start', '--access', 'read'], timeoutMs: 110_000 }), SLOW);
      const r = reader;
      const count = { class: 'Counter', selector: 'count' };
      const source = 'count -> Integer => self.count\n';
      await uat.step('read_method, docs, list_packages, package_classes, precheck_method and recheck_image answer', async () => {
        expect(okText(await r.call('read_method', count))).toContain(source);
        expect(okText(await r.call('docs', { class: 'Counter' }))).toMatch(/Counter < Actor[\s\S]*increment/);
        expect(McpStringList.parse(toolJson(await r.call('list_packages', {})))).toEqual(expect.arrayContaining(['stdlib', 'counter_live']));
        expect(okText(await r.call('list_packages', { detail: true }))).toMatch(/^counter_live v0\.1\.0 \(1 classes\)/m);
        expect(McpStringList.parse(toolJson(await r.call('package_classes', { package: 'counter_live' })))).toEqual(['Counter']);
        okText(await r.call('precheck_method', { ...count, body: 'count -> Integer => 0' }));
        expect(okText(await r.call('recheck_image', {}))).toMatch(/#checked => \d+/);
      });
      await uat.step('read_class and test_result answer', async () => {
        expect(okText(await r.call('read_class', { class: 'Counter' }))).toContain(COUNTER_COMMENT);
        expect(okText(await r.call('test_result', {}))).toBe('The workspace has run no tests yet.');
      });
      await uat.step('read_file and change_file are refused: with read access one sees no files', async () => {
        if (!hasMcpTool('read_file', uat.toolchain.version)) return;
        const read = await r.call('read_file', { path: 'beamtalk.toml' });
        expectToolError(read, /access|permission/i);
        expect(toolText(read)).not.toContain('counter_live');
        expectToolError(await r.call('change_file', { path: 'notes.md', new_text: 'Mine.\n' }), /access|permission/i);
      });
      await uat.step('test and change_class_comment are refused', async () => {
        expectToolError(await r.call('test', { class: 'CounterTest' }), /access|permission/i);
        const base_version = classVersionIn(okText(await r.call('read_class', { class: 'Counter' })));
        expectToolError(await r.call('change_class_comment', { class: 'Counter', comment: 'Mine.', base_version }), /access|permission/i);
      });
      await uat.step('evaluate, save_method, try_method, save_class, reload_class, remove_method and flush are refused', async () => {
        const calls: [string, Record<string, unknown>][] = [
          ['evaluate', { code: '1 + 1' }],
          ['save_method', { ...count, body: 'count -> Integer => 0' }],
          ['try_method', { ...count, body: 'count -> Integer => 0' }],
          ['save_class', { path: 'src/widget.bt', source: 'Object subclass: Widget\n' }],
          ['reload_class', { class: 'Counter' }],
          ['remove_method', count],
          ['flush', {}],
        ];
        for (const [tool, args] of calls) expectToolError(await r.call(tool, args), /access|permission/i);
      });
      await uat.step('the method is what it was, for both clients', async () => {
        for (const client of [a, r]) expect(okText(await client.call('read_method', count))).toContain(source);
        expect(okText(await a.call('read_class', { class: 'Counter' }))).toContain(COUNTER_COMMENT);
        expect(okText(await a.call('evaluate', { code: 'Counter spawn count' })).trim()).toBe('0');
      });
    } finally {
      await reader?.close();
    }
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
      expectToolError(await a.call('profile', { code: '1 foo: 2 bar' }), new RegExp(noSuchMethod(uat.toolchain.version, 'bar')));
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
      const known = new Set([...TESTED_MCP_TOOLS, ...Object.keys(EXEMPT_MCP_TOOLS)].filter((t) => hasMcpTool(t, uat.toolchain.version)));
      expect(listed.filter((t) => !known.has(t)), 'tools with no contract test: add one, and list the tool in lib/mcp-coverage.ts').toEqual([]);
      expect([...known].filter((t) => !listed.includes(t)).sort(), 'tools listed in lib/mcp-coverage.ts that the server no longer has').toEqual([]);
    });
  });
});
