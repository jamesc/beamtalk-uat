// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J6's clients (BT-5322), against fakes: the interactive terminal (lib/repl.ts: a pty on
// POSIX, ConPTY on Windows), the LSP client (lib/lsp.ts, vscode-jsonrpc), the MCP agent
// (lib/mcp.ts, the official SDK) and the MCP result schemas. Hermetic: node and python
// only, no toolchain.

import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { Transcript, Uat, UatEnv } from '../../lib/index.ts';
import { LspClient, positionOf } from '../../lib/lsp.ts';
import { McpAgent, serverEnv } from '../../lib/mcp.ts';
import { firstPrompt, PROMPT, promptAfter, ReplSession, resultText } from '../../lib/repl.ts';
import { McpFlushResult, McpKeptTestRun, McpTestRun, toolJson } from '../../schemas/mcp.ts';

async function makeUat(): Promise<Uat> {
  const env = await UatEnv.create();
  return new Uat(env, { bin: 'beamtalk', version: 'x', selector: 'local:x' }, new Transcript(join(env.root, 't')));
}

async function withUat(fn: (uat: Uat) => Promise<void>): Promise<void> {
  const uat = await makeUat();
  try {
    await fn(uat);
  } finally {
    for (const p of uat.procs) await p.stop();
    await uat.env.dispose();
  }
}

// ── lib/repl.ts ─────────────────────────────────────────────────────────────────────

test('promptAfter ignores the prompt a line editor redraws while echoing, before the line break', () => {
  // What rustyline shows while `c count` is typed and submitted, then the result and the next prompt.
  const echo = '\x1b[K\x1b[32m> \x1b[0mc\x1b[K\x1b[32m> \x1b[0mc count\x1b[?2004l\r\n';
  const out = `${echo}\x1b[33m2\x1b[0m\r\n\x1b[?2004h\x1b[32m> \x1b[0m`;
  expect(promptAfter(echo, 0)).toBe(-1);
  const at = promptAfter(out, 0);
  expect(at).toBe(out.lastIndexOf('> '));
  expect(resultText(out, 0, at)).toBe('2');
});

test('resultText keeps a multi-line value and drops the echoed line', () => {
  const out = '> :sync\r\nReloaded 1 of 1 files\r\nClasses: Counter\r\n> ';
  expect(resultText(out, 2, promptAfter(out, 2))).toBe('Reloaded 1 of 1 files\nClasses: Counter');
});

test('promptAfter only takes a prompt at the start of a line: `=> 1` or `a -> b` in the output is not one', () => {
  const out = '> :sync\r\nsrc/counter.bt -> Counter\r\nresult => 1\r\n\x1b[?2004h\x1b[32m> \x1b[0m';
  const at = promptAfter(out, 2);
  expect(at).toBe(out.lastIndexOf('> '));
  expect(resultText(out, 2, at)).toBe('src/counter.bt -> Counter\nresult => 1');
  // Still running: only `->`/`=>` so far, no prompt yet.
  expect(promptAfter('> :sync\r\nsrc/counter.bt -> Counter\r\n', 2)).toBe(-1);
});

test('promptAfter accepts a prompt that ConPTY draws by moving the cursor to column 1', () => {
  const out = 'c count\r\n\x1b[33m2\x1b[0m\x1b[7;1H\x1b[32m> ';
  expect(promptAfter(out, 0)).toBe(out.length - 2);
});

test('a ConPTY prompt counts without its trailing space, before an OSC title (what windows-2022 drew)', () => {
  // Seen on the windows-2022 runner: ConPTY renders the line without its trailing blank, then
  // sets the window title.
  const first = 'tty=true\r\n>\x1b]0;C:\\hostedtoolcache\\windows\\node\\22.23.5\\x64\\node.exe\x07';
  expect(firstPrompt(first, PROMPT, true)).toBe('tty=true\r\n'.length);
  const out = `${first}1 + 1\r\n\x1b[33m2\x1b[0m\r\n>\x1b[?25h`;
  const at = promptAfter(out, first.length, PROMPT, true);
  expect(at).toBe(out.lastIndexOf('>'));
  expect(resultText(out, first.length, at)).toBe('2');
  // A `>` that starts a printed value is not a prompt.
  expect(promptAfter('x\r\n>foo\r\n', 0, PROMPT, true)).toBe(-1);
});

