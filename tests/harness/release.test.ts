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
import { PrintStringError, parsePrintString, parseRpcResult } from '../../lib/printstring.ts';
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

// ── rpc prints Beamtalk print strings (BT-5377, beamtalk #5959) ─────────────

/** A String's print string, as the runtime spells it (ADR 0138, `escape_string_char/1`). */
const printString = (s: string) =>
  `"${[...s].map((c) => ({ '"': '""', '{': '\\{', '\\': '\\\\', '\r': '\\r', '\n': '\\n', '\t': '\\t', '\0': '\\0' })[c] ?? c).join('')}"`;

test('rpc output since BT-5377 reads as data: verbatim lines from nightly 0.6.0-nightly+fe5c138', () => {
  // injection.test.ts: `rpc "Echo echo: $(node${IFS}...)"` (run 46800323085, linux).
  expect(parseRpcResult('#("$(node$\\{IFS}/tmp/btuat-npn9Rh/marks/launcher.js)")\n')).toEqual(['$(node${IFS}/tmp/btuat-npn9Rh/marks/launcher.js)']);
  expect(parseRpcResult('#("ready")')).toEqual(['ready']);
  // j5-cluster.test.ts: `rpc "Farm whoami"` answers the node name, a Symbol.
  expect(parseRpcResult('#u3b1536_j5a1@localhost\n')).toBe('u3b1536_j5a1@localhost');
  // j4-releases.test.ts: `rpc "Counter spawn"` answers an actor's kind-headed label.
  expect(parseRpcResult('Actor(Counter, 0.450.0)\n')).toBe('Actor(Counter, 0.450.0)');
  // A plain Erlang result keeps the Erlang term format: releaseInfo's map still reads.
  expect(ReleaseInfo.parse(parseRpcResult(RELEASE_INFO)).release).toBe('hello_release');
  // The Erlang reader alone refuses these lines (the red on linux and macOS before this fix).
  expect(() => parseErlTerm('#("ready")')).toThrow(ErlTermError);
  expect(() => parseErlTerm('#u3b1536_j5a1@localhost')).toThrow(ErlTermError);
  // A node running a launcher from before BT-5377 still prints ~tp.
  expect(parseRpcResult('[{beamtalk_string,<<"ready">>}]')).toEqual([{ tuple: ['beamtalk_string', 'ready'] }]);
});

test('the print-string reader covers what rpc prints for a Beamtalk value', () => {
  expect(parsePrintString('"a""b\\\\c\\{d}\\n\\t\\r\\0"')).toBe('a"b\\c{d}\n\t\r\0');
  expect(parsePrintString('#active')).toBe('active');
  expect(parsePrintString('#(104, 105)')).toEqual([104, 105]); // a List, never the String "hi"
  expect(parsePrintString('#()')).toEqual([]);
  expect(parsePrintString('#[1, -2, 3.5, 1.0e20]')).toEqual([1, -2, 3.5, 1e20]);
  expect(parsePrintString('#(#(#up, #b1@localhost), #(#skew, #b1@localhost, #Silo, 2, 1))')).toEqual([
    ['up', 'b1@localhost'],
    ['skew', 'b1@localhost', 'Silo', 2, 1],
  ]);
  expect(parsePrintString('{1, #b, "c"}')).toEqual({ tuple: [1, 'b', 'c'] });
  expect(parsePrintString('#{#a => "x", "k" => #(1)}')).toEqual({ a: 'x', k: [1] });
  expect(parsePrintString('true')).toBe(true);
  expect(parsePrintString('false')).toBe(false);
  expect(parsePrintString('nil')).toBe('nil');
  expect(parsePrintString('Counter')).toBe('Counter');
  expect(parsePrintString('Integer class')).toBe('Integer class');
  expect(parsePrintString('#(Block/2, Set(1, 2))')).toEqual(['Block/2', 'Set(1, 2)']);
});

test("the print-string reader reads a quoted Symbol, #'...' with a doubled quote (BT-6247, BT-6258, BT-6259)", () => {
  // A node name has an @, so since beamtalk BT-6247 it prints quoted: j5-cluster's `rpc "Farm whoami"`.
  expect(parsePrintString("#'name@host'")).toBe('name@host');
  expect(parsePrintString("#'u3b1536_j5a1@localhost'")).toBe('u3b1536_j5a1@localhost');
  expect(parseRpcResult("#'name@host'\n")).toBe('name@host');
  expect(parsePrintString("#'it''s'")).toBe("it's"); // a doubled quote is one quote
  expect(parsePrintString("#''''")).toBe("'");
  expect(parsePrintString("#''")).toBe('');
  expect(parsePrintString("#'a, b'")).toBe('a, b'); // a delimiter inside the quotes does not end it
  expect(parsePrintString("#'a)b\"c'")).toBe('a)b"c');
  expect(parsePrintString("#(#'a@h', #b)")).toEqual(['a@h', 'b']);
  expect(parsePrintString("{#'x y', 1}")).toEqual({ tuple: ['x y', 1] });
  expect(parsePrintString("#{#'k@h' => #'v w'}")).toEqual({ 'k@h': 'v w' });
  // Strict: a quote that is not closed is not a Symbol.
  for (const bad of ["#'abc", "#'abc''", "#'", "#(#'a@h, #b)", "#'abc'x"]) {
    expect(() => parsePrintString(bad), bad).toThrow(PrintStringError);
  }
});

