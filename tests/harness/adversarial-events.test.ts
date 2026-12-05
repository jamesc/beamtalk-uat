// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Harness self-tests for the event the adversarial kill tests interrupt on (BT-5723):
// `beamRewritten` fires once a build has written a generated class's .beam, and not before.
// Hermetic.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { beamRewritten } from '../../lib/adversarial.ts';

function project(): { dir: string; ebin: string } {
  const dir = mkdtempSync(join(tmpdir(), 'btuat-adv-events-'));
  return { dir, ebin: join(dir, '_build', 'dev', 'ebin') };
}

test('a rebuild: not before a generated .beam is rewritten, then yes', () => {
  const { dir, ebin } = project();
  try {
    mkdirSync(ebin, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    for (const f of ['bt@big@gen0.beam', 'bt@big@gen1.beam', 'bt@big@big.beam', '.beamtalk-beam-hashes.json']) {
      writeFileSync(join(ebin, f), 'old');
      utimesSync(join(ebin, f), old, old);
    }
    const written = beamRewritten(dir);
    expect(written(), 'nothing written yet').toBe(false);
    // The build's own caches and other modules are not the generated classes' output.
    writeFileSync(join(ebin, '.beamtalk-beam-hashes.json'), 'new');
    writeFileSync(join(ebin, 'bt@big@big.beam'), 'new');
    writeFileSync(join(ebin, 'bt@big@gen0.core'), 'new');
    expect(written(), 'only caches, another module and a .core changed').toBe(false);
    const now = new Date();
    writeFileSync(join(ebin, 'bt@big@gen1.beam'), 'new');
    utimesSync(join(ebin, 'bt@big@gen1.beam'), now, now);
    expect(written(), 'gen1.beam rewritten').toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a first build: no ebin yet is "not yet", and the first generated .beam fires it', () => {
  const { dir, ebin } = project();
  try {
    const written = beamRewritten(dir);
    expect(written()).toBe(false);
    mkdirSync(ebin, { recursive: true });
    expect(written(), 'an empty ebin').toBe(false);
    writeFileSync(join(ebin, 'bt@big@gen42.beam'), 'new');
    expect(written(), 'a new gen42.beam').toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an mtime that moves BACK (a restored file) still counts as written: never the wall clock', () => {
  const { dir, ebin } = project();
  try {
    mkdirSync(ebin, { recursive: true });
    writeFileSync(join(ebin, 'bt@big@gen0.beam'), 'old');
    const written = beamRewritten(dir);
    const earlier = new Date(Date.now() - 3_600_000);
    utimesSync(join(ebin, 'bt@big@gen0.beam'), earlier, earlier);
    expect(written()).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
