// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * J9, downstream canaries (ADR 0154 § 6, § 7, § 10): every registry package, at its
 * latest tag and its default branch, built and tested by the candidate toolchain.
 *
 *   consumer  `beamtalk build` + `beamtalk test`. A red on the latest tag is
 *             blocking-class: a user who depends on the package sees it.
 *   werror    the same with `--warnings-as-errors` (the satellites' own CI). A red that
 *             appears ONLY here is a new-warning finding: filed, never blocking.
 *
 * Each pass runs in a fresh copy of the checkout, so the second pass can never be
 * a cache hit that hides a warning. Results are written per (package, ref) as a
 * {@link CanaryRecord}, which is both the cache the four J9 tests share and the data
 * the isolated report job reads (it never runs this code's output, only parses it).
 *
 * This code runs third-party code. It runs only in jobs with no secrets and no token
 * permissions (§ 7); see .github/workflows/j9.yml.
 */
import { existsSync } from 'node:fs';
import { cp, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanaryRecord,
  type Diagnostic,
  GitTag,
  GitUrl,
  type IndexPackage,
  PackageName,
  type PassKind,
  type PassResult,
  type RefKind,
} from '../schemas/index.ts';
import type { RunResult } from './proc.ts';
import { latestVersion, minBeamtalkSkip } from './registry.ts';
import type { CanaryRepo } from './targets.ts';

export const BUILD_TIMEOUT_MS = 10 * 60_000;
export const TEST_TIMEOUT_MS = 15 * 60_000;
export const GIT_TIMEOUT_MS = 3 * 60_000;
const TAIL = 4000;

/** How the canary reaches git and the toolchain: `uat.run`/`uat.bt` in a test, fakes in self-tests. */
export interface CanaryExec {
  git(args: string[], cwd: string): Promise<RunResult>;
  bt(args: string[], cwd: string, timeoutMs: number): Promise<RunResult>;
}

/**
 * Git options for cloning third-party URLs: https only (an index entry cannot smuggle
 * `ext::` or `file://`), no submodules, no prompts.
 */
export const GIT_SAFE = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'submodule.recurse=false', '-c', 'credential.helper='];

// ── diagnostics ──────────────────────────────────────────────────────────

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const FAIL = /^\s*FAIL\s+(\S+)\s+(\S+?):?\s+(.*)$/;
const SUMMARY = /^(Failed to compile\b|\d+ test\(s\) failed|\d+ error\(s\)|Build failed\b)/i;

/**
 * The first real diagnostic in a failed `build`/`test`: a compile error
 * (`× message` + `╭─[./src/x.bt:72:32]`) or a BUnit failure (`FAIL Class selector: "..."`
 * + `at Class>>selector (test/x.bt)`, with or without `Hint: ...` between them), whichever comes
 * first. In a `test` a failure comes before anything above it: the tests ran, so a `×` there is
 * only a warning of the build. Summary lines
 * (`× Failed to compile`, `× 1 test(s) failed`) are used only when nothing better exists.
 */
export function firstDiagnostic(command: 'build' | 'test', r: Pick<RunResult, 'stdout' | 'stderr' | 'timedOut' | 'code'>, root?: string): Diagnostic {
  if (r.timedOut) return { command, message: `beamtalk ${command} timed out` };
  // Project-relative: the toolchain sometimes prints an absolute path into the pass copy.
  const rel = (f: string): string => {
    const p = f.replace(/\\/g, '/').replace(/^\.\//, '');
    const base = root?.replace(/\\/g, '/').split('/').filter(Boolean).at(-1);
    const at = base ? p.lastIndexOf(`/${base}/`) : -1;
    return at >= 0 ? p.slice(at + base!.length + 2) : p;
  };
  const lines = strip(`${r.stderr}\n${r.stdout}`).split(/\r?\n/);
  let summary: Diagnostic | undefined;
  const failed = command === 'test' ? lines.findIndex((l) => FAIL.test(l)) : -1;
  for (let i = Math.max(failed, 0); i < lines.length; i++) {
    const line = lines[i]!;
    const fail = FAIL.exec(line);
    if (fail) {
      let file: string | undefined;
      let lineNo: number | undefined;
      // The error can go on for lines before the first frame (`Hint: ...` since BT-7238, `Reason: ...`, a
      // message of several lines), so look at every line of this failure, up to the next one or the summary.
      for (let j = i + 1; j < lines.length && !/^\s*(FAIL\s|×\s|\d+ file\(s\), )/.test(lines[j]!); j++) {
        const at = /^\s+at .*\(([^()]*\/[^():]+)(?::(\d+))?\)\s*$/.exec(lines[j]!);
        if (at) {
          file = rel(at[1]!);
          lineNo = at[2] ? Number(at[2]) : undefined;
          break;
        }
      }
      return { command, file, line: lineNo, message: `${fail[1]} ${fail[2]}: ${fail[3]}`.slice(0, 2000) };
    }
    const x = /^\s*×\s+(.*)$/.exec(line);
    if (!x) continue;
    let message = x[1]!.trim();
    let j = i + 1;
    for (; j < lines.length && /^\s*│/.test(lines[j]!); j++) message += ' ' + lines[j]!.replace(/^\s*│\s?/, '').trim();
    let file: string | undefined;
    let lineNo: number | undefined;
    for (let k = j; k < Math.min(lines.length, j + 4); k++) {
      const loc = /╭─\[(.+?):(\d+):(\d+)\]/.exec(lines[k]!);
      if (loc) {
        file = rel(loc[1]!);
        lineNo = Number(loc[2]);
        break;
      }
    }
    if (!file) {
      const named = /Failed to compile '([^']+)'/.exec(message);
      if (named) file = rel(named[1]!);
    }
    const d: Diagnostic = { command, file, line: lineNo, message: message.slice(0, 2000) };
    if (SUMMARY.test(message)) {
      summary ??= d;
      continue;
    }
    return d;
  }
  if (summary) return summary;
  const last = lines.map((l) => l.trim()).filter(Boolean).at(-1);
  return { command, message: (last ?? `beamtalk ${command} exited ${r.code}`).slice(0, 2000) };
}

