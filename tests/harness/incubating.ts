// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

import { parseTargets } from '../../lib/targets.ts';

/**
 * targets.toml's text with each entry of `ids` (a `[[test]]` or a `[[security.test]]`) at `status`
 * on every target. A self-test that checks what the harness does with an incubating or a blocking
 * test starts from the real file, where the graduation bot may turn any test `blocking` (BT-7006):
 * what it checks must not depend on that, so it says the status itself.
 */
function withStatus(targetsText: string, status: 'incubating' | 'blocking', ids: string[]): string {
  if (!ids.length) throw new Error('no test named');
  // An entry's own keys come before the next header, whatever that header is.
  const blocks = targetsText.split(/^(?=\[)/m);
  for (const id of ids) {
    const at = blocks.findIndex((b) => /^\[\[(security\.)?test\]\]\n/.test(b) && b.includes(`\nid = ${JSON.stringify(id)}\n`));
    if (at < 0) throw new Error(`targets.toml: no [[test]] or [[security.test]] block for ${id}`);
    blocks[at] = blocks[at]!.replace(/^status_by_target = .*\n/m, '').replace(/^status = "\w+"/m, `status = "${status}"`);
  }
  const text = blocks.join('');
  const parsed = parseTargets(text);
  for (const id of ids) {
    const e = parsed.test.find((t) => t.id === id);
    const got = e ? [e.status, ...Object.values(e.status_by_target)] : [parsed.security.test.find((t) => t.id === id)?.status];
    if (got.some((s) => s !== status)) throw new Error(`targets.toml: ${id} is ${got.join(', ')}, not ${status}`);
  }
  return text;
}

export const asIncubating = (targetsText: string, ...ids: string[]): string => withStatus(targetsText, 'incubating', ids);
export const asBlocking = (targetsText: string, ...ids: string[]): string => withStatus(targetsText, 'blocking', ids);

/** The ids of `file`'s tests that can graduate: every one that is not `advisory`. */
export const graduatingIds = (targetsText: string, file: string): string[] =>
  parseTargets(targetsText)
    .test.filter((t) => t.id.startsWith(`${file}::`) && t.status !== 'advisory')
    .map((t) => t.id);
