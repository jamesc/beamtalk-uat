// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Finds the Gate run's `handshake-input-<n>` artifact across every page of its artifact
// list (handshake.yml; lib/handshake.ts findHandshakeAttempt, BT-5385).
//
//   GITHUB_REPOSITORY, RUN_ID, ATTEMPT   the Gate run (GH_TOKEN is read by `gh`)
//
// GITHUB_OUTPUT: found (true/false), attempt. Exits 1 if the listing cannot be read, so a
// failed lookup is a red run and never "nothing to send".
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { ARTIFACT_PAGE_SIZE, findHandshakeAttempt, type RunArtifact } from '../lib/handshake.ts';

function output(k: string, v: string): void {
  console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
}

const repo = process.env.GITHUB_REPOSITORY ?? '';
const runId = process.env.RUN_ID ?? '';
const attempt = Number(process.env.ATTEMPT || NaN);
try {
  if (!repo || !runId || !(Number.isInteger(attempt) && attempt >= 1)) throw new Error('GITHUB_REPOSITORY, RUN_ID and ATTEMPT are required');
  const found = await findHandshakeAttempt(async (page) => {
    const out = execFileSync('gh', ['api', `repos/${repo}/actions/runs/${runId}/artifacts?per_page=${ARTIFACT_PAGE_SIZE}&page=${page}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return (JSON.parse(out) as { artifacts: RunArtifact[] }).artifacts;
  }, attempt);
  output('found', found === undefined ? 'false' : 'true');
  if (found !== undefined) output('attempt', String(found));
} catch (e) {
  console.log(`::error title=handshake::could not list the gate run's artifacts: ${[(e as Error).message.split('\n')[0], String((e as { stderr?: unknown }).stderr ?? '').trim().split('\n')[0]].filter(Boolean).join(': ')}`);
  process.exit(1);
}