/**
 * How one record's passes classify (ADR § 10): a consumer red (blocking-class on the latest
 * tag), a red ONLY under --warnings-as-errors (a new warning), or neither. The tests and
 * the report job both use this, so they cannot drift.
 */
export function classify(rec: CanaryRecord): { consumerRed: boolean; werrorOnly: boolean } {
  if (rec.skipped || rec.error) return { consumerRed: false, werrorOnly: false };
  const consumerRed = !!rec.consumer && !rec.consumer.ok;
  return { consumerRed, werrorOnly: !!rec.werror && !rec.werror.ok && !!rec.consumer?.ok };
}

/** `package@ref (commit): file:line: message`, the line triage reads first. */
export function describeFinding(rec: CanaryRecord, pass: PassKind): string {
  const p = rec[pass];
  const d = p?.first;
  const where = d?.file ? `${d.file}${d.line ? `:${d.line}` : ''}` : '(no file)';
  const at = `${rec.package}@${rec.refName}${rec.commit ? ` (${rec.commit.slice(0, 12)})` : ''}`;
  const cmd = `beamtalk ${d?.command ?? 'build'}${pass === 'werror' ? ' --warnings-as-errors' : ''}`;
  return `${at}: ${cmd}: ${where}: ${d?.message ?? 'failed'}`;
}

// ── checkout and passes ──────────────────────────────────────────────────

const tail = (r: RunResult) => strip(`${r.stderr}\n${r.stdout}`).slice(-TAIL);

