// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-7559: the two forms of an issue (`BT-1234`, `owner/repo#123`) and the switch between the trackers.
import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueUrl, parseIssueRef } from '../../lib/issue-ref.ts';
import { issueTracker, SWITCH_FILE } from '../../lib/issue-tracker.ts';

test('an issue is named BT-1234 or owner/repo#123, and each form has its link', () => {
  expect(parseIssueRef('BT-1234')).toEqual({ where: 'linear', id: 'BT-1234' });
  expect(parseIssueRef('jamesc/beamtalk#12')).toEqual({ where: 'github', repo: 'jamesc/beamtalk', number: 12 });
  expect(issueUrl('BT-1234')).toBe('https://linear.app/beamtalk/issue/BT-1234');
  expect(issueUrl('jamesc/beamtalk-uat#7')).toBe('https://github.com/jamesc/beamtalk-uat/issues/7');
});

test('anything else names no issue: another owner, a bare number, a path, a second line', () => {
  for (const bad of ['', 'BT-', 'bt-1', 'XX-1', '#12', '12', 'beamtalk#12', 'someone/beamtalk#12', 'jamesc/beamtalk#0', 'jamesc/beamtalk#1x', 'jamesc/a/b#1', 'jamesc/..#1', 'jamesc/.#1', 'jamesc/beamtalk/issues/1', 'BT-1\nBT-2', 'jamesc/beamtalk#1\n', ' BT-1']) {
    expect(parseIssueRef(bad), bad).toBeNull();
    expect(issueUrl(bad), bad).toBeNull();
  }
});

test('the switch: no file is linear, a file says which, and anything else in it is an error', () => {
  const root = mkdtempSync(join(tmpdir(), 'uat-switch-'));
  expect(issueTracker(root)).toBe('linear');
  mkdirSync(join(root, '.github'));
  const say = (text: string) => writeFileSync(join(root, SWITCH_FILE), text);
  say('{"tracker": "github"}\n');
  expect(issueTracker(root)).toBe('github');
  say('{"tracker": "linear"}\n');
  expect(issueTracker(root)).toBe('linear');
  for (const bad of ['', '{}', '{"tracker": "GitHub"}', '{"tracker": "github", "x": 1}', '"github"']) {
    say(bad);
    expect(() => issueTracker(root), bad).toThrow();
  }
});
