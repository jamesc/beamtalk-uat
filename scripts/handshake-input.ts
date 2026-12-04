// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Checks the Gate run's downloaded handshake input for handshake.yml: it is kept only when the
// run's own `Gate result` job of that attempt recorded its sha256 (BT-5766, lib/provenance.ts
// verifiedHandshakeInput). Any job of the Gate run can upload an artifact under any name, and a
// macOS or Windows leg there runs third-party code as the runner user (BT-5380): the input is not
// the result job's for its NAME.
//
//   GITHUB_REPOSITORY, RUN_ID   the Gate run (GH_TOKEN is read by `gh`)
//   FOUND, FOUND_ATTEMPT        whether the previous step downloaded `handshake-input-<attempt>`
//   HANDSHAKE_DIR               where it was downloaded (default: handshake-in)
//   PROVENANCE_RECORDS_FILE     test only: each attempt's record notices, JSON {attempt: [message]}
//
// GITHUB_OUTPUT: found (true/false). Exits 1, deleting the file, when it is not the input the
// attempt's record vouches for, or the record cannot be read: beamtalk then hears nothing, and the
// run is red and says why. Never a dispatch built from a file another job uploaded.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { ghRecordsApi, HANDSHAKE_FILE, handshakeArtifact, readRecord, RECORD_JOB, RECORD_TITLE, verifiedHandshakeInput, type RecordsApi } from '../lib/provenance.ts';

const dir = process.env.HANDSHAKE_DIR || 'handshake-in';
if (process.env.FOUND !== 'true') {
  writeOutput('found', 'false');
  process.exit(0);
}
const runId = Number(process.env.RUN_ID || NaN);
const attempt = Number(process.env.FOUND_ATTEMPT || NaN);
const refuse = (why: string): never => {
  rmSync(join(dir, HANDSHAKE_FILE), { force: true });
  console.log(`::error title=handshake::${why.replace(/[\r\n]+/g, ' ')}; sending nothing`);
  writeOutput('found', 'false');
  process.exit(1);
};
try {
  if (!(Number.isInteger(runId) && runId > 0) || !(Number.isInteger(attempt) && attempt >= 1)) throw new Error('RUN_ID and FOUND_ATTEMPT are required');
  const api: RecordsApi = process.env.PROVENANCE_RECORDS_FILE ? fileRecords(process.env.PROVENANCE_RECORDS_FILE) : ghRecordsApi(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat');
  if (verifiedHandshakeInput(readRecord(api, runId, attempt), dir, attempt) === undefined) {
    refuse(`${handshakeArtifact(attempt)} of gate run ${runId} is not the input its Gate result job recorded (no uat-provenance record vouches for it)`);
  }
  console.log(`${handshakeArtifact(attempt)}: its sha256 is on attempt ${attempt}'s record`);
  writeOutput('found', 'true');
} catch (e) {
  refuse(`could not check the gate run's handshake input: ${(e as Error).message.split('\n')[0]}`);
}

/** Test only: the notices of each attempt's `Gate result` job, from a JSON {attempt: [message, ...]}. */
function fileRecords(path: string): RecordsApi {
  const notes = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string[]>;
  return {
    jobs: (_run, a) => (notes[String(a)] ? [{ id: a, name: RECORD_JOB, run_attempt: a }] : []),
    annotations: (id) => (notes[String(id)] ?? []).map((message) => ({ annotation_level: 'notice', title: RECORD_TITLE, message })),
  };
}