test('a prompt without its blank is taken only where asked (ConPTY), and only as the last thing shown (BT-5419)', () => {
  const first = 'tty=true\r\n>\x1b]0;node.exe\x07';
  // not asked (the default): the full prompt only
  expect(firstPrompt(first)).toBe(-1);
  expect(promptAfter(`${first}1 + 1\r\n2\r\n>`, first.length)).toBe(-1);
  // A printed value that is exactly `>` is not the next prompt, however it is coloured, asked or not.
  const value = 'x\r\n\x1b[33m>\x1b[0m\r\n';
  expect(promptAfter(value, 0)).toBe(-1);
  expect(promptAfter(value, 0, PROMPT, true)).toBe(value.indexOf('>')); // the last thing shown so far: waits for the grace
  // ...but once anything visible follows it, it never is
  expect(promptAfter(`${value}more\r\n`, 0, PROMPT, true)).toBe(-1);
  const next = `${value}>`;
  expect(promptAfter(next, 0, PROMPT, true)).toBe(next.length - 1); // the later `>` is the prompt
  // the end of output: `>` that other text follows is the first byte of that text
  expect(promptAfter('x\r\n>', 0, PROMPT, true)).toBe(3);
  expect(promptAfter('x\r\n>foo', 0, PROMPT, true)).toBe(-1);
  // other escapes after it (cursor shape, keypad mode, charset) are no visible text either
  expect(promptAfter('x\r\n>\x1b[2 q\x1b=\x1b(B', 0, PROMPT, true)).toBe(3);
  // a prompt that has no blank of its own is complete before an escape, a line break or the end
  expect(promptAfter('x\r\n>', 0, '>')).toBe(3);
  expect(firstPrompt('>', '>')).toBe(0);
  expect(promptAfter('x\r\n>foo', 0, '>')).toBe(-1);
  // the full prompt is a prompt regardless
  expect(promptAfter('x\r\n> ', 0)).toBe(3);
});

test('a prompt after an OSC title sequence is found, with either terminator, with and without its blank', () => {
  expect(firstPrompt('banner\r\n\x1b]0;a title\x07> ')).toBe('banner\r\n\x1b]0;a title\x07'.length);
  expect(firstPrompt('banner\r\n\x1b]0;a title\x1b\\> ')).toBe('banner\r\n\x1b]0;a title\x1b\\'.length);
  const out = '> ';
  const typed = `${out}1 + 1\r\n2\r\n\x1b]0;node\x07\x1b]2;again\x07> `;
  expect(promptAfter(typed, out.length)).toBe(typed.length - 2);
  expect(resultText(typed, out.length, promptAfter(typed, out.length))).toBe('2');
  // an OSC with the blank missing (ConPTY), then end of output
  const bare = '\n\x1b]0;title\x07>';
  expect(promptAfter(bare, 0, PROMPT, true)).toBe(bare.length - 1);
  expect(promptAfter(bare, 0)).toBe(-1);
});

test('ReplSession believes a space-less prompt only when asked and after the grace; a bare `>` value is a value', async () => {
  // A fake whose prompt has no blank, and whose line `value` prints a bare `>` value.
  const fake = String.raw`
process.stdout.write('hi\n>');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  for (let i = buf.search(/[\r\n]/); i >= 0; i = buf.search(/[\r\n]/)) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    if (line === ':exit') process.exit(0);
    process.stdout.write('\x1b[33m' + (line === 'value' ? '>' : String(eval(line))) + '\x1b[0m\n');
    setTimeout(() => process.stdout.write('>'), 100);
  }
});
`;
  await withUat(async (uat) => {
    // not asked: no full prompt ever comes
    const err = await ReplSession.launch(uat, process.execPath, ['-e', fake], { cwd: uat.env.work, timeoutMs: 1500, spaceless: false }).catch((e: Error) => e);
    expect(String(err)).toMatch(/no prompt within 1500ms/);
    // asked: the prompt counts once the output is still, and the bare `>` value is the result, not the prompt
    const repl = await ReplSession.launch(uat, process.execPath, ['-e', fake], { cwd: uat.env.work, timeoutMs: 30_000, spaceless: true, graceMs: 800 });
    try {
      expect(await repl.eval('1 + 1', 10_000)).toBe('2');
      expect(await repl.eval('value', 10_000)).toBe('>');
      expect(await repl.eval('3 + 4', 10_000)).toBe('7');
    } finally {
      await repl.stop();
    }
  });
});

test('firstPrompt finds the prompt at the start of the output or of a line, not inside the banner', () => {
  expect(firstPrompt('> ')).toBe(0);
  expect(firstPrompt('Type :help -> more\r\nConnected\r\n\x1b[32m> ')).toBe('Type :help -> more\r\nConnected\r\n\x1b[32m'.length);
  expect(firstPrompt('Type :help -> more')).toBe(-1);
});

