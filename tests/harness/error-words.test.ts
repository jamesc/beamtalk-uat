// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/** lib/error-words.ts: which words of an error a release may use, and that they must name what was wrong. */
import { expect, test } from '@playwright/test';
import { noSuchClass, noSuchMethod } from '../../lib/error-words.ts';

const OLD = 'beamtalk 0.11.2 (2026-12-28)';
const NEW = 'beamtalk 0.12.0-edge+7159915 (2026-12-29)';

test('an unknown class: a release before 0.12.0 is held to the old words, a later one may use either', () => {
  const old = 'Error: Unknown class: Nope\nHint: x';
  const now = 'Error: No class is called Nope. Did you mean Node?';
  expect(old).toMatch(new RegExp(noSuchClass(OLD, 'Nope')));
  expect(now).not.toMatch(new RegExp(noSuchClass(OLD, 'Nope')));
  expect(old).toMatch(new RegExp(noSuchClass(NEW, 'Nope')));
  expect(now).toMatch(new RegExp(noSuchClass(NEW, 'Nope')));
  expect('Error: No class is called `Nope`. Did you mean `Node`?').toMatch(new RegExp(noSuchClass(NEW, 'Nope')));
  expect("class 'Nope' not found").toMatch(new RegExp(noSuchClass(NEW, 'Nope', "class 'Nope' not found")));
});

test('an unknown class: words that name another class, or none, fail', () => {
  for (const text of ['Error: Unknown class: NopeToo', 'Error: No class is called NopeToo.', 'Error: No class is called that.', 'Error: Nope', 'Error: No class is called `NopeToo`.', 'Error: No class is called `Nope.']) {
    expect(text).not.toMatch(new RegExp(noSuchClass(NEW, 'Nope')));
  }
});

test('an unknown method: the same, with the receiver where the test knows it', () => {
  const old = "Error: Main does not understand 'at:put:'";
  const now = 'Error: Main has no at:put:. Did you mean at:?';
  expect(old).toMatch(new RegExp(noSuchMethod(OLD, 'at:put:', 'Main')));
  expect(now).not.toMatch(new RegExp(noSuchMethod(OLD, 'at:put:', 'Main')));
  expect(old).toMatch(new RegExp(noSuchMethod(NEW, 'at:put:', 'Main')));
  expect(now).toMatch(new RegExp(noSuchMethod(NEW, 'at:put:', 'Main')));
  expect('Error: Main has no `at:put:`. Did you mean `at:`?').toMatch(new RegExp(noSuchMethod(NEW, 'at:put:', 'Main')));
  expect('Error: Main has no `at:put:`. Did you mean `at:`?').not.toMatch(new RegExp(noSuchMethod(NEW, 'at:', 'Main')));
  expect(now).not.toMatch(new RegExp(noSuchMethod(NEW, 'at:put:', 'Other')));
  expect(now).not.toMatch(new RegExp(noSuchMethod(NEW, 'at:', 'Main')));
});
