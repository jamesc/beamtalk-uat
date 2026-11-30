// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * J6's MCP agent (ADR 0154 § 4 "real clients", § 6 J6; BT-5322): `beamtalk-mcp` driven
 * through the OFFICIAL MCP TypeScript SDK client, the way an agent's host drives it.
 *
 * The tradeoff, on purpose: the SDK is what agents really use, so J6 catches what breaks
 * THEM (version negotiation, capabilities, result shapes the SDK validates). A general
 * client can also tolerate a framing defect a strict reader would reject, so the
 * hand-rolled client (lib/rpc.ts, BT-2480) stays for j6-interim's framing-level tests.
 * Use this module only for the J6 agent flow.
 *
 * The server is started with `uat.spawn`, like every process a test starts (tracked,
 * transcribed, swept by teardown), and the SDK client talks to it over {@link ProcTransport}:
 * the SDK's own stdio framing (`ReadBuffer`, `serializeMessage`) on that process's pipes.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { dirname, join } from 'node:path';
import { McpToolResult } from '../schemas/mcp.ts';
import { sleep, type Proc } from './proc.ts';
import type { Uat } from './index.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** An MCP stdio transport over a process the harness started (the SDK's framing). */
export class ProcTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  private readonly buffer = new ReadBuffer();
  private closed = false;

  constructor(readonly proc: Proc) {}

  async start(): Promise<void> {
    const { stdout } = this.proc.child;
    stdout!.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        let msg: JSONRPCMessage | null;
        try {
          msg = this.buffer.readMessage();
        } catch (e) {
          this.onerror?.(e as Error);
          continue;
        }
        if (!msg) break;
        this.onmessage?.(msg);
      }
    });
    void this.proc.done.then(() => this.finish());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.proc.child.stdin!;
    if (this.closed || stdin.writableEnded) throw new Error('the MCP server is closed');
    await new Promise<void>((resolve, reject) => stdin.write(serializeMessage(message), (e) => (e ? reject(e) : resolve())));
  }

  /** End the server's input (an MCP stdio server exits on EOF), then make sure it is gone. */
  async close(): Promise<void> {
    if (!this.proc.child.stdin!.writableEnded) this.proc.child.stdin!.end();
    await Promise.race([this.proc.done, sleep(5_000)]);
    await this.proc.stop(); // kills it and anything it started, if still running
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

/**
 * The environment for the server, with the PATH entry under the key `PATH`, so a child
 * on Windows never sees two spellings (`Path` and `PATH`), either of which may win.
 */
export function serverEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k.toUpperCase() === 'PATH' ? 'PATH' : k] = v;
  return out;
}

export class McpAgent {
  private constructor(
    private readonly uat: Uat,
    readonly client: Client,
    private readonly transport: ProcTransport,
  ) {}

  /**
   * Start `beamtalk-mcp <args>` in `cwd` (default `--start`: the server boots the
   * project's workspace, as the `.mcp.json` of `beamtalk new` does) and complete the MCP
   * handshake within `timeoutMs`. `command` replaces the server (the self-tests use a fake).
   */
  static async connect(uat: Uat, cwd: string, opts: { command?: string; args?: string[]; timeoutMs?: number } = {}): Promise<McpAgent> {
    const command = opts.command ?? join(dirname(uat.toolchain.bin), exe('beamtalk-mcp'));
    const args = opts.args ?? ['--start'];
    const unset = Object.fromEntries(Object.keys(uat.env.childEnv()).filter((k) => k.toUpperCase() === 'PATH' && k !== 'PATH').map((k) => [k, undefined]));
    const path = serverEnv(uat.env.childEnv()).PATH;
    const proc = await uat.spawn(command, args, { cwd, env: { ...unset, PATH: path }, label: 'beamtalk-mcp (MCP SDK client)' });
    const transport = new ProcTransport(proc);
    const client = new Client({ name: 'beamtalk-uat', version: '0.0.0' });
    const agent = new McpAgent(uat, client, transport);
    try {
      await client.connect(transport, { timeout: opts.timeoutMs ?? 120_000 });
    } catch (e) {
      await agent.close();
      throw new Error(`MCP handshake with ${command} failed: ${(e as Error).message}\n${proc.stderr.slice(-1000)}`);
    }
    return agent;
  }

  /** The server's process id. */
  get pid(): number | undefined {
    return this.transport.proc.pid;
  }

  /** Call a tool; the result is Zod-checked as a tool result and transcribed. */
  async call(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpToolResult> {
    await this.uat.transcript.write(`[mcp] -> tools/call ${name} ${JSON.stringify(args)}\n`);
    let raw: unknown;
    try {
      raw = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    } catch (e) {
      throw new Error(`tools/call ${name} failed: ${(e as Error).message}\n${this.transport.proc.stderr.slice(-1000)}`);
    }
    await this.uat.transcript.write(`[mcp] <- ${JSON.stringify(raw)}\n`);
    return McpToolResult.parse(raw);
  }

  /** Close the client: the server's input ends, and the server (and its children) is stopped. */
  async close(): Promise<void> {
    await this.client.close().catch(() => {});
    await this.transport.close();
  }
}
