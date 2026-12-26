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
 *   - handshake.yml folds the candidate's security verdict into `uat-gate` (none recorded is a
 *     `failure`, BT-7006): when the candidate's run completes (`findSecurityRecord`), and again when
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
import { downloadVerifiedHandshake } from './provenance.ts';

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
  /** ISO 8601: when the run was created (a re-run keeps it). */
  created_at: string;
}

export interface GateRunsApi {
  /** One page of COMPLETED Gate runs, newest first. */
  runs(page: number): Promise<GateRun[]>;
  /** One page of a run's artifacts. */
  artifacts(runId: number, page: number): Promise<RunArtifact[]>;
  /** One JSON file from a run's artifact: parsed as JSON, never executed. */
  readJson(runId: number, artifact: string, file: string): Promise<unknown>;
  /**
   * BT-5766: the run's `handshake-input-<attempt>`, parsed as JSON, only when that attempt's
   * `Gate result` job recorded its sha256 (lib/provenance.ts verifiedHandshakeInput); undefined
   * otherwise. Never read by name: another job of the run could have uploaded it.
   */
  readHandshakeInput(runId: number, attempt: number): Promise<unknown>;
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
  /** The `Gate · security results` run that recorded it, and when it was created. */
  runId: number;
  createdAt: string;
  record: SecurityResultsPayload;
}

const at = (iso: string) => {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`not a timestamp: ${JSON.stringify(iso)}`);
  return t;
};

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
    if (record) out.push({ runId: run.id, createdAt: run.created_at, record });
  }
  return out;
}

/**
 * The newest recorded security results for `sha` whose run was created at or after `notBefore`
 * (the candidate's run: its security-dispatch job started the private run, so results recorded
 * before it are another bundle's, a nightly's on the same commit, say). The newest wins: a private
 * re-run's word replaces an earlier one, whichever handshake runs last.
 */
export async function findSecurityRecord(api: GateRunsApi, sha: string, notBefore: string): Promise<SecurityRecord | undefined> {
  const from = at(notBefore);
  for await (const run of gateRuns(api, (t) => t.startsWith(SECURITY_RUN_TITLE))) {
    if (at(run.created_at) < from) return undefined; // newest first: everything after is older
    const record = await readSecurityRecord(api, run.id);
    if (record && record.sha === sha) return { runId: run.id, createdAt: run.created_at, record };
  }
  return undefined;
}

export interface CandidateRun {
  runId: number;
  createdAt: string;
  conclusion: string;
  input: HandshakeInput;
}

/**
 * The newest decided release candidate run whose payload has this `sha`, with the handshake
 * input it recorded. `undefined` when there is none yet (its run is still in progress, say):
 * its own handshake then folds the results in when it completes.
 */
export async function findCandidateRun(api: GateRunsApi, sha: string, notAfter: string): Promise<CandidateRun | undefined> {
  const until = at(notAfter);
  for await (const run of gateRuns(api, (t) => t.startsWith(RELEASE_RUN_TITLE))) {
    if (at(run.created_at) > until) continue; // created after the results: not the run that asked for them
    const attempt = await findHandshakeAttempt((p) => api.artifacts(run.id, p), run.run_attempt);
    if (attempt === undefined) continue;
    const input = HandshakeInput.safeParse(await api.readHandshakeInput(run.id, attempt));
    if (!input.success) continue;
    const payload = ArtifactPayload.safeParse(input.data.payload);
    if (payload.success && payload.data.channel === 'release' && payload.data.sha === sha) return { runId: run.id, createdAt: run.created_at, conclusion: run.conclusion!, input: input.data };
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
    async readHandshakeInput(runId, attempt) {
      const text = downloadVerifiedHandshake(repo, runId, attempt);
      return text === undefined ? undefined : (JSON.parse(text) as unknown);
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
 * The completed nightlies, newest first, each with its candidate's sha and the results of ITS OWN
 * private run (graduate.yml, BT-5433): the first results recorded for that sha after the night's
 * run was created and before the next nightly was. Several nights on one commit therefore never
 * share one private run's results. A night that was skipped or superseded is not a night. A night
 * with no readable handshake input is a red night (no sha).
 */
export async function securityHistory(api: GateRunsApi, limit: number): Promise<{ runId: number; sha?: string; results?: SecurityResultsPayload['results'] }[]> {
  const records = await listSecurityRecords(api); // newest first
  const nights: { runId: number; sha?: string; results?: SecurityResultsPayload['results'] }[] = [];
  let newer = Infinity; // when the next (newer) counted nightly was created
  for await (const run of gateRuns(api, (t) => NIGHTLY_RUN_TITLE.test(t))) {
    if (nights.length >= limit) break;
    const created = at(run.created_at);
    const window = [created, newer] as const;
    const attempt = await findHandshakeAttempt((p) => api.artifacts(run.id, p), run.run_attempt);
    const input = attempt === undefined ? undefined : HandshakeInput.safeParse(await api.readHandshakeInput(run.id, attempt));
    const payload = input?.success ? ArtifactPayload.safeParse(input.data.payload) : undefined;
    // No readable input is a red night, never a skipped one: it cannot be shown green.
    if (!input?.success || !payload?.success) {
      nights.push({ runId: run.id });
      newer = created;
      continue;
    }
    // A skipped or superseded run is not a night: it neither counts nor bounds an older night's
    // window (that night's private results may land after it).
    if (input.data.result === 'skipped' || input.data.result === 'superseded') continue;
    newer = created;
    const sha = payload.data.sha;
    const own = records.filter((r) => r.record.sha === sha && at(r.createdAt) >= window[0] && at(r.createdAt) < window[1]).at(-1); // the oldest
    nights.push({ runId: run.id, sha, results: own?.record.results });
  }
  return nights;
}
