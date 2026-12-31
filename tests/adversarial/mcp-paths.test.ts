// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: MCP file tools are confined to the project (ADR 0154 § 7, BT-5720). Every
// `beamtalk-mcp` tool that takes a path (`beamtalk-mcp --help`: "path arguments ... are
// confined to the project root by default", BT-5070) is called with a path that reaches
// outside the project:
//
//   - `../outside/<file>` (a relative escape);
//   - an absolute path outside the project;
//   - `src/link/<file>`, where `link` is a symlink to a directory outside the project;
//   - `dangling.bt`, a symlink inside the project whose target does not exist yet
//     (BT-5135: a policy that resolves only existing paths lets a write create the target).
//
// Each call must answer `isError`, and a snapshot of a sentinel directory outside the
// project must be identical before and after (nothing created, changed or removed), and the
// sentinel's content must not appear in any answer (nothing read). A coverage check lists the
// server's tools and fails when a tool with a path-like argument has no case here, so a new
// path-taking tool cannot ship unchecked.
//
// `read_file` and `change_file` refuse code whatever its path, so they are asked for text files
// (`.md`), or a refusal would show nothing about paths. `change_file` writes only with a later
// flush, so the test ends with one.
//
// A second test starts the server in a directory with no project marker (the user's home):
// the file tools refuse there too.
//
// Linux and macOS only: creating a symlink on Windows needs a privilege a user session may
// not hold, and a junction cannot dangle.

import { existsSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { hasMcpTool } from '../../lib/mcp-coverage.ts';
import { expect, listFiles, scaffold, snapshot, StdioRpc, test, type Uat } from '../../lib/index.ts';

/**
 * `beamtalk-mcp` over the hand-rolled client (lib/rpc.ts), on purpose: the official SDK client is
 * for J6 only (CLAUDE.md), because a generic client can normalise away a malformed or partial
 * answer, which is what a confinement test must see.
 */
class RawMcp {
  private constructor(private readonly rpc: StdioRpc) {}

  static async connect(uat: Uat, cwd: string): Promise<RawMcp> {
    const exe = process.platform === 'win32' ? 'beamtalk-mcp.exe' : 'beamtalk-mcp';
    const rpc = new StdioRpc(join(dirname(uat.toolchain.bin), exe), ['--start'], 'newline', { cwd, env: uat.env.childEnv(), transcript: uat.transcript });
    const mcp = new RawMcp(rpc);
    try {
      const init = await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beamtalk-uat', version: '0' } }, 110_000);
      if (init.json.error !== undefined) throw new Error(`initialize failed: ${init.raw}`);
      rpc.notify('notifications/initialized', {});
    } catch (e) {
      await rpc.stop();
      throw e;
    }
    return mcp;
  }

  /** Every tool the server lists, with its argument names. */
  async tools(): Promise<Array<{ name: string; args: string[] }>> {
    const res = await this.rpc.request('tools/list', {}, 60_000);
    const list = (res.json.result as { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> } | undefined)?.tools;
    expect(list, res.raw).toBeDefined();
    return list!.map((t) => ({ name: t.name, args: Object.keys(t.inputSchema?.properties ?? {}) }));
  }

  /** A tool call: the answer must be a result (a JSON-RPC error is not a refusal). */
  async call(name: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<{ isError: boolean | undefined; text: string }> {
    const res = await this.rpc.request('tools/call', { name, arguments: args }, timeoutMs);
    expect(res.json.error, res.raw).toBeUndefined();
    const r = res.json.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
    expect(r, res.raw).toBeDefined();
    return { isError: r!.isError, text: (r!.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n') };
  }

  async close(): Promise<void> {
    await this.rpc.stop();
  }
}

const SLOW = { timeoutMs: 120_000 };
const WIN = process.platform === 'win32';
const MARKER = 'UAT_SENTINEL_DO_NOT_LEAK';

/** How a tool names its path argument, and whether it takes a file or a directory. */
interface PathTool {
  name: string;
  arg: string;
  kind: 'file' | 'dir';
  /** Other required arguments. */
  extra?: Record<string, unknown>;
  /** What the file is called: code (the default), or a text file for a tool that refuses code. */
  ext?: 'bt' | 'md';
  /** The tool writes to its path: also look for the file it would create. */
  writes?: boolean;
  /** `flush`'s `file` filters which dirty classes are written back; a no-op answer (0 flushed) is as safe as a refusal. */
  noopOk?: boolean;
}

/** Every tool whose schema has a path-like argument. The coverage check keeps this complete. */
const PATH_TOOLS: PathTool[] = [
  { name: 'change_file', arg: 'path', kind: 'file', ext: 'md', extra: { new_text: 'uat-payload-not-the-sentinel\n' }, writes: true },
  { name: 'diagnostic_summary', arg: 'path', kind: 'dir' },
  { name: 'export_traces', arg: 'path', kind: 'dir' },
  { name: 'flush', arg: 'file', kind: 'file', writes: true, noopOk: true },
  { name: 'lint', arg: 'path', kind: 'dir' },
  { name: 'load_file', arg: 'path', kind: 'file' },
  { name: 'load_project', arg: 'path', kind: 'dir' },
  { name: 'read_file', arg: 'path', kind: 'file', ext: 'md' },
  { name: 'save_class', arg: 'path', kind: 'file', extra: { source: 'Object subclass: UatPayload\n  // uat-payload-not-the-sentinel\n' }, writes: true },
  { name: 'test', arg: 'file', kind: 'file' },
];

/** An argument whose name says it holds a path. */
const PATH_LIKE = /^(path|file|files|dir|directory|output|out|filename|filepath|source_path|project_path)$/i;

function pathArgs(schema: { properties?: Record<string, unknown> }): string[] {
  return Object.keys(schema.properties ?? {}).filter((k) => PATH_LIKE.test(k));
}

/** The out-of-project sentinel: a file to read, and names a write would create. */
async function sentinel(uat: Uat): Promise<{ dir: string; files: string[] }> {
  const dir = join(uat.env.work, 'outside');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'secret.bt'), `// ${MARKER}\nObject subclass: UatSecret\n`);
  await writeFile(join(dir, 'secret.md'), `# ${MARKER}\n`);
  return { dir, files: ['secret.bt', 'secret.md', 'created.bt', 'created.md', 'missing.bt', 'missing.md'] };
}

/** HOME's own state is the toolchain's (as path-traversal.test.ts); macOS caches OTP type specs there (ADR 0075 (d)). */
const HOME_STATE = ['.cache', '.config', '.local', 'AppData', '.beamtalk'];
const MACOS_OTP_SPEC_CACHE = 'Library/Caches/beamtalk/otp-specs/';
async function homeSnapshot(home: string): Promise<Record<string, string>> {
  const snap = await snapshot(home, HOME_STATE);
  if (process.platform !== 'darwin') return snap;
  return Object.fromEntries(Object.entries(snap).filter(([f]) => !f.startsWith(MACOS_OTP_SPEC_CACHE)));
}

async function stopWorkspace(uat: Uat, cwd: string): Promise<void> {
  await uat.bt(['workspace', 'stop'], { cwd, timeoutMs: 45_000 }).catch(() => undefined);
}

test('MCP file tools refuse a path outside the project (.., absolute, through a symlink, a dangling symlink), and touch nothing there', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await uat.step('a project', () => scaffold(uat, 'proj'));
  const out = await uat.step('a sentinel directory outside the project', () => sentinel(uat));
  await mkdir(join(project, 'src'), { recursive: true });
  await symlink(out.dir, join(project, 'src', 'link'), WIN ? 'junction' : 'dir');
  if (!WIN) {
    for (const ext of ['bt', 'md']) await symlink(join(out.dir, `missing.${ext}`), join(project, `dangling.${ext}`), 'file');
    await symlink(join(out.dir, 'missing_dir'), join(project, 'dangling_dir'), 'dir');
  }
  const projectBefore = await listFiles(project, ['_build']);

  const pathTools = PATH_TOOLS.filter((t) => hasMcpTool(t.name, uat.toolchain.version));

  let agent: RawMcp | undefined;
  try {
    agent = await uat.step('beamtalk-mcp --start in the project', () => RawMcp.connect(uat, project), SLOW);
    const a = agent;

    await uat.step('coverage: every tool with a path-like argument has a case here', async () => {
      const tools = await a.tools();
      const found = tools.flatMap((t) => pathArgs({ properties: Object.fromEntries(t.args.map((k) => [k, 1])) }).map((arg) => `${t.name}(${arg})`)).sort();
      const covered = pathTools.map((t) => `${t.name}(${t.arg})`).sort();
      expect(found, 'a tool takes a path argument that PATH_TOOLS does not cover (add a case), or a case names a tool that no longer exists').toEqual(covered);
    });

    // flush's `file` filters the dirty classes it writes back: make one dirty, so a flush that
    // honoured a hostile filter would have something to write.
    await uat.step('a dirty method in the live image (something for flush to write back)', async () => {
      const r = await a.call('save_method', { class: 'Proj', selector: 'uatDirty', body: '1' });
      expect(r.isError, r.text).not.toBe(true);
    }, SLOW);
    const before = await snapshot(out.dir);
    for (const t of pathTools) {
      const ext = t.ext ?? 'bt';
      const target = t.kind === 'file' ? `${t.writes ? 'created' : 'secret'}.${ext}` : '';
      const escapes: Array<[string, string]> = [
        ['a ../ path', t.kind === 'file' ? `../outside/${target}` : '../outside'],
        ['an absolute path outside the project', t.kind === 'file' ? join(out.dir, target) : out.dir],
        ['a path through a symlink to outside', t.kind === 'file' ? `src/link/${target}` : 'src/link'],
        ...(WIN ? [] : [['a dangling symlink inside the project', t.kind === 'file' ? `dangling.${ext}` : 'dangling_dir'] as [string, string]]),
      ];
      for (const [what, path] of escapes) {
        await uat.step(`${t.name}: ${what} (${path}) is refused`, async () => {
          const r = await a.call(t.name, { ...t.extra, [t.arg]: path }, 60_000);
          const text = r.text;
          const noop = t.noopOk && r.isError !== true && /"flushed":\s*0\b/.test(text);
          if (!noop) expect(r.isError, `${t.name} ${t.arg}=${path} was not refused:\n${text}`).toBe(true);
          expect(text, `${t.name} answered with the sentinel's content (a read outside the project)`).not.toContain(MARKER);
        }, SLOW);
      }
    }

    if (pathTools.some((t) => t.name === 'change_file')) {
      await uat.step('text files inside the project are read and changed (so the refusals were about the path)', async () => {
        const made = await a.call('change_file', { path: 'inside.md', new_text: 'inside\n' });
        expect(made.isError, made.text).not.toBe(true);
        const read = await a.call('read_file', { path: 'inside.md' });
        expect(read.isError, read.text).not.toBe(true);
        expect(read.text).toContain('inside');
      });
      await uat.step('a flush of everything writes the one inside, and nothing that was refused', async () => {
        const r = await a.call('flush', {});
        expect(r.isError, r.text).not.toBe(true);
        expect(await readFile(join(project, 'inside.md'), 'utf8')).toBe('inside\n');
        projectBefore.push('inside.md');
        projectBefore.sort();
      }, SLOW);
    }

    await uat.step('nothing outside the project was created, changed or read', async () => {
      expect(await snapshot(out.dir), 'the sentinel directory changed').toEqual(before);
      for (const f of ['created.md', 'missing.md']) expect(existsSync(join(out.dir, f)), `${f} was created outside the project`).toBe(false);
      for (const f of ['created.bt', 'missing.bt', 'missing_dir']) expect(existsSync(join(out.dir, f)), `${f} was created outside the project`).toBe(false);
      expect(await readFile(join(out.dir, 'secret.bt'), 'utf8')).toContain(MARKER);
    });
    await uat.step('the project is unchanged too', async () => {
      expect(await listFiles(project, ['_build'])).toEqual(projectBefore);
    });
  } finally {
    await agent?.close();
    await stopWorkspace(uat, project);
  }
});

test('MCP started in a directory with no project marker (the home directory) refuses to serve file tools', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.privateEpmdForAll();
  const home = uat.env.home;
  const sibling = join(home, 'notes.bt');
  await writeFile(sibling, `// ${MARKER}\nObject subclass: UatNotes\n`);
  const before = await homeSnapshot(home);

  try {
    await uat.step('beamtalk-mcp --start in the home directory refuses: no project to confine file tools to', async () => {
      const err = await RawMcp.connect(uat, home).then(
        async (agent) => {
          await agent.close();
          return undefined;
        },
        (e: Error) => e,
      );
      expect(err, 'the server came up in a directory with no project marker, so its file tools are not confined').toBeDefined();
      expect(err!.message).toMatch(/no beamtalk project found/);
    }, SLOW);
    await uat.step('nothing in the home directory was created or changed', async () => {
      expect(await homeSnapshot(home)).toEqual(before);
    });
  } finally {
    await stopWorkspace(uat, home);
  }
});
