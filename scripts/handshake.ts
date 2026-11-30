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
//   OUT_DIR          where dispatch.json is written (default: handshake)
//
// GITHUB_OUTPUT: sha, status (true/false), context, state, description, dispatch (true/false).
// Exits 1 when the input is unusable (no input, a malformed payload): beamtalk hears nothing,
// so the run must be red and say why.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HandshakeInput, planHandshake } from '../lib/handshake.ts';

function output(k: string, v: string): void {
  console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v.replace(/[\r\n]/g, ' ')}\n`);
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

const plan = planHandshake({
  eventName: input.event_name,
  action: input.action,
  payload: input.payload,
  result: input.result,
  runId: Number(process.env.RUN_ID),
  runConclusion: process.env.RUN_CONCLUSION || '',
});

if (plan.note) console.log(`::warning title=handshake::${cmd(plan.note)}`);
if (plan.skip) {
  console.log(`::${plan.error ? 'error' : 'notice'} title=handshake::${cmd(plan.skip)}`);
  output('status', 'false');
  output('dispatch', 'false');
  if (plan.error) process.exit(1);
} else {
  output('sha', plan.sha ?? '');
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
