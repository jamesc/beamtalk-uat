// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, the `--output` refusal at a long path (BT-6130, uat gap G17 of BT-6049; in-repo
// source cli_release.rs `release_output_busy_dir_is_refused_with_an_unwrapped_reason_test`).
// The refusal quotes the output path, so under a project at a long path the reason would wrap
// at 80 columns if the CLI let it. It must reach stderr in one piece (stderr is not a terminal
// here), with a non-zero exit, nothing on stdout and the directory it refused left alone.
// The test starts no node. Not `@fast`: it lands incubating.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { expect, test } from '../../lib/index.ts';
import { buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const NAME = 'hello_release';
/** Long enough that the quoted path pushes the sentence past 80 columns (cli_common::LONG_DIR_NAME). */
const LONG_DIR_NAME = 'a_directory_name_long_enough_to_pass_eighty_cols';

test('release --output refuses a non-empty directory it did not write, in one piece at a long path', async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, LONG_DIR_NAME, NAME));
  const busy = join(project, 'busy');
  const keep = join(busy, 'keep.txt');
  await stageBusy(keep);

  await uat.step('beamtalk release --no-include-erts --output busy', async () => {
    const { result, built } = await buildRelease(uat, project, ['--no-include-erts', '--output', 'busy']);
    expect(built, `the release must not be built:\n${result.stdout}${result.stderr}`).toBeUndefined();
    expect(result.code, result.stdout + result.stderr).toBe(1);
    // The quoted path's tail and the reason on one line: true only if the reason was not
    // wrapped. Not the whole path: the CLI may quote the cwd's resolved form (macOS /private/var).
    const tail = `${sep}${LONG_DIR_NAME}${sep}${NAME}${sep}busy' already exists and was not written by \`beamtalk release\``;
    expect(
      result.stderr.split(/\r?\n/).some((l) => l.includes("'--output ") && l.includes(tail)),
      `the path and reason must not be wrapped:\n${result.stderr}`,
    ).toBe(true);
    expect(result.stdout).toBe('');
  }, BUILD_STEP);

  await uat.step('the refused directory is left alone', async () => {
    expect(await readFile(keep, 'utf8')).toBe('mine\n');
  });
});

async function stageBusy(keep: string): Promise<void> {
  await mkdir(join(keep, '..'), { recursive: true });
  await writeFile(keep, 'mine\n');
}
