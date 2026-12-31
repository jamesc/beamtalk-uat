// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The "UAT status" issue (owner request, 2026-12-02): one pinned issue that status.yml rewrites
 * after every Gate run, so a glance shows what the gate is doing.
 *
 * Two halves, both free of I/O so the harness tests them without the network:
 *   - `gatherStatus` picks what to show through an injected {@link StatusApi} (scripts/status-page.ts
 *     wires it to `gh api`): the newest decided Gate run per channel, the leg results of the newest
 *     nightly and edge runs, and the last GRADUATION_STREAK nightlies for the green streaks.
 *   - `renderStatusPage` turns that into the issue's markdown.
 *
 * SAFETY (BT-5380, CLAUDE.md "Third-party code"). Every artifact is untrusted data: only the
 * `gate-result-*` names the trusted jobs upload are read (`isGraduationArtifact`: since BT-5716 the
 * `result` job's `gate-result-verdict-<attempt>`, plus the J9 and perf report jobs'; for an attempt the
 * run reached), each file is Zod-checked (`parseGateResultFile`), and nothing is executed. The
 * handshake input (written by the `result` job; handshake.yml reads it the same way) is Zod-checked
 * too. The page renders only: test ids that are listed in targets.toml, target names (an enum),
 * counts, statuses and `BT-n` links from targets.toml. Free-text error lines, unlisted ids and any
 * other string from an artifact are never printed. The one payload string shown, the version, must
 * match a plain version pattern and is rendered in a code span.
 */
import { ArtifactPayload, type Channel, type TargetName } from '../schemas/index.ts';
import { RunResult, parseLegResultArtifact, type GateResult } from './gate-result.ts';
import { GRADUATION_STREAK, isGraduationArtifact, mergeLegs, parseGateResultFile, targetOutcome, type NightlyRun } from './graduation.ts';
import { HandshakeInput } from './handshake.ts';
import { combineResults, securityGate } from './security-results.ts';
import { findSecurityRecord, type GateRunsApi } from './security-tie.ts';
import { gatesOn, runsOnChannel, statusOn, type TargetsFile } from './targets.ts';
import { HANDSHAKE_FILE, handshakeArtifact, readRecord, readRecords, sha256, type RecordsApi } from './provenance.ts';
import { issueUrl } from './issue-ref.ts';

/** The issue's title, label and hidden marker (the marker identifies the issue the bot owns). */
export const STATUS_ISSUE_TITLE = 'UAT status';
export const STATUS_LABEL = 'uat-status';
export const STATUS_MARKER = '<!-- uat-status-page: rewritten by .github/workflows/status.yml; edits are overwritten -->';
/** The only author whose issue the workflow rewrites (status.yml runs with GITHUB_TOKEN). */
export const STATUS_BOT = 'github-actions[bot]';

/** Channels, in the order the page shows them. */
export const STATUS_CHANNELS: readonly Channel[] = ['release', 'nightly', 'edge'];
/** Channels whose newest run is drawn as a grid. */
export const GRID_CHANNELS: readonly Channel[] = ['nightly', 'edge'];

/** GitHub's page size cap, and how far back the run listing goes. */
export const PAGE_SIZE = 100;
export const MAX_RUN_PAGES = 5;
export const MAX_ARTIFACT_PAGES = 50;
/** The largest artifact read as data here: a leg's gate result is a few hundred KiB at most. */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
/** How many rows a list shows before "and N more" (an issue body is at most 65536 characters). */
export const MAX_LIST_ROWS = 40;
export const MAX_STREAK_ROWS = 10;

/** One Gate run, as `GET /actions/workflows/gate.yml/runs` lists it. */
export interface StatusRun {
  id: number;
  display_title: string;
  event: string;
  head_branch: string | null;
  status?: string;
  conclusion: string | null;
  run_attempt: number;
  created_at: string;
}

