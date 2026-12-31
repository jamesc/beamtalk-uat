// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// triage.yml's `analyse` job (BT-5717): the agent's prompt in, its notes out, both as data.
//
//   tsx scripts/triage/analysis.ts --prompt <analysis-input.json>
//        writes the `prompt` output: the prompt, JSON-encoded on one line (the workflow passes
//        `fromJSON(...)` to the agent as an action input, never through a shell)
//   tsx scripts/triage/analysis.ts --validate <agent's output dir> --input <analysis-input.json> --out <analysis.json>
//        checks every file the agent wrote (lib/triage-analysis.ts validateNotes) and writes only
//        the validated fields. A secret-shaped string anywhere: nothing is written, exit 1.
//
// This script runs in the agent's job but not in the agent's process; the agent cannot write
// outside its output directory, so it cannot change this script or what it reads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeOutput } from '../../lib/gh-output.ts';
import { issueTracker } from '../../lib/issue-tracker.ts';
import { AnalysisInputs, askedFingerprints, buildAnalysisPrompt, readAgentOutput, validateNotes } from '../../lib/triage-analysis.ts';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const input = AnalysisInputs.parse(JSON.parse(readFileSync(arg('prompt') ?? arg('input') ?? 'analysis-input.json', 'utf8')));

if (arg('prompt')) {
  writeOutput('prompt', JSON.stringify(buildAnalysisPrompt(input)));
  writeOutput('reds', String(input.length));
} else if (arg('validate')) {
  const v = validateNotes(readAgentOutput(arg('validate')!), askedFingerprints(input));
  const out = arg('out') ?? 'analysis.json';
  mkdirSync(dirname(out), { recursive: true });
  if (v.secret) {
    // Fail closed: the agent was steered into writing something secret-shaped. Nothing leaves.
    console.log('::error title=triage analysis::the agent wrote a secret-shaped string; no note is uploaded or posted');
    writeFileSync(out, '[]\n');
    process.exit(1);
  }
  // At `github` the notes go to public issues, and this artifact is public (BT-7559). Fail closed too.
  if (issueTracker() === 'github' && v.notes.some((n) => n.class === 'security')) {
    console.log('::error title=triage analysis::a note was held back; no note is uploaded or posted. A person has to look at the new Bugs of this run');
    writeFileSync(out, '[]\n');
    process.exit(1);
  }
  for (const d of v.dropped) console.log(`::warning title=triage analysis::${d.file.replace(/[^\w.-]/g, '_').slice(0, 80)}: dropped (${d.reason.replace(/[\r\n]+/g, ' ').slice(0, 200)})`);
  writeFileSync(out, `${JSON.stringify(v.notes, null, 2)}\n`);
  console.log(`${v.notes.length} note(s) validated, ${v.dropped.length} dropped`);
} else {
  console.error('usage: analysis.ts --prompt <input.json> | --validate <dir> --input <input.json> --out <file>');
  process.exit(2);
}
