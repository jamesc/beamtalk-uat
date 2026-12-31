// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** Where new issues go (BT-7559). */
export type Tracker = 'linear' | 'github';

/** The one switch, the same file as in jamesc/beamtalk. It is under `.github/`, so turning it needs the owner. */
export const SWITCH_FILE = '.github/issue-tracker.json';

/** What the switch says. No file is `linear`, as it was before the switch; a file that says anything else is an error, never a guess. */
export function issueTracker(root = join(import.meta.dirname, '..')): Tracker {
  const file = join(root, SWITCH_FILE);
  if (!existsSync(file)) return 'linear';
  return z.strictObject({ tracker: z.enum(['linear', 'github']) }).parse(JSON.parse(readFileSync(file, 'utf8'))).tracker;
}