/** One artifact, as `GET /actions/runs/{id}/artifacts` lists it. */
export interface StatusArtifact {
  id: number;
  name: string;
  expired?: boolean;
  size_in_bytes?: number;
}

/** One file of a downloaded artifact: its path inside the artifact and its text. Regular files only. */
export interface ArtifactFile {
  path: string;
  text: string;
}

export interface StatusApi {
  /** One page of COMPLETED Gate runs on main started by a repository_dispatch, newest first. */
  gateRuns(page: number): Promise<StatusRun[]>;
  /** One page of a run's artifacts. */
  artifacts(runId: number, page: number): Promise<StatusArtifact[]>;
  /** An artifact's regular `.json` files, as text: read as data, never executed. */
  readArtifact(artifact: StatusArtifact): Promise<ArtifactFile[]>;
  /** The newest completed run of a workflow on main, if any (the linked-issues check, graduation). */
  latestRun(workflowFile: string): Promise<{ id: number; conclusion: string | null; created_at: string } | undefined>;
  /**
   * BT-5650: the runs' provenance records (lib/provenance.ts). When set, a gate-result file is shown
   * only when its sha256 is the one the run's `Gate result` job recorded for it.
   */
  records?: RecordsApi;
}

/** A decided Gate run of one channel, as the page shows it. */
export interface ChannelStatus {
  channel: Channel;
  runId: number;
  createdAt: string;
  /**
   * `success | failure | inconclusive` as handshake.yml sends it, or `unknown` when the run recorded
   * no usable result. For a release candidate, the security results recorded for its sha are folded
   * in exactly as handshake.yml folds them (BT-5433): none is a `failure` (BT-7006).
   */
  result: RunResult | 'unknown';
  /** Whether the security tests ran for this release candidate or nightly (BT-7006); unset: not looked up. */
  security?: 'ran' | 'not run';
  version?: string;
  sha?: string;
  /** Merged leg results (one per target and OTP role); set for the grid channels. */
  legs?: GateResult[];
}

export interface StatusData {
  repo: string;
  generatedAt: string;
  channels: Partial<Record<Channel, ChannelStatus>>;
  /** The newest nightlies, newest first, as graduate.yml counts them (for the green streaks). */
  history: NightlyRun[];
  linkedIssues?: { runId: number; conclusion: string | null; createdAt: string };
  graduation?: { runId: number; conclusion: string | null; createdAt: string };
}

const TITLE = /^Gate · (release|nightly|edge) · /;
/** A version string worth printing (anything else from a payload is shown as `?`). */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/** A repository's `owner/name`, checked so it is safe in a URL. */
export function checkRepo(repo: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`not a repository name: ${JSON.stringify(repo)}`);
  return repo;
}

async function allArtifacts(api: StatusApi, runId: number): Promise<StatusArtifact[]> {
  const out: StatusArtifact[] = [];
  for (let page = 1; page <= MAX_ARTIFACT_PAGES; page++) {
    const got = await api.artifacts(runId, page);
    out.push(...got);
    if (got.length < PAGE_SIZE) return out;
  }
  throw new Error(`run ${runId} lists more than ${MAX_ARTIFACT_PAGES * PAGE_SIZE} artifacts`);
}

const readable = (a: StatusArtifact) => !a.expired && (a.size_in_bytes ?? 0) <= MAX_ARTIFACT_BYTES;

/** A leg result file's name inside the verdict artifact (BT-5716): `<artifact name of the leg>.json`. */
const LEG_FILE = /(?:^|\/)(gate-result-[a-z0-9_-]+)\.json$/;

