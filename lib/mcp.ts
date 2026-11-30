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
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dirname, join } from 'node:path';
import { McpToolResult } from '../schemas/mcp.ts';
import { isAlive, killTree } from './proc.ts';
import type { Uat } from './index.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/**
 * The environment for the server, with the PATH entry under the key `PATH`: the SDK
 * merges its own inherited `PATH` under that exact key, and on Windows a second
 * spelling (`Path`) would leave the spawn with two, either of which may win.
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
    private readonly transport: StdioClientTransport,
    private readonly stderr: { text: string },
  ) {}

  /**
   * Start `beamtalk-mcp <args>` in `cwd` (default `--start`: the server boots the
   * project's workspace, as the `.mcp.json` of `beamtalk new` does) and complete the MCP
   * handshake within `timeoutMs`. `command` replaces the server (the self-tests use a fake).
   */
  static async connect(uat: Uat, cwd: string, opts: { command?: string; args?: string[]; timeoutMs?: number } = {}): Promise<McpAgent> {
    const command = opts.command ?? join(dirname(uat.toolchain.bin), exe('beamtalk-mcp'));
    const args = opts.args ?? ['--start'];
    const transport = new StdioClientTransport({ command, args, cwd, env: serverEnv(uat.env.childEnv()), stderr: 'pipe' });
    const stderr = { text: '' };
    transport.stderr?.on('data', (d: Buffer) => {
      stderr.text += d.toString();
      void uat.transcript.write(`[beamtalk-mcp stderr] ${d.toString()}`);
    });
    await uat.transcript.write(`\n$ ${command} ${args.join(' ')} (MCP SDK client, cwd=${cwd})\n`);
    const client = new Client({ name: 'beamtalk-uat', version: '0.0.0' });
    const agent = new McpAgent(uat, client, transport, stderr);
    try {
      await client.connect(transport, { timeout: opts.timeoutMs ?? 120_000 });
    } catch (e) {
      await agent.close();
      throw new Error(`MCP handshake with beamtalk-mcp failed: ${(e as Error).message}\n${stderr.text.slice(-1000)}`);
    }
    return agent;
  }

  /** The server's process id, while it runs. */
  get pid(): number | undefined {
    return this.transport.pid ?? undefined;
  }

  /** Call a tool; the result is Zod-checked as a tool result and transcribed. */
  async call(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpToolResult> {
    await this.uat.transcript.write(`[mcp] -> tools/call ${name} ${JSON.stringify(args)}\n`);
    let raw: unknown;
    try {
      raw = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    } catch (e) {
      throw new Error(`tools/call ${name} failed: ${(e as Error).message}\n${this.stderr.text.slice(-1000)}`);
    }
    await this.uat.transcript.write(`[mcp] <- ${JSON.stringify(raw)}\n`);
    return McpToolResult.parse(raw);
  }

  /** Close the client (which ends the server) and make sure the server process is gone. */
  async close(): Promise<void> {
    const pid = this.transport.pid;
    await this.client.close().catch(() => {});
    if (pid && isAlive(pid)) await killTree(pid);
  }
}
