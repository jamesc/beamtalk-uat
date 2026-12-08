// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Provenance for the artifacts a run's consumers read (BT-5650, owner decision 2026-12-03).
 *
 * A schema proves a file's shape, not who uploaded it. Any job of a run that holds the run's
 * Actions token can upload an artifact under any name, and a macOS or Windows J9, J3, adversarial
 * or perf leg still runs third-party code as the runner user (BT-5380). So a consumer must not
 * trust an artifact for its NAME. Here a file is read only when its sha256 is the one a trusted
 * step recorded for that artifact and path:
 *
 *   * IN A RUN, each producing leg's trusted step (after the tests, before the upload) records the
 *     sha256 of every file it uploads as a JOB OUTPUT, one output per matrix slot (`p<slot>`,
 *     gated on `matrix.slot` in the workflow). A job can set only its own outputs, so a forged
 *     file under another leg's name has no matching digest. J9 and perf split their legs into an
 *     isolated (Linux, `uat-thirdparty`) job and an unisolated (macOS, Windows) one, so an
 *     unisolated leg cannot write the outputs that vouch for an isolated leg's files.
 *   * ACROSS ATTEMPTS AND RUNS, the gate's trusted `result` job records what it verified and what
 *     it uploaded (`gate-result-verdict-<attempt>`, and the J9 and perf report jobs' gate results)
 *     as ONE notice annotation on its own job (title `uat-provenance`). Annotations stay on the job
 *     that made them, and the API names that job, so a later attempt's result job and graduate.yml
 *     read the record of the job named `Gate result`, and no other job can write it.
 *
 * A file with no matching trusted digest is treated as absent: `inconclusive` or `failure`, never
 * `success`, and never a green night.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { Manifest } from '../schemas/manifest.ts';
import { sha256File } from './hash.ts';

/** How many matrix slots each producing job declares as outputs (`p0` .. `p<n-1>`). */
export const PROVENANCE_SLOTS = { gate: 48, j9: 32, perf: 12 } as const;
export type SlotKind = keyof typeof PROVENANCE_SLOTS;

/** The annotation title of the result job's record, and the job that alone may make it. */
export const RECORD_TITLE = 'uat-provenance';
export const RECORD_JOB = 'Gate result';

/** A leg whose third-party code runs as the dedicated, unprivileged user (BT-5380): Linux. */
export const isIsolatedTarget = (target: string): boolean => target.startsWith('linux-');

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const RelPath = z
  .string()
  .max(300)
  .regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)
  .refine((p) => !p.split('/').some((s) => s === '.' || s === '..'), 'no . or .. segments');
const ArtifactName = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);

/** One artifact's files, as the trusted step that uploaded them hashed them. */
export const ProvenanceEntry = z
  .object({
    artifact: ArtifactName,
    files: z.record(RelPath, Sha256).refine((f) => Object.keys(f).length <= 500, 'at most 500 files'),
  })
  .strict();
export type ProvenanceEntry = z.infer<typeof ProvenanceEntry>;

/** The result job's record for one attempt (what {@link recordCommands} splits and {@link readRecord} joins). */
export const ProvenanceRecord = z
  .object({
    run_attempt: z.number().int().min(1),
    entries: z.array(ProvenanceEntry).max(2048),
  })
  .strict();
export type ProvenanceRecord = z.infer<typeof ProvenanceRecord>;

/**
 * One notice of a record. The runner cuts an annotation's message at 4096 characters, and a
 * release's record is larger, so a record is printed as `parts` notices (at most
 * {@link MAX_RECORD_PARTS}, the runner's notices per step), each well under the limit.
 */
const RecordPart = z
  .object({
    run_attempt: z.number().int().min(1),
    part: z.number().int().min(0),
    parts: z.number().int().min(1),
    entries: z.array(ProvenanceEntry),
  })
  .strict();

/** The most characters one part's message may hold (the runner keeps 4096). */
export const MAX_RECORD_PART_CHARS = 3500;
/** The most parts a record may have: the runner keeps 10 notices per step. */
export const MAX_RECORD_PARTS = 10;

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** The output name of a matrix slot. */
export const slotOutput = (slot: number): string => `p${slot}`;

