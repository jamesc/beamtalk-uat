// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, stripped beams (BT-6119, gap G6 of BT-6049; in-repo source cli_release.rs
// row 10). A release built with `[release] strip-beams = true` drops the `debug_info` chunk
// from its beams, but a Beamtalk class beam still exports `__beamtalk_meta/0` (the class
// metadata the runtime reads), because that is a function, not a debug chunk.
//
// The beams are read the way a user can with the installed OTP: `beam_lib:chunks/2` run by
// `erl -noshell -eval`. Nothing is loaded or started, so no node (and no epmd) is involved.
// Not `@fast`: it lands incubating.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Uat } from '../../lib/index.ts';
import { buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const NAME = 'hello_release';

// One line per beam under <release>/lib/<app>/ebin: "BEAM <app> <module> <debug_info 0|1> <meta 0|1>".
const SCRIPT = [
  'Rel = hd(init:get_plain_arguments()),',
  'Beams = lists:sort(filelib:wildcard(filename:join([Rel, "lib", "*", "ebin", "*.beam"]))),',
  'lists:foreach(fun(F) ->',
  '  App = filename:basename(filename:dirname(filename:dirname(F))),',
  '  {ok, {M, [{exports, Ex}]}} = beam_lib:chunks(F, [exports]),',
  '  Dbgi = case beam_lib:chunks(F, [debug_info]) of {ok, _} -> 1; {error, beam_lib, {missing_chunk, _, _}} -> 0 end,',
  '  Meta = case lists:member({\'__beamtalk_meta\', 0}, Ex) of true -> 1; false -> 0 end,',
  '  io:format("BEAM ~s ~s ~b ~b~n", [App, M, Dbgi, Meta])',
  'end, Beams),',
  'halt(0).',
].join('\n');

interface BeamInfo {
  app: string;
  module: string;
  debugInfo: boolean;
  meta: boolean;
}

async function inspectBeams(uat: Uat, releaseDir: string): Promise<BeamInfo[]> {
  const r = await uat.run('erl', ['-noshell', '-eval', SCRIPT, '-extra', releaseDir], { env: uat.env.childEnv() });
  expect(r.code, `erl beam_lib:chunks over ${releaseDir}\n${r.stdout}${r.stderr}`).toBe(0);
  return [...r.stdout.matchAll(/^BEAM (\S+) (\S+) ([01]) ([01])\r?$/gm)].map((m) => ({
    app: m[1]!,
    module: m[2]!,
    debugInfo: m[3] === '1',
    meta: m[4] === '1',
  }));
}

/** Stage the J4 fixture in its own directory and build it, optionally with `strip-beams = true`. */
async function build(uat: Uat, dir: string, stripBeams: boolean): Promise<string> {
  const project = await stageFixture(NAME, join(uat.env.work, dir));
  if (stripBeams) {
    const path = join(project, 'beamtalk.toml');
    await writeFile(path, `${await readFile(path, 'utf8')}\n[release]\nstrip-beams = true\n`);
  }
  const { result, built } = await buildRelease(uat, project, ['--no-include-erts']);
  expect(result.code, `beamtalk release (strip-beams = ${stripBeams})\n${result.stdout}${result.stderr}`).toBe(0);
  expect(built!.name).toBe(NAME);
  return built!.dir;
}

test('strip-beams = true drops debug_info from every beam but keeps __beamtalk_meta/0 on the class beams (BT-6119)', async ({ uat }) => {
  // The control: without the setting the same project keeps debug_info, so a missing chunk below
  // is the setting's doing, not something this inspection cannot see.
  const control = await uat.step('beamtalk release (default): the beams keep debug_info', async () => {
    const dir = await build(uat, 'default', false);
    const beams = await inspectBeams(uat, dir);
    const own = beams.filter((b) => b.app === `${NAME}-1.0.0`);
    expect(own.length, `beams of ${NAME} in ${dir}`).toBeGreaterThan(0);
    for (const b of own) expect(b.debugInfo, `${b.module} has debug_info without strip-beams`).toBe(true);
    return beams;
  }, BUILD_STEP);

  const stripped = await uat.step('beamtalk release with [release] strip-beams = true', async () => {
    const dir = await build(uat, 'stripped', true);
    const beams = await inspectBeams(uat, dir);
    expect(beams.length, `beams in ${dir}`).toBeGreaterThan(0);
    return beams;
  }, BUILD_STEP);

  await uat.step('no beam in the release has a debug_info chunk', async () => {
    const withDebugInfo = stripped.filter((b) => b.debugInfo).map((b) => `${b.app}/${b.module}`);
    expect(withDebugInfo, 'beams that still carry debug_info').toEqual([]);
  });

  await uat.step('every beam that exports __beamtalk_meta/0 without strip-beams still does', async () => {
    // Protocol beams (bt@stdlib@comparable, ...) never export it; the unstripped build says which do.
    const key = (b: BeamInfo) => `${b.app}/${b.module}`;
    const expected = control.filter((b) => b.meta).map(key);
    const own = expected.filter((k) => k.startsWith(`${NAME}-1.0.0/bt@${NAME}@`));
    expect(own.length, `class beams of ${NAME} that export __beamtalk_meta/0 in the default build`).toBeGreaterThan(0);
    const kept = stripped.filter((b) => b.meta).map(key);
    expect(kept, 'beams exporting __beamtalk_meta/0 after strip-beams').toEqual(expected);
  });
});