/**
 * A run's gate results, merged per (target, OTP role): `undefined` when it has none. Only the names
 * the trusted jobs upload are read (`isGraduationArtifact`), for an attempt the run reached: the
 * `result` job's `gate-result-verdict-<attempt>` (BT-5716: every leg of that attempt, evaluated from
 * its report), the J9 and perf report jobs' results, and, for runs from before BT-5716, a leg's own
 * `gate-result-<target>-otp<role>-<shard>-<attempt>`. EVERY reached attempt counts (BT-5716): their
 * results are merged as graduate.yml merges them, a red on any attempt winning, so a re-run of the
 * failed jobs cannot turn a cell green that the run's verdict holds red. A leg file whose target or
 * OTP role is not the one its name gives is dropped, like one that fails the schema.
 */
export async function readRunLegs(api: StatusApi, run: StatusRun, artifacts?: StatusArtifact[]): Promise<GateResult[] | undefined> {
  const chosen = (artifacts ?? (await allArtifacts(api, run.id))).filter((a) => readable(a) && isGraduationArtifact(a.name, run.run_attempt));
  if (chosen.length === 0) return undefined;
  const parts: GateResult[] = [];
  // BT-5650: a file counts only on the sha256 its run's own `Gate result` job recorded.
  const trusted = api.records ? readRecords(api.records, run.id, run.run_attempt).trusted : undefined;
  for (const art of chosen) {
    const own = parseLegResultArtifact(art.name);
    const verdict = /^gate-result-verdict-\d+$/.test(art.name);
    for (const f of await api.readArtifact(art)) {
      if (!f.path.endsWith('.json')) continue;
      if (trusted && !trusted.digests(art.name, f.path).includes(sha256(f.text))) continue;
      // In the verdict artifact each file is named for its leg: the name must parse, for a reached attempt.
      const leg = verdict ? parseLegResultArtifact(LEG_FILE.exec(f.path)?.[1] ?? '') : own;
      if (verdict && (!leg || leg.attempt < 1 || leg.attempt > run.run_attempt)) continue;
      const res = parseGateResultFile(f.text);
      if (!res) continue;
      if (leg && (res.target !== leg.target || res.otp !== leg.otp_role)) continue;
      parts.push(res);
    }
  }
  return mergeLegs(parts);
}

/**
 * BT-5766: `handshake.json` of a run's `handshake-input-<n>` artifact, only when attempt n's own
 * `Gate result` job recorded its sha256 (when the API reads records, as status.yml's does).
 */
async function handshakeFile(api: StatusApi, runId: number, n: number, art: StatusArtifact): Promise<{ path: string; text: string } | undefined> {
  const file = (await api.readArtifact(art)).find((f) => f.path === HANDSHAKE_FILE);
  if (!file || !api.records) return file;
  const record = readRecord(api.records, runId, n);
  const want = record?.entries.filter((e) => e.artifact === handshakeArtifact(n)).map((e) => e.files[HANDSHAKE_FILE]) ?? [];
  return want.includes(sha256(file.text)) ? file : undefined;
}

/** The newest `handshake-input-<n>` (n <= the run's attempt), parsed; `undefined` if none is usable. */
async function readHandshake(api: StatusApi, run: StatusRun, artifacts: StatusArtifact[]): Promise<{ result: string; payload: ArtifactPayload } | undefined> {
  let best: { art: StatusArtifact; n: number } | undefined;
  for (const a of artifacts) {
    const m = /^handshake-input-(\d+)$/.exec(a.name);
    if (!m || !readable(a)) continue;
    const n = Number(m[1]);
    if (n >= 1 && n <= run.run_attempt && (!best || n > best.n)) best = { art: a, n };
  }
  if (!best) return undefined;
  const file = await handshakeFile(api, run.id, best.n, best.art);
  if (!file) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(file.text);
  } catch {
    return undefined;
  }
  const input = HandshakeInput.safeParse(json);
  if (!input.success) return undefined;
  const payload = ArtifactPayload.safeParse(input.data.payload);
  return payload.success ? { result: input.data.result, payload: payload.data } : undefined;
}

