// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The initial release-candidate blocking set (BT-5314, ADR 0154 § 10), recorded in
// targets.toml as `blocking_set = "phase2"`: contracts (7), J1, J2, J4 (linux and macOS) and
// J9 (latest-tag build and test). Every member is `blocking` on every target in scope, or
// `incubating` with the filed Bug that keeps it red linked (owner decision, 2026-11-30).

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTargets, statusOn, type TestEntry } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const targets = parseTargets(readFileSync(join(ROOT, 'targets.toml'), 'utf8'));
const members = targets.test.filter((t) => t.blocking_set === 'phase2');
const ids = (pred: (t: TestEntry) => boolean) => targets.test.filter(pred).map((t) => t.id).sort();

/** Why `t` is not held to the set's rule on `target`, or null when it is. */
function violation(t: TestEntry, target: (typeof t.targets)[number]): string | null {
  const s = statusOn(t, target);
  if (s === 'blocking') return null;
  if (s === 'incubating' && t.issues.length > 0) return null;
  return `${t.id} on ${target}: ${s}${s === 'incubating' ? ' with no linked Bug' : ''}`;
}

test('every member is blocking on every target in scope, or incubating with its Bug linked', () => {
  const bad = members.flatMap((t) => (t.blocking_set_targets ?? t.targets).map((x) => violation(t, x)).filter((v): v is string => v !== null));
  expect(bad).toEqual([]);
});

test('the set is exactly what BT-5314 lists: contracts (7 commands), J1, J2, J4 on linux and macOS, J9 latest tag', () => {
  const got = members.map((t) => t.id).sort();
  // The seven BT-5305 contract files. The Layer 1 files that came later (BT-5316) land
  // incubating and are outside the set, so the set is these files, not every `cli/` test.
  const SEVEN = ['build', 'fmt', 'fmt-check', 'help', 'lint', 'new', 'type-coverage'].map((c) => `cli/${c}.test.ts`);
  const contracts = ids((t) => SEVEN.includes(t.id.split('::')[0]!));
  expect(new Set(contracts.map((id) => id.split('::')[0]))).toEqual(new Set(SEVEN));
  // ...and nothing else under cli/ is a member: a later contract file never enters the set unnoticed.
  expect(members.filter((t) => t.id.startsWith('cli/') && !SEVEN.includes(t.id.split('::')[0]!)).map((t) => t.id)).toEqual([]);
  const want = [
    ...contracts,
    'journeys/j1-install.test.ts::J1: install.sh installs the candidate, doctor is healthy, --uninstall removes it',
    'journeys/j1-install.test.ts::J1: the Windows zip plus PATH is the documented install',
    // Exact ids, as for J1: a new J2 test lands incubating (BT-5318) and is not in the set.
    'journeys/j2-lifecycle.test.ts::J2: a library goes from new to run',
    'journeys/j2-lifecycle.test.ts::J2: an application starts as a workspace with run . and stops cleanly',
    ...ids((t) => t.id.startsWith('journeys/j4-releases.test.ts::')),
    'journeys/j9-canaries.test.ts::J9 canaries › latest tag › consumer: build and test',
  ].sort();
  expect(got).toEqual(want);
  for (const t of members.filter((m) => m.id.startsWith('journeys/j4-releases.test.ts::'))) {
    expect(t.blocking_set_targets, t.id).toEqual(['linux-x86_64', 'macos-arm64', 'macos-x86_64']);
  }
  // Outside the set: it cannot run on a stock runner and has no Bug (BT-5314 PR).
  expect(got).not.toContain('journeys/j1-install.test.ts::J1: the documented OTP install provides a supported erl');
});

test('the rule catches an incubating member with no Bug, and an advisory one', () => {
  const t = (over: Partial<TestEntry>): TestEntry => ({
    id: 'cli/x.test.ts::x',
    status: 'blocking',
    targets: ['linux-x86_64'],
    otp: ['min'],
    status_by_target: {},
    notes: [],
    issues: [],
    exclude: [],
    blocking_set: 'phase2',
    ...over,
  });
  expect(violation(t({}), 'linux-x86_64')).toBeNull();
  expect(violation(t({ status: 'incubating', issues: ['BT-1'] }), 'linux-x86_64')).toBeNull();
  expect(violation(t({ status: 'incubating' }), 'linux-x86_64')).toMatch(/no linked Bug/);
  expect(violation(t({ status_by_target: { 'linux-x86_64': 'incubating' } }), 'linux-x86_64')).toMatch(/no linked Bug/);
  expect(violation(t({ status: 'advisory', advisory: 'never blocks, for this fixture' }), 'linux-x86_64')).toMatch(/advisory/);
});

test('blocking_set_targets needs the marker and declared targets', () => {
  const base = `[targets.linux-x86_64]\nrunner = "ubuntu-24.04"\nrequired = []\n[[leg]]\ntarget = "linux-x86_64"\notp = "min"\nchannels = ["release"]\n[[test]]\nid = "cli/x.test.ts::x"\nstatus = "blocking"\ntargets = ["linux-x86_64"]\notp = ["min"]\n`;
  expect(() => parseTargets(`${base}blocking_set_targets = ["linux-x86_64"]\n`)).toThrow(/without blocking_set/);
  expect(() => parseTargets(`${base}blocking_set = "phase2"\nblocking_set_targets = ["macos-arm64"]\n`)).toThrow(/undeclared target/);
  expect(() => parseTargets(`${base}blocking_set = "phase3"\n`)).toThrow();
});
