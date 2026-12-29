// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/** lib/error-words.ts: which words of an error a release may use, and that they must name what was wrong. */
import { expect, test } from '@playwright/test';
import { noSuchClass, noSuchClassWithHelp, noSuchMethod } from '../../lib/error-words.ts';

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

test('an unknown class with help: a hint, or from 0.12.0 on the near names, but not neither', () => {
  const near = 'Error: No class is called `Nope`. Did you mean `Node`?';
  const hint = 'Error: Unknown class: Nope\nHint: x';
  expect(near).toMatch(new RegExp(noSuchClassWithHelp(NEW, 'Nope')));
  expect(near).not.toMatch(new RegExp(noSuchClassWithHelp(OLD, 'Nope')));
  expect(hint).toMatch(new RegExp(noSuchClassWithHelp(OLD, 'Nope')));
  expect(hint).toMatch(new RegExp(noSuchClassWithHelp(NEW, 'Nope')));
  expect('Error: No class is called `Nope`.\nHint: x').toMatch(new RegExp(noSuchClassWithHelp(NEW, 'Nope')));
  for (const text of ['Error: No class is called `Nope`.', 'Error: No class is called `Nope`. Did you mean ``?', 'Error: No class is called `Nope`.\nHint: ', near.replace('Nope', 'Other')]) {
    expect(text).not.toMatch(new RegExp(noSuchClassWithHelp(NEW, 'Nope')));
  }
});

test('an unknown class method: from 0.12.0 on the message may say that it is the class that has none', () => {
  const now = 'Error: Main class has no `bogus`.';
  expect(now).toMatch(new RegExp(noSuchMethod(NEW, 'bogus', 'Main')));
  expect(now).not.toMatch(new RegExp(noSuchMethod(OLD, 'bogus', 'Main')));
  expect(now).not.toMatch(new RegExp(noSuchMethod(NEW, 'bogus', 'Other')));
  expect('Error: Main klass has no `bogus`.').not.toMatch(new RegExp(noSuchMethod(NEW, 'bogus', 'Main')));
});
