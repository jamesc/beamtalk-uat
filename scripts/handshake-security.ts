// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Ties the private security results to their release candidate by its `sha` for handshake.yml
// (BT-5433; lib/security-tie.ts). Two cases, by what the completed Gate run recorded:
//
//   a candidate's run (FOUND=true, its handshake input in HANDSHAKE_INPUT): look up the newest results recorded for the payload's sha since the
//     candidate's run was created (older ones are another bundle's: a nightly on the same commit)
//     and write them to OUT_DIR/security.json for scripts/handshake.ts. None yet: nothing is
//     written, and the plan sends `failure` (owner decision 2026-12-26, BT-7006). A nightly without
//     results is only reported: nothing is promoted from it.
//   a `Gate · security results` run (FOUND=false): find the
//     newest decided release candidate run with that sha created before these results, and write
//     ITS handshake input and the newest results for it to OUT_DIR, so the candidate's handshake
//     is planned again (a fresh `uat-gate`). Not this run's results: a private re-run's newer word
//     wins, whichever handshake finishes last. No such run yet: nothing to send; its own
//     handshake folds them in.
//
//   GITHUB_REPOSITORY, RUN_ID, RUN_CREATED_AT   the completed Gate run (GH_TOKEN is read by `gh`)
//   FOUND, HANDSHAKE_INPUT       the lookup's result, and the downloaded input
//   OUT_DIR                      default: handshake-in
//
// GITHUB_OUTPUT: found (true/false: a candidate to plan), run_id and conclusion (the candidate's,
// for a results run). Every artifact is read as data and Zod-checked. Exits 1 if the API cannot be
// read: a lookup that fails is a red run, never "no results".
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { HandshakeInput } from '../lib/handshake.ts';
import { findCandidateRun, findSecurityRecord, ghGateRunsApi, readSecurityRecord } from '../lib/security-tie.ts';
import { loadTargets } from '../lib/targets.ts';
import { ArtifactPayload } from '../schemas/index.ts';

const repo = process.env.GITHUB_REPOSITORY ?? '';
const runId = Number(process.env.RUN_ID || NaN);
const runCreatedAt = process.env.RUN_CREATED_AT ?? '';
const outDir = process.env.OUT_DIR || 'handshake-in';
const notice = (s: string) => console.log(`::notice title=security results::${s}`);

try {
  if (!repo || !(Number.isInteger(runId) && runId > 0) || Number.isNaN(Date.parse(runCreatedAt))) throw new Error('GITHUB_REPOSITORY, RUN_ID and RUN_CREATED_AT are required');
  const listed = loadTargets().security.test.length > 0;
  const api = ghGateRunsApi(repo);
  mkdirSync(outDir, { recursive: true });

  if (process.env.FOUND === 'true') {
    writeOutput('found', 'true');
    if (!listed) {
      notice('targets.toml lists no security test');
    } else {
      const input = HandshakeInput.parse(JSON.parse(readFileSync(process.env.HANDSHAKE_INPUT || join(outDir, 'handshake.json'), 'utf8')));
      const payload = ArtifactPayload.safeParse(input.payload);
      if (payload.success && payload.data.channel !== 'edge') {
        const found = await findSecurityRecord(api, payload.data.sha, runCreatedAt);
        if (found) {
          writeFileSync(join(outDir, 'security.json'), JSON.stringify(found.record));
          notice(`security results for ${payload.data.sha}: recorded by run ${found.runId}`);
        } else {
          const release = payload.data.channel === 'release';
          const text = `No security results for ${payload.data.channel} ${payload.data.sha}: ${release ? 'the candidate fails until they arrive' : 'a nightly does not fail on it, but its security tests have not reported'}.`;
          console.log(`::warning title=no security results::${text}`);
          if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Security results\n\n**${text}**\n`);
        }
      }
    }
  } else if (!listed) {
    notice(`gate run ${runId} recorded no handshake input, and targets.toml lists no security test; nothing to send`);
    writeOutput('found', 'false');
  } else {
    const record = await readSecurityRecord(api, runId);
    if (!record) {
      notice(`gate run ${runId} recorded neither a handshake input nor security results; nothing to send`);
      writeOutput('found', 'false');
    } else {
      const candidate = await findCandidateRun(api, record.sha, runCreatedAt);
      const newest = candidate && (await findSecurityRecord(api, record.sha, candidate.createdAt));
      if (!candidate || !newest) {
        notice(`no decided release candidate run for ${record.sha} yet: its own handshake folds these results in`);
        writeOutput('found', 'false');
      } else {
        writeFileSync(join(outDir, 'handshake.json'), JSON.stringify(candidate.input));
        writeFileSync(join(outDir, 'security.json'), JSON.stringify(newest.record));
        notice(`results for ${record.sha}: planning release candidate run ${candidate.runId} again with the newest (run ${newest.runId})`);
        writeOutput('found', 'true');
        writeOutput('run_id', String(candidate.runId));
        writeOutput('conclusion', candidate.conclusion);
      }
    }
  }
} catch (e) {
  console.log(`::error title=security results::could not tie the security results to the candidate: ${(e as Error).message.split('\n')[0]}`);
  process.exit(1);
}
