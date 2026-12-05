// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5650: a consumer reads an artifact for what its producer RECORDED, not for its name
// (lib/provenance.ts). A macOS or Windows J9, J3, adversarial or perf leg still runs third-party
// code as the runner user (BT-5380), so it can upload a well-formed file under any name. These
// tests forge exactly that, for every consumer, and pin the workflows that carry the digests.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { markerName, markerSeen, type MarkerApi, type MarkerRun } from '../../lib/fast-set-marker.ts';
import {
  digestTree,
  isIsolatedTarget,
  PROVENANCE_SLOTS,
  readRecord,
  readRecords,
  RECORD_JOB,
  RECORD_TITLE,
  MAX_RECORD_PARTS,
  recordCommands,
  sha256,
  slotEntries,
  Trusted,
  withSlots,
  type ProvenanceEntry,
  type RecordsApi,
} from '../../lib/provenance.ts';
import { readRunLegs, type StatusApi, type StatusArtifact } from '../../lib/status-page.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = (f: string) => readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8');
const TSX = pathToFileURL(join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

/** One top-level job of a workflow, as text (from `  <id>:` to the next job). */
function job(yml: string, id: string): string {
  const start = yml.indexOf(`\n  ${id}:\n`);
  expect(start, `job ${id}`).toBeGreaterThan(-1);
  const rest = yml.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The `p<slot>` outputs a producing job must declare: one per slot, each gated on its own `matrix.slot`. */
function expectSlotOutputs(block: string, n: number): void {
  const outs = [...block.matchAll(/^ {6}p(\d+): (.*)$/gm)];
  expect(outs.map((m) => Number(m[1]))).toEqual(Array.from({ length: n }, (_, i) => i));
  for (const [, i, expr] of outs) expect(expr).toBe(`\${{ matrix.slot == ${i} && steps.provenance.outputs.entry || '' }}`);
}

function runScript(script: string, cwd: string, env: Record<string, string>): string {
  try {
    return execFileSync(process.execPath, ['--import', TSX, join(ROOT, 'scripts', script)], { cwd, env: { ...process.env, GITHUB_STEP_SUMMARY: '', ...env }, encoding: 'utf8' });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? '');
  }
}

test.describe('the provenance library', () => {
  test('a file is read only on the sha256 its producer recorded for that artifact and path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prov-'));
    try {
      mkdirSync(join(dir, 'j9'));
      writeFileSync(join(dir, 'report.json'), '{"suites":[]}');
      writeFileSync(join(dir, 'j9', 'pkg-tag.json'), '{}');
      writeFileSync(join(dir, 'junk.txt'), 'x');
      const entry = digestTree(dir, 'j9-report-linux-x86_64-otpmin-1of1', /^(report\.json|j9\/[^/]+\.json)$/);
      expect(Object.keys(entry.files).sort()).toEqual(['j9/pkg-tag.json', 'report.json']);
      expect(entry.files['report.json']).toBe(sha256('{"suites":[]}'));
      const t = new Trusted([entry]);
      expect(t.read('j9-report-linux-x86_64-otpmin-1of1', dir, 'report.json')).toBe('{"suites":[]}');
      // The same bytes under ANOTHER artifact's name are not vouched for.
      expect(t.read('j9-report-macos-arm64-otpmax-1of1', dir, 'report.json')).toBeUndefined();
      // A file the producer did not record, or changed after it recorded it, is not read.
      expect(t.read('j9-report-linux-x86_64-otpmin-1of1', dir, 'junk.txt')).toBeUndefined();
      writeFileSync(join(dir, 'report.json'), '{"suites":[],"errors":[]}');
      expect(t.read('j9-report-linux-x86_64-otpmin-1of1', dir, 'report.json')).toBeUndefined();
      // A symlink to the recorded bytes is never followed.
      writeFileSync(join(dir, 'real.json'), '{}');
      rmSync(join(dir, 'j9', 'pkg-tag.json'));
      symlinkSync(join(dir, 'real.json'), join(dir, 'j9', 'pkg-tag.json'));
      expect(t.read('j9-report-linux-x86_64-otpmin-1of1', dir, 'j9/pkg-tag.json')).toBeUndefined();
      expect(t.recorded('j9-report-linux-x86_64-otpmin-1of1', dir, join(dir, 'j9', 'pkg-tag.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('slot outputs: an empty or malformed output vouches for nothing; a matrix beyond the declared slots fails loudly', () => {
    const e: ProvenanceEntry = { artifact: 'a', files: { 'report.json': sha256('x') } };
    const warned: string[] = [];
    const m = slotEntries(JSON.stringify({ p0: JSON.stringify(e), p1: '', p2: 'not json', p3: JSON.stringify({ artifact: 'b', files: { '../x': sha256('x') } }), other: 'x' }), (w) => warned.push(w));
    expect([...m.keys()]).toEqual([0]);
    expect(warned).toHaveLength(2);
    expect(slotEntries('{')).toEqual(new Map());
    expect(withSlots([{ a: 1 }, { a: 2 }], 'perf')).toEqual([{ a: 1, slot: 0 }, { a: 2, slot: 1 }]);
    expect(() => withSlots(Array.from({ length: PROVENANCE_SLOTS.perf + 1 }, () => ({})), 'perf')).toThrow(/provenance slots/);
    expect(isIsolatedTarget('linux-x86_64')).toBe(true);
    for (const t of ['macos-arm64', 'macos-x86_64', 'windows-x86_64']) expect(isIsolatedTarget(t)).toBe(false);
  });

  test("an attempt's record is read only from its own `Gate result` job, exactly one well-formed notice", () => {
    const rec = { run_attempt: 1, entries: [{ artifact: 'gate-result-verdict-1', files: { 'x.json': sha256('{}') } }] };
    const api = (jobs: Array<{ id: number; name: string; run_attempt?: number }>, notes: Record<number, Array<{ annotation_level?: string; title?: string; message?: string }>>): RecordsApi => ({
      jobs: () => jobs,
      annotations: (id) => notes[id] ?? [],
    });
    const note = (r: object, part = 0, parts = 1) => ({ annotation_level: 'notice', title: RECORD_TITLE, message: JSON.stringify({ ...r, part, parts }) });
    expect(readRecord(api([{ id: 7, name: RECORD_JOB, run_attempt: 1 }], { 7: [note(rec)] }), 1, 1)).toEqual(rec);
    // A J9 or perf leg can annotate only its own job: its notice is never the record.
    expect(readRecord(api([{ id: 8, name: 'J9 / J9 · macos-arm64 · OTP 29' }], { 8: [note(rec)] }), 1, 1)).toBeUndefined();
    // A repeated or missing part (one injected through a log line, say), a warning, another attempt's record or junk: none.
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [note(rec), note(rec)] }), 1, 1)).toBeUndefined();
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [note(rec, 0, 2)] }), 1, 1)).toBeUndefined();
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [note(rec, 0, 2), note(rec, 0, 2)] }), 1, 1)).toBeUndefined();
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [note(rec, 0, 2), note(rec, 1, 2)] }), 1, 1)).toEqual({ run_attempt: 1, entries: [...rec.entries, ...rec.entries] });
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [{ ...note(rec), annotation_level: 'warning' }] }), 1, 1)).toBeUndefined();
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [note({ ...rec, run_attempt: 2 })] }), 1, 1)).toBeUndefined();
    expect(readRecord(api([{ id: 7, name: RECORD_JOB }], { 7: [{ ...note(rec), message: '{' }] }), 1, 1)).toBeUndefined();
    const { trusted, missing } = readRecords(api([{ id: 7, name: RECORD_JOB }], { 7: [note(rec)] }), 1, 2);
    expect(missing).toEqual([2]);
    expect(trusted.digests('gate-result-verdict-1', 'x.json')).toEqual([sha256('{}')]);
    // A small record is one notice.
    expect(recordCommands(rec)).toEqual([`::notice title=${RECORD_TITLE}::${JSON.stringify({ run_attempt: 1, part: 0, parts: 1, entries: rec.entries })}`]);
  });

  test('a release-sized record is split into notices the runner keeps whole (it cuts a message at 4096 characters)', () => {
    // A release: 19 gate legs (12 Windows shards), their verdict files, J9's and perf's gate results.
    const legs = Array.from({ length: 19 }, (_, i) => `leg-report-windows-x86_64-otp29-${i + 1}-1`);
    const entries: ProvenanceEntry[] = [
      ...legs.map((artifact) => ({ artifact, files: { 'report.json': sha256(artifact) } })),
      { artifact: 'gate-result-verdict-1', files: Object.fromEntries(legs.map((l) => [`${l.replace('leg-report', 'gate-result')}.json`, sha256(l + 'v')])) },
      { artifact: 'gate-result-j9', files: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`gate-result-j9-adv-windows-x86_64-otpmax-${i}.json`, sha256(String(i))])) },
      { artifact: 'gate-result-perf', files: Object.fromEntries(['linux-x86_64', 'macos-arm64', 'macos-x86_64', 'windows-x86_64'].map((t) => [`gate-result-perf-${t}-otpmin.json`, sha256(t)])) },
    ];
    const cmds = recordCommands({ run_attempt: 3, entries });
    expect(cmds.length).toBeGreaterThan(1);
    expect(cmds.length).toBeLessThanOrEqual(MAX_RECORD_PARTS);
    for (const c of cmds) expect(c.length - `::notice title=${RECORD_TITLE}::`.length).toBeLessThan(4096);
    // Read back as the runner stores them: the same files, every one trusted.
    const back = readRecord({ jobs: () => [{ id: 1, name: RECORD_JOB }], annotations: () => cmds.map((c) => ({ annotation_level: 'notice', title: RECORD_TITLE, message: c.slice(`::notice title=${RECORD_TITLE}::`.length) })) }, 1, 3);
    const t = new Trusted(back?.entries ?? []);
    for (const e of entries) for (const [rel, d] of Object.entries(e.files)) expect(t.digests(e.artifact, rel), `${e.artifact}/${rel}`).toEqual([d]);
    // More than a step can print is refused, never cut.
    const huge = Array.from({ length: 400 }, (_, i) => ({ artifact: `a${i}`, files: { 'report.json': sha256(String(i)) } }));
    expect(() => recordCommands({ run_attempt: 1, entries: huge })).toThrow(/parts/);
  });
});