// A fake REPL: says whether it has a terminal, then reads a line at a time and prints its value.
const FAKE_REPL = String.raw`
process.stdout.write('tty=' + Boolean(process.stdin.isTTY && process.stdout.isTTY) + '\n> ');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  for (let i = buf.search(/[\r\n]/); i >= 0; i = buf.search(/[\r\n]/)) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    if (line === ':exit') { process.stdout.write('bye\n'); process.exit(3); }
    process.stdout.write('\x1b[33m' + String(eval(line)) + '\x1b[0m\n> ');
  }
});
`;

test('ReplSession drives a program in a real terminal, a line at a time, and returns its exit code', async () => {
  await withUat(async (uat) => {
    const repl = await ReplSession.launch(uat, process.execPath, ['-e', FAKE_REPL], { cwd: uat.env.work, timeoutMs: 30_000 });
    try {
      expect(repl.output, 'the program must see a terminal, not pipes').toContain('tty=true');
      expect(await repl.eval('1 + 1', 10_000)).toBe('2');
      expect(await repl.eval('"ab".repeat(2)', 10_000)).toBe('abab');
      expect(await repl.eval('["x", "y"].join("\\n")', 10_000)).toBe('x\ny');
      expect(await repl.exit(10_000)).toBe(3);
    } finally {
      await repl.stop();
    }
  });
});

test('ReplSession.launch fails, naming the cause, when the program exits before a prompt', async () => {
  await withUat(async (uat) => {
    const err = await ReplSession.launch(uat, process.execPath, ['-e', 'process.stdout.write("no prompt here\\n"); process.exit(5)'], { cwd: uat.env.work, timeoutMs: 30_000 }).catch((e: Error) => e);
    expect(String(err)).toMatch(/exited \(code 5\) before the first prompt/);
    expect(String(err)).toContain('no prompt here');
  });
});

// ── lib/lsp.ts ──────────────────────────────────────────────────────────────────────

test('positionOf counts lines and characters from 0', () => {
  const text = 'a\nbc Square side: 3\n';
  expect(positionOf(text, 'Square')).toEqual({ line: 1, character: 3 });
  expect(positionOf(text, 'Square', 2)).toEqual({ line: 1, character: 5 });
  expect(() => positionOf(text, 'Circle')).toThrow(/not in the document/);
});

// A fake language server, raw Content-Length framing. argv[2]: `honour-exit` exits on the
// `exit` notification; `ignore-exit` exits only when its input ends. A `shutdown` that
// carries params is answered with an error (the protocol defines none).
const FAKE_LSP = String.raw`
const mode = process.argv.at(-1); // with node -e, the first extra argument is argv[1]
let buf = Buffer.alloc(0);
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\r\n\r\n' + s); };
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString());
    buf = buf.subarray(end + 4 + len);
    if (msg.method === 'initialize') send({ id: msg.id, result: { capabilities: { hoverProvider: true } } });
    else if (msg.method === 'initialized') send({ id: 'cfg', method: 'workspace/configuration', params: { items: [{ section: 'a' }, { section: 'b' }] } });
    else if (msg.id === 'cfg') send({ method: 'textDocument/publishDiagnostics', params: { uri: 'file:///cfg', diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, message: JSON.stringify(msg.result) }] } });
    else if (msg.method === 'shutdown') send('params' in msg ? { id: msg.id, error: { code: -32602, message: 'shutdown has no params' } } : { id: msg.id, result: null });
    else if (msg.method === 'exit') { if (mode === 'honour-exit') process.exit(0); }
    else if (msg.method === 'textDocument/didChange') send({ method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 2, message: 'v' + msg.params.textDocument.version }] } });
    else if ('id' in msg) send({ id: msg.id, result: null });
  }
});
`;

for (const [mode, endInput, expected] of [
  ['honour-exit', false, 0],
  ['ignore-exit', true, 0],
  ['ignore-exit', false, null],
] as const) {
  test(`LspClient.shutdown({ endInput: ${endInput} }) against a server that does ${mode}: ${expected === null ? 'null (still running)' : `exit ${expected}`}`, async () => {
    await withUat(async (uat) => {
      const lsp = await LspClient.launch(uat, process.execPath, ['-e', FAKE_LSP, mode], uat.env.work);
      try {
        await lsp.initialize(uat.env.work);
        expect(await lsp.shutdown({ endInput, timeoutMs: 3_000 })).toBe(expected);
      } finally {
        await lsp.stop();
      }
    });
  });
}

