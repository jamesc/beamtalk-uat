// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Layer 1: `beamtalk ide` (BT-7276, docs/beamtalk-tooling.md): its flags, its usage errors, and
// every way it stops before there is an IDE to start: none on this computer, none in the named
// folder, no such workspace, sign-in set up. Then it must start nothing. What it does with an IDE
// needs a download (or an archive that edge does not publish), so it is not tested here.
//
// Releases before 0.12.0 do not have the command (schemas/cli-commands.ts CLI_COMMANDS_SINCE):
// against one, each test checks just that.

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { documentedCommands } from '../../lib/cli-help.ts';
import { expect, scaffold, snapshot, test, writeSource, type RunResult, type Uat } from '../../lib/index.ts';
import { candidateVersion } from '../../lib/version.ts';
import { hostTarget } from '../../lib/targets.ts';

const TAGS = { tag: ['@max-otp', '@fast'] };

/** Whether this version has `ide`; one that does not must refuse it as an unknown command. */
async function hasIde(uat: Uat): Promise<boolean> {
  if (documentedCommands(uat.toolchain.version).includes('ide')) return true;
  await uat.step(`beamtalk ide is no command of ${uat.toolchain.version}`, async () => {
    const r = await uat.bt(['ide', '--help']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unrecognized subcommand 'ide'");
  });
  return false;
}

/** Run `beamtalk ide` where it cannot start: exit 1, nothing on stdout, no workspace, the project untouched. */
async function refused(uat: Uat, dir: string, args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  const before = await snapshot(dir);
  const r = await uat.bt(['ide', '--no-browser', ...args], { cwd: dir, env });
  expect(r.code, r.stdout + r.stderr).toBe(1);
  expect(r.stdout).toBe('');
  expect(await snapshot(dir), 'the project is untouched').toEqual(before);
  expect((await uat.bt(['workspace', 'list'], { cwd: dir })).stdout, 'no workspace was created or started').toContain('No workspaces found');
  return r;
}

test('ide --help prints usage on stdout, with -v too', TAGS, async ({ uat }) => {
  if (!(await hasIde(uat))) return;
  for (const args of [['ide', '--help'], ['ide', '-v', '--help']]) {
    await uat.step(`beamtalk ${args.join(' ')}`, async () => {
      const r = await uat.bt(args);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/Usage: beamtalk(\.exe)? ide/);
      for (const o of ['--port <PORT>', '--no-browser', '--workspace <WORKSPACE>', '--ide-dir <DIR>', '--download', '-v, --verbose']) expect(r.stdout).toContain(o);
      expect(r.stderr).toBe('');
    });
  }
});

test('ide usage errors exit 2 with the message on stderr and nothing on stdout', TAGS, async ({ uat }) => {
  if (!(await hasIde(uat))) return;
  for (const [args, message] of [
    [['--port', 'abc'], "invalid value 'abc' for '--port <PORT>'"],
    [['--port', '70000'], "invalid value '70000' for '--port <PORT>'"],
    [['--bogus'], "unexpected argument '--bogus'"],
    [['extra'], "unexpected argument 'extra'"],
  ] as const) {
    await uat.step(`beamtalk ide ${args.join(' ')}`, async () => {
      const r = await uat.bt(['ide', ...args]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(message);
      expect(r.stdout).toBe('');
    });
  }
});

test('ide without an IDE on this computer says where to get one, exits 1 and starts nothing', TAGS, async ({ uat }) => {
  if (!(await hasIde(uat))) return;
  const dir = await scaffold(uat, 'p');
  const version = candidateVersion(uat.toolchain.version);
  // Only a release and a nightly have a published IDE (docs/beamtalk-tooling.md), none for Windows.
  const published = !version.includes('-') || version.includes('-nightly+');
  await uat.step('beamtalk ide, with no terminal to ask on', async () => {
    const { stderr } = await refused(uat, dir, []);
    if (!published) {
      expect(stderr).toContain(`no IDE is published for Beamtalk ${version}`);
      expect(stderr).toContain('--ide-dir');
    } else if (hostTarget() === 'windows-x86_64') {
      expect(stderr).toContain('no IDE archive is published for Windows');
      expect(stderr).toContain('desktop app');
    } else {
      expect(stderr).toContain(`the IDE for Beamtalk ${version} isn't on this computer yet`);
      expect(stderr).toContain('beamtalk ide --download');
      expect(stderr).toMatch(new RegExp(`https://github\\.com/jamesc/beamtalk/releases/download/\\S+-${hostTarget()}\\.tar\\.gz`));
    }
  });
});

test('ide refuses a folder with no IDE and an unknown workspace: exit 1, named on stderr, nothing started', TAGS, async ({ uat }) => {
  if (!(await hasIde(uat))) return;
  const dir = await scaffold(uat, 'p');
  const empty = join(uat.env.work, 'no-ide-here');
  await mkdir(empty);
  await uat.step('--ide-dir with a folder that holds no IDE', async () => {
    expect((await refused(uat, dir, ['--ide-dir', empty])).stderr).toMatch(/there is no built IDE in .*no-ide-here/);
  });
  await uat.step('BEAMTALK_IDE_DIR does the same', async () => {
    expect((await refused(uat, dir, [], { BEAMTALK_IDE_DIR: empty })).stderr).toMatch(/there is no built IDE in .*no-ide-here/);
  });
  await uat.step('--workspace with a name that no workspace has', async () => {
    const { stderr } = await refused(uat, dir, ['--workspace', 'nowhere']);
    expect(stderr).toContain("there is no workspace 'nowhere'");
    expect(stderr, 'it says how to find one').toContain('beamtalk workspace list');
  });
});

test('ide refuses to start when sign-in (OIDC) is set up', TAGS, async ({ uat }) => {
  if (!(await hasIde(uat))) return;
  const dir = await scaffold(uat, 'p');
  await uat.step('beamtalk ide with an [oidc] table in ~/.beamtalk/ide.toml', async () => {
    await writeSource(uat.env.home, '.beamtalk/ide.toml', '[oidc]\nissuer = "https://idp.example.com"\nclient_id = "beamtalk-ide"\n');
    const { stderr } = await refused(uat, dir, []);
    expect(stderr).toContain('set up for sign-in');
    expect(stderr, 'it names the file').toContain('ide.toml');
  });
});