test.describe('the gate result job (gate-verdict.ts, REQUIRE_PROVENANCE)', () => {
  // A blocking test on linux-x86_64 min (targets.toml), on a grepped leg that lists only it.
  const ID = 'cli/build.test.ts::a second build compiles nothing; --force recompiles everything';
  const report = (status: 'expected' | 'unexpected') => {
    const [file, title] = ID.split('::') as [string, string];
    return JSON.stringify({ suites: [{ title: file, file, specs: [{ title, file, tests: [{ status, results: [{ status: status === 'expected' ? 'passed' : 'failed' }] }] }] }] });
  };
  const matrix = { include: [{ target: 'linux-x86_64', otp: 27, otp_role: 'min', shard: 1, shards: 1, grep: '@g', slot: 0 }] };

  function verdict(files: Record<string, string>, env: Record<string, string>): { result?: string; stdout: string } {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, 'reports', name), { recursive: true });
        writeFileSync(join(dir, 'reports', name, 'report.json'), text);
      }
      writeFileSync(join(dir, 'listed.json'), JSON.stringify({ '@g': [ID] }));
      writeFileSync(join(dir, 'out'), '');
      const { RECORDS, ...rest } = env;
      if (RECORDS !== undefined) writeFileSync(join(dir, 'records.json'), RECORDS);
      const stdout = runScript('gate-verdict.ts', dir, {
        REPORTS_DIR: join(dir, 'reports'),
        LISTED_FILE: join(dir, 'listed.json'),
        MATRIX: JSON.stringify(matrix),
        RESOLVE: 'success',
        GITHUB_RUN_ID: '42',
        GITHUB_OUTPUT: join(dir, 'out'),
        REQUIRE_PROVENANCE: 'true',
        ...rest,
        ...(RECORDS !== undefined ? { PROVENANCE_RECORDS_FILE: join(dir, 'records.json') } : {}),
      });
      return { result: /result=(\w+)/.exec(readFileSync(join(dir, 'out'), 'utf8'))?.[1], stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const slot = (artifact: string, text: string) => JSON.stringify({ p0: JSON.stringify({ artifact, files: { 'report.json': sha256(text) } }) });

  test('a green report under a Linux leg\'s name that its leg did not record is not read: never success', () => {
    const green = report('expected');
    // The leg's own report, recorded in its `p<slot>` output: read, green.
    expect(verdict({ 'leg-report-linux-x86_64-otp27-1-1': green }, { GITHUB_RUN_ATTEMPT: '1', PROVENANCE: slot('leg-report-linux-x86_64-otp27-1-1', green) }).result).toBe('success');
    // A forged one (no output records it, or its output records other bytes): not the leg's result.
    expect(verdict({ 'leg-report-linux-x86_64-otp27-1-1': green }, { GITHUB_RUN_ATTEMPT: '1', PROVENANCE: '{}' }).result).toBe('inconclusive');
    expect(verdict({ 'leg-report-linux-x86_64-otp27-1-1': green }, { GITHUB_RUN_ATTEMPT: '1', PROVENANCE: slot('leg-report-linux-x86_64-otp27-1-1', report('unexpected')) }).result).toBe('inconclusive');
    // A slot vouches only for its own leg: an output naming another leg's report is not used.
    expect(verdict({ 'leg-report-linux-x86_64-otp27-1-1': green }, { GITHUB_RUN_ATTEMPT: '1', PROVENANCE: slot('leg-report-macos-arm64-otp29-1-1', green) }).result).toBe('inconclusive');
  });

  test("an earlier attempt's red cannot be laundered by replacing its report: it is read on that attempt's record", () => {
    const red = report('unexpected');
    const green = report('expected');
    const rec1 = (text: string) => JSON.stringify({ 1: { run_attempt: 1, entries: [{ artifact: 'leg-report-linux-x86_64-otp27-1-1', files: { 'report.json': sha256(text) } }] } });
    const files = (first: string) => ({ 'leg-report-linux-x86_64-otp27-1-1': first, 'leg-report-linux-x86_64-otp27-1-2': green });
    const env = { GITHUB_RUN_ATTEMPT: '2', PROVENANCE: slot('leg-report-linux-x86_64-otp27-1-2', green) };
    // The genuine attempt-1 red, on its record: the run fails (every attempt counts, BT-5716).
    expect(verdict(files(red), { ...env, RECORDS: rec1(red) }).result).toBe('failure');
    // The same red replaced by a green copy after attempt 1: not on the record, so never a pass.
    expect(verdict(files(green), { ...env, RECORDS: rec1(red) }).result).toBe('inconclusive');
    // No record for attempt 1 at all: its report is not read either.
    expect(verdict(files(green), { ...env, RECORDS: '{}' }).result).toBe('inconclusive');
  });

  test('the result job records what it read and what it uploads, as one uat-provenance notice', () => {
    const green = report('expected');
    const j9 = JSON.stringify({ artifact: 'gate-result-j9', files: { 'gate-result-j9-linux-x86_64-otpmin-1.json': sha256('{}') } });
    const { stdout } = verdict({ 'leg-report-linux-x86_64-otp27-1-1': green }, { GITHUB_RUN_ATTEMPT: '1', PROVENANCE: slot('leg-report-linux-x86_64-otp27-1-1', green), RESULTS_OUT: 'verdict-out', J9_PROVENANCE: j9, PERF_PROVENANCE: JSON.stringify({ artifact: 'gate-result-j9', files: {} }) });
    const lines = stdout.split('\n').filter((l) => l.startsWith(`::notice title=${RECORD_TITLE}::`));
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]!.slice(`::notice title=${RECORD_TITLE}::`.length)) as { run_attempt: number; part: number; parts: number; entries: ProvenanceEntry[] };
    expect([rec.run_attempt, rec.part, rec.parts]).toEqual([1, 0, 1]);
    const names = rec.entries.map((e) => e.artifact);
    expect(names).toEqual(['leg-report-linux-x86_64-otp27-1-1', 'gate-result-verdict-1', 'gate-result-j9']);
    // The verdict files are recorded as uploaded; PERF_PROVENANCE naming another artifact is not.
    expect(Object.keys(rec.entries[1]!.files)).toEqual(['gate-result-linux-x86_64-otpmin-1-1.json']);
  });
});

