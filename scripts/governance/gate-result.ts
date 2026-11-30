// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Decides a gate leg's result from Playwright's JSON report and targets.toml
// (ADR 0154 § 10): a red blocking test fails the leg, a red incubating test does not.
//
//   BEAMTALK_UAT_TARGET=linux-x86_64 BEAMTALK_UAT_OTP_ROLE=min \
//     tsx scripts/governance/gate-result.ts [report.json] [out.json]
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Manifest, TargetName } from '../../schemas/index.ts';
import { evaluateLeg, type PlaywrightReport } from '../../lib/gate-result.ts';
import { loadTargets } from '../../lib/targets.ts';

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
// What the leg installed (version, tag, the target's archive and its sha256), so a Bug can
// name the exact artifact (triage.yml, BT-5309). Absent outside a workflow run.
function toolchainFacts() {
  const dir = process.env.BEAMTALK_UAT_ARTIFACT_DIR;
  if (!dir) return undefined;
  try {
    const m = Manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
    const asset = m.toolchains[target];
    return { channel: m.channel, version: m.version, tag: m.tag, asset, sha256: asset ? m.assets[asset]?.sha256 : undefined };
  } catch {
    return undefined;
  }
}

const res = evaluateLeg(report, loadTargets(), { target, otp }, { complete: process.env.BEAMTALK_UAT_COMPLETE === 'true' });
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ channel: process.env.BEAMTALK_UAT_CHANNEL ?? null, toolchain: toolchainFacts(), ...res }, null, 2));

const summary = [
  `**${target} · OTP ${otp}: ${res.verdict.toUpperCase()}**`,
  ...res.blocking_failures.map((id) => `- ❌ blocking: \`${id}\``),
  ...res.incubating_failures.map((id) => `- ⚠️ incubating (does not block; file a Bug): \`${id}\``),
  ...res.blocking_not_run.map((id) => `- ❌ blocking test did not run: \`${id}\``),
  ...res.unlisted.map((id) => `- ❌ not listed in targets.toml: \`${id}\``),
  ...res.errors.map((m) => `- ❌ report error: ${m.split('\n')[0]}`),
].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
for (const id of res.incubating_failures) console.log(`::warning title=incubating red::${id}`);
for (const id of res.blocking_failures) console.log(`::error title=blocking red::${id}`);
for (const id of res.blocking_not_run) console.log(`::error title=blocking test did not run::${id}`);
for (const id of res.unlisted) console.log(`::error title=unlisted test::${id} is not in targets.toml`);
process.exit(res.verdict === 'pass' ? 0 : 1);
