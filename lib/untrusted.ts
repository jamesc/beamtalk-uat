// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Data from an isolated job (J9, J3, adversarial, perf), read by a trusted one (BT-5380).
 *
 * Those jobs run third-party code, so every file they upload is untrusted: it is parsed as data,
 * validated with Zod and never executed. A file that does not match its schema is an error of
 * the leg that produced it, never a pass.
 */
import { PlaywrightReportData } from '../schemas/index.ts';
import type { PlaywrightReport } from './gate-result.ts';

/** A leg's report.json, as data. Throws (the caller records the leg's error) unless it matches. */
export function parsePlaywrightReport(text: string): PlaywrightReport {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`report.json is not JSON (${(e as Error).message})`);
  }
  const r = PlaywrightReportData.safeParse(json);
  if (!r.success) {
    const first = r.error.issues[0]!;
    throw new Error(`report.json does not match the Playwright report schema (${first.path.slice(0, 6).join('.') || '(root)'}: ${first.code})`);
  }
  return r.data;
}