test('LspClient answers workspace/configuration with one null per item, as an editor without settings does', async () => {
  await withUat(async (uat) => {
    const lsp = await LspClient.launch(uat, process.execPath, ['-e', FAKE_LSP, 'honour-exit'], uat.env.work);
    try {
      await lsp.initialize(uat.env.work);
      const diags = await lsp.waitForDiagnostics('file:///cfg', 0, (d) => d.length > 0, 5_000);
      expect(diags[0]!.message).toBe('[null,null]');
    } finally {
      await lsp.stop();
    }
  });
});

test('LspClient waits for the diagnostics published after a change', async () => {
  await withUat(async (uat) => {
    const lsp = await LspClient.launch(uat, process.execPath, ['-e', FAKE_LSP, 'honour-exit'], uat.env.work);
    try {
      await lsp.initialize(uat.env.work);
      const uri = 'file:///x.bt';
      const since = lsp.published.length;
      lsp.change(uri, 'one');
      lsp.change(uri, 'two');
      const diags = await lsp.waitForDiagnostics(uri, since, (d) => d.some((x) => x.message === 'v3'), 5_000);
      expect(diags[0]!.severity).toBe(2);
      await expect(lsp.waitForDiagnostics(uri, since, (d) => d.some((x) => x.message === 'v9'), 300)).rejects.toThrow(/no matching diagnostics/);
      // Published diagnostics are in the transcript, for the failure bundle.
      const { readdir, readFile } = await import('node:fs/promises');
      const logs = await Promise.all((await readdir(uat.transcript.dir)).map((f) => readFile(join(uat.transcript.dir, f), 'utf8')));
      expect(logs.join('')).toContain('[lsp] <- textDocument/publishDiagnostics {"uri":"file:///x.bt"');
    } finally {
      await lsp.stop();
    }
  });
});

// ── lib/mcp.ts and schemas/mcp.ts ───────────────────────────────────────────────────

test('serverEnv puts the search path under PATH, whatever its spelling', () => {
  expect(serverEnv({ Path: '/a', HOME: '/h', GONE: undefined })).toEqual({ PATH: '/a', HOME: '/h' });
});

// A fake MCP server, newline-delimited: an `evaluate` tool that echoes its code.
const FAKE_MCP = String.raw`
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
process.stdin.on('data', (d) => {
  buf += d.toString();
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    else if (msg.method === 'tools/call') send({ id: msg.id, result: { content: [{ type: 'text', text: 'got ' + msg.params.arguments.code }], isError: false } });
    else if ('id' in msg) send({ id: msg.id, result: {} });
  }
});
`;

test('McpAgent completes the handshake with the SDK, calls a tool, and its close ends the server', async () => {
  await withUat(async (uat) => {
    const { writeFile } = await import('node:fs/promises');
    const script = join(uat.env.tmp, 'fake-mcp.cjs');
    await writeFile(script, FAKE_MCP);
    const agent = await McpAgent.connect(uat, uat.env.work, { command: process.execPath, args: [script], timeoutMs: 10_000 });
    const pid = agent.pid;
    expect(uat.procs.map((p) => p.pid), 'the server is a process the test tracks (teardown sweeps it)').toContain(pid);
    try {
      const r = await agent.call('evaluate', { code: '1 + 1' }, 10_000);
      expect(r.content).toEqual([{ type: 'text', text: 'got 1 + 1' }]);
    } finally {
      await agent.close();
    }
    expect(pid).toBeDefined();
    const { isAlive } = await import('../../lib/proc.ts');
    expect(isAlive(pid!)).toBe(false);
    expect(uat.procs.find((p) => p.pid === pid)?.exited, 'ended by close(), not left to teardown').toBe(true);
  });
});

