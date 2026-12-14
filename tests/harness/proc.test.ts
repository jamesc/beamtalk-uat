// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Tests of proc.ts / env.ts. Each guards a failure the gate would otherwise miss:
// a grandchild surviving teardown, a hung step, two tests sharing a port or node.

import { expect, test } from '@playwright/test';
import { UatEnv, allocatePort } from '../../lib/env.ts';
import {
  Proc,
  Transcript,
  descendantsOf,
  epmdExecutable,
  epmdNames,
  findEpmdUnder,
  findOnPath,
  isAlive,
  killTree,
  listProcesses,
  mentions,
  parseEpmdNames,
  run,
  sleep,
  withHangGuard,
} from '../../lib/proc.ts';
import { copyFile, mkdir, mkdtemp, symlink, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const node = process.execPath;
// Parent that starts a grandchild, prints the grandchild's pid, then idles.
const PARENT = `
const { spawn } = require('node:child_process');
const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
console.log('GRANDCHILD ' + kid.pid);
setInterval(()=>{},1000);
`;

test('killTree kills grandchildren, not just the direct child', async () => {
  const p = await Proc.spawn(node, ['-e', PARENT]);
  const [, gc] = (await p.waitForOutput(/GRANDCHILD (\d+)/)).map(Number) as [number, number];
  expect(isAlive(gc)).toBe(true);
  await p.stop();
  await sleep(200);
  expect(p.exited).toBe(true);
  expect(isAlive(gc), 'grandchild survived killTree').toBe(false);
});

test('descendantsOf finds nested children', async () => {
  const p = await Proc.spawn(node, ['-e', PARENT]);
  const [, gc] = (await p.waitForOutput(/GRANDCHILD (\d+)/)).map(Number) as [number, number];
  const kids = descendantsOf(p.pid!, await listProcesses()).map((k) => k.pid);
  expect(kids).toContain(gc);
  await p.stop();
});

test('run() times out, kills the tree and says so', async () => {
  const r = await run(node, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 400 });
  expect(r.timedOut).toBe(true);
});

test('run() captures streams and exit code separately', async () => {
  const r = await run(node, ['-e', 'console.log("out"); console.error("err"); process.exit(3)']);
  expect(r).toMatchObject({ code: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
});

test('readiness: waitForOutput times out with the output tail, and fails fast on early exit', async () => {
  const slow = await Proc.spawn(node, ['-e', 'console.log("booting"); setInterval(()=>{},1000)']);
  await expect(slow.waitForOutput(/READY/, 500)).rejects.toThrow(/no output matching.*within 500ms[\s\S]*booting/);
  await slow.stop();
  const dead = await Proc.spawn(node, ['-e', 'console.log("bye")']);
  await expect(dead.waitForOutput(/READY/, 5_000)).rejects.toThrow(/exited \(code 0\) before output matched/);
});

test('readiness: waitForPort sees a listener', async () => {
  const port = await allocatePort();
  const p = await Proc.spawn(node, ['-e', `require('net').createServer().listen(${port},'127.0.0.1');console.log('up')`]);
  await p.waitForPort(port, '127.0.0.1', 10_000);
  await p.stop();
});

test('the hang guard names the step and the limit', async () => {
  await expect(withHangGuard('rpc', 300, () => new Promise(() => {}))).rejects.toThrow('step `rpc` exceeded 0s (hang guard)');
  await expect(withHangGuard('rpc', 1500, () => new Promise(() => {}))).rejects.toThrow('step `rpc` exceeded 2s');
  await expect(withHangGuard('quick', 1000, async () => 7)).resolves.toBe(7);
});

test('transcripts: one numbered file per step with command, output and exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-tx-'));
  const t = new Transcript(dir);
  await t.beginStep('first step');
  await run(node, ['-e', 'console.log("hello")'], { transcript: t });
  await t.beginStep('second: with/odd chars');
  await run(node, ['-e', 'process.exit(2)'], { transcript: t });
  const files = (await readdir(dir)).sort();
  expect(files).toEqual(['01-first-step.log', '02-second-with-odd-chars.log']);
  const first = await readFile(join(dir, files[0]!), 'utf8');
  expect(first).toContain('hello');
  expect(first).toContain('[exit] code=0');
  expect(await readFile(join(dir, files[1]!), 'utf8')).toContain('[exit] code=2');
});