/** The result the page shows, as handshake.yml would send it: `success` only for a run that concluded so. */
export function shownResult(recorded: string | undefined, conclusion: string | null): RunResult | 'unknown' {
  const r = RunResult.safeParse(recorded);
  if (!r.success) return 'unknown';
  return r.data === 'success' && conclusion !== 'success' ? 'inconclusive' : r.data;
}

/**
 * The security-tie lookups (lib/security-tie.ts) on top of a {@link StatusApi}: the same REST calls,
 * the same untrusted-data reading (a file is parsed as JSON, then Zod-checked by the caller).
 */
export function gateRunsApi(api: StatusApi): GateRunsApi {
  return {
    runs: (page) => api.gateRuns(page),
    artifacts: (runId, page) => api.artifacts(runId, page),
    async readHandshakeInput(runId, attempt) {
      const art = (await allArtifacts(api, runId)).find((a) => a.name === handshakeArtifact(attempt) && readable(a));
      const f = art && (await handshakeFile(api, runId, attempt, art));
      return f ? (JSON.parse(f.text) as unknown) : undefined;
    },
    async readJson(runId, artifact, file) {
      const art = (await allArtifacts(api, runId)).find((a) => a.name === artifact && readable(a));
      if (!art) throw new Error(`run ${runId} has no readable artifact ${artifact}`);
      const f = (await api.readArtifact(art)).find((x) => x.path === file);
      if (!f) throw new Error(`${artifact} of run ${runId} has no ${file}`);
      return JSON.parse(f.text) as unknown;
    },
  };
}

/**
 * A release candidate's result with its security verdict folded in, as handshake.yml does: its `tie`
 * step (scripts/handshake-security.ts) finds the record, its `plan` step (scripts/handshake.ts,
 * `planHandshake` in lib/handshake.ts) folds it in: the newest results recorded for
 * its sha since its run was created. Absent results are a `failure` (BT-7006). A nightly's result
 * is never changed: only whether its security tests ran is shown.
 */
export async function foldSecurity(api: StatusApi, targets: TargetsFile, channel: Channel, result: RunResult | 'unknown', sha: string, runCreatedAt: string): Promise<Pick<ChannelStatus, 'result' | 'security'>> {
  if (targets.security.test.length === 0) return { result };
  const found = await findSecurityRecord(gateRunsApi(api), sha, runCreatedAt);
  const gate = securityGate(targets, found?.record, sha);
  return { result: channel === 'release' && result !== 'unknown' ? combineResults(result, gate) : result, security: gate.notRun ? 'not run' : 'ran' };
}

/**
 * Everything the page shows. Runs are read newest first: the first decided run of each channel is
 * its latest; nightlies are counted the way graduate.yml counts them (a nightly with no result that
 * concluded `failure` is a red night; one that concluded `success` with none was skipped).
 */
