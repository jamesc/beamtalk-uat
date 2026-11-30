// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The J4 helpers that need no toolchain: reading `rpc`'s printed Erlang terms, the
// launcher per platform, `beamtalk release`'s report, the TLS option file, and the
// fixture edits (BT-5311).

import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErlTermError, parseErlTerm } from '../../lib/erlterm.ts';
import { launcherFor, parseBuiltRelease, setPackageVersion } from '../../lib/release.ts';
import { erlString, renderSslDistOptfile } from '../../lib/tls.ts';
import { ReleaseInfo } from '../../schemas/index.ts';

// Verbatim from `bin/hello_release rpc "Beamtalk releaseInfo"` against edge (0.6.0-edge+4ca00b3).
const RELEASE_INFO = `#{otp_release => <<"28-16.4.0.8">>,
  beamtalk_version => <<"0.6.0-dev+4ca00b3">>,release => <<"hello_release">>,
  apps =>
      [#{name => <<"cowlib">>,vsn => <<"2.13.0">>},
       #{name => <<"beamtalk_runtime">>,vsn => <<"0.6.0-dev+4ca00b3">>},
       #{name => <<"hello_release">>,vsn => <<"0.1.0">>}],
  built_at => <<"2026-11-30T15:36:40Z">>,erts_version => <<"16.4.0.8">>,
  include_erts => true,platform => <<"linux/x86_64">>,
  release_version => <<"0.1.0">>,
  required_otp => #{max => 30,min => 28},
  schema => 1}
`;

test('rpc releaseInfo output parses and satisfies the ReleaseInfo contract', () => {
  const info = ReleaseInfo.parse(parseErlTerm(RELEASE_INFO.trim()));
  expect(info.release).toBe('hello_release');
  expect(info.include_erts).toBe(true);
  expect(info.required_otp).toEqual({ min: 28, max: 30 });
  expect(info.apps).toContainEqual({ name: 'hello_release', vsn: '0.1.0' });
});

test('the ReleaseInfo contract rejects a drifted shape', () => {
  const v = parseErlTerm(RELEASE_INFO.trim()) as Record<string, unknown>;
  expect(() => ReleaseInfo.parse({ ...v, include_erts: 'true' })).toThrow();
  expect(() => ReleaseInfo.parse({ ...v, platform: 'linux-x86_64' })).toThrow();
  expect(() => ReleaseInfo.parse({ ...v, required_otp: { min: 30, max: 28 } })).toThrow();
  expect(() => ReleaseInfo.parse({ ...v, apps: [] })).toThrow();
  const { schema: _drop, ...noSchema } = v;
  expect(() => ReleaseInfo.parse(noSchema)).toThrow();
});

test('the Erlang term reader covers what ~p prints', () => {
  expect(parseErlTerm('{beamtalk_string,<<"0.6.0">>}')).toEqual({ tuple: ['beamtalk_string', '0.6.0'] });
  expect(parseErlTerm("{beamtalk_object,'Counter',bt@hello@counter,<10032.456.0>}")).toEqual({
    tuple: ['beamtalk_object', 'Counter', 'bt@hello@counter', '<10032.456.0>'],
  });
  expect(parseErlTerm('[1, -2, 3.5, 16#ff, "ab\\ncd", false, []]')).toEqual([1, -2, 3.5, 255, 'ab\ncd', false, []]);
  expect(parseErlTerm('<<"long "\n   "binary">>')).toBe('long binary');
  expect(parseErlTerm('<<104,105>>')).toBe('hi');
  expect(parseErlTerm('<<"caf\\x{e9}">>')).toBe('café');
  expect(parseErlTerm('<<"/home/zoë/λ"/utf8>>')).toBe('/home/zoë/λ'); // how ~p prints non-Latin-1 text
  expect(parseErlTerm('#{}')).toEqual({});
  expect(parseErlTerm('#Ref<0.1.2.3>')).toBe('#Ref<0.1.2.3>');
  expect(parseErlTerm('ok.')).toBe('ok');
});

test('the Erlang term reader refuses what it cannot read faithfully', () => {
  for (const bad of ['{a,', '#{a => 1, a => 2}', '[a|b]', 'ok trailing', '<<"x"', '#{{a} => 1}', 'Error']) {
    expect(() => parseErlTerm(bad), bad).toThrow(ErlTermError);
  }
});