/**
 * Number the legs of a matrix (`slot`: 0, 1, ...) for their provenance outputs. A matrix with
 * more legs than the job declares outputs for fails loudly: a leg with no output could never be
 * verified.
 */
export function withSlots<T extends object>(legs: T[], kind: SlotKind): Array<T & { slot: number }> {
  if (legs.length > PROVENANCE_SLOTS[kind]) {
    throw new Error(`${kind} matrix has ${legs.length} legs, more than the ${PROVENANCE_SLOTS[kind]} provenance slots its job declares (lib/provenance.ts PROVENANCE_SLOTS)`);
  }
  return legs.map((l, slot) => ({ ...l, slot }));
}

/** The largest file hashed or read through provenance. */
export const MAX_PROVENANCE_FILE = 64 * 1024 * 1024;

/**
 * Hash every regular file under `root` whose path (relative, `/`-separated) matches `include`.
 * Symlinks are never followed or hashed. A missing root is an entry with no files.
 */
export function digestTree(root: string, artifact: string, include: RegExp): ProvenanceEntry {
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, rel);
      else if (e.isFile() && include.test(rel) && RelPath.safeParse(rel).success) {
        if (lstatSync(p).size > MAX_PROVENANCE_FILE) continue;
        files[rel] = sha256(readFileSync(p));
      }
    }
  };
  if (existsSync(root) && lstatSync(root).isDirectory()) walk(root, '');
  return ProvenanceEntry.parse({ artifact, files });
}

/**
 * The entries in one producing job's outputs (`toJSON(needs.<job>.outputs)`): `{p<slot>: entry}`,
 * keyed by slot. An empty output is a slot no leg of this job set; a malformed one is dropped
 * with a warning (its leg is then unverified, never trusted).
 */
export function slotEntries(outputs: string | object | undefined, warn: (m: string) => void = () => {}, prefix: 'p' | 'r' = 'p'): Map<number, ProvenanceEntry> {
  const out = new Map<number, ProvenanceEntry>();
  const key = prefix === 'p' ? /^p(\d+)$/ : /^r(\d+)$/;
  if (outputs === undefined || outputs === '') return out;
  let obj: unknown = outputs;
  try {
    if (typeof obj === 'string') obj = JSON.parse(obj);
  } catch {
    warn('provenance outputs are not JSON; no leg is verified by them');
    return out;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const m = key.exec(k);
    if (!m || typeof v !== 'string' || v === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(v);
    } catch {
      warn(`provenance output ${k} is not JSON; not used`);
      continue;
    }
    const e = ProvenanceEntry.safeParse(parsed);
    if (!e.success) {
      warn(`provenance output ${k} does not match the schema; not used`);
      continue;
    }
    out.set(Number(m[1]), e.data);
  }
  return out;
}

/** The trusted digests a consumer reads files against. */
export class Trusted {
  private readonly byArtifact = new Map<string, Array<Record<string, string>>>();
  private readonly all: ProvenanceEntry[] = [];

  constructor(entries: Iterable<ProvenanceEntry> = []) {
    for (const e of entries) this.add(e);
  }

  /** Every entry added, in order. */
  entries(): ProvenanceEntry[] {
    return [...this.all];
  }

  add(e: ProvenanceEntry): void {
    this.all.push(e);
    const list = this.byArtifact.get(e.artifact) ?? [];
    list.push(e.files);
    this.byArtifact.set(e.artifact, list);
  }

  /** Whether any trusted entry names this artifact. */
  has(artifact: string): boolean {
    return this.byArtifact.has(artifact);
  }

  /** The trusted sha256s recorded for `rel` in `artifact`. */
  digests(artifact: string, rel: string): string[] {
    return (this.byArtifact.get(artifact) ?? []).map((f) => f[rel]).filter((d): d is string => d !== undefined);
  }

  /**
   * Whether `file` (a path under `dir`, the artifact's directory) is a regular file whose sha256 a
   * trusted entry recorded for its relative path in `artifact`.
   */
  recorded(artifact: string, dir: string, file: string, max = MAX_PROVENANCE_FILE): boolean {
    const rel = relative(dir, file).split(sep).join('/');
    if (!RelPath.safeParse(rel).success) return false;
    return this.read(artifact, dir, rel, max) !== undefined;
  }

