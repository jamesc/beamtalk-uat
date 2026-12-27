// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for "red, not a skip" (BT-5723): a release that failed to publish the
// .vsix or a target's IDE archive, on a channel that targets.toml says must publish it, fails
// the editors test and J7; anywhere else they skip, saying so. Hermetic.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { locateIde } from '../../lib/ide.ts';
import { inputFromEvent, resolve } from '../../lib/resolve.ts';
import { loadTargets, requiredButMissing } from '../../lib/targets.ts';
import { locateVsix } from '../../lib/vsix.ts';
import { bundleSet, FakeSource } from './fake-source.ts';

const out = async () => join(await mkdtemp(join(tmpdir(), 'btuat-publish-')), 'resolved');

async function resolved(selector: string, rel: Record<string, Buffer>): Promise<string> {
  const dir = await out();
  await resolve(inputFromEvent({ eventName: 'workflow_dispatch', selector }), new FakeSource({ [selector]: rel }), dir);
  return dir;
}

test('requiredButMissing: red only when there is a release, of a channel that must publish it, without it', () => {
  const missing = (channel?: 'edge' | 'nightly' | 'release') => ({ found: false as const, reason: 'publishes none', channel });
  expect(requiredButMissing(missing('release'), ['release'], 'a .vsix')).toMatch(/the release channel must publish a \.vsix \(targets\.toml\), but: publishes none/);
  expect(requiredButMissing(missing('edge'), ['release'], 'a .vsix')).toBeNull();
  expect(requiredButMissing(missing(undefined), ['release'], 'a .vsix')).toBeNull(); // a local: toolchain, no release to ask
  expect(requiredButMissing({ found: true }, ['release'], 'a .vsix')).toBeNull();
  expect(requiredButMissing(missing('nightly'), [], 'the IDE archive')).toBeNull();
});

test('targets.toml: release and nightly must publish the .vsix, and the IDE archive on linux and both macOS', () => {
  const t = loadTargets();
  expect(t.editors.vsix_required).toEqual(['nightly', 'release']);
  for (const target of ['linux-x86_64', 'macos-arm64', 'macos-x86_64'] as const) expect(t.targets[target]?.ide_required, target).toEqual(['nightly', 'release']);
  expect(t.targets['windows-x86_64']?.ide_required, 'Windows has no IDE host build (ADR 0091)').toEqual([]);
});

test('a release or nightly that failed to publish its .vsix is red; edge, which publishes none, skips', async () => {
  const required = loadTargets().editors.vsix_required;
  const release = await locateVsix(await resolved('v1.2.3', bundleSet('1.2.3')), undefined);
  expect(release.found).toBe(false);
  expect(requiredButMissing(release, required, 'a .vsix')).toMatch(/the release channel must publish a \.vsix/);
  const nightly = await locateVsix(await resolved('nightly', bundleSet('nightly')), undefined);
  expect(nightly.found).toBe(false);
  expect(requiredButMissing(nightly, required, 'a .vsix')).toMatch(/the nightly channel must publish a \.vsix/);
  const edge = await locateVsix(await resolved('edge', bundleSet('edge')), undefined);
  expect(edge.found).toBe(false);
  expect(requiredButMissing(edge, required, 'a .vsix')).toBeNull();
  // A stale release artifact under a local: toolchain is another build's: no channel, so it skips.
  const stale = await locateVsix(await resolved('v1.2.3', bundleSet('1.2.3')), undefined, 'local:/somewhere/beamtalk');
  expect(stale.found).toBe(false);
  expect(requiredButMissing(stale, required, 'a .vsix')).toBeNull();
  // No resolve artifact (a local: toolchain): nothing to ask, so the skip stands.
  const none = await locateVsix(join(await mkdtemp(join(tmpdir(), 'btuat-publish-')), 'nothing'), undefined);
  expect(requiredButMissing(none, required, 'a .vsix')).toBeNull();
});

test('a release or nightly that failed to publish the linux IDE archive is red; edge skips', async () => {
  const required = loadTargets().targets['linux-x86_64']!.ide_required;
  for (const [selector, rel] of [['v1.2.3', bundleSet('1.2.3')], ['nightly', bundleSet('nightly')]] as const) {
    const loc = await locateIde('linux-x86_64', await resolved(selector, rel), undefined);
    expect(loc.found, selector).toBe(false);
    expect(requiredButMissing(loc, required, 'the linux-x86_64 LiveView IDE archive'), selector).toMatch(/must publish the linux-x86_64 LiveView IDE archive/);
  }
  const edge = await locateIde('linux-x86_64', await resolved('edge', bundleSet('edge')), undefined);
  expect(edge.found).toBe(false);
  expect(requiredButMissing(edge, required, 'the linux-x86_64 LiveView IDE archive')).toBeNull();
});

test('an artifact of another build than the local: toolchain under test is not this release: no channel, so it skips', async () => {
  const dir = await resolved('v1.2.3', bundleSet('1.2.3'));
  const loc = await locateIde('linux-x86_64', dir, undefined, 'local:/somewhere/beamtalk');
  expect(loc.found).toBe(false);
  expect(requiredButMissing(loc, ['nightly', 'release'], 'the IDE archive')).toBeNull();
});
