// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Tie the private security results to their candidate by its commit `sha` (BT-5433, owner
 * decision on 2026-12-01: option (a)).
 *
 * The private run echoes the candidate's `sha` in its `security-results` dispatch. gate.yml's
 * `security-results` job checks the payload and records it, re-serialised from the parsed data, as
 * the `security-results` artifact of its own `Gate · security results` run. Two readers look it up
 * here, as DATA (Zod-checked, never executed):
 *   - handshake.yml folds the candidate's security verdict into `uat-gate` once a security test
 *     is `blocking`: when the candidate's run completes (`findSecurityRecord`), and again when
 *     the results arrive after it (`findCandidateRun`);
 *   - graduate.yml counts green nightlies per security test ID by the nightly's sha
 *     (`listSecurityRecords`).
 *
 * Pure apart from the injected API, so the harness tests it without the network.
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactPayload, SecurityResultsPayload } from '../schemas/index.ts';
import { findHandshakeAttempt, HandshakeInput, type RunArtifact } from './handshake.ts';

/** The artifact gate.yml's `security-results` job uploads, and the one file in it. */
export const SECURITY_RESULTS_ARTIFACT = 'security-results';
export const SECURITY_RESULTS_FILE = 'security-results.json';
/** gate.yml's run-name for a `security-results` dispatch, and for a release candidate. */
export const SECURITY_RUN_TITLE = 'Gate · security results';
export const RELEASE_RUN_TITLE = 'Gate · release · ';

/** GitHub's page size cap. */
export const RUN_PAGE_SIZE = 100;
/** How far back a lookup goes: pages of completed Gate runs, and matching runs opened. */
export const MAX_RUN_PAGES = 10;
export const MAX_RUNS_INSPECTED = 40;

/** One Gate run, as `GET /actions/workflows/gate.yml/runs` lists it. */
export interface GateRun {
  id: number;
  display_title: string;
  event: string;
  head_branch: string | null;
  conclusion: string | null;
  run_attempt: number;
}

export interface GateRunsApi {
  /** One page of COMPLETED Gate runs, newest first. */
  runs(page: number): Promise<GateRun[]>;
  /** One page of a run's artifacts. */
  artifacts(runId: number, page: number): Promise<RunArtifact[]>;
  /** One JSON file from a run's artifact: parsed as JSON, never executed. */
  readJson(runId: number, artifact: string, file: string): Promise<unknown>;
}

/** A beamtalk dispatch on main that was decided (a cancelled run decided nothing). */
const decided = (r: GateRun) => r.event === 'repository_dispatch' && r.head_branch === 'main' && (r.conclusion === 'success' || r.conclusion === 'failure');

async function* gateRuns(api: GateRunsApi, title: (t: string) => boolean): AsyncGenerator<GateRun> {
  let inspected = 0;
  for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const runs = await api.runs(page);
    for (const r of runs) {
      if (!decided(r) || !title(r.display_title)) continue;
      if (++inspected > MAX_RUNS_INSPECTED) return;
      yield r;
    }
    if (runs.length < RUN_PAGE_SIZE) return;
  }
}

export interface SecurityRecord {
  /** The `Gate · security results` run that recorded it. */
  runId: number;
  record: SecurityResultsPayload;
}

/** The run's own recorded results, if it recorded any (a malformed payload records nothing). */
export async function readSecurityRecord(api: GateRunsApi, runId: number): Promise<SecurityResultsPayload | undefined> {
  const listed = await api.artifacts(runId, 1);
  if (!listed.some((a) => a.name === SECURITY_RESULTS_ARTIFACT && !a.expired)) return undefined;
  const parsed = SecurityResultsPayload.safeParse(await api.readJson(runId, SECURITY_RESULTS_ARTIFACT, SECURITY_RESULTS_FILE));
  return parsed.success ? parsed.data : undefined;
}

/** Every recorded security result in reach, newest first. Anything that fails the schema is skipped. */
export async function listSecurityRecords(api: GateRunsApi): Promise<SecurityRecord[]> {
  const out: SecurityRecord[] = [];
  for await (const run of gateRuns(api, (t) => t.startsWith(SECURITY_RUN_TITLE))) {
    const record = await readSecurityRecord(api, run.id);
    if (record) out.push({ runId: run.id, record });
  }
  return out;
}

/** The newest recorded security results for `sha`: the private run's latest word on that candidate. */
export async function findSecurityRecord(api: GateRunsApi, sha: string): Promise<SecurityRecord | undefined> {
  for await (const run of gateRuns(api, (t) => t.startsWith(SECURITY_RUN_TITLE))) {
    const record = await readSecurityRecord(api, run.id);
    if (record && record.sha === sha) return { runId: run.id, record };
  }
  return undefined;
}

