// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Plans the promotion handshake for a COMPLETED gate run (handshake.yml; lib/handshake.ts,
// BT-5314). Writes what to send; the workflow sends it with the token it reads by name, so
// this script never sees a secret.
//
//   HANDSHAKE_INPUT  the Gate run's handshake.json (from its `handshake-input-<attempt>` artifact)
//   RUN_ID           the Gate run's id (github.event.workflow_run.id)
//   RUN_CONCLUSION   its conclusion (github.event.workflow_run.conclusion)
//   CANDIDATE_RUN_ID, CANDIDATE_CONCLUSION
//                    set when the completed run is a `Gate · security results` run: the release
//                    candidate run to plan instead (scripts/handshake-security.ts, BT-5433)
//   SECURITY_RECORD  the candidate's recorded security results, if any (handshake-security.ts)
//   OUT_DIR          where dispatch.json is written (default: handshake)
//
// A release candidate's result folds in its security verdict: absent or mismatched results are a
// `failure` (BT-7006); a red is one once the test is `blocking` (targets.toml, this checkout; BT-5433).
//
// GITHUB_OUTPUT: sha, run_id, status (true/false), context, state, description, dispatch (true/false).
// Exits 1 when the input is unusable (no input, a malformed payload): beamtalk hears nothing,
// so the run must be red and say why.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutput } from '../lib/gh-output.ts';
import { HandshakeInput, planHandshake } from '../lib/handshake.ts';
import { securityGate } from '../lib/security-results.ts';
import { loadTargets } from '../lib/targets.ts';
import { ArtifactPayload, SecurityResultsPayload } from '../schemas/index.ts';

function output(k: string, v: string): void {
  writeOutput(k, v.replace(/[\r\n]/g, ' '));
}
const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

const outDir = process.env.OUT_DIR || 'handshake';
let input: HandshakeInput;
try {
  input = HandshakeInput.parse(JSON.parse(readFileSync(process.env.HANDSHAKE_INPUT || 'handshake-in/handshake.json', 'utf8')));
} catch (e) {
  console.log(`::error title=handshake::no usable handshake input from gate run ${process.env.RUN_ID}: ${cmd((e as Error).message.split('\n')[0] ?? '')}`);
  output('status', 'false');
  output('dispatch', 'false');
  process.exit(1);
}

const runId = Number(process.env.CANDIDATE_RUN_ID || process.env.RUN_ID);
const recordPath = process.env.SECURITY_RECORD || '';
// The record is data the security-results job wrote from a parsed payload; check it again here.
const record = recordPath && existsSync(recordPath) ? SecurityResultsPayload.parse(JSON.parse(readFileSync(recordPath, 'utf8'))) : undefined;
const payload = ArtifactPayload.safeParse(input.payload);
const plan = planHandshake({
  eventName: input.event_name,
  action: input.action,
  payload: input.payload,
  result: input.result,
  runId,
  runConclusion: process.env.CANDIDATE_CONCLUSION || process.env.RUN_CONCLUSION || '',
  security: payload.success ? securityGate(loadTargets(), record, payload.data.sha, input.security_dispatch) : undefined,
});

if (plan.note) {
  console.log(`::warning title=handshake::${cmd(plan.note)}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Handshake\n\n${plan.note.replace(/[\r\n]+/g, ' ')}\n`);
}
if (plan.skip) {
  console.log(`::${plan.error ? 'error' : 'notice'} title=handshake::${cmd(plan.skip)}`);
  output('status', 'false');
  output('dispatch', 'false');
  if (plan.error) process.exit(1);
} else {
  output('sha', plan.sha ?? '');
  output('run_id', String(runId));
  output('status', plan.status ? 'true' : 'false');
  if (plan.status) {
    output('context', plan.status.context);
    output('state', plan.status.state);
    output('description', plan.status.description);
  }
  output('dispatch', plan.dispatch ? 'true' : 'false');
  if (plan.dispatch) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'dispatch.json'), JSON.stringify(plan.dispatch, null, 2));
    console.log(JSON.stringify(plan.dispatch, null, 2));
  }
}
