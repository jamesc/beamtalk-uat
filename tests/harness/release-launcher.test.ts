// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5383: the .cmd launcher must receive an `rpc`/`eval` expression unchanged
// (cmd.exe expands %VAR% and treats & | ^ < > as syntax), and setPackageVersion
// must edit `[package]`, not the first `version` key in the file.

import { expect, test } from '@playwright/test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../lib/proc.ts';
import { launcherCommand, launcherFor, setPackageVersion } from '../../lib/release.ts';

// Every cmd.exe metacharacter, a variable that exists, quotes, and a trailing backslash.
const NASTY = [
  'Counter %PATH% & | ^ < > ( ) ! "q" new',
  'C:\\dir with space\\',
  '50%',
  'a^b^^c',
  'say "hi" & echo pwned > out.txt',
];

test('a Windows launcher line escapes every cmd.exe metacharacter and is passed verbatim', () => {
  const inv = launcherFor('C:\\rel', 'svc', 'win32');
  const c = launcherCommand(inv, ['rpc', ...NASTY]);
  expect(c.cmd).toBe('cmd.exe');
  expect(c.windowsVerbatimArguments).toBe(true);
  expect(c.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
  const quotedPath = `"${inv.path}" `;
  expect(c.args[3]!.startsWith(`"${quotedPath}`)).toBe(true); // the path is really quoted: it may hold a space
  const line = c.args[3]!.slice(1 + quotedPath.length, -1); // the args, inside the outer quotes cmd /s strips
  // After stripping each ^-escape, no bare metacharacter may remain.
  expect(line.replace(/\^./g, '')).not.toMatch(/[()%!"<>&|^]/);
  // And the escapes are what cmd.exe un-escapes back to the original text.
  const unescaped = line.replace(/\^(.)/g, '$1');
  expect(unescaped).toContain('"Counter %PATH% & | ^ < > ( ) ! \\"q\\" new"');
});

test('a POSIX launcher is run directly with its args untouched', () => {
  const inv = launcherFor('/opt/rel', 'svc', 'linux');
  expect(launcherCommand(inv, ['rpc', ...NASTY])).toEqual({ cmd: inv.path, args: ['rpc', ...NASTY] });
});

test('the argv reaches the launcher unchanged (the real shell on this platform)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat launcher-'));
  try {
    const dump = join(dir, 'argdump.js');
    await writeFile(dump, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    await mkdir(join(dir, 'bin'), { recursive: true });
    const win = process.platform === 'win32';
    const inv = launcherFor(dir, 'svc', process.platform);
    const node = process.execPath;
    if (win) await writeFile(inv.path, `@"${node}" "${dump}" %*\r\n`);
    else {
      await writeFile(inv.path, `#!/bin/sh\nexec "${node}" "${dump}" "$@"\n`);
      await chmod(inv.path, 0o755);
    }
    const args = ['rpc', ...NASTY];
    const c = launcherCommand(inv, args);
    const r = await run(c.cmd, c.args, { cwd: dir, timeoutMs: 30_000, windowsVerbatimArguments: c.windowsVerbatimArguments });
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual(args);
    await expect(readFile(join(dir, 'out.txt'))).rejects.toThrow(); // the `>` was not a redirect
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('setPackageVersion edits [package], not an earlier version key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-pkg2-'));
  try {
    const toml = '# lead\n[tool]\nversion = "9.9.9"\n\n[package] # the package\nname = "x"\nversion = "1.0.0"\n\n[dependencies]\nversion = "7.7.7"\n';
    await writeFile(join(dir, 'beamtalk.toml'), toml);
    await setPackageVersion(dir, '1.1.0');
    expect(await readFile(join(dir, 'beamtalk.toml'), 'utf8')).toBe(toml.replace('name = "x"\nversion = "1.0.0"', 'name = "x"\nversion = "1.1.0"'));
    // A version key only outside [package] is an error, not a silent edit elsewhere.
    await writeFile(join(dir, 'beamtalk.toml'), '[tool]\nversion = "9.9.9"\n[package]\nname = "x"\n');
    await expect(setPackageVersion(dir, '1.1.0')).rejects.toThrow(/no \[package\] version/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('setPackageVersion is not cut short by a multi-line array in [package]', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-pkg3-'));
  try {
    await writeFile(join(dir, 'beamtalk.toml'), '[package]\nname = "x"\nkeywords = [\n  ["a"],\n]\nversion = "1.0.0"\n');
    await setPackageVersion(dir, '2.0.0');
    expect(await readFile(join(dir, 'beamtalk.toml'), 'utf8')).toContain('\nversion = "2.0.0"\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
