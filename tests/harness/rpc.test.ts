// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The hand-rolled stdio JSON-RPC framing (lib/rpc.ts), the pty driver (lib/pty.ts) and
// the schemas that gate `lint --format json` / `type-coverage --format json`. Hermetic.

import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decoder, frame, StdioRpc } from '../../lib/rpc.ts';
import { runInPty, waitsMet } from '../../lib/pty.ts';
import { workspaceEpmdLeaks } from '../../lib/project.ts';
import { LintDiagnostic, parseLintOutput, TypeCoverageReport } from '../../schemas/index.ts';

test('content-length framing round-trips and counts bytes, not characters', () => {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'héllo ✓' });
  const wire = frame('content-length', payload);
  expect(wire.startsWith(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n`)).toBe(true);
  expect(Buffer.byteLength(payload)).toBeGreaterThan(payload.length);
  expect(new Decoder('content-length').push(Buffer.from(wire))).toEqual([payload]);
});

test('content-length decoding survives arbitrary chunk boundaries and back-to-back frames', () => {
  const a = JSON.stringify({ id: 1, result: 'a' });
  const b = JSON.stringify({ id: 2, result: 'b ✓' });
  const wire = Buffer.from(frame('content-length', a) + frame('content-length', b));
  for (const step of [1, 2, 7, wire.length]) {
    const d = new Decoder('content-length');
    const got: string[] = [];
    for (let i = 0; i < wire.length; i += step) got.push(...d.push(wire.subarray(i, i + step)));
    expect(got, `chunk size ${step}`).toEqual([a, b]);
  }
});

test('a content-length frame without the header is an error, not silence', () => {
  expect(() => new Decoder('content-length').push(Buffer.from('X-Other: 3\r\n\r\nabc'))).toThrow(/Content-Length/);
});

test('newline framing splits on lines, tolerates CRLF and ignores blank lines', () => {
  const d = new Decoder('newline');
  expect(d.push(Buffer.from('{"id":1}\r\n\n{"id"'))).toEqual(['{"id":1}']);
  expect(d.push(Buffer.from(':2}\n'))).toEqual(['{"id":2}']);
});

test('StdioRpc matches responses by id and skips interleaved notifications', async () => {
  const server = `
    let buf = '';
    process.stdin.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.id === undefined) continue;
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'log', params: { id: m.id } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id * 10, result: 'wrong id' }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echo: m.method } }));
      }
    });`;
  const rpc = new StdioRpc(process.execPath, ['-e', server], 'newline', { cwd: tmpdir(), env: process.env });
  try {
    const r = await rpc.request('ping', {}, 10_000);
    expect(r.json.result).toEqual({ echo: 'ping' });
    const r2 = await rpc.request('pong', {}, 10_000);
    expect(r2.json.result).toEqual({ echo: 'pong' });
  } finally {
    await rpc.stop();
  }
});

test('StdioRpc fails fast, naming the method, when the server exits', async () => {
  const rpc = new StdioRpc(process.execPath, ['-e', 'process.exit(3)'], 'newline', { cwd: tmpdir(), env: process.env });
  await expect(rpc.request('initialize', {}, 10_000)).rejects.toThrow(/exited before answering initialize/);
});

test('StdioRpc says why when the server binary cannot be spawned', async () => {
  const rpc = new StdioRpc('/nonexistent/beamtalk-lsp', [], 'content-length', { cwd: tmpdir(), env: process.env });
  await expect(rpc.request('initialize', {}, 10_000)).rejects.toThrow(/spawn error: .*ENOENT/);
});

test('runInPty delivers keystrokes to a real tty and reports the exit code', async () => {
  // The pty path is POSIX; Windows pipes stdin instead (nothing to prove here).
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(join(tmpdir(), 'btuat-pty-'));
  try {
    // A child that insists it has a tty, echoes a line, then exits 7 on Ctrl+D.
    const child = `
      if (!process.stdin.isTTY) { console.log('NOT A TTY'); process.exit(9); }
      process.stdin.setRawMode(true);
      process.stdout.write('ready> ');
      process.stdin.on('data', (d) => { if (d.includes(4)) process.exit(7); process.stdout.write('got:' + d.toString().trim() + '\\n'); });`;
    const r = await runInPty(dir, process.execPath, ['-e', child], [{ waitFor: 'ready> ', send: 'hello\r' }, { waitFor: 'got:hello', send: '\x04' }], {
      cwd: dir,
      env: process.env,
      exitTimeoutSeconds: 10,
    });
    expect(r.allWaitsMet, r.output).toBe(true);
    expect(r.code, r.output).toBe(7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const DIAG = {
  file: '/p/src/a.bt',
  hint: 'Remove the `.`',
  message: 'unnecessary `.`',
  notes: [],
  severity: 'lint',
  span_start: 10,
  span_end: 11,
};
const SEV = { error: 0, hint: 0, lint: 1, warning: 0 };
const SUMMARY = { files_checked: 2, total: 1, totals_by_category: { Lint: { ...SEV, total: 1 } }, totals_by_severity: SEV, type: 'summary' };

test('lint --format json: the real record shapes validate', () => {
  const out = [DIAG, SUMMARY].map((r) => JSON.stringify(r)).join('\n') + '\n';
  const { diagnostics, summary } = parseLintOutput(out);
  expect(diagnostics).toHaveLength(1);
  expect(summary.total).toBe(1);
});

test('lint --format json: wrong or extra fields, bad order and log lines are rejected', () => {
  const j = (...r: unknown[]) => r.map((x) => JSON.stringify(x)).join('\n');
  expect(() => parseLintOutput('')).toThrow(/nothing/);
  expect(() => parseLintOutput(j(DIAG))).toThrow(); // no summary last
  expect(() => parseLintOutput(j(SUMMARY, DIAG))).toThrow(); // summary must be last
  expect(() => parseLintOutput(j({ ...DIAG, severity: 'fatal' }, SUMMARY))).toThrow();
  expect(() => parseLintOutput(j({ ...DIAG, extra: 1 }, SUMMARY))).toThrow(); // strict
  expect(() => parseLintOutput(j({ ...DIAG, span_start: '1' }, SUMMARY))).toThrow();
  expect(() => parseLintOutput(j({ ...DIAG, span_start: 12 }, SUMMARY))).toThrow(/span_end/);
  expect(() => parseLintOutput('2026-11-30T15:25:54Z DEBUG beamtalk_core: x\n' + j(SUMMARY))).toThrow(/not JSON/);
  expect(LintDiagnostic.safeParse(DIAG).success).toBe(true);
});

test('type-coverage --format json: the real shape validates and inconsistent numbers do not', () => {
  const cls = { coverage_percent: 100, file: './src/h.bt', name: 'H', narrowing_casts: 0, total: 5, typed: 5 };
  const rep = { classes: [cls], coverage_percent: 100, narrowing_casts: 0, total_expressions: 5, typed_expressions: 5 };
  expect(TypeCoverageReport.safeParse(rep).success).toBe(true);
  expect(TypeCoverageReport.safeParse({ ...rep, coverage_percent: 101 }).success).toBe(false);
  expect(TypeCoverageReport.safeParse({ ...rep, extra: true }).success).toBe(false);
  expect(TypeCoverageReport.safeParse({ ...rep, typed_expressions: 6 }).success).toBe(false);
  expect(TypeCoverageReport.safeParse({ ...rep, classes: [{ ...cls, typed: 6 }] }).success).toBe(false);
  expect(TypeCoverageReport.safeParse({ ...rep, classes: [{ ...cls, name: undefined }] }).success).toBe(false);
});

test('runInPty waits for a repeated prompt to appear again, not the first one', async () => {
  // POSIX only: the Windows path is covered by waitsMet below.
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(join(tmpdir(), 'btuat-pty-'));
  try {
    // Prints a prompt; after a line arrives it prints the NEXT prompt only 1.5 s later. Ctrl+D
    // before that second prompt exits 6; after it, 5. A wait that matched the first prompt again
    // would send Ctrl+D too early.
    const child = `
      process.stdin.setRawMode(true);
      process.stdout.write('> ');
      let second = false;
      process.stdin.on('data', (d) => {
        if (d.includes(4)) process.exit(second ? 5 : 6);
        setTimeout(() => { second = true; process.stdout.write('result\\r\\n> '); }, 1500);
      });`;
    const r = await runInPty(dir, process.execPath, ['-e', child], [{ waitFor: '> ', send: 'x\r' }, { waitFor: '> ', send: '\x04' }], {
      cwd: dir,
      env: process.env,
      exitTimeoutSeconds: 10,
    });
    expect(r.allWaitsMet, r.output).toBe(true);
    expect(r.code, `Ctrl+D arrived before the second prompt:\n${r.output}`).toBe(5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('workspaceEpmdLeaks says it cannot check, rather than reporting clean, when epmd is missing', async () => {
  const leaks = await workspaceEpmdLeaks({ PATH: '' });
  expect(leaks).toHaveLength(1);
  expect(leaks[0]).toMatch(/^cannot check epmd: no epmd executable found/);
});

test('waitsMet is false when an expected prompt never appeared (the Windows piped fallback)', () => {
  const steps = [{ waitFor: '> ', send: '1 + 1\r' }, { send: '\x04' }];
  expect(waitsMet(steps, 'banner\n> ')).toBe(true);
  expect(waitsMet(steps, 'banner only, REPL never prompted')).toBe(false);
  expect(waitsMet([{ send: 'x' }], '')).toBe(true);
  // order and multiplicity: one occurrence cannot satisfy two waits, nor can the wrong order
  expect(waitsMet([{ waitFor: 'X' }, { waitFor: 'Y' }], 'X then Y')).toBe(true);
  expect(waitsMet([{ waitFor: 'X' }, { waitFor: 'Y' }], 'Y then X')).toBe(false);
  expect(waitsMet([{ waitFor: '> ' }, { waitFor: '> ' }], 'one prompt> ')).toBe(false);
  expect(waitsMet([{ waitFor: '> ' }, { waitFor: '> ' }], '> a\n> ')).toBe(true);
});