test('the print-string reader reads every spelling of beamtalk symbol_spelling_conformance.json', () => {
  // Copied by hand from runtime/apps/beamtalk_runtime/test/fixtures/symbol_spelling_conformance.json
  // of jamesc/beamtalk (the rule is symbol_literal/1 in beamtalk_primitive.erl): [name, spelling].
  // Inline so the harness test stays hermetic and uat vendors nothing from beamtalk. The two
  // spellings with a comma are the known gap, next test.
  const spellings: [string, string][] = [
    ['foo', '#foo'], ['foo_bar1', '#foo_bar1'], ['Foo', '#Foo'], ['_x', '#_x'], ['at:put:', '#at:put:'],
    ['setValue:', '#setValue:'], ['a:b', '#a:b'], ['+', '#+'], ['>=', '#>='],
    ['foo bar', "#'foo bar'"], ['rename-class', "#'rename-class'"], ['w1@localhost', "#'w1@localhost'"],
    ['Foo class', "#'Foo class'"], ['1abc', "#'1abc'"], ['a::b', "#'a::b'"], ['a:=', "#'a:='"],
    ['café', "#'café'"], ["it's", "#'it''s'"], ['', "#''"],
    ['-', '#-'], ['*', '#*'], ['/', '#/'], ['<', '#<'], ['>', '#>'], ['=', '#='], ['~', '#~'], ['%', '#%'],
    ['&', '#&'], ['?', '#?'], ['\\', '#\\'],
    ['|', "#'|'"], ['!', "#'!'"], ['^', "#'^'"], ['+a', "#'+a'"], ['a+', "#'a+'"], ['@', "#'@'"],
    ['#', "#'#'"], ['$', "#'$'"], ['.', "#'.'"],
  ];
  for (const [name, spelling] of spellings) {
    expect(parsePrintString(spelling), spelling).toBe(name);
    expect(parsePrintString(`#(${spelling}, ${spelling})`), spelling).toEqual([name, name]);
  }
});

test('known gap: a bare binary-operator Symbol that contains a comma is not read (#, and #+-*/<>=~%&?,\\)', () => {
  // The fixture spells the comma operator bare (`#,`), but `,` separates collection elements, so
  // reading it would turn `#(#+, 1)` into one Symbol `+,`. The J5 journeys never print one; the
  // reader keeps refusing it rather than misread a collection.
  for (const t of ['#,', '#+-*/<>=~%&?,\\']) expect(() => parsePrintString(t), t).toThrow(PrintStringError);
  expect(parsePrintString('#(#+, 1)')).toEqual(['+', 1]);
});

test('every hostile injection argument survives its String print string', () => {
  // The arguments of injection.test.ts's rpc step, and the characters the runtime escapes.
  const args = ['$(node${IFS}/t/l.js)', '`node${IFS}/t/l.js`', "a'b\"c\\d", '%PATH%!PATH!%COMSPEC%', '^&node;/t/l.js"&node;/t/l.js&"', 'x>/t/m.redirect', '{}}{', 'a\r\n\t\0b', 'zoë/λ'];
  for (const a of args) expect(parseRpcResult(`#(${printString(a)})`), a).toEqual([a]);
});

test('the print-string reader refuses Erlang term text, so rpcTerm falls back to the Erlang reader', () => {
  // A lowercase atom, an Erlang list, a raw { or a \" in a string, a binary: never a print string.
  for (const erl of ['ok', 'ok.', '[1,2]', '"a{b"', '"a\\"b"', '<<"x">>', '#{a => 1}', "'Counter'", '{ok, 1}']) {
    expect(() => parsePrintString(erl), erl).toThrow(PrintStringError);
  }
  expect(parseRpcResult('"a{b"')).toBe('a{b');
  expect(parseRpcResult('"a\\"b"')).toBe('a"b');
  expect(parseRpcResult('{ok, 1}')).toEqual({ tuple: ['ok', 1] });
  // Neither format: an error naming both, never a value.
  for (const bad of ['#(1, 2', '"open', 'Error: boom', '#(1 2)', '42abc']) {
    expect(() => parseRpcResult(bad), bad).toThrow(PrintStringError);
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
