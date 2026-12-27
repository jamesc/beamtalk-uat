// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5716: the gate's integrity. Re-runs cannot launder a red, no payload text reaches a shell
// script, the verdict is computed away from the candidate, every leg has an expected test list,
// actions are pinned by SHA, and the beamtalk token is narrowed and kept out of candidate jobs.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVerdict } from '../../lib/gate-result.ts';
import { isGraduationArtifact } from '../../lib/graduation.ts';
import { listedIds, loadLegReports, parseReportArtifact, toFound, type MatrixLegIn } from '../../lib/leg-reports.ts';
import { failsTheGate, planTriage, type Red } from '../../lib/triage.ts';
import { GATED_PROJECTS, parseTargets } from '../../lib/targets.ts';
import { forbiddenRunExpressions, runScripts } from '../../lib/workflow-lint.ts';
import { ArtifactPayload, PlainToken, UatGatePayload } from '../../schemas/dispatch.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const WF = join(ROOT, '.github', 'workflows');
const workflows = readdirSync(WF).filter((f) => f.endsWith('.yml'));
const wf = (name: string) => readFileSync(join(WF, name), 'utf8');
/** A job's block of a workflow (from `  <name>:` to the next top-level job), without comments. */
function job(raw: string, name: string): string {
  const yml = raw.replace(/^\s*#.*$/gm, '');
  const start = yml.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(0);
  const rest = yml.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

// ── 2. no payload text in a shell script ──────────────────────────────────

test('no `${{ }}` of a payload, input or step output lands in any workflow\'s run: script (BT-5716)', () => {
  for (const f of workflows) expect(forbiddenRunExpressions(wf(f)), f).toEqual([]);
});

test('the run-script lint finds a planted expression, in a block or on one line, and ignores an `outputs: run:` key', () => {
  const yml = [
    'jobs:',
    '  a:',
    '    outputs:',
    '      run: ${{ steps.x.outputs.run }}',
    '    steps:',
    '      - name: summary',
    '        run: |',
    '          echo "${{ needs.resolve.outputs.version }}"',
    '          echo "${{ matrix.shard }}"',
    '      - run: echo ${{ github.event.client_payload.tag }}',
    '      - name: ok',
    '        env:',
    '          V: ${{ needs.resolve.outputs.version }}',
    '        run: echo "$V"',
  ].join('\n');
  expect(runScripts(yml).length).toBe(3);
  expect(forbiddenRunExpressions(yml).map((x) => x.expr)).toEqual(['needs.resolve.outputs.version', 'github.event.client_payload.tag']);
});

test('a payload version or tag that is not plain is refused; real ones pass (BT-5716)', () => {
  const base = { channel: 'release', version: '0.7.0', tag: 'v0.7.0', sha: 'abc1234', otp: { 'min-major': 27, 'max-major': 28 }, assets: { 'a.tar.gz': 'a'.repeat(64) } };
  for (const [version, tag] of [
    ['0.7.0', 'v0.7.0'],
    ['0.6.0-rc.1', 'v0.6.0-rc.1'],
    ['0.6.0-edge+afff161', 'edge'],
    ['0.7.0-nightly+abc1234', 'nightly'],
  ]) expect(ArtifactPayload.safeParse({ ...base, version, tag }).success, `${version} ${tag}`).toBe(true);
  for (const [version, tag] of [
    ['0.7.0$(id)', 'v0.7.0'],
    ['0.7.0 x', 'v0.7.0'],
    ['0.7.0`id`', 'v0.7.0'],
    ['0.7.0', 'v0.7.0;id'],
    ['0.7.0', "v0.7.0'"],
    ['0.7.0', 'v0.7.0\nx'],
    ['latest', 'v0.7.0'],
  ]) expect(ArtifactPayload.safeParse({ ...base, version, tag }).success, JSON.stringify([version, tag])).toBe(false);
  expect(UatGatePayload.safeParse({ tag: 'v1.0.0 x', sha: 'abc1234', version: '1.0.0', assets: base.assets, ide_image: null, result: 'success', run_id: 1 }).success).toBe(false);
  // resolve checks what it reports, whatever selected it (a selector or a local bundle too)
  const r = readFileSync(join(ROOT, 'scripts', 'resolve.ts'), 'utf8');
  expect(r.indexOf('PlainToken.parse(manifest.version)')).toBeGreaterThan(0);
  expect(r.indexOf('PlainToken.parse(manifest.tag)')).toBeLessThan(r.indexOf("output('version', manifest.version)"));
  for (const ok of ['edge', 'nightly', '0.6.0-edge+afff161', 'v0.7.0', 'local']) expect(PlainToken.safeParse(ok).success, ok).toBe(true);
  for (const bad of ['-rf', '0.7.0 x', '$(id)', 'a`b`', "a'b", 'a\nb', '']) expect(PlainToken.safeParse(bad).success, bad).toBe(false);
});

// ── 5. pinned actions ─────────────────────────────────────────────────────

test('every action is pinned to a commit SHA, with its version in a comment, and Dependabot keeps them current (BT-5716)', () => {
  for (const f of workflows) {
    for (const m of wf(f).matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)) {
      const [ref, rest] = [m[1]!, m[2]!];
      if (ref.startsWith('./')) continue; // this repository's own reusable workflows
      if (ref.startsWith('jamesc/beamtalk-uat/') && f !== 'pr-gate.yml') continue;
      if (ref.includes('@<sha>')) continue; // a comment's example
      expect(ref, `${f}: ${ref}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      expect(rest, `${f}: ${ref}`).toMatch(/^ # v\d/);
    }
  }
  const dep = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8');
  expect(dep).toMatch(/package-ecosystem: github-actions\n\s+directory: \//);
});

// ── 1. re-runs cannot launder a red ───────────────────────────────────────

function red(o: Partial<Red>): Red & { flaky: boolean } {
  return { target: 'linux-x86_64', otp: 'min', fingerprint: `${o.test ?? 't'}-${o.cls ?? 'toolchain'}`, layer: 'cli', test: 'cli/a.test.ts::t', step: '', error: '', errorRaw: '', detail: '', cls: 'toolchain', status: 'blocking', attempt: 1, flaky: false, ...o } as Red & { flaky: boolean };
}

test('triage re-runs the failed jobs only when no red in the run fails the gate (BT-5716)', () => {
  const infra = red({ test: 'cli/b.test.ts::infra', cls: 'infra', status: 'blocking' });
  // infra alone: one re-run, as before
  expect(planTriage([infra], { attempt: 1 }).map((a) => a.kind)).toEqual(['rerun']);
  // an incubating toolchain red does not fail the gate: the re-run still happens
  expect(planTriage([infra, red({ status: 'incubating' })], { attempt: 1 }).map((a) => a.kind)).toEqual(['rerun', 'file']);
  // a blocking toolchain red, an unlisted test or a global timeout fails the gate: no re-run at all
  for (const r of [red({}), red({ status: 'unlisted' }), red({ test: 'gate::report error', cls: 'harness', status: 'leg' })]) {
    const kinds = planTriage([infra, r], { attempt: 1 }).map((a) => a.kind);
    expect(kinds, JSON.stringify(r)).not.toContain('rerun');
    expect(kinds).toEqual(['file', 'notify']); // the infra red goes to the owner instead
  }
  expect(failsTheGate({ status: 'blocking', cls: 'superseded' })).toBe(false);
  expect(failsTheGate({ status: 'advisory', cls: 'toolchain' })).toBe(false);
});

test('triage never re-runs a run that concluded success: it has no failed job, and GitHub refuses', () => {
  const infra = red({ test: 'journeys/j8.test.ts::infra', cls: 'infra', status: 'incubating' });
  expect(planTriage([infra, red({ status: 'incubating' })], { attempt: 1, conclusion: 'success' }).map((a) => a.kind)).toEqual(['file', 'notify']);
  expect(planTriage([infra], { attempt: 1, conclusion: 'failure' }).map((a) => a.kind)).toEqual(['rerun']);
  // the script hands the run's conclusion to the plan
  expect(readFileSync(join(ROOT, 'scripts', 'triage', 'run.ts'), 'utf8')).toMatch(/const ctx: RunContext = \{[^}]*\bconclusion: arg\('conclusion'\)/);
});

// ── 3. the verdict is computed away from the candidate ────────────────────

test('gate.yml: no leg uploads a gate result; the result job reads the legs\' raw reports from its own checkout (BT-5716)', () => {
  const g = wf('gate.yml');
  const leg = job(g, 'gate');
  expect(leg).not.toMatch(/name: gate-result-/);
  expect(leg).toContain('name: leg-report-${{ matrix.target }}-otp${{ matrix.otp }}-${{ matrix.shard }}-${{ github.run_attempt }}');
  expect(leg).toContain('path: test-results/report.json');
  const r = job(g, 'result');
  expect(r).toContain('runs-on: ubuntu-24.04');
  expect(r).toContain('pattern: leg-report-*');
  expect(r).not.toContain('cache: npm'); // a leg running the candidate could have saved the cache
  expect(r).toContain('npx tsx scripts/gate-verdict.ts');
  expect(r).toContain('name: gate-result-verdict-${{ github.run_attempt }}');
  expect(r).not.toContain('secrets.');
  // the same for the fast set and the PR gate: their verdict is the result job's
  for (const [f, pattern, invert] of [
    ['fast-set.yml', 'leg-report-*', "'@thirdparty'"],
    ['pr-gate.yml', 'uat-leg-report-*', "'@thirdparty|@install'"],
  ] as const) {
    const res = job(wf(f), 'result');
    expect(res, f).toContain(`pattern: ${pattern}`);
    expect(res, f).toContain(`GREP_INVERT: ${invert}`);
    expect(res, f).toContain('npx tsx scripts/gate-verdict.ts');
    expect(res, f).toContain('[ "$VERDICT" = "success" ]');
    expect(res, f).not.toContain('cache: npm');
  }
});

const ID = 'cli/build.test.ts::a second build compiles nothing; --force recompiles everything';
const reportOf = (specs: Array<[string, string]>) => ({
  suites: specs.map(([id, status]) => {
    const [file, title] = id.split('::') as [string, string];
    return { title: file, file, specs: [{ title, file, tests: [{ status }] }] };
  }),
});
const targets = parseTargets(readFileSync(join(ROOT, 'targets.toml'), 'utf8'));
const L1: MatrixLegIn = { target: 'linux-x86_64', otp: 27, otp_role: 'min', shard: 1, shards: 1, grep: '' };

test('leg reports are read as data: an unparsable, oversized-type or symlinked report is a red; a missing one is inconclusive (BT-5716)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'leg-reports-'));
  try {
    const art = (name: string) => {
      mkdirSync(join(dir, name), { recursive: true });
      return join(dir, name, 'report.json');
    };
    // A grepped leg, so a report holding one test is not short of the rest of the project.
    const leg: MatrixLegIn = { ...L1, grep: '@fast' };
    const load = () => loadLegReports(dir, { planned: [leg], targets, dirs: [...GATED_PROJECTS] });
    const verdict = () => runVerdict({ resolve: 'success', planned: [leg], found: toFound(load()) });

    writeFileSync(art('leg-report-linux-x86_64-otp27-1-1'), JSON.stringify(reportOf([[ID, 'expected']])));
    // A report for a leg the run never planned (another OTP), or a stray name, is not read.
    writeFileSync(art('leg-report-linux-x86_64-otp99-1-1'), JSON.stringify(reportOf([[ID, 'unexpected']])));
    writeFileSync(art('report-linux-x86_64-otp27-1-1'), JSON.stringify(reportOf([[ID, 'unexpected']])));
    expect(load().map((e) => e.result?.verdict)).toEqual(['pass']);

    // not JSON / not a report: malformed, a red
    writeFileSync(art('leg-report-linux-x86_64-otp27-1-2'), '{"suites": "nope"}');
    expect(verdict().result).toBe('failure');
    rmSync(join(dir, 'leg-report-linux-x86_64-otp27-1-2'), { recursive: true });

    // a symlink planted in place of the report (to a file the result job holds): not read, a red
    const elsewhere = join(dir, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(reportOf([[ID, 'expected']])));
    mkdirSync(join(dir, 'leg-report-linux-x86_64-otp27-1-3'));
    symlinkSync(elsewhere, join(dir, 'leg-report-linux-x86_64-otp27-1-3', 'report.json'));
    expect(load().find((e) => e.attempt === 3)?.result).toBeNull();
    expect(verdict().result).toBe('failure');
    rmSync(join(dir, 'leg-report-linux-x86_64-otp27-1-3'), { recursive: true });

    // no report at all on the only attempt: the leg left no result, inconclusive
    rmSync(join(dir, 'leg-report-linux-x86_64-otp27-1-1'), { recursive: true });
    mkdirSync(join(dir, 'leg-report-linux-x86_64-otp27-1-1'));
    expect(verdict().result).toBe('inconclusive');

    // an empty report (no tests at all) is a red, not a pass
    writeFileSync(join(dir, 'leg-report-linux-x86_64-otp27-1-1', 'report.json'), JSON.stringify({ suites: [] }));
    const v = verdict();
    expect(v.result).toBe('failure');
    expect(v.failures.join('\n')).toContain('ran no tests at all');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the verdict evaluates against ITS targets.toml, whatever the leg\'s report claims about status (BT-5716)', () => {
  // The leg's report carries no status: a blocking test that the report marks skipped is red here,
  // because this checkout's targets.toml says it is blocking.
  const dir = mkdtempSync(join(tmpdir(), 'leg-reports-'));
  try {
    mkdirSync(join(dir, 'leg-report-linux-x86_64-otp27-1-1'));
    writeFileSync(join(dir, 'leg-report-linux-x86_64-otp27-1-1', 'report.json'), JSON.stringify(reportOf([[ID, 'skipped']])));
    const legs = loadLegReports(dir, { planned: [L1], targets, dirs: [...GATED_PROJECTS] });
    expect(legs[0]!.result!.blocking_not_run).toContain(ID);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report artifact names parse; others do not', () => {
  expect(parseReportArtifact('leg-report-windows-x86_64-otp28-12-3')).toEqual({ target: 'windows-x86_64', otp: 28, shard: 12, attempt: 3 });
  expect(parseReportArtifact('uat-leg-report-linux-x86_64-otp27-2-1')).toEqual({ target: 'linux-x86_64', otp: 27, shard: 2, attempt: 1 });
  for (const n of ['report-linux-x86_64-otp27-1-1', 'leg-report-linux-x86_64-otp27-1-1-x', 'leg-report-plan9-otp27-1-1']) expect(parseReportArtifact(n), n).toBeNull();
});

// ── 4. every leg has an expected list ─────────────────────────────────────

test('a grepped leg\'s expected list comes from this checkout: the @max-otp tests, each listed in targets.toml (BT-5716)', () => {
  const out = execFileSync(process.execPath, [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', '--reporter=json', ...GATED_PROJECTS.map((p) => `--project=${p}`), '--grep', '@max-otp', '--grep-invert', '@thirdparty'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const ids = listedIds(out);
  expect(ids.length).toBeGreaterThan(5);
  const known = new Set(targets.test.map((t) => t.id));
  for (const id of ids) expect(known.has(id), id).toBe(true);
  // ...and the linux max-major leg that greps it is checked against that list
  const maxLeg = targets.leg.find((l) => l.target === 'linux-x86_64' && l.otp === 'max');
  expect(maxLeg?.grep).toBe('@max-otp');
  expect(readFileSync(join(ROOT, 'scripts', 'gate-verdict.ts'), 'utf8')).toContain("'--grep', grep, '--grep-invert'");
});

// ── 6. the beamtalk token ─────────────────────────────────────────────────

test('the beamtalk token: an App token scoped to jamesc/beamtalk when configured, and never in a job that runs candidate or third-party code (BT-5716)', () => {
  for (const f of workflows) {
    const y = wf(f);
    // Every use of the long-lived token is a fallback behind a minted App token.
    for (const m of y.matchAll(/GH_TOKEN: \$\{\{ (.*?) \}\}/g)) {
      if (m[1]!.includes('BEAMTALK_STATUS_TOKEN')) expect(m[1], f).toMatch(/^steps\.[\w-]+\.outputs\.token \|\| secrets\.BEAMTALK_STATUS_TOKEN$/);
    }
    // A failed mint never stops the job: the step after it must still run and fall back (the
    // `uat-gate` dispatch is what promotion waits on).
    for (const m of y.matchAll(/\n( +)- name: 'Mint a token[^\n]*\n((?:\1  [^\n]*\n)+)/g)) expect(m[2], f).toMatch(/\n? +continue-on-error: true/);
    for (const mint of y.split('uses: actions/create-github-app-token@').slice(1)) {
      const w = mint.slice(0, 600);
      expect(w, f).toContain('owner: jamesc');
      expect(w, f).toContain('repositories: beamtalk\n');
      const perms = [...w.matchAll(/permission-([\w-]+): (\w+)/g)].map((p) => `${p[1]}:${p[2]}`);
      for (const p of perms) expect(['statuses:write', 'contents:read', 'contents:write'], `${f} ${p}`).toContain(p);
    }
  }
  // Only the dispatch (GitHub has no dispatch-only permission) asks for contents: write.
  const h = wf('handshake.yml');
  expect([...h.matchAll(/permission-contents: write/g)]).toHaveLength(1);
  expect(h.indexOf('permission-contents: write')).toBeGreaterThan(h.indexOf("id: dispatch-token"));
  // Jobs that run the candidate (gate legs) or third-party code (j9, perf) hold neither.
  const g = wf('gate.yml');
  for (const j of ['gate', 'j9', 'perf', 'resolve', 'result']) {
    expect(job(g, j), j).not.toContain('BEAMTALK_STATUS_TOKEN');
    expect(job(g, j), j).not.toContain('BEAMTALK_GATE_APP_KEY');
  }
  for (const f of ['j9.yml', 'perf.yml', 'fast-set.yml', 'pr-gate.yml']) {
    expect(wf(f), f).not.toContain('BEAMTALK_STATUS_TOKEN');
    expect(wf(f), f).not.toContain('BEAMTALK_GATE_APP_KEY');
  }
});

test('graduation reads the result job\'s evaluated legs, for an attempt the run reached (BT-5716)', () => {
  expect(isGraduationArtifact('gate-result-verdict-2', 2)).toBe(true);
  expect(isGraduationArtifact('gate-result-verdict-3', 2)).toBe(false);
  expect(isGraduationArtifact('gate-result-verdict-x', 2)).toBe(false);
  expect(isGraduationArtifact('gate-verdict-1', 2)).toBe(false); // the verdict file is not a leg result
});
