// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Rewrites the "UAT status" issue (status.yml; lib/status-page.ts).
//
//   tsx scripts/status-page.ts [--dry-run]
//
//   GITHUB_REPOSITORY  owner/name (default jamesc/beamtalk-uat)
//   GH_TOKEN           read by `gh` itself: actions: read for the runs and artifacts, issues: write
//                      for the issue. No other secret.
//
// Every call is `gh api` (REST). Artifacts are untrusted data (BT-5380): each is downloaded as a
// zip into a fresh temporary directory, only its regular `.json` files are read as text (a
// symlink is never followed), and lib/status-page.ts Zod-checks them. Nothing is executed.
// --dry-run prints the body and writes nothing.
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  checkRepo,
  gatherStatus,
  MAX_ARTIFACT_BYTES,
  PAGE_SIZE,
  pickStatusIssue,
  renderStatusPage,
  STATUS_ISSUE_TITLE,
  STATUS_LABEL,
  type ArtifactFile,
  type ListedIssue,
  type StatusApi,
  type StatusArtifact,
  type StatusRun,
} from '../lib/status-page.ts';
import { ghRecordsApi } from '../lib/provenance.ts';
import { loadTargets } from '../lib/targets.ts';

const repo = checkRepo(process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat');
const dry = process.argv.includes('--dry-run');

const ghText = (args: string[]) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const ghJson = <T>(path: string): T => JSON.parse(ghText([path])) as T;

/** Regular files only: a symlink or anything else is never followed. */
function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

const api: StatusApi = {
  // BT-5650: a gate-result file is shown only on its run's recorded sha256 (lib/provenance.ts).
  records: ghRecordsApi(repo),
  async gateRuns(page) {
    const q = `status=completed&branch=main&event=repository_dispatch&per_page=${PAGE_SIZE}&page=${page}`;
    return ghJson<{ workflow_runs: StatusRun[] }>(`repos/${repo}/actions/workflows/gate.yml/runs?${q}`).workflow_runs;
  },
  async artifacts(runId, page) {
    return ghJson<{ artifacts: StatusArtifact[] }>(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=${PAGE_SIZE}&page=${page}`).artifacts;
  },
  async readArtifact(art) {
    const dir = mkdtempSync(join(tmpdir(), `status-art-${art.id}-`));
    try {
      const zip = execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${Number(art.id)}/zip`], { maxBuffer: MAX_ARTIFACT_BYTES * 2 });
      writeFileSync(join(dir, 'a.zip'), zip);
      // -n: never overwrite; unzip refuses entries that climb out of the target directory.
      execFileSync('unzip', ['-qq', '-n', join(dir, 'a.zip'), '-d', join(dir, 'x')]);
      const out: ArtifactFile[] = [];
      for (const f of walk(join(dir, 'x'))) {
        if (!f.endsWith('.json') || lstatSync(f).size > MAX_ARTIFACT_BYTES) continue;
        out.push({ path: relative(join(dir, 'x'), f).replaceAll('\\', '/'), text: readFileSync(f, 'utf8') });
      }
      return out;
    } catch {
      console.log(`::warning title=status page::artifact ${Number(art.id)} could not be read; left out`);
      return [];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async latestRun(file) {
    return ghJson<{ workflow_runs: Array<{ id: number; conclusion: string | null; created_at: string }> }>(
      `repos/${repo}/actions/workflows/${file}/runs?branch=main&status=completed&per_page=1`,
    ).workflow_runs[0];
  },
};

const targets = loadTargets();
const body = renderStatusPage(targets, await gatherStatus(api, targets, repo, new Date()));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
if (dry) {
  process.stdout.write(body);
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), 'status-issue-'));
const send = (method: string, path: string, payload: object) => {
  const f = join(scratch, 'payload.json');
  writeFileSync(f, JSON.stringify(payload));
  return JSON.parse(ghText(['-X', method, path, '--input', f])) as { number?: number; html_url?: string };
};

try {
  ghText([`repos/${repo}/labels/${STATUS_LABEL}`]);
} catch {
  send('POST', `repos/${repo}/labels`, { name: STATUS_LABEL, color: '0e8a16', description: 'The UAT status page (status.yml rewrites it)' });
}
const open = ghJson<ListedIssue[]>(`repos/${repo}/issues?labels=${STATUS_LABEL}&state=open&per_page=${PAGE_SIZE}`);
const existing = pickStatusIssue(open);
const res =
  existing === undefined
    ? send('POST', `repos/${repo}/issues`, { title: STATUS_ISSUE_TITLE, body, labels: [STATUS_LABEL] })
    : send('PATCH', `repos/${repo}/issues/${existing}`, { title: STATUS_ISSUE_TITLE, body });
rmSync(scratch, { recursive: true, force: true });
console.log(`${existing === undefined ? 'created' : 'updated'} ${res.html_url ?? `issue #${res.number}`}`);
