// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Decides a gate leg's result from Playwright's JSON report and targets.toml
// (ADR 0154 § 10): a red blocking test fails the leg, a red incubating test does not. When the
// only blocking reds are proved `superseded` (a rolling release replaced mid-test), the job says
// so and exits 0 (BT-7553).
//
//   BEAMTALK_UAT_TARGET=linux-x86_64 BEAMTALK_UAT_OTP_ROLE=min \
//     tsx scripts/governance/gate-result.ts [report.json] [out.json]
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Manifest, TargetName } from '../../schemas/index.ts';
import { evaluateLeg, legEnding, renderLeg, type PlaywrightReport } from '../../lib/gate-result.ts';
import { channelFrom, ISOLATED_SUITES, isolatedExclusions, loadTargets } from '../../lib/targets.ts';

const reportPath = process.argv[2] ?? 'test-results/report.json';
const outPath = process.argv[3] ?? 'test-results/gate-result.json';

const target = TargetName.parse(process.env.BEAMTALK_UAT_TARGET);
const otp = process.env.BEAMTALK_UAT_OTP_ROLE;
if (otp !== 'min' && otp !== 'max') throw new Error('BEAMTALK_UAT_OTP_ROLE must be min or max');

let report: PlaywrightReport;
try {
  report = JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightReport;
} catch (e) {
  // No report means Playwright never got as far as running: that is a red leg.
  console.log(`::error title=gate::no Playwright report at ${reportPath}: ${(e as Error).message}`);
  process.exit(1);
}

// BEAMTALK_UAT_COMPLETE=true: the leg ran the whole project (no grep, one shard).
// What the leg installed (version, tag, commit, the target's archive and its sha256), so a Bug can
// name the exact artifact (triage.yml, BT-5309). Absent outside a workflow run.
function toolchainFacts() {
  const dir = process.env.BEAMTALK_UAT_ARTIFACT_DIR;
  if (!dir) return undefined;
  try {
    const m = Manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
    const asset = m.toolchains[target];
    return { channel: m.channel, version: m.version, tag: m.tag, sha: m.sha, asset, sha256: asset ? m.assets[asset]?.sha256 : undefined };
  } catch {
    return undefined;
  }
}

// BEAMTALK_UAT_TEST_DIRS=smoke,...: the test directories the leg ran (default: all listed tests).
const dirs = process.env.BEAMTALK_UAT_TEST_DIRS?.split(',').map((d) => d.trim()).filter(Boolean);
// J9 and J3 (third-party code) and the isolated adversarial tests (BT-5319) never run in a
// gate leg, only in j9.yml: never "absent" here.
const targets = loadTargets();
const channel = channelFrom(process.env.BEAMTALK_UAT_CHANNEL);
const res = evaluateLeg(report, targets, { target, otp }, {
  complete: process.env.BEAMTALK_UAT_COMPLETE === 'true',
  dirs: dirs?.length ? dirs : undefined,
  channel,
  exclude: Object.values(ISOLATED_SUITES).map((s) => `${s.file}::`).concat(isolatedExclusions(targets)),
});
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, toolchain: toolchainFacts(), ...res }, null, 2));

const ending = legEnding(res, channel);
const { summary, commands } = renderLeg(res, ending);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
for (const c of commands) console.log(c);
process.exit(ending === 'fail' ? 1 : 0);
