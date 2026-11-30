// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// edge-hourly's "did edge move?" input (ADR 0154 § 10). Installs the linux toolchain from
// the resolve artifact into a scratch prefix and asks IT for its version: the bytes, not
// the release title, say which commit they were built from (`0.6.0-edge+afff161`).
// This runs the first-party toolchain under test, never third-party code.
//
//   tsx scripts/edge-identity.ts <resolve-artifact-dir>
// Outputs: version (e.g. 0.6.0-edge+afff161), commit (afff161), marker (an artifact name).
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { edgeIdentity } from '../lib/registry.ts';
import { installFromManifest } from '../lib/toolchain.ts';

const dir = process.argv[2] ?? 'resolved';
const info = await installFromManifest(dir, 'linux-x86_64', join(mkdtempSync(join(tmpdir(), 'btuat-edge-')), 'install'));
const id = edgeIdentity(info.version);
for (const [k, v] of Object.entries(id)) {
  console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
}
