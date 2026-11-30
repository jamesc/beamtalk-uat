// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// lib/install.ts: the channel flag J1 passes to the documented installer. Hermetic.

import { expect, test } from '@playwright/test';
import { installerFlags } from '../../lib/install.ts';

test('the installer flag follows the release channel the tag names', () => {
  expect(installerFlags('edge')).toEqual(['--edge']);
  expect(installerFlags('nightly')).toEqual(['--nightly']);
  expect(installerFlags('v0.6.0')).toEqual(['--version', 'v0.6.0']);
  expect(installerFlags('v1.2.3-rc.1')).toEqual(['--version', 'v1.2.3-rc.1']);
});

test('a tag that is not a documented channel is an error, never a guess', () => {
  expect(() => installerFlags('latest')).toThrow(/no documented install.sh channel flag/);
  expect(() => installerFlags('main')).toThrow();
  expect(() => installerFlags('')).toThrow();
  // a malformed tag must not reach install.sh as an argument
  expect(() => installerFlags('v1.2.3garbage')).toThrow();
  expect(() => installerFlags('v1.2.3 --edge')).toThrow();
});
