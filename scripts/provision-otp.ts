// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Provision a second, unsupported OTP OFF PATH for J1's OTP edge cases (BT-5318, BT-5450):
 *
 *   npx tsx scripts/provision-otp.ts <major> <dir>
 *
 * Downloads the pinned build for this host (lib/otp.ts `SECOND_OTP`), checks its sha256,
 * lays it out in <dir>, checks that its `erl` reports <major>, and exports
 * `BEAMTALK_UAT_OTP<major>_BIN=<dir>/bin` through $GITHUB_ENV (printed otherwise). The
 * tests find it through `findOtpBin`. It never touches PATH: the leg's own OTP stays the
 * one in use. A failure exits 1; the workflow step is `continue-on-error`, and the tests
 * then class their own provisioning red `infra` (lib/classify.ts `provisioning`).
 */
import { execFile } from 'node:child_process';
import { appendFile, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { sha256File } from '../lib/hash.ts';
import { fetchAsset } from '../lib/install.ts';
import { detectOtpMajor, otpBuildSteps, prependPath, SECOND_OTP } from '../lib/otp.ts';
import { hostTarget } from '../lib/targets.ts';

const exec = promisify(execFile);

const [majorArg, dirArg] = process.argv.slice(2);
const major = Number(majorArg);
if (!Number.isInteger(major) || !dirArg) {
  console.error('usage: provision-otp.ts <major> <dir>');
  process.exit(2);
}
const target = hostTarget();
const build = SECOND_OTP[major]?.[target];
if (!build) {
  console.error(`::error title=provision-otp::no pinned OTP ${major} build for ${target} (lib/otp.ts SECOND_OTP)`);
  process.exit(1);
}

const dir = resolve(dirArg);
try {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const archive = join(resolve(dir, '..'), `otp-${build.version}-${target}${build.kind === 'nsis' ? '.exe' : '.tar.gz'}`);
  await fetchAsset(build.url, archive);
  const got = (await sha256File(archive)).sha256;
  if (got !== build.sha256) throw new Error(`sha256 mismatch for ${build.url}: got ${got}, pinned ${build.sha256}`);
  for (const s of otpBuildSteps(build, archive, dir)) {
    console.log(`$ ${s.note}`);
    await exec(s.cmd, s.args, { timeout: 600_000, maxBuffer: 64 * 1024 * 1024 }).catch((e: Error & { stdout?: string; stderr?: string }) => {
      // execFile's message is only "Command failed: ...": show what the step printed.
      throw new Error(`${s.note}: ${e.message}\n${e.stdout ?? ''}${e.stderr ?? ''}`.trim());
    });
  }
  await rm(archive, { force: true });
  const bin = join(dir, 'bin');
  const env = { ...process.env, ...prependPath(process.env, [bin]) };
  const actual = await detectOtpMajor(env);
  if (actual !== major) throw new Error(`${bin}/erl reports OTP ${actual}, not ${major}`);
  const line = `BEAMTALK_UAT_OTP${major}_BIN=${bin}`;
  if (process.env.GITHUB_ENV) await appendFile(process.env.GITHUB_ENV, `${line}\n`);
  console.log(`OTP ${build.version} (${target}) at ${bin}\n${line}`);
} catch (e) {
  const [first, ...rest] = (e as Error).message.split('\n');
  if (rest.length) console.error(rest.join('\n'));
  console.error(`::error title=provision-otp::OTP ${major} for ${target}: ${first}`);
  process.exit(1);
}