  /**
   * `dir/rel` as text when it is a regular file of at most `max` bytes whose sha256 a trusted
   * entry recorded for `rel` in `artifact`; otherwise undefined (absent, a symlink, too large, or
   * not what the trusted step uploaded).
   */
  read(artifact: string, dir: string, rel: string, max = MAX_PROVENANCE_FILE): string | undefined {
    const want = this.digests(artifact, rel);
    if (want.length === 0) return undefined;
    const p = join(dir, ...rel.split('/'));
    if (!existsSync(p)) return undefined;
    const st = lstatSync(p);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = readFileSync(p);
    return want.includes(sha256(buf)) ? buf.toString('utf8') : undefined;
  }
}

const cmd = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/**
 * The workflow commands that record `record` as notice annotations on the current job: one per
 * part, each message at most {@link MAX_RECORD_PART_CHARS} characters. An entry too large for one
 * part is split by its files (a reader joins an artifact's entries). A record that needs more than
 * {@link MAX_RECORD_PARTS} parts throws: no record at all is read as nothing trusted (fail closed).
 */
export function recordCommands(record: ProvenanceRecord): string[] {
  const r = ProvenanceRecord.parse(record);
  const size = (entries: ProvenanceEntry[]) => JSON.stringify({ run_attempt: r.run_attempt, part: MAX_RECORD_PARTS, parts: MAX_RECORD_PARTS, entries }).length;
  // Split each entry so that it fits in a part on its own.
  const pieces: ProvenanceEntry[] = [];
  for (const e of r.entries) {
    let files: Record<string, string> = {};
    for (const [rel, d] of Object.entries(e.files)) {
      const next = { ...files, [rel]: d };
      if (Object.keys(files).length && size([{ artifact: e.artifact, files: next }]) > MAX_RECORD_PART_CHARS) {
        pieces.push({ artifact: e.artifact, files });
        files = { [rel]: d };
      } else files = next;
    }
    if (size([{ artifact: e.artifact, files }]) > MAX_RECORD_PART_CHARS) throw new Error(`provenance: one file of ${e.artifact} does not fit in a record part`);
    pieces.push({ artifact: e.artifact, files });
  }
  const parts: ProvenanceEntry[][] = [[]];
  for (const p of pieces) {
    const cur = parts[parts.length - 1]!;
    if (cur.length && size([...cur, p]) > MAX_RECORD_PART_CHARS) parts.push([p]);
    else cur.push(p);
  }
  if (parts.length > MAX_RECORD_PARTS) throw new Error(`provenance: the record needs ${parts.length} parts, more than the ${MAX_RECORD_PARTS} notices a step keeps`);
  return parts.map((entries, part) => `::notice title=${RECORD_TITLE}::${cmd(JSON.stringify({ run_attempt: r.run_attempt, part, parts: parts.length, entries }))}`);
}

/** What reading the records needs from the API (gh in CI, a fake in the self-tests). */
export interface RecordsApi {
  /** The jobs of one attempt of a run. */
  jobs(runId: number, attempt: number): Array<{ id: number; name: string; run_attempt?: number }>;
  /** A job's annotations (its check run's). */
  annotations(jobId: number): Array<{ annotation_level?: string; title?: string | null; message?: string }>;
}

/**
 * The result job's record for one attempt: from the job named {@link RECORD_JOB} of that attempt,
 * its `uat-provenance` notices, which must be exactly the parts 0 .. parts-1 of one record for that
 * attempt, each once, each parsing. Anything else (no such job, a missing or repeated part, a
 * malformed one, a warning) is `undefined`: nothing of that attempt is trusted. An API error is
 * thrown, so a caller fails closed instead of reading less.
 */
