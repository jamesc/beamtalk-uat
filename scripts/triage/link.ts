// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Link the Bugs triage filed for INCUBATING reds from targets.toml (`issues = [...]`).
//   tsx scripts/triage/link.ts triage-out/links.json
// links.json derives from a run's logs, so it is validated: every id must be a test
// already in targets.toml and every issue must look like BT-<n>.
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { linkIssues } from '../../lib/triage.ts';
import { TARGETS_TOML, parseTargets } from '../../lib/targets.ts';

const Links = z.array(z.object({ id: z.string().min(1), issue: z.string().regex(/^BT-\d+$/) }));

const fresh = Links.parse(JSON.parse(readFileSync(process.argv[2] ?? 'triage-out/links.json', 'utf8')));
const current = new Set(parseTargets(readFileSync(TARGETS_TOML, 'utf8')).test.map((t) => t.id));
// The links an earlier, unmerged bot PR carries (argv[3] is its targets.toml): keep them.
const carried = process.argv[3]
  ? parseTargets(readFileSync(process.argv[3], 'utf8')).test.flatMap((t) => t.issues.map((issue) => ({ id: t.id, issue }))).filter((l) => current.has(l.id))
  : [];
const links = [...carried, ...fresh];
const before = readFileSync(TARGETS_TOML, 'utf8');
const after = linkIssues(before, links);
parseTargets(after); // never emit a file the runner cannot read
if (after === before) console.log('nothing to link');
else {
  writeFileSync(TARGETS_TOML, after);
  for (const l of links) console.log(`link: ${l.id} -> ${l.issue}`);
}
