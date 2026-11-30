// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Plans the promotion handshake for a decided gate run (gate.yml `handshake` job;
// lib/handshake.ts, BT-5314). Writes what to send; the workflow sends it with tokens
// it reads by name, so this script never sees a secret.
//
//   EVENT_NAME / EVENT_ACTION / PAYLOAD_JSON   the trigger (as in scripts/resolve.ts)
//   RESULT    the `result` job's output: success | failure | inconclusive | superseded | skipped
//   RUN_ID    github.run_id
//   OUT_DIR   where dispatch.json is written (default: handshake)
//
// GITHUB_OUTPUT: sha, status (true/false), context, state, description, dispatch (true/false).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planHandshake } from '../lib/handshake.ts';

function output(k: string, v: string): void {
  console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v.replace(/[\r\n]/g, ' ')}\n`);
}

const outDir = process.env.OUT_DIR || 'handshake';
const plan = planHandshake({
  eventName: process.env.EVENT_NAME || '',
  action: process.env.EVENT_ACTION || undefined,
  payload: process.env.PAYLOAD_JSON ? JSON.parse(process.env.PAYLOAD_JSON) : undefined,
  result: process.env.RESULT || '',
  runId: Number(process.env.RUN_ID),
});

if (plan.skip) {
  console.log(`::notice title=handshake::${plan.skip}`);
  output('status', 'false');
  output('dispatch', 'false');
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
