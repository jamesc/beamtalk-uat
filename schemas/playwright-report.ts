// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Playwright's JSON report, as the report jobs READ it from an isolated leg's artifact (BT-5380).
 *
 * A J9, J3, adversarial or perf leg runs third-party code, which can write anything into the
 * report it uploads. report.yml and perf.yml's report job parse it as data and validate it with
 * this schema before any field is used: only the fields the verdict and triage read are kept
 * (unknown keys are stripped), each with its type. A report that does not match is the leg's error, never a
 * green (lib/untrusted.ts parsePlaywrightReport).
 */
import { z } from 'zod';

const Annotation = z.object({ type: z.string(), description: z.string().optional() });
const ErrorData = z.object({ message: z.string().optional() });
/** A step, as triage reads it to find the failing one (lib/triage.ts DetailedStep). */
export interface ReportStepData {
  title: string;
  error?: z.infer<typeof ErrorData>;
  steps?: ReportStepData[];
}
const ReportStep: z.ZodType<ReportStepData> = z.lazy(() => z.object({ title: z.string(), error: ErrorData.optional(), steps: z.array(ReportStep).optional() }));
const ReportResult = z.object({
  status: z.string().optional(),
  error: ErrorData.optional(),
  errors: z.array(ErrorData).optional(),
  steps: z.array(ReportStep).optional(),
});
const ReportTest = z.object({
  projectName: z.string().optional(),
  results: z.array(ReportResult).optional(),
  status: z.string().optional(),
  annotations: z.array(Annotation).optional(),
});
const ReportSpec = z.object({ title: z.string(), file: z.string().optional(), tests: z.array(ReportTest).optional() });

export interface ReportSuiteData {
  title?: string;
  file?: string;
  specs?: z.infer<typeof ReportSpec>[];
  suites?: ReportSuiteData[];
}
const ReportSuite: z.ZodType<ReportSuiteData> = z.lazy(() =>
  z.object({
    title: z.string().optional(),
    file: z.string().optional(),
    specs: z.array(ReportSpec).optional(),
    suites: z.array(ReportSuite).optional(),
  }),
);

export const PlaywrightReportData = z.object({
  suites: z.array(ReportSuite).optional(),
  errors: z.array(ErrorData).optional(),
});
export type PlaywrightReportData = z.infer<typeof PlaywrightReportData>;
