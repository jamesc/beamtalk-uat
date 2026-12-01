// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Ties the private security results to their release candidate by its `sha` for handshake.yml
// (BT-5433; lib/security-tie.ts). Two cases, by what the completed Gate run recorded:
//
//   a candidate's run (FOUND=true, its handshake input in HANDSHAKE_INPUT): once a security test
//     is `blocking`, look up the newest recorded results for the payload's sha and write them to
//     OUT_DIR/security.json for scripts/handshake.ts. None yet: nothing is written, and the plan
//     sends `inconclusive` (absent results never pass).
//   a `Gate · security results` run (FOUND=false): once a security test is `blocking`, find the
//     newest decided release candidate run with that sha and write ITS handshake input and these
//     results to OUT_DIR, so the candidate's handshake is planned again with them (a fresh
//     `uat-gate`). No such run yet: nothing to send; its own handshake folds them in.
//
//   GITHUB_REPOSITORY, RUN_ID   the completed Gate run (GH_TOKEN is read by `gh`)
//   FOUND, HANDSHAKE_INPUT       the lookup's result, and the downloaded input
//   OUT_DIR                      default: handshake-in
//
// GITHUB_OUTPUT: found (true/false: a candidate to plan), run_id and conclusion (the candidate's,
// for a results run). Every artifact is read as data and Zod-checked. Exits 1 if the API cannot be
// read: a lookup that fails is a red run, never "no results".
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { HandshakeInput } from '../lib/handshake.ts';
import { findCandidateRun, findSecurityRecord, ghGateRunsApi, readSecurityRecord } from '../lib/security-tie.ts';
import { loadTargets } from '../lib/targets.ts';
import { ArtifactPayload } from '../schemas/index.ts';

const repo = process.env.GITHUB_REPOSITORY ?? '';
const runId = Number(process.env.RUN_ID || NaN);
const outDir = process.env.OUT_DIR || 'handshake-in';
const notice = (s: string) => console.log(`::notice title=security results::${s}`);

try {
  if (!repo || !(Number.isInteger(runId) && runId > 0)) throw new Error('GITHUB_REPOSITORY and RUN_ID are required');
  const gating = loadTargets().security.test.some((t) => t.status === 'blocking');
  const api = ghGateRunsApi(repo);
  mkdirSync(outDir, { recursive: true });

  if (process.env.FOUND === 'true') {
    writeOutput('found', 'true');
    if (!gating) {
      notice('no security test is blocking: the security results do not gate this candidate');
    } else {
      const input = HandshakeInput.parse(JSON.parse(readFileSync(process.env.HANDSHAKE_INPUT || join(outDir, 'handshake.json'), 'utf8')));
      const payload = ArtifactPayload.safeParse(input.payload);
      if (payload.success && payload.data.channel === 'release') {
        const found = await findSecurityRecord(api, payload.data.sha);
        if (found) {
          writeFileSync(join(outDir, 'security.json'), JSON.stringify(found.record));
          notice(`security results for ${payload.data.sha}: recorded by run ${found.runId}`);
        } else {
          notice(`no security results for ${payload.data.sha} yet: the candidate is inconclusive until they arrive`);
        }
      }
    }
  } else {
    const record = await readSecurityRecord(api, runId);
    if (!record) {
      notice(`gate run ${runId} recorded neither a handshake input nor security results; nothing to send`);
      writeOutput('found', 'false');
    } else if (!gating) {
      notice(`no security test is blocking: the results for ${record.sha} do not gate a release; nothing to send`);
      writeOutput('found', 'false');
    } else {
      const candidate = await findCandidateRun(api, record.sha);
      if (!candidate) {
        notice(`no decided release candidate run for ${record.sha} yet: its own handshake folds these results in`);
        writeOutput('found', 'false');
      } else {
        writeFileSync(join(outDir, 'handshake.json'), JSON.stringify(candidate.input));
        writeFileSync(join(outDir, 'security.json'), JSON.stringify(record));
        notice(`results for ${record.sha}: planning release candidate run ${candidate.runId} again with them`);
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
