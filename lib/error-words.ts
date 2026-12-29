// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of two errors that a user meets often, for the tests that hold a release to them.
 *
 * BT-7377 rewrote them for 0.12.0, on the owner's word (2026-12-29), and then put the names in
 * backticks, which builds from before that don't have yet. A release before 0.12.0 is held to
 * the old words. From 0.12.0 on both are accepted, as builds of that line from before the change
 * are still tested; remove the old ones once 0.12.0 is out. Either way the text has to name what
 * was wrong: words that name nothing, or something else, still fail.
 */
import { releasedSince } from './version.ts';

function either(version: string, old: string, since012: string): string {
  return releasedSince(version, '0.12.0') ? `(?:${since012}|${old})` : old;
}

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `name` as the new words show it, with its backticks or without, but never with only one. */
function shown(name: string): string {
  return `(?:\`${literal(name)}\`|${literal(name)})`;
}

/**
 * The class `name` doesn't exist, as the source of a regular expression. `old` is what the place
 * said before 0.12.0, where that wasn't `Unknown class: Name`.
 */
export function noSuchClass(version: string, name: string, old = `Unknown class: ${name}`): string {
  return either(version, `${literal(old)}(?!\\w)`, `No class is called ${shown(name)}\\.`);
}

/** Something was sent `selector`, which it doesn't have; `receiver` is its class, where the test knows it. */
export function noSuchMethod(version: string, selector: string, receiver = ''): string {
  const who = receiver ? `\\b${literal(receiver)} ` : '';
  return who + either(version, `does not understand '${literal(selector)}'`, `has no ${shown(selector)}\\.`);
}
