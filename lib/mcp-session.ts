// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * A `beamtalk-mcp --start` session over the hand-rolled stdio client (lib/rpc.ts), for the
 * adversarial layer (BT-5319; lib/mcp.ts's McpAgent is J6's, on the official SDK): the
 * handshake, a tool call that returns the result's text (never the JSON-RPC envelope), and
 * a stop that also stops the workspace `--start` booted (it outlives the server).
 */
import { dirname, join } from 'node:path';
import type { Uat } from './index.ts';
import { sleep } from './proc.ts';
import { StdioRpc, type RpcResponse } from './rpc.ts';
import { workspaceNodeProcess } from './signals.ts';

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);

/** An MCP tool result: its text content and whether the server flagged it as an error. */
export interface ToolResult {
  text: string;
  isError: boolean;
  raw: string;
}

export function toolResult(res: RpcResponse): ToolResult {
  if (res.json.error) return { text: JSON.stringify(res.json.error), isError: true, raw: res.raw };
  // A reply with neither (or a result that is not an object) is malformed: never an empty success.
  if (typeof res.json.result !== 'object' || res.json.result === null || Array.isArray(res.json.result)) return { text: `malformed tools/call reply: ${res.raw}`, isError: true, raw: res.raw };
  const r = res.json.result as { content?: { type?: string; text?: string }[]; isError?: boolean } | undefined;
  const text = (r?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  return { text, isError: r?.isError === true, raw: res.raw };
}

export class McpSession {
  private constructor(
    readonly uat: Uat,
    readonly project: string,
    readonly rpc: StdioRpc,
  ) {}

  /**
   * Spawn `beamtalk-mcp --start` in `project` and complete the handshake. Stop it with {@link stop}.
   * If the start fails, the server is stopped and so is the workspace it may already have
   * booted (`workspace stop`), before the error is rethrown: a caller never has to. A session
   * that joins a workspace other sessions share passes `stopWorkspaceOnFailure: false`, so its
   * own failure never stops theirs; the caller cleans up once, after every start has settled.
   */
  static async start(
    uat: Uat,
    project: string,
    opts: { env?: Record<string, string | undefined>; timeoutMs?: number; stopWorkspaceOnFailure?: boolean } = {},
  ): Promise<McpSession> {
    const rpc = new StdioRpc(join(dirname(uat.toolchain.bin), exe('beamtalk-mcp')), ['--start'], 'newline', {
      cwd: project,
      env: uat.env.childEnv(opts.env),
      transcript: uat.transcript,
    });
    const s = new McpSession(uat, project, rpc);
    try {
      const init = await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beamtalk-uat', version: '0' } }, opts.timeoutMs ?? 120_000);
      if (init.json.error) throw new Error(`MCP initialize failed: ${init.raw}`);
      rpc.notify('notifications/initialized', {});
    } catch (e) {
      await rpc.stop();
      // `--start` may have booted the workspace before the handshake failed; it outlives the server.
      if (opts.stopWorkspaceOnFailure !== false) await uat.bt(['workspace', 'stop'], { cwd: project, timeoutMs: 60_000 }).catch(() => undefined);
      throw e;
    }
    return s;
  }

  async call(name: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<ToolResult> {
    return toolResult(await this.rpc.request('tools/call', { name, arguments: args }, timeoutMs));
  }

  /** Send a tool call without waiting for it (to interrupt it while in flight). */
  callLater(name: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<ToolResult> {
    return this.rpc.request('tools/call', { name, arguments: args }, timeoutMs).then(toolResult);
  }

  get pid(): number | undefined {
    return this.rpc.pid;
  }

  /**
   * Stop the server, then the workspace `--start` booted, as a user would (`workspace stop`).
   * Repeated (up to `tries`) while the project's workspace node is still a process: a server
   * whose workspace died can have started another one just before it was stopped. Throws if
   * the node is still running after that.
   */
  async stop(tries = 3): Promise<void> {
    await this.rpc.stop();
    for (let i = 0; i < tries; i++) {
      await this.uat.bt(['workspace', 'stop'], { cwd: this.project, timeoutMs: 60_000 });
      if (!(await workspaceNodeProcess(this.uat.env.home, this.project))) return;
      await sleep(1_000);
    }
    // Say so here, by name, rather than leave a confusing leak for the teardown sweep.
    const node = await workspaceNodeProcess(this.uat.env.home, this.project);
    if (node) throw new Error(`the workspace node of ${this.project} (pid ${node.pid}) is still running after ${tries} \`workspace stop\`s`);
  }
}
