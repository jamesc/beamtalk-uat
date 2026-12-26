// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Install the perf baseline, the previous stable release (BT-5321), and write
 * .uat/baseline.json for the bench workers. Runs once per perf job, after
 * `install-toolchain` and before `playwright test --project=bench`.
 *
 *   BEAMTALK_UAT_BASELINE_DIR  the resolve job's baseline artifact (CI) -- wins
 *   BEAMTALK_UAT_BASELINE      a selector for a local run: vX.Y.Z | latest | local:<path>
 *
 * Neither, or an install that fails, means no baseline: the benchmarks run without a
 * paired ratio, say why, and are report-only. This never fails the job.
 */
import { prepareBaseline } from '../lib/perf.ts';

const b = await prepareBaseline();
if ('toolchain' in b) console.log(`baseline: ${b.toolchain.version}  (${b.toolchain.selector})\nbin:      ${b.toolchain.bin}`);
else console.log(`::notice title=perf baseline::${b.none}`);
