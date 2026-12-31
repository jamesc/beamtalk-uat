// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Link the Bugs triage filed for INCUBATING reds from targets.toml (`issues = [...]`).
//   tsx scripts/triage/link.ts triage-out/links.json
// links.json derives from a run's logs, so it is validated: every id must be a test
// already in targets.toml and every issue must be named BT-<n> or owner/repo#<n>.
//
//   tsx scripts/triage/link.ts --renumber numbers.json
// For the day the open issues move to GitHub (BT-7559): numbers.json is {"BT-1": "jamesc/beamtalk#1", ...},
// and every link of targets.toml to a key becomes a link to its value.
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { linkIssues, renumberLinks } from '../../lib/triage.ts';
import { IssueLink, TARGETS_TOML, parseTargets } from '../../lib/targets.ts';

if (process.argv[2] === '--renumber') {
  const numbers = new Map(Object.entries(z.record(IssueLink, IssueLink).parse(JSON.parse(readFileSync(process.argv[3]!, 'utf8')))));
  const old = readFileSync(TARGETS_TOML, 'utf8');
  const renumbered = renumberLinks(old, numbers);
  parseTargets(renumbered);
  writeFileSync(TARGETS_TOML, renumbered);
  console.log(old === renumbered ? 'nothing to renumber' : 'targets.toml: links renumbered');
  process.exit(0);
}

const Links = z.array(z.object({ id: z.string().min(1), issue: IssueLink }));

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