async function git(exec: CanaryExec, args: string[], cwd: string): Promise<string> {
  const r = await exec.git([...GIT_SAFE, ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}${r.timedOut ? ', timed out' : ''}): ${r.stderr.trim().slice(-500)}`);
  return r.stdout.trim();
}

/** Shallow-clone `url` at `tag` (or its default branch) into `dest`; returns the resolved commit. */
export async function checkout(exec: CanaryExec, url: string, tag: string | undefined, dest: string, cwd: string): Promise<string> {
  await git(exec, ['clone', '--quiet', '--depth', '1', '--no-tags', '--single-branch', ...(tag ? ['--branch', tag] : []), '--', url, dest], cwd);
  const commit = await git(exec, ['-C', dest, 'rev-parse', 'HEAD^{commit}'], cwd);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`git rev-parse in ${dest} printed ${JSON.stringify(commit)}`);
  return commit;
}

/**
 * One pass over a pristine copy of `src`: `build`, then `test` if the build passed and
 * the package has tests. `werror` adds `--warnings-as-errors` to both.
 */
export async function runPass(exec: CanaryExec, src: string, dir: string, pass: PassKind): Promise<PassResult> {
  await cp(src, dir, { recursive: true, filter: (s) => !/[\\/]\.git$/.test(s) });
  const flags = pass === 'werror' ? ['--warnings-as-errors'] : [];
  const b = await exec.bt(['build', ...flags], dir, BUILD_TIMEOUT_MS);
  if (b.code !== 0 || b.timedOut) {
    return { ok: false, build: b.timedOut ? null : b.code, test: null, noTests: false, first: firstDiagnostic('build', b, dir), tail: tail(b) };
  }
  if (!existsSync(join(dir, 'test'))) return { ok: true, build: 0, test: null, noTests: true };
  const t = await exec.bt(['test', ...flags], dir, TEST_TIMEOUT_MS);
  if (t.code !== 0 || t.timedOut) {
    return { ok: false, build: 0, test: t.timedOut ? null : t.code, noTests: false, first: firstDiagnostic('test', t, dir), tail: tail(t) };
  }
  return { ok: true, build: 0, test: 0, noTests: false };
}

// ── records: one per (package, ref), shared by the four J9 tests ─────────

export interface CanaryContext {
  exec: CanaryExec;
  /** `beamtalk --version` of the candidate. */
  toolchain: string;
  /** Its semver, for `min-beamtalk`. */
  candidate: string;
  indexCommit?: string;
  /** Where records go (uploaded as data). */
  recordsDir: string;
  /** Checkouts, reused across the four tests (never uploaded). */
  cacheDir: string;
  /** A scratch directory for this test's pass copies. */
  workDir: string;
}

export const recordPath = (recordsDir: string, pkg: string, ref: RefKind) => join(recordsDir, `${pkg}-${ref}.json`);

async function readRecord(path: string): Promise<CanaryRecord | undefined> {
  if (!existsSync(path)) return undefined;
  return CanaryRecord.parse(JSON.parse(await readFile(path, 'utf8')));
}

/** A lock whose holder cannot be read (none, or garbage) is stale after this long. */
export const LOCK_GRACE_MS = 30_000;
/** No holder keeps a lock longer than this (the package step guard is 60 minutes). */
export const LOCK_MAX_MS = 90 * 60_000;

/**
 * Run `fn` holding a cross-process lock file. The claim is an atomic `link()` of a file
 * that already holds this process's pid, so a lock never exists without its holder. A lock
 * whose holder process is gone (a worker killed by a timeout), or whose holder cannot be
 * read once it is older than LOCK_GRACE_MS, is taken over.
 */
export async function withLock<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  const mine = `${lock}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await writeFile(mine, String(process.pid));
  try {
    for (;;) {
      try {
        await link(mine, lock);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const holder = Number((await readFile(lock, 'utf8').catch(() => '')).trim() || NaN);
        const age = await stat(lock).then((st) => Date.now() - st.mtimeMs, () => 0);
        // A live-looking holder past LOCK_MAX_MS is a reused pid, not a holder: no legitimate
        // holder keeps one (package, ref) longer than its 60-minute step guard.
        const stale = Number.isInteger(holder)
          ? holder !== process.pid && (!alive(holder) || age > LOCK_MAX_MS)
          : age > LOCK_GRACE_MS;
        if (stale) {
          await rm(lock, { force: true });
          continue;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  } finally {
    await rm(mine, { force: true });
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function writeRecord(path: string, rec: CanaryRecord): Promise<void> {
  await writeFile(`${path}.tmp`, JSON.stringify(CanaryRecord.parse(rec), null, 2) + '\n');
  await rename(`${path}.tmp`, path);
}

/**
 * The record for `pkg` at `ref` with at least the `needed` passes, computing (and
 * persisting) whatever is missing. A skipped ref computes nothing.
 */
export async function canaryRecord(ctx: CanaryContext, pkg: IndexPackage, ref: RefKind, needed: PassKind[]): Promise<CanaryRecord> {
  const latest = latestVersion(pkg);
  return unitRecord(ctx, {
    name: pkg.name,
    key: `${pkg.name}-${ref}`,
    ref,
    git: latest.git,
    tag: ref === 'tag' ? latest.tag : undefined,
    version: ref === 'tag' ? latest.version : undefined,
    skipped: ref === 'tag' ? minBeamtalkSkip(latest, ctx.candidate) : undefined,
  }, needed);
}

/**
 * What one record is about: a registry package at a ref, or one package directory of a
 * `[[j9.repo]]` checkout (`checkout`: the repository is already cloned; `subdir`: the package).
 */
interface CanaryUnit {
  /** The record's `package`: the registry name, or `<repo>--<dir>`. */
  name: string;
  /**
   * Names the record file (`<key>.json`), its lock and the pass directories: `<name>-<ref>` for a
   * registry package, {@link repoRecordKey} for a canary-repository package. The two keyspaces
   * are disjoint (a registry name has no `.`), so no registry package can share a record, a lock
   * or a result with a canary-repository package, whatever it is named.
   */
  key: string;
  ref: RefKind;
  git: string;
  /** The tag to clone (tag records); none for the default branch. */
  tag?: string;
  version?: string;
  skipped?: string;
  /** A checkout made by {@link repoCheckout}: the package is `subdir` of `dir`, at `commit`. */
  checkout?: { dir: string; commit: string; subdir: string };
}

async function unitRecord(ctx: CanaryContext, unit: CanaryUnit, needed: PassKind[]): Promise<CanaryRecord> {
  await mkdir(ctx.recordsDir, { recursive: true });
  // One caller at a time per (package, ref): the record and the checkout are shared, so a
  // concurrent caller (another worker, another test) waits, then re-reads what was done.
  return withLock(join(ctx.recordsDir, `.${unit.key}.lock`), () => recordLocked(ctx, unit, needed));
}

async function recordLocked(ctx: CanaryContext, unit: CanaryUnit, needed: PassKind[]): Promise<CanaryRecord> {
  const { name, ref, key } = unit;
  const path = join(ctx.recordsDir, `${key}.json`);
  let rec = await readRecord(path);
  if (!rec) {
    rec = {
      schemaVersion: 1,
      package: name,
      ref,
      git: unit.git,
      version: unit.version,
      refName: unit.tag ?? 'HEAD',
      indexCommit: ctx.indexCommit,
      toolchain: ctx.toolchain,
      skipped: unit.skipped,
    };
    await writeRecord(path, rec);
  }
  if (rec.skipped || rec.error) return rec;

  // A clone or pass that cannot run is recorded on the record (and reported), never
  // retried by the next test, and never silently dropped.
  try {
    let src: string;
    if (unit.checkout) {
      src = join(unit.checkout.dir, unit.checkout.subdir);
      if (rec.commit !== unit.checkout.commit) {
        rec.commit = unit.checkout.commit;
        await writeRecord(path, rec);
      }
    } else {
      src = join(ctx.cacheDir, 'src', key);
      if (!rec.commit || !existsSync(src)) {
        await mkdir(join(ctx.cacheDir, 'src'), { recursive: true });
        rec.commit = await checkout(ctx.exec, unit.git, unit.tag, src, ctx.cacheDir);
        await writeRecord(path, rec);
      }
    }
    for (const pass of needed) {
      if (rec[pass]) continue;
      rec[pass] = await runPass(ctx.exec, src, join(ctx.workDir, `${key}-${pass}`), pass);
      await writeRecord(path, rec);
    }
  } catch (e) {
    rec.error = (e as Error).message.slice(0, 2000);
    await writeRecord(path, rec);
  }
  return rec;
}

// ── [[j9.repo]]: extra canary repositories, several packages each ────────

/**
 * The record's `package` for package directory `dir` of canary repository `repo`. Unambiguous:
 * a `[[j9.repo]]` name has no `--` (lib/targets.ts), so the first `--` splits it.
 */
export const repoPackageName = (repo: string, dir: string): string => `${repo}--${dir}`;

/**
 * The record key (file `j9/<key>.json`, lock, pass directories) of package directory `dir` of
 * canary repository `repo`. It contains `.`, which no registry package name can, so it never
 * equals a registry record's `<name>-<ref>`.
 */
export const repoRecordKey = (repo: string, dir: string): string => `repo.${repo}.${dir}`;

/**
 * The package directories of a canary repository checkout: every top-level directory with a
 * `beamtalk.toml`, sorted. A directory whose record name would not be a valid package name
 * (it becomes a file name) is returned in `invalid` instead, to be reported, never tested.
 */
export async function repoPackageDirs(repo: string, dir: string): Promise<{ dirs: string[]; invalid: string[] }> {
  const out = { dirs: [] as string[], invalid: [] as string[] };
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== '.git').map((e) => e.name).sort();
  for (const d of entries) {
    if (!existsSync(join(dir, d, 'beamtalk.toml'))) continue;
    (PackageName.safeParse(repoPackageName(repo, d)).success ? out.dirs : out.invalid).push(d);
  }
  return out;
}

/** A canary repository, and the branch to test: `branch` comes only from a local run's override. */
export type RepoUnderTest = CanaryRepo & { branch?: string };

/**
 * `BEAMTALK_UAT_J9_REPOS=name=<https URL>[#branch],...`: local runs only, in place of
 * targets.toml's `[[j9.repo]]` list (e.g. a branch with a deliberately broken example). The
 * name, URL and branch are checked as strictly as a registry index entry's.
 */
export function parseReposOverride(spec: string): RepoUnderTest[] {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const m = /^([^=]+)=([^#]+)(?:#(.+))?$/.exec(item);
      if (!m) throw new Error(`BEAMTALK_UAT_J9_REPOS: expected name=<https URL>[#branch], got ${JSON.stringify(item)}`);
      if (m[1]!.includes('--')) throw new Error(`BEAMTALK_UAT_J9_REPOS: a canary repository name must not contain --: ${JSON.stringify(m[1])}`);
      return { name: PackageName.parse(m[1]), git: GitUrl.parse(m[2]), ...(m[3] === undefined ? {} : { branch: GitTag.parse(m[3]) }) };
    });
}

/**
 * Clone `repo` at its default branch (or a local run's `branch`) once per run, cached beside
 * the registry checkouts under a lock, so the two J9 tests and every package share it.
 * Returns the checkout and its commit.
 */
export async function repoCheckout(ctx: CanaryContext, repo: RepoUnderTest): Promise<{ dir: string; commit: string }> {
  const root = join(ctx.cacheDir, 'repos');
  await mkdir(root, { recursive: true });
  const dir = join(root, repo.name);
  const marker = join(root, `${repo.name}.commit`);
  return withLock(join(root, `.${repo.name}.lock`), async () => {
    if (existsSync(marker) && existsSync(dir)) return { dir, commit: (await readFile(marker, 'utf8')).trim() };
    await rm(dir, { recursive: true, force: true });
    const commit = await checkout(ctx.exec, repo.git, repo.branch, dir, root);
    await writeFile(marker, commit);
    return { dir, commit };
  });
}

/** {@link evaluateCanary} for package directory `subdir` of a canary repository checkout. */
export async function evaluateRepoCanary(
  ctx: CanaryContext,
  repo: RepoUnderTest,
  co: { dir: string; commit: string },
  subdir: string,
  pass: PassKind,
): Promise<{ rec: CanaryRecord; finding?: string }> {
  const unit: CanaryUnit = {
    name: repoPackageName(repo.name, subdir),
    key: repoRecordKey(repo.name, subdir),
    ref: 'default',
    git: repo.git,
    tag: repo.branch,
    checkout: { ...co, subdir },
  };
  let rec = await unitRecord(ctx, unit, [pass]);
  if (pass === 'werror' && rec.werror && !rec.werror.ok) rec = await unitRecord(ctx, unit, ['consumer']);
  return { rec, finding: findingFor(rec, pass) };
}

/**
 * What a test asserts for one record. `consumer`: the consumer pass is green.
 * `werror`: no red that appears ONLY under `--warnings-as-errors` (a red in both passes
 * is the consumer test's finding, not a new warning). Returns the finding, or undefined.
 */
export function findingFor(rec: CanaryRecord, pass: PassKind): string | undefined {
  if (rec.skipped) return undefined;
  if (rec.error) {
    // A --warnings-as-errors red already recorded must not be lost because the consumer
    // pass that classifies it could not run: report it, unclassified.
    if (pass === 'werror' && rec.werror && !rec.werror.ok && !rec.consumer) {
      return `${describeFinding(rec, 'werror')} (not classified: the consumer pass could not run: ${rec.error})`;
    }
    // Otherwise reported once, by the consumer test of that ref.
    return pass === 'consumer' ? `${rec.package}@${rec.refName}: could not be tested: ${rec.error}` : undefined;
  }
  const c = classify(rec);
  if (pass === 'consumer') return c.consumerRed ? describeFinding(rec, 'consumer') : undefined;
  if (!rec.werror || rec.werror.ok) return undefined;
  if (!rec.consumer) throw new Error(`${rec.package}@${rec.refName}: werror is red but the consumer pass was never run`);
  return c.werrorOnly ? `new warning: ${describeFinding(rec, 'werror')}` : undefined;
}

/**
 * One test's verdict on one (package, ref): runs the pass the test is about and, when a
 * `--warnings-as-errors` pass is red, the consumer pass too, so the red can be classified.
 */
export async function evaluateCanary(ctx: CanaryContext, pkg: IndexPackage, ref: RefKind, pass: PassKind): Promise<{ rec: CanaryRecord; finding?: string }> {
  let rec = await canaryRecord(ctx, pkg, ref, [pass]);
  if (pass === 'werror' && rec.werror && !rec.werror.ok) rec = await canaryRecord(ctx, pkg, ref, ['consumer']);
  return { rec, finding: findingFor(rec, pass) };
}
