// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The load senders of fixtures/counter_load pace themselves against absolute deadlines
// (BT-5484, BT-5701; owner decision 2026-12-05). Hermetic: no toolchain. A model of the pacing
// rule runs against a simulated clock whose sleeps overshoot (the OS timer granularity: 10 ms
// takes 15 ms on Windows and macOS), and the fixture's source is checked to use that rule.

import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

/** The rule the fixture implements: batch `j` (1-based) is due at `start + j * period`; sleep only the time left. */
function deadlineWait(start: number, j: number, period: number, now: number): number {
  return Math.max(0, start + j * period - now);
}

/** Simulated clock: every sleep overshoots to the next `granularity` boundary. */
function simulate(pace: (start: number, j: number, now: number) => number, batches: number, granularity: number): number {
  let now = 0;
  for (let j = 1; j <= batches; j++) {
    const wait = pace(0, j, now);
    if (wait > 0) now += Math.ceil(wait / granularity) * granularity;
  }
  return now;
}

const BATCHES = 500;
const PERIOD = 10;

test('deadline pacing does not drift on a coarse timer: 500 batches of 10 ms end at ~5 s, not 7.5 s', () => {
  const deadline = simulate((s, j, now) => deadlineWait(s, j, PERIOD, now), BATCHES, 15);
  expect(deadline).toBeLessThanOrEqual(BATCHES * PERIOD + 15);
  // The old rule, a fixed sleep per batch, for contrast: each sleep is 15 ms, so 7.5 s.
  const fixed = simulate(() => PERIOD, BATCHES, 15);
  expect(fixed).toBe(BATCHES * 15);
  expect(fixed).toBeGreaterThan(deadline * 1.4);
});

test('deadline pacing catches up after a stall instead of sleeping again', () => {
  expect(deadlineWait(0, 3, PERIOD, 100)).toBe(0); // 70 ms late: no sleep
  expect(deadlineWait(0, 11, PERIOD, 100)).toBe(10); // back on schedule
});

test('the fixture senders sleep until an absolute deadline, never a fixed pause per batch', async () => {
  const src = await readFile(new URL('../../fixtures/counter_load/src/load_driver.bt', import.meta.url), 'utf8');
  expect(src, 'the sender reads the monotonic clock').toMatch(/start := Time monotonic: #millisecond/);
  expect(src, 'the wait is measured to the batch deadline').toMatch(/wait := start \+ \(j \* pauseMs\) - \(Time monotonic: #millisecond\)/);
  expect(src, 'it sleeps only when ahead of the deadline').toMatch(/wait > 0 ifTrue: \[Timer sleep: wait\]/);
  expect(src, 'no fixed sleep per batch').not.toMatch(/Timer sleep: pauseMs/);
});