export async function gatherStatus(api: StatusApi, targets: TargetsFile, repo: string, now: Date, streak = GRADUATION_STREAK): Promise<StatusData> {
  const channels: Partial<Record<Channel, ChannelStatus>> = {};
  const history: NightlyRun[] = [];
  const done = () => STATUS_CHANNELS.every((c) => channels[c]) && history.length >= streak;
  outer: for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const runs = await api.gateRuns(page);
    for (const run of runs) {
      if (done()) break outer;
      const m = TITLE.exec(run.display_title);
      if (!m || run.event !== 'repository_dispatch' || run.head_branch !== 'main') continue;
      if (run.conclusion !== 'success' && run.conclusion !== 'failure') continue; // cancelled: superseded
      const channel = m[1] as Channel;
      const wantLatest = !channels[channel];
      const wantHistory = channel === 'nightly' && history.length < streak;
      if (!wantLatest && !wantHistory) continue;
      const artifacts = await allArtifacts(api, run.id);
      const legs = await readRunLegs(api, run, artifacts);
      if (wantHistory) {
        if (legs && legs.length) history.push({ runId: run.id, legs });
        else if (run.conclusion === 'failure') history.push({ runId: run.id, legs: [] });
      }
      if (!wantLatest) continue;
      const hs = await readHandshake(api, run, artifacts);
      if (hs && hs.payload.channel !== channel) continue; // the title and the payload disagree: not shown
      if (hs && (hs.result === 'skipped' || hs.result === 'superseded')) continue; // nothing was decided
      if (!hs && !legs) continue; // a skipped run: no release to test, no result
      const shown = shownResult(hs?.result, run.conclusion);
      const folded = hs && channel !== 'edge' ? await foldSecurity(api, targets, channel, shown, hs.payload.sha, run.created_at) : { result: shown };
      channels[channel] = {
        channel,
        runId: run.id,
        createdAt: run.created_at,
        ...folded,
        version: hs?.payload.version,
        sha: hs?.payload.sha,
        ...(GRID_CHANNELS.includes(channel) ? { legs: legs ?? [] } : {}),
      };
    }
    if (runs.length < PAGE_SIZE) break;
  }
  const li = await api.latestRun('linked-issues.yml');
  const grad = await api.latestRun('graduate.yml');
  return {
    repo: checkRepo(repo),
    generatedAt: now.toISOString(),
    channels,
    history,
    ...(li ? { linkedIssues: { runId: li.id, conclusion: li.conclusion, createdAt: li.created_at } } : {}),
    ...(grad ? { graduation: { runId: grad.id, conclusion: grad.conclusion, createdAt: grad.created_at } } : {}),
  };
}

// ───────────────────────────────── rendering ─────────────────────────────────

/** Text in a code span: no markdown, links, HTML or @-mentions inside; one line, bounded. */
export function code(s: string, max = 200): string {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/`/g, "'").slice(0, max);
  return `\`${t}\``;
}

