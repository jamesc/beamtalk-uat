// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// The trusted step that records the provenance of the files a leg uploads (BT-5650,
// lib/provenance.ts). It runs after the tests and before the upload, and writes ONE step output,
// `entry`: the artifact's name and the sha256 of every file under ROOT whose relative path matches
// INCLUDE. The job turns it into its `p<matrix.slot>` output; a consumer reads a downloaded file
// only when its sha256 is the one recorded here for that artifact and path.
//
//   tsx scripts/provenance.ts record <root> <include-regex>
//
//   PROVENANCE_ARTIFACT   the name the next step uploads the files under
import { writeOutput } from '../lib/gh-output.ts';
import { digestTree } from '../lib/provenance.ts';

const [cmd, root, include] = process.argv.slice(2);
const artifact = process.env.PROVENANCE_ARTIFACT ?? '';
if (cmd !== 'record' || !root || !include || !artifact) {
  console.error('usage: PROVENANCE_ARTIFACT=<name> tsx scripts/provenance.ts record <root> <include-regex>');
  process.exit(2);
}
const entry = digestTree(root, artifact, new RegExp(include));
console.log(`${artifact}: ${Object.keys(entry.files).length} file(s) recorded`);
writeOutput('entry', JSON.stringify(entry));