export function readRecord(api: RecordsApi, runId: number, attempt: number): ProvenanceRecord | undefined {
  const jobs = api.jobs(runId, attempt).filter((j) => j.name === RECORD_JOB && (j.run_attempt === undefined || j.run_attempt === attempt));
  if (jobs.length !== 1) return undefined;
  const notes = api.annotations(jobs[0]!.id).filter((a) => a.title === RECORD_TITLE);
  if (notes.length === 0 || notes.length > MAX_RECORD_PARTS || notes.some((n) => n.annotation_level !== 'notice')) return undefined;
  const parts: Array<z.infer<typeof RecordPart>> = [];
  for (const n of notes) {
    try {
      parts.push(RecordPart.parse(JSON.parse(n.message ?? '')));
    } catch {
      return undefined;
    }
  }
  const total = parts[0]!.parts;
  if (parts.length !== total || parts.some((p) => p.parts !== total || p.run_attempt !== attempt)) return undefined;
  const byPart = new Map(parts.map((p) => [p.part, p]));
  if (byPart.size !== total || [...byPart.keys()].some((k) => k >= total)) return undefined;
  const entries = [...byPart.keys()].sort((a, b) => a - b).flatMap((k) => byPart.get(k)!.entries);
  const r = ProvenanceRecord.safeParse({ run_attempt: attempt, entries });
  return r.success ? r.data : undefined;
}

/** Every attempt's record (1 .. `attempts`), trusted together; `missing` lists the attempts without one. */
export function readRecords(api: RecordsApi, runId: number, attempts: number): { trusted: Trusted; missing: number[] } {
  const trusted = new Trusted();
  const missing: number[] = [];
  for (let a = 1; a <= attempts; a++) {
    const r = readRecord(api, runId, a);
    if (!r) missing.push(a);
    else for (const e of r.entries) trusted.add(e);
  }
  return { trusted, missing };
}