test('the launcher is bin/<name> on POSIX and bin/<name>.cmd through cmd.exe on Windows', () => {
  const posix = launcherFor('/opt/rel', 'svc', 'linux');
  expect(posix).toEqual({ path: join('/opt/rel', 'bin', 'svc'), cmd: join('/opt/rel', 'bin', 'svc'), prefix: [] });
  const win = launcherFor('C:\\rel', 'svc', 'win32');
  expect(win.path).toBe(join('C:\\rel', 'bin', 'svc.cmd'));
  expect(win.cmd).toBe('cmd.exe');
  expect(win.prefix).toEqual(['/d', '/c', win.path]);
});

test('beamtalk release output names the release, its directory and its tarball', () => {
  // Verbatim shapes from edge on Linux and nightly on Windows.
  const linux = `Writing provenance/shape manifests...
Building tarball...
Built release hello_release-0.1.0 (with ERTS 16.4.0.8, linux/x86_64).
  → /tmp/x/hello_release/_build/release/hello_release-0.1.0
  → /tmp/x/hello_release/_build/release/hello_release-0.1.0.tar.gz  (39.2 MB)

Run it: /tmp/x/hello_release/_build/release/hello_release-0.1.0/bin/hello_release foreground
`;
  expect(parseBuiltRelease(linux)).toEqual({
    name: 'hello_release',
    vsn: '0.1.0',
    dir: '/tmp/x/hello_release/_build/release/hello_release-0.1.0',
    tarball: '/tmp/x/hello_release/_build/release/hello_release-0.1.0.tar.gz',
  });
  const win = `Built release hello_release-1.10.0 (with ERTS 16.4.0.8, windows/x86_64).\r
  → c:\\Users\\r\\Temp\\p\\_build\\release\\hello_release-1.10.0\r
  → C:\\Users\\r\\Temp\\p\\_build\\release\\hello_release-1.10.0.tar.gz  (51.7 MB)\r
`;
  const w = parseBuiltRelease(win);
  expect(w).toMatchObject({ name: 'hello_release', vsn: '1.10.0', dir: 'c:\\Users\\r\\Temp\\p\\_build\\release\\hello_release-1.10.0' });
  expect(w.tarball).toBe('C:\\Users\\r\\Temp\\p\\_build\\release\\hello_release-1.10.0.tar.gz');
  expect(() => parseBuiltRelease('error: nothing built\n')).toThrow(/Built release/);
});

test('the ssl_dist option file verifies peers on both sides and reads back as Erlang terms', () => {
  const text = renderSslDistOptfile({ ca: 'C:\\t\\ca.pem', cert: '/t/node "x".pem', key: '/t/node.key' });
  const v = parseErlTerm(text) as Array<{ tuple: [string, Array<{ tuple: [string, unknown] }>] }>;
  const side = (name: string) => Object.fromEntries(v.find((t) => t.tuple[0] === name)!.tuple[1].map((o) => o.tuple));
  for (const s of ['server', 'client']) {
    expect(side(s).verify, s).toBe('verify_peer');
    expect(side(s).cacertfile, s).toBe('C:/t/ca.pem');
    expect(side(s).certfile, s).toBe('/t/node "x".pem');
  }
  expect(side('server').fail_if_no_peer_cert).toBe(true);
  expect(erlString('a\\b"c')).toBe('"a/b\\"c"');
});

test('setPackageVersion rewrites [package] version and nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'btuat-pkg-'));
  try {
    await writeFile(join(dir, 'beamtalk.toml'), '[package]\nname = "x"\nversion = "1.0.0"\n\n[dependencies]\nfoo = { version = "2.0.0" }\n');
    await setPackageVersion(dir, '1.1.0');
    const t = await readFile(join(dir, 'beamtalk.toml'), 'utf8');
    expect(t).toContain('\nversion = "1.1.0"\n');
    expect(t).toContain('foo = { version = "2.0.0" }');
    await writeFile(join(dir, 'beamtalk.toml'), '[package]\nname = "x"\n');
    await expect(setPackageVersion(dir, '1.1.0')).rejects.toThrow(/no \[package\] version/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
