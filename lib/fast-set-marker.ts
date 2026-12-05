// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * fast-set.yml's "this build already ran" marker (BT-5650 item 3).
 *
 * It used to be a cache entry keyed `fast-set-ran-<target>-<role>-<archive sha256>`. That key is
 * predictable (the sha256 is the published archive's), and any job of any run on main that holds
 * its run's Actions token can save a cache entry: a macOS or Windows J9, J3, adversarial or perf
 * leg still runs third-party code as the runner user (BT-5380). Such a job could save the entry
 * first and stop a build from ever being tested.
 *
 * Now the marker is an ARTIFACT that fast-set.yml's `result` job uploads, and it counts only when a
 * run of the SAME caller workflow (edge-hourly-macos.yml, whose runs hold no third-party job) on
 * main, of this repository, started by its schedule, by hand or by an edge publish's
 * `repository_dispatch` (BT-5793: a dispatch always runs main's copy of the workflow), uploaded it.
 * An artifact from any other workflow's run, a branch or a fork's pull request never counts.
 */
import { execFileSync } from 'node:child_process';

export const markerName = (target: string, otpRole: string, sha256: string): string => {
  if (!/^[a-z0-9_-]+$/.test(target) || !/^(min|max)$/.test(otpRole) || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`fast-set marker: bad name parts ${JSON.stringify({ target, otpRole, sha256 })}`);
  }
  return `fast-set-ran-${target}-${otpRole}-${sha256}`;
};

export interface MarkerRun {
  workflow_id: number;
  head_branch: string | null;
  event?: string;
  head_repository?: { full_name?: string } | null;
}

export interface MarkerApi {
  /** One page (100) of the repository's artifacts with exactly this name (any run). */
  artifacts(name: string, page: number): Promise<Array<{ name: string; expired?: boolean; workflow_run?: { id?: number } | null }>>;
  /** A run's workflow, branch, event and head repository. */
  run(runId: number): Promise<MarkerRun>;
}

/** The most pages of same-named artifacts read: past that the lookup fails (and the build is tested). */
export const MAX_MARKER_PAGES = 20;

/**
 * The events whose runs may record the marker. `schedule` and `repository_dispatch` always run the
 * default branch's copy of the workflow; `workflow_dispatch` can run any branch's, so the
 * `head_branch === 'main'` check in {@link ownRun} is what keeps it to main's copy.
 */
export const MARKER_EVENTS: readonly string[] = ['schedule', 'workflow_dispatch', 'repository_dispatch'];

/** A run that may record the marker: this repository's own scheduled, manual or dispatched run, on main. */
const ownRun = (r: MarkerRun, repo: string) =>
  r.head_branch === 'main' && r.head_repository?.full_name === repo && MARKER_EVENTS.includes(r.event ?? '');

/**
 * Whether a run of the current run's workflow, on main, uploaded the marker `name`. API errors are
 * thrown: the caller then tests the build again (a missed skip costs a run, a false one a build).
 */
export async function markerSeen(api: MarkerApi, name: string, currentRunId: number, repo: string): Promise<boolean> {
  const me = await api.run(currentRunId);
  const ids = new Set<number>();
  for (let page = 1; ; page++) {
    if (page > MAX_MARKER_PAGES) throw new Error(`more than ${MAX_MARKER_PAGES} pages of artifacts named ${name}`);
    const got = await api.artifacts(name, page);
    for (const a of got) {
      if (a.name !== name || a.expired || typeof a.workflow_run?.id !== 'number') continue;
      ids.add(a.workflow_run.id);
    }
    if (got.length < 100) break;
  }
  for (const id of ids) {
    if (id === currentRunId) continue;
    const r = await api.run(id);
    // A fork's pull request can name its branch `main` and run an edited copy of this workflow.
    if (r.workflow_id === me.workflow_id && ownRun(r, repo)) return true;
  }
  return false;
}

/** The marker API through `gh api` (REST). */
export function ghMarkerApi(repo: string): MarkerApi {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`not a repository name: ${JSON.stringify(repo)}`);
  const get = (path: string) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })) as unknown;
  return {
    async artifacts(name, page) {
      return (get(`repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100&page=${page}`) as { artifacts: Array<{ name: string; expired?: boolean; workflow_run?: { id?: number } | null }> }).artifacts;
    },
    async run(runId) {
      return get(`repos/${repo}/actions/runs/${runId}`) as MarkerRun;
    },
  };
}