export interface CandidateRun {
  runId: number;
  conclusion: string;
  input: HandshakeInput;
}

/**
 * The newest decided release candidate run whose payload has this `sha`, with the handshake
 * input it recorded. `undefined` when there is none yet (its run is still in progress, say):
 * its own handshake then folds the results in when it completes.
 */
export async function findCandidateRun(api: GateRunsApi, sha: string): Promise<CandidateRun | undefined> {
  for await (const run of gateRuns(api, (t) => t.startsWith(RELEASE_RUN_TITLE))) {
    const attempt = await findHandshakeAttempt((p) => api.artifacts(run.id, p), run.run_attempt);
    if (attempt === undefined) continue;
    const input = HandshakeInput.safeParse(await api.readJson(run.id, `handshake-input-${attempt}`, 'handshake.json'));
    if (!input.success) continue;
    const payload = ArtifactPayload.safeParse(input.data.payload);
    if (payload.success && payload.data.channel === 'release' && payload.data.sha === sha) return { runId: run.id, conclusion: run.conclusion!, input: input.data };
  }
  return undefined;
}

/** The largest artifact file read as data here: a results record is a few hundred bytes. */
export const MAX_RECORD_BYTES = 1024 * 1024;

/** The API through `gh` (GH_TOKEN read by gh itself). Downloads go to a fresh temporary directory. */
export function ghGateRunsApi(repo: string): GateRunsApi {
  const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    async runs(page) {
      const q = `status=completed&branch=main&event=repository_dispatch&per_page=${RUN_PAGE_SIZE}&page=${page}`;
      return (JSON.parse(gh(['api', `repos/${repo}/actions/workflows/gate.yml/runs?${q}`])) as { workflow_runs: GateRun[] }).workflow_runs;
    },
    async artifacts(runId, page) {
      return (JSON.parse(gh(['api', `repos/${repo}/actions/runs/${runId}/artifacts?per_page=${RUN_PAGE_SIZE}&page=${page}`])) as { artifacts: RunArtifact[] }).artifacts;
    },
    async readJson(runId, artifact, file) {
      const dir = mkdtempSync(join(tmpdir(), `gate-${runId}-`));
      try {
        gh(['run', 'download', String(runId), '--repo', repo, '--name', artifact, '--dir', dir]);
        const path = join(dir, file);
        if (lstatSync(path).isSymbolicLink() || statSync(path).size > MAX_RECORD_BYTES) throw new Error(`${artifact}/${file} of run ${runId} is not a plain file of at most ${MAX_RECORD_BYTES} bytes`);
        return JSON.parse(readFileSync(path, 'utf8')) as unknown;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export const NIGHTLY_RUN_TITLE = /^Gate · nightly\b/;

/**
 * The completed nightlies, newest first, each with its candidate's sha and the newest security
 * results recorded for it (graduate.yml, BT-5433). A night that was skipped or superseded is not a
 * night. A failed night with no readable handshake input is a red night (no sha).
 */
export async function securityHistory(api: GateRunsApi, limit: number): Promise<{ runId: number; sha?: string; results?: SecurityResultsPayload['results'] }[]> {
  const bySha = new Map<string, SecurityResultsPayload>();
  for (const { record } of await listSecurityRecords(api)) if (!bySha.has(record.sha)) bySha.set(record.sha, record);
  const nights: { runId: number; sha?: string; results?: SecurityResultsPayload['results'] }[] = [];
  for await (const run of gateRuns(api, (t) => NIGHTLY_RUN_TITLE.test(t))) {
    if (nights.length >= limit) break;
    const attempt = await findHandshakeAttempt((p) => api.artifacts(run.id, p), run.run_attempt);
    const input = attempt === undefined ? undefined : HandshakeInput.safeParse(await api.readJson(run.id, `handshake-input-${attempt}`, 'handshake.json'));
    const payload = input?.success ? ArtifactPayload.safeParse(input.data.payload) : undefined;
    // No readable input is a red night, never a skipped one: it cannot be shown green.
    if (!input?.success || !payload?.success) {
      nights.push({ runId: run.id });
      continue;
    }
    if (input.data.result === 'skipped' || input.data.result === 'superseded') continue;
    nights.push({ runId: run.id, sha: payload.data.sha, results: bySha.get(payload.data.sha)?.results });
  }
  return nights;
}
