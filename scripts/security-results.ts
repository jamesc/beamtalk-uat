// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// gate.yml's `security-results` job (BT-5320): read the private run's results dispatch as data,
// check it against targets.toml's [[security.test]] IDs, and write the job summary. Exits 1 on a
// contract error or a red BLOCKING test; an incubating red is recorded and never fails.
// BT-5433: with RECORD_DIR, the PARSED payload (never the raw dispatch) is written to
// RECORD_DIR/security-results.json, which the job uploads so handshake.yml and graduate.yml tie
// the results to their candidate by its sha. A payload that fails the schema records nothing.
//
//   PAYLOAD_JSON='{"run_id":1,"sha":"…","results":{...}}' npx tsx scripts/security-results.ts
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { securityVerdict, renderSecuritySummary } from '../lib/security-results.ts';
import { loadTargets } from '../lib/targets.ts';
import { SecurityResultsPayload } from '../schemas/dispatch.ts';

const parsed = SecurityResultsPayload.safeParse(JSON.parse(process.env.PAYLOAD_JSON || 'null'));
if (!parsed.success) {
  // Only the top-level field and the issue code: a record key, an unknown key or a Zod message can
  // carry text the sender put there, and this log is public.
  const where = (p: PropertyKey[]) => (p[0] === 'run_id' || p[0] === 'sha' || p[0] === 'results' ? String(p[0]) : 'payload');
  console.log(`::error title=security-results::the payload does not match the contract (${[...new Set(parsed.error.issues.map((i) => `${where(i.path)}: ${i.code}`))].join('; ')})`);
  process.exit(1);
}
if (process.env.RECORD_DIR) {
  mkdirSync(process.env.RECORD_DIR, { recursive: true });
  // Rebuilt field by field from the parsed data: exactly {run_id, sha, results}.
  const { run_id, sha, results } = parsed.data;
  writeFileSync(join(process.env.RECORD_DIR, 'security-results.json'), JSON.stringify({ run_id, sha, results }));
}
const v = securityVerdict(loadTargets(), parsed.data);
const summary = renderSecuritySummary(v, parsed.data.run_id, parsed.data.sha);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
for (const e of v.errors) console.log(`::error title=security-results::${e}`);
if (v.blockingReds.length) console.log(`::error title=security-results::blocking security test(s) red: ${v.blockingReds.join(', ')}`);
process.exit(v.ok ? 0 : 1);