/** The records API through `gh api` (REST), for `repo`. */
export function ghRecordsApi(repo: string): RecordsApi {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`not a repository name: ${JSON.stringify(repo)}`);
  const get = (path: string) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as unknown;
  return {
    jobs(runId, attempt) {
      const out: Array<{ id: number; name: string; run_attempt?: number }> = [];
      for (let page = 1; page <= 20; page++) {
        const body = get(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`) as { jobs: Array<{ id: number; name: string; run_attempt?: number }> };
        out.push(...body.jobs);
        if (body.jobs.length < 100) return out;
      }
      throw new Error(`run ${runId} attempt ${attempt} lists more than 2000 jobs`);
    },
    annotations(jobId) {
      const out: Array<{ annotation_level?: string; title?: string | null; message?: string }> = [];
      for (let page = 1; page <= 20; page++) {
        const body = get(`repos/${repo}/check-runs/${jobId}/annotations?per_page=100&page=${page}`) as Array<{ annotation_level?: string; title?: string | null; message?: string }>;
        out.push(...body);
        if (body.length < 100) return out;
      }
      throw new Error(`job ${jobId} lists more than 2000 annotations`);
    },
  };
}

// ── BT-5766: the handshake input, the resolve bundle, and triage's report-* inputs ────────────

/** The artifact the `Gate result` job uploads for handshake.yml, and the one file in it. */
export const handshakeArtifact = (attempt: number): string => `handshake-input-${attempt}`;
export const HANDSHAKE_FILE = 'handshake.json';
/** The largest handshake input read: it is a payload of a few KB. */
export const MAX_HANDSHAKE_BYTES = 1024 * 1024;

/**
 * The handshake input of `attempt`, downloaded into `dir`, as text: only when the `Gate result`
 * job of that attempt recorded its sha256 in its `uat-provenance` record. Anything else (no
 * record, a file it did not record, a symlink, too large) is undefined: the reader then sends
 * nothing and fails loudly, never a dispatch built from a file another job of the run uploaded.
 */
export function verifiedHandshakeInput(record: ProvenanceRecord | undefined, dir: string, attempt: number): string | undefined {
  if (!record || record.run_attempt !== attempt) return undefined;
  const artifact = handshakeArtifact(attempt);
  return new Trusted(record.entries.filter((e) => e.artifact === artifact)).read(artifact, dir, HANDSHAKE_FILE, MAX_HANDSHAKE_BYTES);
}

/** A triage input (`report-*`): the two files triage.yml reads from it (lib/triage-input.ts). */
export const TRIAGE_FILES = /^test-results\/(report|gate-result)\.json$/;

/**
 * The environment variable a leg reads the resolve job's sha256 of the bundle's manifest.json from
 * (a job output of the trusted resolve job: no other job can set it). See {@link verifyBundle}.
 */
export const MANIFEST_PIN_ENV = 'BEAMTALK_UAT_MANIFEST_SHA256';
export const BASELINE_PIN_ENV = 'BEAMTALK_UAT_BASELINE_MANIFEST_SHA256';

/**
 * Check a downloaded resolve bundle (`beamtalk-artifact-*`, or the perf baseline) against the
 * sha256 the resolve job recorded for its manifest.json, BEFORE anything in it is used.
 *
 * Any job of the run can upload an artifact, and `overwrite` replaces one, so the bundle a leg
 * downloads is not the resolve job's for its NAME. Its manifest pins every asset (sha256 and size),
 * so one trusted digest covers the whole bundle: manifest.json must hash to `pin`, every asset it
 * lists must be a regular file under assets/ with that sha256 and size, and nothing else may be
 * there (no extra file, directory or symlink). Anything else throws: a leg never installs or tests
 * a bundle the resolve job did not write.
 */
export async function verifyBundle(dir: string, pin: string | undefined): Promise<void> {
  const where = `the resolve bundle in ${dir}`;
  if (!pin || !/^[0-9a-f]{64}$/.test(pin)) throw new Error(`${where}: no sha256 of its manifest from the resolve job (got ${JSON.stringify(pin ?? null)}); refusing to use it`);
  const mf = join(dir, 'manifest.json');
  if (!existsSync(mf) || !lstatSync(mf).isFile()) throw new Error(`${where}: manifest.json is missing or not a regular file`);
  const text = readFileSync(mf);
  if (sha256(text) !== pin) throw new Error(`${where}: manifest.json sha256 ${sha256(text)} is not the ${pin} the resolve job recorded; the artifact was replaced`);
  const manifest = Manifest.parse(JSON.parse(text.toString('utf8')));
  const seen = new Set<string>();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'manifest.json') continue;
    if (e.name !== 'assets' || !e.isDirectory()) throw new Error(`${where}: unexpected entry ${JSON.stringify(e.name)} (the resolve job writes only manifest.json and assets/)`);
  }
  const assetsDir = join(dir, 'assets');
  if (existsSync(assetsDir)) {
    for (const e of readdirSync(assetsDir, { withFileTypes: true })) {
      const want = Object.hasOwn(manifest.assets, e.name) ? manifest.assets[e.name] : undefined;
      if (!e.isFile() || !want) throw new Error(`${where}: assets/${JSON.stringify(e.name).slice(1, -1)} is not an asset its manifest lists`);
      const got = await sha256File(join(assetsDir, e.name));
      if (got.sha256 !== want.sha256 || got.size !== want.size) throw new Error(`${where}: assets/${e.name} sha256 ${got.sha256} (${got.size} bytes) is not the manifest's ${want.sha256} (${want.size} bytes)`);
      seen.add(e.name);
    }
  }
  const missing = Object.keys(manifest.assets).filter((n) => !seen.has(n));
  if (missing.length) throw new Error(`${where}: the manifest lists ${missing.join(', ')}, which the bundle does not hold`);
}

/**
 * The handshake input of a Gate run's `attempt` through gh (REST): downloaded into a fresh
 * temporary directory and returned as text only when that attempt's record vouches for it
 * ({@link verifiedHandshakeInput}); undefined otherwise. An API or download error throws, so a
 * caller fails closed instead of treating the run as having no input.
 */
export function downloadVerifiedHandshake(repo: string, runId: number, attempt: number, api: RecordsApi = ghRecordsApi(repo)): string | undefined {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`not a repository name: ${JSON.stringify(repo)}`);
  const dir = mkdtempSync(join(tmpdir(), `handshake-${runId}-`));
  try {
    execFileSync('gh', ['run', 'download', String(runId), '--repo', repo, '--name', handshakeArtifact(attempt), '--dir', dir], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return verifiedHandshakeInput(readRecord(api, runId, attempt), dir, attempt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
