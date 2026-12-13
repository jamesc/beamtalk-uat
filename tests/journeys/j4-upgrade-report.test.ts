// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J4 Releases, the `--upgrade-from` report (BT-6115, uat gap G2 from BT-6049): what
// `beamtalk release --upgrade-from` prints, beyond its exit code. It is a file of its own
// because every test in j4-releases.test.ts is a member of the BT-5314 blocking set
// (tests/harness/blocking-set.test.ts), and a new test lands incubating.
//
// The report is the operator's whole view of an upgrade, so it is compared verbatim. The
// toolchain and OTP lines are the only parts the host decides: the toolchain version is
// `beamtalk --version`, and the OTP release must be the same on both sides.
// The test starts no node, so it needs no epmd port.

import { cp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../lib/index.ts';
import { buildRelease, setPackageVersion, stageFixture } from '../../lib/release.ts';

const BUILD_STEP = { timeoutMs: 180_000 };
const NAME = 'hello_release';

/** A second actor class, so a later release can drop it. */
const GADGET = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

Actor subclass: Gadget
  state: n = 0
`;

/** The `Upgrade check:` report of a `beamtalk release --upgrade-from` run, from its header to its tally line. */
const upgradeReport = (stdout: string) =>
  /^Upgrade check:[\s\S]*?^\d+ errors?, \d+ warnings?\.$/m.exec(stdout.replace(/\r\n/g, '\n'))?.[0];

/** The OTP release the report carries over unchanged (`OTP      28-16.4 → 28-16.4   ok`). */
const sameOtp = (report: string) => /^ {4}OTP {6}(\S+) → \1 {3}ok$/m.exec(report)?.[1];

test('--upgrade-from reports a removed class as a warning, and a clean tarball as 0 errors, 0 warnings', { tag: '@max-otp' }, async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  await writeFile(join(project, 'src', 'gadget.bt'), GADGET);

  const v1 = await uat.step('beamtalk release (1.0.0, with Counter and Gadget)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
    return built!;
  }, BUILD_STEP);

  const prev = join(uat.env.work, 'prev-1.0.0');
  const prevTarball = join(uat.env.work, 'prev-1.0.0.tar.gz');
  await uat.step('keep the 1.0.0 release and its tarball aside', async () => {
    expect(v1.tarball, 'beamtalk release reported no tarball').toBeTruthy();
    await cp(v1.dir, prev, { recursive: true });
    await cp(v1.tarball!, prevTarball);
  });

  const upgrade = (from: string) => uat.bt(['release', '--upgrade-from', from], { cwd: project, timeoutMs: 150_000 });
  await setPackageVersion(project, '1.1.0');
  const tool = (await uat.bt(['--version'])).stdout.trim().split(/\s+/)[1];
  expect(tool, '`beamtalk --version` names no version').toBeTruthy();

  await uat.step('1.1.0 with the same classes, against the previous tarball: 0 errors, 0 warnings.', async () => {
    const r = await upgrade(prevTarball);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const report = upgradeReport(r.stdout);
    expect(report, `no upgrade report on stdout:\n${r.stdout}${r.stderr}`).toBeTruthy();
    const otp = sameOtp(report!);
    expect(otp, `the report names no OTP release carried over unchanged:\n${report}`).toBeTruthy();
    expect(report).toBe(
      [
        `Upgrade check: ${NAME} 1.0.0 → 1.1.0`,
        '',
        '  Toolchain',
        `    beamtalk ${tool} → ${tool}   ok`,
        `    OTP      ${otp} → ${otp}   ok`,
        '',
        '0 errors, 0 warnings.',
      ].join('\n'),
    );
  }, BUILD_STEP);

  await uat.step('1.1.0 without Gadget: the removed class is a warning, and the whole report is exact', async () => {
    await rm(join(project, 'src', 'gadget.bt'));
    const r = await upgrade(prev);
    expect(r.code, 'a removed class is a warning, not an error: ' + r.stdout + r.stderr).toBe(0);
    const report = upgradeReport(r.stdout);
    expect(report, `no upgrade report on stdout:\n${r.stdout}${r.stderr}`).toBeTruthy();
    const otp = sameOtp(report!);
    expect(otp, `the report names no OTP release carried over unchanged:\n${report}`).toBeTruthy();
    expect(report).toBe(
      [
        `Upgrade check: ${NAME} 1.0.0 → 1.1.0`,
        '',
        '  Removed classes',
        '    Gadget        warning',
        '',
        '  Toolchain',
        `    beamtalk ${tool} → ${tool}   ok`,
        `    OTP      ${otp} → ${otp}   ok`,
        '',
        '0 errors, 1 warning.',
      ].join('\n'),
    );
  }, BUILD_STEP);
});

// BT-6116 (uat gap G3 from BT-6049): the two ways `--upgrade-from` reads its previous release
// that the tests above do not cover. Same file as them so they reuse its helpers.

/** The report of a clean upgrade, header to tally. */
const cleanReport = (from: string, to: string, tool: string, otp: string) =>
  [
    `Upgrade check: ${NAME} ${from} → ${to}`,
    '',
    '  Toolchain',
    `    beamtalk ${tool} → ${tool}   ok`,
    `    OTP      ${otp} → ${otp}   ok`,
    '',
    '0 errors, 0 warnings.',
  ].join('\n');

test('--upgrade-from a release directory without shapes.json extracts the shapes on the fly', { tag: '@max-otp' }, async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const prev = join(uat.env.work, 'dist-1.0.0');

  await uat.step('beamtalk release --output dist-1.0.0 (1.0.0)', async () => {
    const { result } = await buildRelease(uat, project, ['--output', prev]);
    expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
  }, BUILD_STEP);

  await uat.step('drop releases/1.0.0/shapes.json, as a release built before it existed has none', async () => {
    const shapes = join(prev, 'releases', '1.0.0', 'shapes.json');
    expect(await stat(shapes).then((s) => s.isFile(), () => false), `the 1.0.0 release has no ${shapes} to remove`).toBe(true);
    await rm(shapes);
  });

  await setPackageVersion(project, '1.1.0');
  const tool = (await uat.bt(['--version'])).stdout.trim().split(/\s+/)[1];
  expect(tool, '`beamtalk --version` names no version').toBeTruthy();

  await uat.step('1.1.0 against it: a real report, not "unknown"', async () => {
    const r = await uat.bt(['release', '--output', join(uat.env.work, 'dist-1.1.0'), '--upgrade-from', prev], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const report = upgradeReport(r.stdout);
    expect(report, `no upgrade report on stdout:\n${r.stdout}${r.stderr}`).toBeTruthy();
    const otp = sameOtp(report!);
    expect(otp, `the report names no OTP release carried over unchanged:\n${report}`).toBeTruthy();
    expect(report).toBe(cleanReport('1.0.0', '1.1.0', tool!, otp!));
  }, BUILD_STEP);
});

test('--upgrade-from may name the output being replaced', { tag: '@max-otp' }, async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  const dist = join(uat.env.work, 'dist');

  await uat.step('beamtalk release --output dist (1.0.0)', async () => {
    const { result } = await buildRelease(uat, project, ['--output', dist]);
    expect(result.code, `beamtalk release\n${result.stdout}${result.stderr}`).toBe(0);
  }, BUILD_STEP);

  await setPackageVersion(project, '1.1.0');
  const tool = (await uat.bt(['--version'])).stdout.trim().split(/\s+/)[1];
  expect(tool, '`beamtalk --version` names no version').toBeTruthy();

  await uat.step('1.1.0 into the same dist, --upgrade-from dist: the previous release is read from where it was parked', async () => {
    const r = await uat.bt(['release', '--output', dist, '--upgrade-from', dist], { cwd: project, timeoutMs: 150_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const report = upgradeReport(r.stdout);
    expect(report, `no upgrade report on stdout:\n${r.stdout}${r.stderr}`).toBeTruthy();
    const otp = sameOtp(report!);
    expect(otp, `the report names no OTP release carried over unchanged:\n${report}`).toBeTruthy();
    expect(report).toBe(cleanReport('1.0.0', '1.1.0', tool!, otp!));
    const exists = (p: string) => stat(p).then(() => true, () => false);
    expect(await exists(join(dist, 'releases', '1.1.0')), 'releases/1.1.0 is not in the rebuilt output').toBe(true);
    expect(await exists(join(dist, 'releases', '1.0.0')), 'releases/1.0.0 is still in the rebuilt output').toBe(false);
    expect(await exists(`${dist}.beamtalk-previous`), 'the parked previous output was left behind').toBe(false);
  }, BUILD_STEP);

  await uat.step('a typo is refused before any build', async () => {
    const r = await uat.bt(['release', '--upgrade-from', join(uat.env.work, 'nope')], { cwd: project, timeoutMs: 60_000 });
    expect(r.code, r.stdout + r.stderr).not.toBe(0);
    const err = r.stderr.replace(/\s+/g, ' ');
    expect(err).toContain('--upgrade-from');
    expect(err).toContain('Pass a previous');
  });
});
