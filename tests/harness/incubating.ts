// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

import { parseTargets } from '../../lib/targets.ts';

/**
 * targets.toml's text with test `id` `incubating` on every target. The self-tests that check what
 * triage does with an incubating red start from the real file, where the graduation bot may turn
 * any test `blocking` (BT-7006); what they check must not depend on that.
 */
export function asIncubating(targetsText: string, id: string): string {
  const blocks = targetsText.split(/^(?=\[\[test\]\]$)/m);
  const at = blocks.findIndex((b) => b.includes(`\nid = ${JSON.stringify(id)}\n`));
  if (at < 0) throw new Error(`targets.toml: no [[test]] block for ${id}`);
  blocks[at] = blocks[at]!.replace(/^status_by_target = .*\n/m, '').replace(/^status = "blocking"$/m, 'status = "incubating"');
  const text = blocks.join('');
  parseTargets(text);
  return text;
}