test('toolJson reads the JSON text of a result, with or without the flush trailer, and names non-JSON', () => {
  const flush = { content: [{ type: 'text' as const, text: '{"conflicts":[],"files":["/p/src/counter.bt"],"flushed":1,"newClasses":0,"removedClasses":0,"skipped":[]}\nWorkspace: 09e2d5e5f5ed' }] };
  expect(McpFlushResult.parse(toolJson(flush)).files).toEqual(['/p/src/counter.bt']);
  expect(toolJson({ content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 });
  expect(() => toolJson({ content: [{ type: 'text', text: 'Error: Unknown class: X' }] })).toThrow(/not a JSON document:\nError: Unknown class: X/);
});

test('McpToolResult rejects a text block without a string text, and keeps other block types', async () => {
  const { McpToolResult } = await import('../../schemas/mcp.ts');
  expect(() => McpToolResult.parse({ content: [{ type: 'text', text: { not: 'a string' } }] })).toThrow();
  expect(() => McpToolResult.parse({ content: [{ type: 'text' }] })).toThrow();
  expect(McpToolResult.parse({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }).content).toHaveLength(1);
});

test('McpTestRun checks the counts against the tests listed, and is strict', () => {
  const pass = { class: 'T', name: 'testA', status: 'pass' };
  const run = { duration: 0.01, total: 1, passed: 1, failed: 0, skipped: 0, tests: [pass] };
  expect(McpTestRun.parse(run).passed).toBe(1);
  expect(() => McpTestRun.parse({ ...run, total: 2 })).toThrow(/total must count/);
  expect(() => McpTestRun.parse({ ...run, passed: 0, failed: 1 })).toThrow(/passed must count/);
  expect(() => McpTestRun.parse({ ...run, extra: 1 })).toThrow();
  // The silent "nothing ran" answer is valid JSON for the schema; J6 asserts what ran.
  expect(McpTestRun.parse({ duration: 0, total: 0, passed: 0, failed: 0, skipped: 0, tests: [] }).total).toBe(0);
});

test('McpKeptTestRun has to have the number, the state and the plan of the run, and is as strict on the rest', () => {
  const kept = { duration: 0.01, total: 1, passed: 1, failed: 0, skipped: 0, tests: [{ class: 'T', name: 'testA', status: 'pass' }], run: 1, state: 'finished', planned: 1 };
  expect(McpKeptTestRun.parse(kept)).toEqual(kept);
  expect(McpKeptTestRun.parse({ ...kept, state: 'running', planned: 2 }).planned).toBe(2);
  for (const without of ['run', 'state', 'planned']) expect(() => McpKeptTestRun.parse({ ...kept, [without]: undefined }), without).toThrow();
  expect(() => McpKeptTestRun.parse({ ...kept, state: 'done' })).toThrow();
  expect(() => McpKeptTestRun.parse({ ...kept, planned: 2 })).toThrow(/all tests it was started for/);
  expect(() => McpKeptTestRun.parse({ ...kept, total: 2 })).toThrow(/total must count/);
  expect(() => McpKeptTestRun.parse({ ...kept, extra: 1 })).toThrow();
  expect(() => McpTestRun.parse(kept), 'the form of older releases does not have them').toThrow();
});

// ── J6 in edge-hourly (the issue: "runs in edge-hourly (linux), nightly and weekly") ──

test('edge-hourly runs every @j6 test on linux-x86_64 min-major, as a gate-shaped leg triage reads', async () => {
  const { readFileSync } = await import('node:fs');
  const root = join(import.meta.dirname, '..', '..');
  const y = readFileSync(join(root, '.github', 'workflows', 'edge-hourly.yml'), 'utf8');
  const job = y.slice(y.indexOf('\n  j6:\n'));
  expect(job.length, 'edge-hourly.yml has a j6 job').toBeGreaterThan(10);
  expect(job).toContain('--project=journeys --trace off --grep @j6 --grep-invert @thirdparty');
  expect(job).toContain('BEAMTALK_UAT_TARGET: linux-x86_64');
  expect(job).toContain('BEAMTALK_UAT_OTP_ROLE: min');
  expect(job).toContain('npx tsx scripts/governance/gate-result.ts');
  expect(job).toMatch(/name: report-linux-x86_64-otp\$\{\{ needs\.resolve\.outputs\.j6_otp \}\}-1-\$\{\{ github\.run_attempt \}\}/);
  // First-party code only, and no secret but the job's own token for setup-beam.
  expect(job.match(/secrets\.\w+/g) ?? []).toEqual(['secrets.GITHUB_TOKEN']);
  // Every J6 test carries @j6 (so this leg runs it) and none is third-party.
  const src = readFileSync(join(root, 'tests', 'journeys', 'j6-live-dev.test.ts'), 'utf8');
  const tests = src.match(/^test\(/gm) ?? [];
  expect(tests.length).toBeGreaterThan(0);
  expect(src.match(/^test\([^\n]*\{ tag: TAGS \}/gm)?.length, 'every J6 test is tagged TAGS').toBe(tests.length);
  expect(src).toContain("const TAGS = ['@max-otp', '@j6'];");
  const { ISOLATED_SUITES } = await import('../../lib/targets.ts');
  expect(Object.values(ISOLATED_SUITES).map((x) => x.file)).not.toContain('journeys/j6-live-dev.test.ts');
});
