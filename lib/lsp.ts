// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * J6's LSP client (ADR 0154 § 4 "real clients", § 6 J6; BT-5322): `beamtalk-lsp` over
 * `vscode-jsonrpc`, the JSON-RPC layer the VS Code language client is built on, so J6
 * talks to the server the way the editor does.
 *
 * As with lib/mcp.ts, this is for the J6 journey only: the framing-level tests of
 * j6-interim keep the hand-rolled reader (lib/rpc.ts, BT-2480), because a general
 * client can tolerate a framing defect.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { sleep, type Proc } from './proc.ts';
import type { Uat } from './index.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

export interface Position {
  line: number;
  character: number;
}

export interface Diagnostic {
  range: { start: Position; end: Position };
  severity?: number;
  message: string;
  source?: string;
}

/** A value for the transcript: JSON, cut to `max` characters (`undefined` stays visible). */
function show(v: unknown, max: number): string {
  return (JSON.stringify(v) ?? 'undefined').slice(0, max);
}

/** LSP DiagnosticSeverity. */
export const Severity = { Error: 1, Warning: 2, Information: 3, Hint: 4 } as const;

/** The 0-based position of the `at`-th character of the first `needle` in `text`. Throws when absent. */
export function positionOf(text: string, needle: string, at = 0): Position {
  const i = text.indexOf(needle);
  if (i < 0) throw new Error(`${JSON.stringify(needle)} is not in the document`);
  const before = text.slice(0, i + at).split('\n');
  return { line: before.length - 1, character: before[before.length - 1]!.length };
}

export class LspClient {
  /** Every publishDiagnostics, in arrival order. */
  readonly published: { uri: string; version?: number; diagnostics: Diagnostic[] }[] = [];
  private readonly versions = new Map<string, number>();

  private constructor(
    private readonly uat: Uat,
    readonly proc: Proc,
    readonly conn: MessageConnection,
  ) {}

  /** Spawn `beamtalk-lsp` with its working directory at `root` (not initialized yet). */
  static spawn(uat: Uat, root: string): Promise<LspClient> {
    return LspClient.launch(uat, join(dirname(uat.toolchain.bin), exe('beamtalk-lsp')), [], root);
  }

  /** {@link spawn} for any server command (the harness self-tests use a fake server). */
  static async launch(uat: Uat, cmd: string, args: string[], cwd: string): Promise<LspClient> {
    const proc = await uat.spawn(cmd, args, { cwd, label: 'language server' });
    const conn = createMessageConnection(new StreamMessageReader(proc.child.stdout!), new StreamMessageWriter(proc.child.stdin!));
    const client = new LspClient(uat, proc, conn);
    // A method with its own handler never reaches the catch-all below: transcribe it here.
    conn.onNotification('textDocument/publishDiagnostics', (p: { uri: string; version?: number; diagnostics: Diagnostic[] }) => {
      client.published.push(p);
      void uat.transcript.write(`[lsp] <- textDocument/publishDiagnostics ${show(p, 2000)}\n`);
    });
    conn.onNotification((method: string, params: unknown) => {
      void uat.transcript.write(`[lsp] <- ${method} ${show(params, 500)}\n`);
    });
    // The server registers capabilities and may ask to apply edits; an editor answers both.
    conn.onRequest('client/registerCapability', () => null);
    // No settings: one null per item asked for, as an editor without them answers.
    conn.onRequest('workspace/configuration', (p: { items?: unknown[] }) => (p?.items ?? []).map(() => null));
    conn.onRequest('workspace/applyEdit', () => ({ applied: false, failureReason: 'beamtalk-uat applies no edits' }));
    conn.onRequest((method: string) => {
      void uat.transcript.write(`[lsp] <- request ${method} (answered null)\n`);
      return null;
    });
    conn.listen();
    return client;
  }

  /** `initialize` with `root` as the workspace folder, then `initialized`. */
  async initialize(root: string): Promise<{ capabilities: Record<string, unknown> }> {
    const rootUri = pathToFileURL(root).href;
    const res = await this.request<{ capabilities: Record<string, unknown> }>('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: 'project' }],
      capabilities: {
        workspace: { workspaceFolders: true, applyEdit: true, executeCommand: {} },
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: { versionSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: { completionItem: { documentationFormat: ['markdown', 'plaintext'] } },
          definition: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
      },
    }, 60_000);
    this.conn.sendNotification('initialized', {});
    return res;
  }

  /** A request with a deadline: a server that never answers is a named failure, not a hang. */
  async request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    await this.uat.transcript.write(`[lsp] -> ${method} ${show(params, 500)}\n`);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${method}: no answer within ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      // `undefined` params: a request without params (e.g. `shutdown`), not `params: null`.
      const sent = params === undefined ? this.conn.sendRequest(method) : this.conn.sendRequest(method, params);
      const res = (await Promise.race([sent, timeout])) as T;
      await this.uat.transcript.write(`[lsp] <- ${method} ${show(res, 1000)}\n`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Open `path` with its content on disk; returns the uri and the text. */
  async open(path: string): Promise<{ uri: string; text: string }> {
    const uri = pathToFileURL(path).href;
    const text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    this.versions.set(uri, 1);
    this.conn.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'beamtalk', version: 1, text } });
    return { uri, text };
  }

  /** Replace the whole (unsaved) content of an open document; returns the new version. */
  change(uri: string, text: string): number {
    const version = (this.versions.get(uri) ?? 1) + 1;
    this.versions.set(uri, version);
    this.conn.sendNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    return version;
  }

  /**
   * Wait for diagnostics of `uri` published after `since` (an index into {@link published})
   * that satisfy `ok`; returns them. On timeout, throws with the last ones published.
   */
  async waitForDiagnostics(uri: string, since: number, ok: (d: Diagnostic[]) => boolean, timeoutMs = 30_000): Promise<Diagnostic[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const mine = this.published.slice(since).filter((p) => p.uri === uri);
      const hit = mine.find((p) => ok(p.diagnostics));
      if (hit) return hit.diagnostics;
      if (this.proc.exited) throw new Error(`beamtalk-lsp exited (code ${this.proc.exitCode}) while waiting for diagnostics`);
      if (Date.now() > deadline) {
        throw new Error(`no matching diagnostics for ${uri} within ${timeoutMs}ms; last published: ${JSON.stringify(mine.at(-1)?.diagnostics ?? null)}`);
      }
      await sleep(50);
    }
  }

  /**
   * `shutdown`, then `exit`; returns the server's exit code, or null when it was still
   * running `timeoutMs` later (it is then killed). With `endInput`, the client also ends
   * the server's stdin after `exit`, as the VS Code language client does when it stops a
   * server; without it, only the `exit` notification asks the server to go.
   */
  async shutdown(opts: { endInput: boolean; timeoutMs?: number }): Promise<number | null> {
    await this.request('shutdown', undefined);
    // Awaited: the notification must be written before the input is ended.
    await this.conn.sendNotification('exit');
    if (opts.endInput) this.proc.child.stdin!.end();
    await Promise.race([this.proc.done, sleep(opts.timeoutMs ?? 15_000)]);
    const code = this.proc.exited ? this.proc.exitCode : null;
    this.conn.dispose();
    await this.proc.stop();
    return code;
  }

  /** Kill it (idempotent), for `finally` blocks. */
  async stop(): Promise<void> {
    this.conn.dispose();
    await this.proc.stop();
  }
}
