// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Hand-rolled JSON-RPC over stdio for the bundled `beamtalk-lsp` (Content-Length
 * framing) and `beamtalk-mcp` (newline-delimited). Deliberately NOT a JSON-RPC
 * library: a generic client could paper over a framing bug in the server under test
 * (the same reason the legacy Rust harness hand-rolled it, BT-2480).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { killTree, sleep, type Transcript } from './proc.ts';

export type Framing = 'content-length' | 'newline';

/** Encode one message. */
export function frame(framing: Framing, payload: string): string {
  return framing === 'newline' ? `${payload}\n` : `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
}

/**
 * Incremental decoder: feed it chunks, get complete messages. Content-Length is a byte
 * count, so this works on Buffers.
 */
export class Decoder {
  private buf = Buffer.alloc(0);
  constructor(private readonly framing: Framing) {}

  push(chunk: Buffer): string[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: string[] = [];
    for (;;) {
      if (this.framing === 'newline') {
        const nl = this.buf.indexOf(0x0a);
        if (nl < 0) break;
        const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        this.buf = this.buf.subarray(nl + 1);
        if (line.trim()) out.push(line);
      } else {
        const end = this.buf.indexOf('\r\n\r\n');
        if (end < 0) break;
        const header = this.buf.subarray(0, end).toString('latin1');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) throw new Error(`LSP frame without Content-Length: ${JSON.stringify(header)}`);
        const len = Number(m[1]);
        if (this.buf.length < end + 4 + len) break;
        out.push(this.buf.subarray(end + 4, end + 4 + len).toString('utf8'));
        this.buf = this.buf.subarray(end + 4 + len);
      }
    }
    return out;
  }
}

export interface RpcResponse {
  /** The raw message text, for substring assertions. */
  raw: string;
  json: { id?: number; result?: unknown; error?: unknown; [k: string]: unknown };
}

export class StdioRpc {
  private readonly child: ChildProcess;
  private readonly decoder: Decoder;
  private readonly messages: string[] = [];
  private nextId = 0;
  exited = false;
  /** Set by {@link stop}, as for a Proc: the teardown sweep then does not call it a leak. */
  stopped = false;
  readonly label: string;
  stderr = '';

  constructor(
    cmd: string,
    args: string[],
    private readonly framing: Framing,
    opts: { cwd: string; env: NodeJS.ProcessEnv; transcript?: Transcript },
    private readonly transcript = opts.transcript,
  ) {
    this.decoder = new Decoder(framing);
    this.label = [cmd, ...args].join(' ');
    this.child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    void this.transcript?.write(`\n$ ${[cmd, ...args].join(' ')} (stdio ${framing})\n`);
    this.child.stdin!.on('error', () => {});
    this.child.stdout!.on('data', (d: Buffer) => {
      for (const m of this.decoder.push(d)) {
        this.messages.push(m);
        void this.transcript?.write(`<- ${m}\n`);
      }
    });
    this.child.stderr!.on('data', (d: Buffer) => (this.stderr += d.toString()));
    this.child.once('close', () => (this.exited = true));
    this.child.once('error', (e) => {
      this.stderr += `spawn error: ${e.message}\n`;
      this.exited = true;
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private send(payload: string): void {
    void this.transcript?.write(`-> ${payload}\n`);
    this.child.stdin!.write(frame(this.framing, payload));
  }

  notify(method: string, params: unknown = {}): void {
    this.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  /** Every notification of `method` received so far, parsed, oldest first (not consumed: BT-5722). */
  notifications(method: string): { params: unknown }[] {
    const out: { params: unknown }[] = [];
    for (const raw of this.messages) {
      let json: { id?: unknown; method?: unknown; params?: unknown };
      try {
        json = JSON.parse(raw);
      } catch {
        continue;
      }
      if (json.id === undefined && json.method === method) out.push({ params: json.params });
    }
    return out;
  }

  /** Send a request; resolve with the response carrying the same id (skipping notifications). */
  async request(method: string, params: unknown, timeoutMs = 20_000): Promise<RpcResponse> {
    const id = ++this.nextId;
    this.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = 0; i < this.messages.length; i++) {
        const raw = this.messages[i]!;
        let json: RpcResponse['json'];
        try {
          json = JSON.parse(raw);
        } catch {
          throw new Error(`${method}: server sent a message that is not JSON: ${raw.slice(0, 200)}`);
        }
        if (json.id === id && ('result' in json || 'error' in json)) {
          this.messages.splice(i, 1);
          return { raw, json };
        }
      }
      if (this.exited) throw new Error(`server exited before answering ${method}\n${this.stderr.slice(-500)}`);
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${method}\n${this.stderr.slice(-500)}`);
      await sleep(25);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (!this.exited && this.child.pid) await killTree(this.child.pid);
  }
}