test.describe('the J9 and perf report jobs', () => {
  const j9Leg = (target: string, otp_role: 'min' | 'max', slot: number) => ({ target, runner: 'r', otp: 28, otp_role, grep: '@j9', shard: 1, shards: 1, name: `J9 · ${target}`, suite: 'j9', project: 'journeys', slot });
  const legReport = JSON.stringify({ suites: [], errors: [] });

  test("a Linux leg's report is read only when the ISOLATED job recorded it; a macOS job's outputs cannot vouch for it", () => {
    const dir = mkdtempSync(join(tmpdir(), 'j9prov-'));
    try {
      const art = join(dir, 'arts', 'j9-report-linux-x86_64-otpmin-1of1');
      mkdirSync(art, { recursive: true });
      writeFileSync(join(art, 'report.json'), legReport);
      const entry = JSON.stringify({ artifact: 'j9-report-linux-x86_64-otpmin-1of1', files: { 'report.json': sha256(legReport) } });
      const run = (provenance: object) => {
        const out = join(dir, `out-${Math.random()}`);
        writeFileSync(join(dir, 'gh-out'), '');
        runScript('j9-report.ts', dir, { J9_MATRIX: JSON.stringify({ include: [j9Leg('linux-x86_64', 'min', 0)] }), ARTIFACTS_DIR: join(dir, 'arts'), OUT_DIR: out, PROVENANCE: JSON.stringify(provenance), GITHUB_OUTPUT: join(dir, 'gh-out') });
        return JSON.parse(readFileSync(join(out, 'gate-result-j9-linux-x86_64-otpmin-1.json'), 'utf8')) as { errors: string[] };
      };
      const noReport = (r: { errors: string[] }) => r.errors.some((e) => /no report\.json/.test(e));
      expect(noReport(run({ isolated: JSON.stringify({ p0: entry }), unisolated: '{}' }))).toBe(false);
      // The same digest from the macOS/Windows job (a forger with root on its runner): not used.
      expect(noReport(run({ isolated: '{}', unisolated: JSON.stringify({ p0: entry }) }))).toBe(true);
      expect(noReport(run({}))).toBe(true);
      // The job also reports what it uploads as gate-result-j9, for the gate's record.
      expect(readFileSync(join(dir, 'gh-out'), 'utf8')).toMatch(/^provenance=\{"artifact":"gate-result-j9","files":\{"gate-result-j9-linux-x86_64-otpmin-1\.json":"[0-9a-f]{64}"\}\}$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a perf leg's files are read only on its own job's digests", () => {
    const dir = mkdtempSync(join(tmpdir(), 'perfprov-'));
    try {
      const legs = [
        { target: 'linux-x86_64', runner: 'r', otp: 28, otp_role: 'min', grep: '@perf', shard: 1, shards: 1, name: 'Perf · linux', suite: 'perf', slot: 0 },
        { target: 'macos-arm64', runner: 'r', otp: 29, otp_role: 'max', grep: '@perf', shard: 1, shards: 1, name: 'Perf · macos', suite: 'perf', slot: 1 },
      ];
      for (const l of legs) {
        mkdirSync(join(dir, 'arts', `perf-report-${l.target}-otp${l.otp_role}`), { recursive: true });
        writeFileSync(join(dir, 'arts', `perf-report-${l.target}-otp${l.otp_role}`, 'report.json'), legReport);
      }
      const e = (t: string, r: string) => JSON.stringify({ artifact: `perf-report-${t}-otp${r}`, files: { 'report.json': sha256(legReport) } });
      const out = join(dir, 'out');
      writeFileSync(join(dir, 'gh-out'), '');
      // The macOS job claims BOTH slots; the isolated job recorded nothing.
      const stdout = runScript('perf-report.ts', dir, {
        PERF_MATRIX: JSON.stringify({ include: legs }),
        ARTIFACTS_DIR: join(dir, 'arts'),
        OUT_DIR: out,
        PROVENANCE_ISOLATED: '{}',
        PROVENANCE_UNISOLATED: JSON.stringify({ p0: e('linux-x86_64', 'min'), p1: e('macos-arm64', 'max') }),
        GITHUB_OUTPUT: join(dir, 'gh-out'),
      });
      expect(stdout).toContain('perf-report-linux-x86_64-otpmin: no provenance from its job');
      expect(stdout).toContain('perf-report-linux-x86_64-otpmin: report.json is not the file its leg recorded; not read');
      expect(stdout).not.toContain('perf-report-macos-arm64-otpmax: report.json is not the file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('graduation, the linked-issues check and the status page read a gate-result file only on its run\'s record', async () => {
  for (const f of ['graduate.ts', 'nightlies.ts']) {
    const src = readFileSync(join(ROOT, 'scripts', 'governance', f), 'utf8');
    expect(src, f).toContain('readRecords(records, row.databaseId, row.attempt)');
    // The check comes before the parse, in the same loop.
    const loop = src.slice(src.indexOf('for (const f of walk(join(dir, art.name)))'));
    expect(loop.indexOf('trusted.recorded(art.name, join(dir, art.name), f, MAX_RESULT_BYTES)'), f).toBeGreaterThan(-1);
    expect(loop.indexOf('trusted.recorded(')).toBeLessThan(loop.indexOf('parseGateResultFile('));
  }
  // The status page: a forged verdict file is not shown; the recorded one is.
  const good = { target: 'linux-x86_64', otp: 'min', verdict: 'pass', blocking_failures: [], incubating_failures: [], unlisted: [], errors: [], results: { 'cli/a.test.ts::t': 'passed' } };
  const forged = { ...good, results: { 'cli/a.test.ts::t': 'passed', 'cli/b.test.ts::u': 'passed' } };
  const text = JSON.stringify(good);
  const art: StatusArtifact = { id: 1, name: 'gate-result-verdict-1' };
  const api = (files: Array<{ path: string; text: string }>): StatusApi => ({
    gateRuns: async () => [],
    artifacts: async () => [art],
    readArtifact: async () => files,
    latestRun: async () => undefined,
    records: {
      jobs: () => [{ id: 5, name: RECORD_JOB }],
      annotations: () => [{ annotation_level: 'notice', title: RECORD_TITLE, message: JSON.stringify({ run_attempt: 1, part: 0, parts: 1, entries: [{ artifact: 'gate-result-verdict-1', files: { 'gate-result-linux-x86_64-otpmin-1-1.json': sha256(text) } }] }) }],
    },
  });
  const run = { id: 9, display_title: 'Gate · nightly · x', event: 'repository_dispatch', head_branch: 'main', conclusion: 'success', run_attempt: 1, created_at: '2026-12-04T00:00:00Z' };
  const shown = await readRunLegs(api([{ path: 'gate-result-linux-x86_64-otpmin-1-1.json', text }]), run, [art]);
  expect(Object.keys(shown?.[0]?.results ?? {})).toEqual(['cli/a.test.ts::t']);
  expect(await readRunLegs(api([{ path: 'gate-result-linux-x86_64-otpmin-1-1.json', text: JSON.stringify(forged) }]), run, [art])).toEqual([]);
});

test.describe('the workflows carry the digests', () => {
  test('gate.yml: every leg records its report as its slot output; the result job requires it and records its own', () => {
    const gate = WF('gate.yml');
    const legs = job(gate, 'gate');
    expectSlotOutputs(legs, PROVENANCE_SLOTS.gate);
    const prov = legs.indexOf('id: provenance');
    expect(prov).toBeGreaterThan(legs.indexOf('name: Run the tests'));
    expect(prov).toBeLessThan(legs.indexOf('name: Upload the leg\'s report'));
    expect(legs).toContain("run: npx tsx scripts/provenance.ts record test-results '^report\\.json$'");
    // The recorded name is the uploaded one.
    const recorded = /PROVENANCE_ARTIFACT: (leg-report-.*)/.exec(legs)![1];
    expect(legs).toContain(`name: ${recorded}\n          path: test-results/report.json`);
    const result = job(gate, 'result');
    expect(result).toContain("REQUIRE_PROVENANCE: 'true'");
    expect(result).toContain('PROVENANCE: ${{ toJSON(needs.gate.outputs) }}');
    expect(result).toContain('J9_PROVENANCE: ${{ needs.j9-report.outputs.provenance }}');
    expect(result).toContain('PERF_PROVENANCE: ${{ needs.perf.outputs.provenance }}');
    expect(result).toMatch(/\n\s+checks: read/);
    expect(job(gate, 'j9-report')).toContain('provenance: ${{ toJSON(needs.j9.outputs) }}');
    // fast-set.yml and pr-gate.yml hold no third-party job; gate.yml must not drop the requirement.
    expect(gate.match(/REQUIRE_PROVENANCE/g)).toHaveLength(1);
  });

  for (const [file, isolated, unisolated, kind, include] of [
    ['j9.yml', 'canary', 'canary-unisolated', 'j9', "'^(report\\.json|junit-[^/]+\\.xml|j9/[^/]+\\.json)$'"],
    ['perf.yml', 'perf', 'perf-unisolated', 'perf', "'^(report\\.json|junit-[^/]+\\.xml|bench/[^/]+\\.json)$'"],
  ] as const) {
    test(`${file}: Linux legs in an isolated job of their own, every leg's uploads recorded as its slot output`, () => {
      const yml = WF(file);
      const split = job(yml, 'split');
      expect(split).toMatch(/permissions: \{\}/);
      expect(split).not.toMatch(/checkout|npm|npx/);
      expect(split).toContain(`isolated=$(jq -c '{include: [.include[] | select(.target | startswith("linux-"))]}'`);
      expect(split).toContain(`unisolated=$(jq -c '{include: [.include[] | select(.target | startswith("linux-") | not)]}'`);
      const iso = job(yml, isolated);
      const uni = job(yml, unisolated);
      expect(iso).toContain('matrix: ${{ fromJSON(needs.split.outputs.isolated) }}');
      expect(uni).toContain('matrix: ${{ fromJSON(needs.split.outputs.unisolated) }}');
      expectSlotOutputs(iso, PROVENANCE_SLOTS[kind]);
      expectSlotOutputs(uni, PROVENANCE_SLOTS[kind]);
      for (const b of [iso, uni]) expect(b).toMatch(/\n {4}permissions: \{\}\n/);
      // One list of steps, both jobs: the second is an alias of the first.
      expect(iso).toMatch(/\n {4}steps: &\S+-steps\n/);
      expect(uni).toMatch(/\n {4}steps: \*\S+-steps\n/);
      expect(iso).toContain(`ISOLATED_JOB: \${{ github.job == '${isolated}' }}`);
      expect(iso).toContain('if [ "$ISOLATED_JOB" = true ] && [ "$RUNNER_OS" != Linux ]; then');
      expect(iso).toContain('if [ "$ISOLATED_JOB" != true ] && [ "$RUNNER_OS" = Linux ]; then');
      // Recorded after the third-party user is stopped and its files collected, before the upload.
      const collect = iso.indexOf('scripts/thirdparty-user.ts collect');
      const prov = iso.indexOf('id: provenance');
      expect(collect).toBeGreaterThan(-1);
      expect(prov).toBeGreaterThan(collect);
      expect(prov).toBeLessThan(iso.indexOf('uses: actions/upload-artifact'));
      expect(iso).toContain(`run: npx tsx scripts/provenance.ts record test-results ${include}`);
      // The recorded name is the uploaded one.
      const recorded = /PROVENANCE_ARTIFACT: (.*)/.exec(iso)![1];
      expect(iso).toMatch(new RegExp(`\\n\\s+name: ${recorded!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
    });
  }

  test('j9.yml exports each job\'s outputs; report.yml requires them and both callers pass them', () => {
    const j9 = WF('j9.yml');
    expect(j9).toContain('value: ${{ toJSON(jobs.canary.outputs) }}');
    expect(j9).toContain('value: ${{ toJSON(jobs.canary-unisolated.outputs) }}');
    const report = WF('report.yml');
    expect(report).toMatch(/\n {6}provenance:\n\s+description: .*\n\s+required: true\n\s+type: string\n/);
    expect(report).toContain('PROVENANCE: ${{ inputs.provenance }}');
    for (const f of ['gate.yml', 'edge-hourly.yml']) expect(WF(f), f).toContain('provenance: ${{ toJSON(needs.j9.outputs) }}');
    const perf = job(WF('perf.yml'), 'report');
    expect(perf).toContain('PROVENANCE_ISOLATED: ${{ toJSON(needs.perf.outputs) }}');
    expect(perf).toContain('PROVENANCE_UNISOLATED: ${{ toJSON(needs.perf-unisolated.outputs) }}');
  });
});

test.describe('the fast-set marker (item 3)', () => {
  // BT-5797: upload-artifact refuses a second artifact of one name in a run (409). A re-run of the
  // result job (after an inconclusive attempt, say) uploads the marker again: without `overwrite`
  // that step fails and the run cannot go green.
  test('every upload in fast-set.yml survives a re-run: its name has the attempt, or it overwrites', () => {
    const fs = WF('fast-set.yml');
    const uploads = [...fs.matchAll(/uses: actions\/upload-artifact@[^\n]*\n(\s+)with:\n((?:\1 {2}[^\n]*\n)+)/g)].map((m) => m[2]!);
    // Every upload step is read: none hides behind a key between `uses:` and `with:`.
    expect(uploads.length).toBe([...fs.matchAll(/uses: actions\/upload-artifact@/g)].length);
    expect(uploads.some((u) => u.includes('name: fast-set-ran-'))).toBe(true);
    for (const u of uploads) {
      const name = /name: ([^\n]*)/.exec(u)?.[1] ?? '';
      expect(name.includes('github.run_attempt') || /\n\s+overwrite: true\n/.test(`\n${u}`), `upload ${name}`).toBe(true);
    }
  });

  // BT-5797: the marker says "this build was tested". An inconclusive verdict (an infra red, a leg
  // with no report) is not that, so the build is tested again; and recording it comes after the
  // verdict and never decides the run, so a failed upload cannot skip the verdict or turn it red.
  test('is recorded only after a success or failure verdict, and a failed upload never decides the run', () => {
    const r = job(WF('fast-set.yml'), 'result');
    const cond = `if: inputs.once_per_build && contains(fromJSON('["success","failure"]'), steps.verdict.outputs.result)`;
    const mark = r.indexOf('- name: Mark this build as run');
    const record = r.indexOf('- name: Record the marker');
    expect(mark).toBeGreaterThan(r.indexOf('id: verdict'));
    expect(record).toBeGreaterThan(mark);
    expect(r.indexOf('- name: Summarise')).toBeGreaterThan(record);
    expect(r.slice(mark).split('\n')[1]!.trim()).toBe(cond);
    const recordStep = r.slice(record, r.indexOf('- name: Summarise'));
    expect(recordStep.split('\n')[1]!.trim()).toBe(cond);
    expect(recordStep).toContain('\n        continue-on-error: true\n');
    expect(r).not.toContain('needs.gate.result == \'failure\')');
  });

  test('is not a cache entry: an artifact that counts only from a run of the same workflow on main', async () => {
    const fs = WF('fast-set.yml');
    expect(fs).not.toContain('actions/cache');
    expect(fs).toContain('run: npx tsx scripts/fast-set-marker.ts');
    expect(job(fs, 'result')).toMatch(/uses: actions\/upload-artifact@\S+ # v7\.0\.2\n\s+with:\n\s+name: fast-set-ran-\$\{\{ inputs\.target \}\}-\$\{\{ inputs\.otp_role \}\}-\$\{\{ needs\.resolve\.outputs\.toolchain_sha256 \}\}\n/);

    const name = markerName('macos-arm64', 'max', 'a'.repeat(64));
    const REPO = 'jamesc/beamtalk-uat';
    const own = { head_branch: 'main', event: 'schedule', head_repository: { full_name: REPO } };
    const runs: Record<number, MarkerRun> = {
      1: { workflow_id: 10, ...own }, // this run (edge-hourly-macos.yml)
      2: { workflow_id: 99, ...own, event: 'repository_dispatch' }, // a Gate run, whose macOS J9 leg uploaded it first
      3: { workflow_id: 10, ...own, head_branch: 'feature', event: 'workflow_dispatch' },
      4: { workflow_id: 10, ...own },
      5: { workflow_id: 10, ...own, event: 'pull_request', head_repository: { full_name: 'someone/fork' } }, // a fork's PR from its `main`
      6: { workflow_id: 10, ...own, event: 'pull_request' },
      7: { workflow_id: 10, ...own, event: 'repository_dispatch' }, // woken by an edge publish (BT-5793)
      8: { workflow_id: 10, ...own, event: 'workflow_run' },
      9: { workflow_id: 10, ...own, event: 'push' },
    };
    const api = (from: number[], expired = false, before = 0): MarkerApi => ({
      // `before` same-named artifacts from other runs first: the real one is past the first page.
      artifacts: async (_n, page) => [...Array.from({ length: before }, () => ({ name, workflow_run: { id: 2 } })), ...from.map((id) => ({ name, expired, workflow_run: { id } }))].slice((page - 1) * 100, page * 100),
      run: async (id) => runs[id]!,
    });
    expect(await markerSeen(api([2]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([3]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([4], true), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([5]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([6]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([2, 4]), name, 1, REPO)).toBe(true);
    expect(await markerSeen(api([7]), name, 1, REPO)).toBe(true);
    expect(await markerSeen(api([8]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([9]), name, 1, REPO)).toBe(false);
    expect(await markerSeen(api([4], false, 150), name, 1, REPO)).toBe(true);
    await expect(markerSeen(api([4], false, 100 * 25), name, 1, REPO)).rejects.toThrow(/pages/);
    expect(() => markerName('macos-arm64', 'max', 'not-a-sha')).toThrow();
  });
});