/** "3h ago" from two ISO times; `?` for an unreadable one. */
export function age(fromIso: string, nowIso: string): string {
  const from = Date.parse(fromIso);
  const now = Date.parse(nowIso);
  if (Number.isNaN(from) || Number.isNaN(now)) return '?';
  const s = Math.max(0, Math.round((now - from) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

const RESULT_ICON: Record<ChannelStatus['result'], string> = { success: '✅', failure: '❌', inconclusive: '⚠️', unknown: '❔' };

const runLink = (repo: string, id: number) => `[run](https://github.com/${repo}/actions/runs/${id})`;
const issueLink = (id: string) => (issueUrl(id) ? `[${id}](${issueUrl(id)})` : '');

/** One grid cell: the leg's blocking result and its count of incubating reds. */
export function cell(leg: GateResult | undefined, listed: ReadonlySet<string>): string {
  if (!leg) return '⬜';
  const blockingRed = new Set([...leg.blocking_failures, ...leg.blocking_not_run]).size + new Set(leg.unlisted).size + (leg.global_timeout ? 1 : 0);
  const inc = new Set(leg.incubating_failures.filter((id) => listed.has(id))).size;
  const icon = blockingRed ? `❌ ${blockingRed}` : leg.errors.length ? '⚠️' : '✅';
  return inc ? `${icon} · ${inc} inc` : icon;
}

function grid(targets: TargetsFile, ch: ChannelStatus, listed: ReadonlySet<string>): string[] {
  const planned = targets.leg.filter((l) => l.channels.includes(ch.channel));
  const rows = [...new Set(planned.map((l) => l.target))];
  if (rows.length === 0) return ['_No legs run on this channel._'];
  const byKey = new Map((ch.legs ?? []).map((l) => [`${l.target}/${l.otp}`, l]));
  const out = ['| target | OTP min | OTP max |', '| --- | --- | --- |'];
  for (const t of rows) {
    const c = (otp: 'min' | 'max') => (planned.some((l) => l.target === t && l.otp === otp) ? cell(byKey.get(`${t}/${otp}`), listed) : '—');
    out.push(`| ${t} | ${c('min')} | ${c('max')} |`);
  }
  return out;
}

/** Per (incubating test, target) it gates on: consecutive passed nightlies, newest first, capped at the streak. */
export function greenStreaks(targets: TargetsFile, history: NightlyRun[], streak = GRADUATION_STREAK): Array<{ id: string; target: TargetName; streak: number }> {
  const out: Array<{ id: string; target: TargetName; streak: number }> = [];
  for (const entry of targets.test) {
    if (entry.status === 'advisory' || !runsOnChannel(entry, 'nightly')) continue;
    for (const target of entry.targets) {
      if (statusOn(entry, target) === 'blocking') continue;
      if (!(['min', 'max'] as const).some((o) => gatesOn(entry, target, o))) continue;
      let n = 0;
      for (const run of history.slice(0, streak)) {
        if (targetOutcome(run, entry.id, target) !== 'passed') break;
        n++;
      }
      if (n > 0) out.push({ id: entry.id, target, streak: n });
    }
  }
  return out.sort((a, b) => b.streak - a.streak || a.id.localeCompare(b.id) || a.target.localeCompare(b.target));
}

/** Incubating reds of a run's legs: listed test id -> the targets it was red on. */
export function incubatingReds(targets: TargetsFile, legs: GateResult[]): Map<string, TargetName[]> {
  const listed = new Set(targets.test.map((t) => t.id));
  const out = new Map<string, Set<TargetName>>();
  for (const leg of legs) {
    for (const id of leg.incubating_failures) {
      if (!listed.has(id)) continue;
      out.set(id, (out.get(id) ?? new Set()).add(leg.target));
    }
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)).map(([id, t]) => [id, [...t].sort()]));
}

/** The issue body. */
export function renderStatusPage(targets: TargetsFile, data: StatusData): string {
  const repo = checkRepo(data.repo);
  const now = data.generatedAt;
  const listed = new Set(targets.test.map((t) => t.id));
  const entries = new Map(targets.test.map((t) => [t.id, t]));
  const out: string[] = [STATUS_MARKER, '', `# ${STATUS_ISSUE_TITLE}`, ''];

  out.push('## Latest Gate run per channel', '', '| channel | result | version | sha | age |', '| --- | --- | --- | --- | --- |');
  for (const c of STATUS_CHANNELS) {
    const ch = data.channels[c];
    if (!ch) {
      out.push(`| ${c} | — | — | — | none found |`);
      continue;
    }
    const version = ch.version === undefined ? '—' : VERSION.test(ch.version) ? code(ch.version) : '?';
    const sha = ch.sha && /^[0-9a-f]{7,40}$/.test(ch.sha) ? `[\`${ch.sha.slice(0, 7)}\`](https://github.com/jamesc/beamtalk/commit/${ch.sha})` : '—';
    out.push(`| ${c} | ${RESULT_ICON[ch.result]} ${ch.result} (${runLink(repo, ch.runId)}) | ${version} | ${sha} | ${age(ch.createdAt, now)} |`);
  }
  for (const c of STATUS_CHANNELS) {
    if (data.channels[c]?.security === 'not run') out.push('', `⚠️ **No security results** for the latest ${c}: its security tests have not run${c === 'release' ? ', so it fails' : ''}.`);
  }
  out.push('');

  for (const c of GRID_CHANNELS) {
    const ch = data.channels[c];
    out.push(`## Latest ${c} legs`, '');
    if (!ch) {
      out.push('_No decided run found._', '');
      continue;
    }
    out.push(...grid(targets, ch, listed), '');
  }
  out.push('✅ every blocking test passed · ❌ n blocking reds (incl. not run, unlisted, timeout) · ⚠️ report errors only (infra) · ⬜ no result · n inc = incubating reds · — no leg', '');

  const count = (s: string) => targets.test.filter((t) => t.status === s).length;
  const partial = targets.test.filter((t) => t.status === 'incubating' && Object.values(t.status_by_target).includes('blocking')).length;
  const sec = targets.security.test;
  out.push(
    '## Tests in targets.toml',
    '',
    `**${count('blocking')}** blocking · **${count('incubating')}** incubating${partial ? ` (${partial} blocking on some targets)` : ''} · **${count('advisory')}** advisory`,
  );
  if (sec.length) out.push(`Security (by ID): **${sec.filter((t) => t.status === 'blocking').length}** blocking · **${sec.filter((t) => t.status === 'incubating').length}** incubating`);
  out.push('');

  const streaks = greenStreaks(targets, data.history);
  out.push(`### Closest to graduating (green nightlies in a row, of ${GRADUATION_STREAK})`, '');
  // BT-5889: this counts nightlies only. graduate.yml also needs a release-candidate run among the last
  // ten and no open linked issue (lib/graduation.ts `heldBack`), so a full streak is not a promise.
  out.push('_Nightlies only: graduation also needs a release-candidate run among the last 10 on the target and no open linked issue (`linked` marks a test that links one)._', '');
  if (data.history.length < GRADUATION_STREAK) out.push(`_Counted over the ${data.history.length} nightlies in reach._`, '');
  if (streaks.length === 0) out.push('_No incubating test is on a green streak._');
  for (const s of streaks.slice(0, MAX_STREAK_ROWS)) out.push(`- **${s.streak}/${GRADUATION_STREAK}** ${s.target} · ${code(s.id)}${entries.get(s.id)?.issues.length ? ' · linked' : ''}`);
  if (streaks.length > MAX_STREAK_ROWS) out.push(`- … and ${streaks.length - MAX_STREAK_ROWS} more on a streak`);
  out.push('');

  const nightly = data.channels.nightly;
  out.push('## Incubating reds in the latest nightly', '');
  if (!nightly) out.push('_No decided nightly found._');
  else {
    const reds = [...incubatingReds(targets, nightly.legs ?? [])];
    if (reds.length === 0) out.push('_None._');
    for (const [id, ts] of reds.slice(0, MAX_LIST_ROWS)) {
      const links = (entries.get(id)?.issues ?? []).map(issueLink).filter(Boolean);
      out.push(`- ${code(id)} — ${ts.join(', ')}${links.length ? ` · ${links.join(' ')}` : ' · _no linked issue_'}`);
    }
    if (reds.length > MAX_LIST_ROWS) out.push(`- … and ${reds.length - MAX_LIST_ROWS} more`);
  }
  out.push('');

  const workflowOnMain = (title: string, run: StatusData['linkedIssues']) => {
    out.push(title, '');
    if (!run) out.push('_No completed run found._');
    else {
      const icon = run.conclusion === 'success' ? '✅' : run.conclusion === 'failure' ? '❌' : '❔';
      const word = run.conclusion && /^[a-z_]+$/.test(run.conclusion) ? run.conclusion : 'unknown';
      out.push(`${icon} ${word} (${runLink(repo, run.runId)}, ${age(run.createdAt, now)})`);
    }
  };
  workflowOnMain('## Linked-issues check on main', data.linkedIssues);
  out.push('');
  workflowOnMain('## Graduation workflow on main', data.graduation);
  out.push('', '---', `_Last updated ${now.replace(/\.\d+Z$/, 'Z')} by [status.yml](https://github.com/${repo}/actions/workflows/status.yml). Edits are overwritten._`);
  return out.join('\n') + '\n';
}

/** An issue, as `GET /repos/{repo}/issues` lists it. */
export interface ListedIssue {
  number: number;
  body?: string | null;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

/** The status issue the workflow owns: the lowest-numbered open one the bot wrote, with the marker. */
export function pickStatusIssue(issues: ListedIssue[]): number | undefined {
  return issues
    .filter((i) => !i.pull_request && i.user?.login === STATUS_BOT && (i.body ?? '').startsWith(STATUS_MARKER))
    .map((i) => i.number)
    .sort((a, b) => a - b)[0];
}