test('parseEpmdNames', () => {
  const out = 'epmd: up and running on port 4369 with data:\nname u1_n1 at port 40001\nname other at port 40002\n';
  expect(parseEpmdNames(out)).toEqual(['u1_n1', 'other']);
  expect(parseEpmdNames('epmd: Cannot connect to local epmd')).toEqual([]);
});

test.describe('env isolation', () => {
  test('HOME/USERPROFILE are private and runner secrets are stripped', async () => {
    process.env.GH_TOKEN = 'secret';
    process.env.BEAMTALK_SOMETHING = '1';
    process.env.RELEASE_COOKIE = 'c';
    process.env.ERL_AFLAGS = '-x';
    const env = await UatEnv.create();
    try {
      const c = env.childEnv();
      expect(c.HOME).toBe(env.home);
      expect(c.USERPROFILE).toBe(env.home);
      expect(c.HOME).not.toBe(process.env.HOME);
      for (const k of ['GH_TOKEN', 'BEAMTALK_SOMETHING', 'RELEASE_COOKIE', 'ERL_AFLAGS']) expect(c[k], k).toBeUndefined();
      expect(env.childEnv({ RELEASE_COOKIE: 'explicit' }).RELEASE_COOKIE).toBe('explicit');
    } finally {
      await env.dispose();
      for (const k of ['GH_TOKEN', 'BEAMTALK_SOMETHING', 'RELEASE_COOKIE', 'ERL_AFLAGS']) delete process.env[k];
    }
  });

  test('addToPath puts directories first on every later child PATH, the latest call first (BT-5636)', async () => {
    const env = await UatEnv.create({ bin: join('/opt', 'bt', 'bin', 'beamtalk') });
    try {
      const path = () => {
        const c = env.childEnv();
        return c[Object.keys(c).find((k) => k.toUpperCase() === 'PATH')!]!.split(delimiter);
      };
      env.addToPath(join('/h', '.asdf', 'shims'));
      expect(path().slice(0, 2)).toEqual([join('/h', '.asdf', 'shims'), join('/opt', 'bt', 'bin')]);
      env.addToPath('/a', '/b');
      expect(path().slice(0, 4)).toEqual(['/a', '/b', join('/h', '.asdf', 'shims'), join('/opt', 'bt', 'bin')]);
    } finally {
      await env.dispose();
    }
  });

  test("setup-beam's INSTALL_DIR_FOR_OTP never reaches a child: the documented OTP installer would install there (BT-6203)", async () => {
    const saved = process.env.INSTALL_DIR_FOR_OTP;
    process.env.INSTALL_DIR_FOR_OTP = 'D:\\a\\_temp\\.setup-beam\\otp'; // what erlef/setup-beam exports
    const env = await UatEnv.create();
    try {
      expect(env.childEnv().INSTALL_DIR_FOR_OTP).toBeUndefined();
      process.env.Install_Dir_For_Otp = 'x'; // Windows names are case-insensitive
      try {
        expect(Object.keys(env.childEnv()).filter((k) => /^install_dir_for_otp$/i.test(k))).toEqual([]);
      } finally {
        delete process.env.Install_Dir_For_Otp;
      }
    } finally {
      if (saved === undefined) delete process.env.INSTALL_DIR_FOR_OTP;
      else process.env.INSTALL_DIR_FOR_OTP = saved;
      await env.dispose();
    }
  });

  test('a forced-colour setting from the runner never reaches the toolchain; NO_COLOR does (BT-5634)', async () => {
    const saved = { FORCE_COLOR: process.env.FORCE_COLOR, CLICOLOR_FORCE: process.env.CLICOLOR_FORCE };
    process.env.FORCE_COLOR = '1'; // what Playwright's worker sets
    process.env.CLICOLOR_FORCE = '1';
    const env = await UatEnv.create();
    try {
      const c = env.childEnv();
      expect(c.FORCE_COLOR).toBeUndefined();
      expect(c.CLICOLOR_FORCE).toBeUndefined();
      expect(c.NO_COLOR).toBe('1');
      // A test that wants colour can still ask for it explicitly.
      expect(env.childEnv({ FORCE_COLOR: '3' }).FORCE_COLOR).toBe('3');
      // Windows names are case-insensitive: any casing is stripped (as BEAMTALK_ and npm_ are).
      process.env.Force_Color = '1';
      try {
        expect(Object.keys(env.childEnv()).filter((k) => /^force_color$/i.test(k))).toEqual([]);
      } finally {
        delete process.env.Force_Color;
      }
    } finally {
      await env.dispose();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('ports, node names and cookies never repeat across tests', async () => {
    const [a, b] = await Promise.all([UatEnv.create(), UatEnv.create()]);
    try {
      expect(a.id).not.toBe(b.id);
      const ports = await Promise.all(Array.from({ length: 40 }, () => allocatePort()));
      expect(new Set(ports).size).toBe(40);
      const names = [a.nodeName(), a.nodeName(), b.nodeName(), b.nodeName('Web Node')];
      expect(new Set(names).size).toBe(4);
      for (const n of names) expect(n).toMatch(/^[a-z0-9_]+$/);
      expect(new Set([a.cookie(), a.cookie(), b.cookie()]).size).toBe(3);
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  test('the toolchain bin dir is first on PATH', async () => {
    const env = await UatEnv.create({ bin: join('/opt', 'bt', 'bin', 'beamtalk') });
    try {
      const key = Object.keys(env.childEnv()).find((k) => k.toUpperCase() === 'PATH')!;
      expect(env.childEnv()[key]!.startsWith(join('/opt', 'bt', 'bin'))).toBe(true);
    } finally {
      await env.dispose();
    }
  });
});

// ── Windows path matching and locating epmd (BT-5311) ──────────────────────

test('leak scans match a sandbox path case-insensitively on Windows only', () => {
  const cmd = 'c:\\users\\runneradmin\\appdata\\local\\temp\\btuat-ab\\work\\deploy\\erts-16.4\\bin\\epmd.exe -daemon';
  const root = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\btuat-ab';
  expect(mentions(cmd, [root], 'win32')).toBe(true);
  expect(mentions(cmd.replace(/\\/g, '/'), [root], 'win32')).toBe(true);
  expect(mentions(cmd, ['C:\\Users\\runneradmin\\AppData\\Local\\Temp\\btuat-cd'], 'win32')).toBe(false);
  expect(mentions('/tmp/BTUAT-x/bin/beam', ['/tmp/btuat-x'], 'linux')).toBe(false);
  expect(mentions('/tmp/btuat-x/bin/beam', ['/tmp/btuat-x'], 'linux')).toBe(true);
  expect(mentions('anything', [''], 'linux')).toBe(false);
});

test('epmd is found on PATH, or under an OTP root (Windows keeps it in erts-<vsn>/bin)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'btuat-otp-'));
  try {
    const exe = process.platform === 'win32' ? 'epmd.exe' : 'epmd';
    for (const d of ['erts-9.3/bin', 'erts-16.4.0.8/bin', 'erts-16.10/bin', 'bin']) await mkdir(join(root, d), { recursive: true });
    for (const d of ['erts-9.3/bin', 'erts-16.4.0.8/bin', 'erts-16.10/bin']) await writeFile(join(root, d, exe), '');
    // Not on PATH (only <root>/bin is, which has no epmd): the newest ERTS wins.
    expect(findOnPath('epmd', join(root, 'bin'))).toBeUndefined();
    expect(findEpmdUnder(root)).toBe(join(root, 'erts-16.10', 'bin', exe));
    expect(findOnPath('epmd', ['', join(root, 'bin'), join(root, 'erts-9.3', 'bin')].join(process.platform === 'win32' ? ';' : ':'))).toBe(
      join(root, 'erts-9.3', 'bin', exe),
    );
    expect(findEpmdUnder(join(root, 'nope'))).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── epmd that is present but fails (BT-5384) ────────────────────────────────

test('epmdNames reports an epmd whose `-names` fails as could-not-check, not as no registrations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-epmd-'));
  try {
    // `node -names` is a bad option: a real executable named epmd that exits non-zero.
    const exe = join(dir, process.platform === 'win32' ? 'epmd.exe' : 'epmd');
    if (process.platform === 'win32') await copyFile(node, exe);
    else await symlink(node, exe);
    const found = await epmdNames({ PATH: dir });
    expect(found.missing, found.raw).toBe(true);
    expect(found.names).toEqual([]);
    expect(found.raw).toMatch(/bad option/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('epmdNames treats "no epmd daemon running" as clean: nothing can be registered', async () => {
  // POSIX only: the fake is a shell script, which execFile cannot launch on Windows.
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(join(tmpdir(), 'btuat-epmd-'));
  try {
    // What the real epmd prints, and how it exits, when no daemon runs on the port.
    const exe = join(dir, 'epmd');
    await writeFile(exe, '#!/bin/sh\necho "epmd: Cannot connect to local epmd" >&2\nexit 1\n', { mode: 0o755 });
    const found = await epmdNames({ PATH: dir });
    expect(found.missing, found.raw).toBeFalsy();
    expect(found.names).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── epmd behind a version manager's shim (BT-5654) ──────────────────────────

/**
 * A fake asdf: `<data>/shims/{erl,epmd}` pick the erlang version from the `.tool-versions`
 * nearest the working directory, else `$HOME/.tool-versions`, as asdf does, and fail with
 * asdf's message when that version is not installed. One version (29.9) is installed, and its
 * `epmd` reports `leaked_n1` registered. HOME selects 29.9 (`asdf set -u`); `project` is a
 * directory whose own `.tool-versions` names a version that is not installed, as the uat
 * checkout's does on a J1 runner.
 */
async function fakeAsdf(root: string): Promise<{ env: NodeJS.ProcessEnv; project: string; realEpmd: string }> {
  const home = join(root, 'home');
  const data = join(home, '.asdf');
  const otp = join(data, 'installs', 'erlang', '29.9');
  const shims = join(data, 'shims');
  const project = join(root, 'project');
  for (const d of [shims, join(otp, 'bin'), join(otp, 'erts-16.0', 'bin'), project]) await mkdir(d, { recursive: true });
  await writeFile(join(home, '.tool-versions'), 'erlang 29.9\n');
  await writeFile(join(project, '.tool-versions'), 'erlang 1.0\n');
  const shim = [
    '#!/bin/sh',
    'cmd=$(basename "$0"); v=; d=$PWD',
    'while :; do',
    '  if [ -f "$d/.tool-versions" ]; then v=$(sed -n "s/^erlang //p" "$d/.tool-versions"); break; fi',
    '  [ "$d" = / ] && break; d=$(dirname "$d")',
    'done',
    '[ -z "$v" ] && [ -f "$HOME/.tool-versions" ] && v=$(sed -n "s/^erlang //p" "$HOME/.tool-versions")',
    'real="$ASDF_DATA_DIR/installs/erlang/$v/bin/$cmd"',
    '[ -n "$v" ] && [ -x "$real" ] && exec "$real" "$@"',
    'echo "No version is set for command $cmd" >&2',
    'exit 126',
    '',
  ].join('\n');
  const epmd = '#!/bin/sh\nprintf "epmd: up and running on port 4369 with data:\\nname leaked_n1 at port 40001\\n"\n';
  for (const cmd of ['erl', 'epmd']) await writeFile(join(shims, cmd), shim, { mode: 0o755 });
  await writeFile(join(otp, 'bin', 'erl'), `#!/bin/sh\nprintf '%s' '${otp}'\n`, { mode: 0o755 });
  await writeFile(join(otp, 'bin', 'epmd'), epmd, { mode: 0o755 });
  const realEpmd = join(otp, 'erts-16.0', 'bin', 'epmd');
  await writeFile(realEpmd, epmd, { mode: 0o755 });
  return { env: { PATH: `${shims}:/usr/bin:/bin`, HOME: home, ASDF_DATA_DIR: data }, project, realEpmd };
}

test('epmd behind an asdf shim is found from a cwd whose .tool-versions names another version, and still reports a leak (BT-5654)', async () => {
  // POSIX only: the fakes are shell scripts, which execFile cannot launch on Windows.
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'btuat-asdf-'));
  const cwd = process.cwd();
  try {
    const { env, project, realEpmd } = await fakeAsdf(root);
    // The harness runs from a checkout with its own .tool-versions (J1's red on linux).
    process.chdir(project);
    // The real epmd under the OTP root that `erl` reports, not the shim.
    expect(await epmdExecutable(env)).toBe(realEpmd);
    const found = await epmdNames(env);
    expect(found.missing, found.raw).toBeFalsy();
    // Strength: a node still registered is still found (the sweep then reports it as a leak).
    expect(found.names).toEqual(['leaked_n1']);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test('an asdf shim with no version selected anywhere is could-not-check, never clean (BT-5654)', async () => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'btuat-asdf-'));
  const cwd = process.cwd();
  try {
    const { env, project } = await fakeAsdf(root);
    await rm(join(env.HOME!, '.tool-versions'));
    process.chdir(project);
    const found = await epmdNames(env);
    expect(found.missing, found.raw).toBe(true);
    expect(found.raw).toMatch(/No version is set for command epmd/);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});
