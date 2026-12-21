// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Guards on gate.yml's wiring: the properties ADR 0154 § 3 requires are easy to
// lose in a YAML edit and invisible until a release run.

import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { FAST_GREP } from '../../lib/resolve.ts';
import { GATED_PROJECTS, PERF_PROJECT, PROMOTION_PROJECT } from '../../lib/targets.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const wf = (name: string) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');
const yml = wf('gate.yml');
const projectArgs = GATED_PROJECTS.map((p) => `--project=${p}`).join(' ');

test('accepts only the beamtalk-artifact dispatch type, plus the private security results (the legacy beamtalk-release path is gone, BT-5335; BT-5320)', () => {
  expect(yml).toMatch(/repository_dispatch:\s*\n\s*types:\s*\[beamtalk-artifact, security-results\]/);
  expect(yml).not.toContain('beamtalk-release');
});

test('rolling channels cancel the older run; a release run is never cancelled', () => {
  const group = /group:\s*>-\s*([\s\S]*?)\n\s*cancel-in-progress:\s*>-\s*([\s\S]*?)\n\npermissions:/.exec(yml);
  expect(group, 'concurrency block').not.toBeNull();
  const [, groupExpr, cancelExpr] = group!;
  expect(groupExpr).toContain("'edge'");
  expect(groupExpr).toContain("'nightly'");
  // A release gets its own group per run, so a pending release run is never replaced.
  expect(groupExpr).toContain("format('release-{0}', github.run_id)");
  expect(cancelExpr).toContain("== 'edge'");
  expect(cancelExpr).toContain("== 'nightly'");
  expect(cancelExpr).not.toContain('release');
});

test('every leg installs from the run artifact, and superseded cancels the run', () => {
  expect(yml).toContain('actions/download-artifact');
  expect(yml).toContain('BEAMTALK_UAT_ARTIFACT_DIR');
  expect(yml).toContain('gh run cancel');
  expect(yml).toContain("needs.resolve.outputs.superseded != 'true'");
});

test('runners are the pinned images of ADR § 3 (no floating labels)', () => {
  expect(yml).not.toMatch(/runs-on:.*-latest/);
  const toml = readFileSync(join(import.meta.dirname, '..', '..', 'targets.toml'), 'utf8');
  for (const r of ['ubuntu-24.04', 'macos-15"', 'macos-15-intel', 'windows-2022']) expect(toml).toContain(r);
  expect(toml).not.toMatch(/-latest/);
});

// ── Gated projects and the fast set (BT-5311) ──────────────────────────────

test('the gate, the fast set and `npm run uat` run every gated project', () => {
  expect(yml).toContain(projectArgs);
  expect(wf('fast-set.yml')).toContain(projectArgs);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts.uat).toContain(projectArgs);
  expect(pkg.scripts['uat:local']).toContain(projectArgs);
  // ...and the Playwright config has no other project besides the hermetic `harness` and
  // post-promotion.yml's `promotion` (BT-5314), which no gate leg runs.
  const config = readFileSync(join(ROOT, 'playwright.config.ts'), 'utf8');
  const projects = [...config.matchAll(/^\s{6}name: '([^']+)'/gm)].map((m) => m[1]).sort();
  // ...and perf.yml's `bench` (BT-5321), which no gate leg runs either.
  expect(projects).toEqual(['harness', PROMOTION_PROJECT, PERF_PROJECT, ...GATED_PROJECTS].sort());
  for (const f of ['gate.yml', 'fast-set.yml', 'pr-gate.yml', 'j9.yml']) expect(wf(f), f).not.toContain(`--project=${PROMOTION_PROJECT}`);
  for (const f of ['gate.yml', 'fast-set.yml', 'pr-gate.yml', 'j9.yml', 'ci.yml', 'post-promotion.yml', 'edge-hourly.yml']) expect(wf(f), f).not.toContain(`--project=${PERF_PROJECT}`);
  for (const s of Object.values(pkg.scripts)) expect(s).not.toContain(`--project=${PROMOTION_PROJECT}`);
});

test('fast-set.yml: download once, superseded cancels, shards install from the artifact, targets.toml decides', () => {
  const fs = wf('fast-set.yml');
  expect(fs).toMatch(/on:\s*\n\s*workflow_call:/);
  expect(fs).toContain('FAST_TARGET: ${{ inputs.target }}');
  expect(fs).toContain('actions/download-artifact');
  expect(fs).toContain('BEAMTALK_UAT_ARTIFACT_DIR');
  expect(fs).toContain('gh run cancel');
  expect(fs).toContain('--grep "${{ matrix.grep }}"');
  expect(fs).toContain('--shard="${{ matrix.shard }}/${{ matrix.shards }}"');
  expect(fs).toContain('scripts/governance/gate-result.ts');
  // A grepped, sharded subset must never claim to be the whole project.
  expect(fs).toContain("BEAMTALK_UAT_COMPLETE: 'false'");
  expect(fs).not.toMatch(/runs-on:.*-latest/);
  // Reds reach triage: the gate's report artifact name, and triage listens to both callers.
  expect(fs).toContain('name: report-${{ matrix.target }}-otp${{ matrix.otp }}-${{ matrix.shard }}-${{ github.run_attempt }}');
  const triage = wf('triage.yml');
  for (const caller of ['edge-fast.yml', 'edge-hourly-macos.yml']) {
    const name = /^name:\s*(.+)$/m.exec(wf(caller))![1]!.trim();
    expect(triage, `triage.yml listens to ${name}`).toMatch(new RegExp(`workflows:\\s*\\[[^\\]]*${name.replace(/[()]/g, '\\$&')}`));
  }
});

test('edge-fast: every edge publish, linux min-major, 2 shards, superseded runs cancelled', () => {
  const ef = wf('edge-fast.yml');
  expect(ef).toMatch(/repository_dispatch:\s*\n\s*types:\s*\[beamtalk-artifact\]/);
  expect(ef).toContain("github.event.client_payload.channel == 'edge'");
  expect(ef).toMatch(/cancel-in-progress:\s*true/);
  expect(ef).toContain('uses: ./.github/workflows/fast-set.yml');
  expect(ef).toMatch(/target:\s*linux-x86_64\s*\n\s*otp_role:\s*min\s*\n\s*shards:\s*2\b/);
  expect(FAST_GREP).toBe('@fast');
});

test('edge-hourly macOS fast set: hourly, only if edge moved, macos-arm64 max-major, 2 shards', () => {
  const eh = wf('edge-hourly-macos.yml');
  expect(eh).toMatch(/cron:\s*'\d{1,2} \* \* \* \*'/);
  expect(eh).toContain('uses: ./.github/workflows/fast-set.yml');
  expect(eh).toMatch(/target:\s*macos-arm64\s*\n\s*otp_role:\s*max\s*\n\s*shards:\s*2\b/);
  expect(eh).toMatch(/selector:\s*edge/);
  expect(eh).toMatch(/once_per_build:\s*true/);
  // An in-flight run is never cancelled: it would not record its build as run.
  expect(eh).toMatch(/cancel-in-progress:\s*false/);
});

// BT-5793: GitHub dropped most of the hourly schedule's runs (6 runs in 5 days), so both edge-hourly
// workflows are woken by every edge publish (the dispatch edge-fast receives), with the schedule
// kept as a fallback. The run still resolves the current edge by selector, and its markers still
// stop one edge from being tested twice.
test('edge-hourly and its macOS fast set are woken by every edge publish, with the schedule as a fallback (BT-5793)', () => {
  const onlyEdge = "if: github.event_name != 'repository_dispatch' || github.event.client_payload.channel == 'edge'";
  for (const f of ['edge-hourly.yml', 'edge-hourly-macos.yml']) {
    const y = wf(f);
    const on = /^on:\n([\s\S]*?)\n(?=\S)/m.exec(y)?.[1] ?? '';
    expect(on, `${f}: the edge publish wakes it`).toMatch(/^ {2}repository_dispatch:\n {4}types: \[beamtalk-artifact\]$/m);
    expect(on, `${f}: the schedule stays as a fallback`).toMatch(/^ {2}schedule:\n {4}- cron: '\d{1,2} \* \* \* \*'$/m);
    expect(on, f).toMatch(/^ {2}workflow_dispatch:/m);
    // A nightly or release dispatch does nothing, and never replaces a pending edge run.
    expect(y, f).toContain(onlyEdge);
    // A dispatch with no channel gets a group of its own too ('unknown'): it skips, so it must not replace one.
    expect(y, f).toContain("group: edge-hourly" + (f === 'edge-hourly-macos.yml' ? '-macos' : '') + "-${{ github.event_name == 'repository_dispatch' && (github.event.client_payload.channel || 'unknown') || 'edge' }}");
    expect(y, f).toMatch(/^ {2}cancel-in-progress: false$/m);
  }
  // edge-hourly: the gate is on resolve, which every other job needs; resolve uses the selector,
  // never the payload; the "tested" marker and the attempt cap are unchanged; J9 stays isolated.
  const eh = wf('edge-hourly.yml');
  expect(/^ {2}resolve:\n[\s\S]*?\n(?= {2}\S)/m.exec(eh)?.[0]).toContain(onlyEdge);
  for (const j of ['j9', 'report', 'j6']) expect(new RegExp(`^ {2}${j}:\\n(?: {4}.*\\n)*? {4}needs: (\\[)?resolve\\b`, 'm').test(eh), `${j} needs resolve`).toBe(true);
  expect(eh).toContain("EVENT_NAME: ${{ github.event_name == 'repository_dispatch' && 'workflow_dispatch' || github.event_name }}");
  expect(eh).toMatch(/SELECTOR: edge\n/);
  expect(eh).toContain('actions/artifacts?name=${MARKER}');
  expect(eh).toContain('MAX_ATTEMPTS: 3');
  const j9 = /^ {2}j9:\n([\s\S]*?)\n(?= {2}\S)/m.exec(eh)?.[1] ?? '';
  expect(j9).toMatch(/^ {4}permissions: \{\}$/m);
  expect(j9).toContain('uses: ./.github/workflows/j9.yml');
  expect(j9).not.toContain('secrets');
  // macOS: resolved by selector (fast-set.yml ignores the payload then), once per build.
  const mac = wf('edge-hourly-macos.yml');
  expect(mac).toMatch(/selector:\s*edge/);
  expect(mac).toMatch(/once_per_build:\s*true/);
  expect(wf('fast-set.yml')).toContain("EVENT_NAME: ${{ inputs.selector != '' && 'workflow_dispatch' || github.event_name }}");
});

test('every workflow that runs the journeys project excludes the third-party tests (@thirdparty: J9, J3; ADR 0154 § 7)', () => {
  for (const f of ['gate.yml', 'fast-set.yml', 'pr-gate.yml', 'ci.yml']) {
    const lines = wf(f).split('\n').map((l, i, a) => (l.trimEnd().endsWith('\\') ? l + a[i + 1] : l));
    for (const l of lines.filter((x) => /playwright test/.test(x) || /args=\(/.test(x))) {
      if (/--project=journeys/.test(l)) expect(l, `${f}: ${l.trim()}`).toContain('--grep-invert @thirdparty');
    }
  }
});

// ── pr-gate.yml: the edge-fast set against a bundle a CALLER built (BT-5327) ──

test.describe('pr-gate.yml (called from a beamtalk PR labelled ci:uat)', () => {
  const raw = wf('pr-gate.yml');
  const pg = raw.replace(/^\s*#.*$/gm, ''); // what runs, not what the comments say

  test('is a workflow_call with the documented inputs and no secrets', () => {
    expect(pg).toMatch(/on:\s*\n\s*workflow_call:/);
    expect(pg).not.toMatch(/\n\s*(push|pull_request|repository_dispatch|workflow_dispatch|schedule):/);
    const inputs = /workflow_call:\s*\n\s*inputs:\n([\s\S]*?)\n\npermissions:/.exec(pg)![1]!;
    expect([...inputs.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1])).toEqual(['version', 'layers', 'sha256', 'uat_ref']);
    expect(pg).not.toMatch(/\n\s+secrets:/); // a called workflow takes no secrets it was not given: it declares none
    expect(pg).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
  });

  test('every job holds contents: read and nothing else (a called workflow runs with the caller\'s token)', () => {
    for (const [, block] of pg.matchAll(/permissions:\s*\n((?:\s+[\w-]+: \w+\s*\n)+)/g)) {
      expect(block!.trim().split('\n').map((l) => l.trim())).toEqual(['contents: read']);
    }
    expect(pg).not.toMatch(/: write\b/);
    expect(pg).not.toContain('gh run cancel');
    // Every job states its permissions explicitly (none inherits a wider default).
    const jobs = pg.slice(pg.indexOf('\njobs:'));
    expect([...jobs.matchAll(/^ {4}permissions:/gm)]).toHaveLength([...jobs.matchAll(/^ {2}\w[\w-]*:\n {4}name:/gm)].length);
  });

  test('checks out the UAT repo explicitly: github.repository in a called workflow is the CALLER', () => {
    const checkouts = pg.split('actions/checkout@').slice(1);
    expect(checkouts.length).toBeGreaterThanOrEqual(2);
    for (const c of checkouts) {
      expect(c.slice(0, 400)).toContain('repository: jamesc/beamtalk-uat');
      expect(c.slice(0, 400)).toContain('ref: ${{ inputs.uat_ref }}');
      expect(c.slice(0, 400)).toContain('persist-credentials: false');
    }
  });

  test('uat_ref is required (a pinned `uses:` with a floating test ref would drift between re-runs)', () => {
    expect(/\n {6}uat_ref:\n(?: {8}.*\n)*? {8}required: true/.test(pg)).toBe(true);
    expect(pg).not.toMatch(/uat_ref:\n(?: {8}.*\n)*? {8}default:/);
  });

  test('no `${{ }}` of caller- or archive-controlled text lands in a `run:` script (they go through env)', () => {
    for (const [, script] of pg.matchAll(/ run: \|\n((?: {10}.*\n?)+)/g)) {
      expect(script, script).not.toMatch(/\$\{\{\s*(inputs\.|needs\.resolve\.outputs\.(version|matrix)|steps\.\w+\.outputs\.(version|artifact))/);
    }
    // The artifact name is checked as a whole string, not line by line (a newline cannot smuggle a second output).
    expect(pg).not.toMatch(/grep -E/);
    expect(pg).toContain("*[!A-Za-z0-9._-]*|'')");
  });

  test('the caller\'s artifact comes from the same run, by a validated name, and is hash-checked by resolve', () => {
    expect(pg).toContain('actions/download-artifact');
    expect(pg).not.toMatch(/run-id:/); // the caller's run IS this run
    expect(pg).toContain('LOCAL_ARTIFACT_DIR');
    expect(pg).toContain('LOCAL_SHA256: ${{ inputs.sha256 }}');
    expect(pg).toContain('LAYERS: ${{ inputs.layers }}');
  });

  test('runs exactly the fast set on linux min-major, 2 shards, projects as gate.yml, third-party code never', () => {
    expect(pg).toContain(projectArgs);
    // `@install` (J1) downloads install.sh from a PUBLISHED release: it cannot test a local bundle
    // (lib/install.ts `installerFlags`), so it is left out here. `\|` is a literal `|` in bash.
    expect(pg).toContain('--grep "${{ matrix.grep }}" --grep-invert @thirdparty\\|@install');
    expect(pg).toContain('--shard="${{ matrix.shard }}/${{ matrix.shards }}"');
    expect(pg).toContain('FAST_TARGET: linux-x86_64');
    expect(pg).toContain('FAST_OTP_ROLE: min');
    expect(pg).toContain('FAST_SHARDS: 2');
    expect(pg).toContain("BEAMTALK_UAT_COMPLETE: 'false'");
    expect(pg).toContain('scripts/governance/gate-result.ts');
    expect(pg).not.toContain(`--project=${PROMOTION_PROJECT}`);
    expect(pg).not.toMatch(/runs-on:.*-latest/);
    expect(pg).not.toMatch(/uses: \.\/\.github\/workflows\/j9\.yml/);
  });

  test('no caches (a called job writes the caller\'s cache scope) and its artifacts cannot clash with the caller\'s', () => {
    expect(pg).not.toMatch(/actions\/cache|cache: npm/);
    for (const [, n] of pg.matchAll(/^\s+name: (uat-[^\n]+)$/gm)) expect(n).toContain('${{ github.run_attempt }}');
    expect(pg).toContain('artifact: uat-pr-artifact-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(pg).not.toMatch(/name: (report|beamtalk-artifact)-/);
  });

  test('a red blocking test fails the call, an incubating one does not (targets.toml decides, as in fast-set)', () => {
    expect(pg).toMatch(/\[ "\$RESOLVE" = "success" \] && \[ "\$GATE" = "success" \]/);
  });
});

// ── J1's OTP edge cases: runner provisioning (BT-5450) ─────────────────────

test('gate.yml provisions J1 a second OTP off PATH before the tests, never failing the leg, and installs no asdf on Linux (BT-5450, BT-6428)', () => {
  const steps = yml.split(/\n(?=      - )/);
  const at = (re: RegExp) => steps.findIndex((s) => re.test(s));
  const otp27 = at(/provision-otp\.ts 27 "\$RUNNER_TEMP\/otp27"/);
  const run = at(/name: Run the tests/);
  expect(otp27, 'OTP 27 provisioning step').toBeGreaterThan(0);
  expect(otp27).toBeLessThan(run);
  expect(steps[otp27], steps[otp27]).toMatch(/continue-on-error: true/);
  // The second OTP never goes on PATH: the leg's own OTP stays the one in use.
  expect(steps[otp27]).not.toContain('GITHUB_PATH');
  // Linux's documented OTP install is the builds.hex.pm prebuilt (BT-6428): no asdf, and no
  // source-build dependencies, on a Linux leg. A user following the docs has neither.
  expect(yml).not.toMatch(/asdf-\$\{ASDF_VERSION\}-linux-amd64/);
  expect(yml).not.toMatch(/apt-get install[^\n]*build-essential/);
  // ci.yml's unsharded suite vs edge runs J1 too: the same provisioning, and no asdf either.
  const ci = wf('ci.yml');
  expect(ci).toContain('provision-otp.ts 27 "$RUNNER_TEMP/otp27"');
  expect(ci).not.toMatch(/asdf/i);
  expect(ci).not.toMatch(/apt-get install[^\n]*build-essential/);
});

test('gate.yml installs asdf on Intel macOS for J1\'s documented route, pinned and checked, before the tests (BT-5876)', () => {
  const steps = yml.split(/\n(?=      - )/);
  const at = (re: RegExp) => steps.findIndex((s) => re.test(s));
  const mac = at(/darwin-amd64\.tar\.gz/);
  expect(mac, 'Intel macOS asdf step').toBeGreaterThan(0);
  expect(mac).toBeLessThan(at(/name: Run the tests/));
  expect(mac).toBeLessThan(at(/name: Install the toolchain from the artifact/));
  expect(steps[mac]).toMatch(/if: matrix\.target == 'macos-x86_64'/);
  expect(steps[mac]).toMatch(/continue-on-error: true/);
  expect(steps[mac]).toMatch(/ASDF_SHA256: [0-9a-f]{64}\n/);
  expect(steps[mac]).toContain('shasum -a 256 -c -');
  expect(steps[mac]).toContain('>> "$GITHUB_PATH"');
  // It is the only asdf install: Intel macOS is the one target the docs route to asdf.
  expect(steps.filter((s) => /asdf-vm\/asdf\/releases\/download/.test(s))).toEqual([steps[mac]]);
});

test('provision-otp.ts checks the pinned sha256 and the major, exports BEAMTALK_UAT_OTP<major>_BIN, and never touches PATH (BT-5450)', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'provision-otp.ts'), 'utf8');
  expect(src).toMatch(/if \(got !== build\.sha256\) throw/);
  expect(src).toMatch(/if \(actual !== major\) throw/);
  expect(src).toContain('BEAMTALK_UAT_OTP${major}_BIN=${bin}');
  expect(src).toContain('process.env.GITHUB_ENV');
  expect(src).not.toContain('GITHUB_PATH');
});

test('ci.yml: the required Smoke check decides by gate-result, so an incubating red never fails it (BT-5642 #2)', () => {
  const smoke = /\n  smoke:\n([\s\S]*?)\n  [a-z-]+:\n/.exec(wf('ci.yml'))![1]!;
  const code = smoke.replace(/^\s*#.*$/gm, '');
  // Every Playwright run in the job hands its exit status to a gate-result step...
  const runs = code.split('\n').filter((l) => /npx playwright test/.test(l));
  expect(runs.length).toBe(2);
  for (const l of runs) expect(l, l.trim()).toMatch(/\|\| echo "playwright exited \$\? -- the gate result step decides"/);
  // ...and each has its own gate-result step for the same leg (a blocking red still fails it).
  expect(code.match(/npx tsx scripts\/governance\/gate-result\.ts/g)?.length).toBe(2);
  expect(code).toContain('gate-result.ts "$RUNNER_TEMP/smoke-report.json" "$RUNNER_TEMP/smoke-gate-result.json"');
  expect(code).toContain('cp test-results/report.json "$RUNNER_TEMP/smoke-report.json"');
  for (const dirs of ['BEAMTALK_UAT_TEST_DIRS: smoke', 'BEAMTALK_UAT_TEST_DIRS: journeys']) expect(code).toContain(dirs);
  expect(code.match(/BEAMTALK_UAT_TARGET: linux-x86_64/g)?.length).toBe(2);
  // The smoke run is un-grepped and unsharded, so it is complete: a blocking smoke test that is
  // missing from the report fails the check (not only an explicitly skipped one).
  const smokeGate = /- name: Smoke gate result[\s\S]*?run: npx tsx scripts\/governance\/gate-result\.ts[^\n]*/.exec(code)![0];
  expect(smokeGate).toContain("BEAMTALK_UAT_COMPLETE: 'true'");
});

// BT-5380: anything a job running third-party code can write is untrusted. A cache entry is
// restored as code that runs, and any job holding a run's Actions token can save one under a
// predictable key, so no workflow restores an OTP (tool cache) entry.
test('no workflow restores an OTP cache a third-party job could have saved (BT-5380)', () => {
  for (const f of readdirSync(join(ROOT, '.github', 'workflows')).filter((n) => n.endsWith('.yml'))) {
    const code = wf(f).replace(/^\s*#.*$/gm, '');
    expect(code, f).not.toMatch(/runner\.tool_cache/);
    expect(code, f).not.toMatch(/key: otp-/);
  }
  for (const f of ['gate.yml', 'fast-set.yml', 'post-promotion.yml']) expect(wf(f), f).toContain('# No OTP cache (BT-5380)');
});

// BT-5380: edge-hourly's "already tested" marker is matched by name; a macOS or Windows J9 leg of
// another workflow's run could upload one. Only markers an Edge hourly run on main uploaded count.
test('edge-hourly counts only markers uploaded by its own runs on main (BT-5380)', () => {
  const y = wf('edge-hourly.yml');
  expect(y).toContain('edge_wf="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/edge-hourly.yml" --jq .id)"');
  expect(y).toContain(`--jq '"\\(.workflow_id) \\(.head_branch)"')" = "\${edge_wf} main" ]`);
  expect(y).toContain("--jq '[.artifacts[] | select(.expired | not) | .workflow_run.id]' | from_edge_hourly)\"");
  // BT-6600: the attempts are one name per edge, counted by a name-filtered query, never a listing.
  expect(y).toContain('artifacts?name=${MARKER}-attempt&per_page=100');
  expect(y).not.toContain('MAX_PAGES');
  expect(y).not.toMatch(/\| length'\)"\n\s+if \[ "\$n" != "0" \]/);
  // One run lookup per distinct run id, not one per artifact.
  expect(y).toContain('for id in $(sort -u <<<"$ids"); do');
});

test('CLAUDE.md says the dedicated third-party user is Linux-only for now (BT-5380)', () => {
  const md = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8');
  expect(md).toMatch(/dedicated user[^.]*Linux-only for now/);
  expect(md).toContain('scripts/thirdparty-user.ts');
});

// BT-5380: the verdict must never read a leg report named for an attempt the run has not reached:
// no leg of this run uploaded it. BT-5716: the verdict reads the legs' raw reports (leg-report-*),
// and every attempt it does read counts.
test('the gate verdict ignores a leg result named for a later attempt than the run (BT-5380)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
  try {
    const leg = (attempt: number, status: 'expected' | 'skipped') => {
      const d = join(dir, 'reports', `leg-report-linux-x86_64-otp27-1-${attempt}`);
      mkdirSync(d, { recursive: true });
      // A blocking test (targets.toml), skipped on attempt 1: a red.
      const id = 'cli/build.test.ts::a second build compiles nothing; --force recompiles everything';
      const [file, title] = id.split('::') as [string, string];
      writeFileSync(join(d, 'report.json'), JSON.stringify({ suites: [{ title: file, file, specs: [{ title, file, tests: [{ status }] }] }] }));
    };
    leg(1, 'skipped');
    leg(99, 'expected');
    const verdict = (attempt: string) => {
      const out = join(dir, `out-${attempt}`);
      writeFileSync(out, '');
      try {
        // From a scratch directory (the script writes verdict.json there), so tsx by its path.
        execFileSync(process.execPath, ['--import', pathToFileURL(join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, join(ROOT, 'scripts', 'gate-verdict.ts')], {
          cwd: dir,
          env: { ...process.env, REPORTS_DIR: join(dir, 'reports'), MATRIX: JSON.stringify({ include: [{ target: 'linux-x86_64', otp: 27, otp_role: 'min', shard: 1, shards: 1, grep: '' }] }), RESOLVE: 'success', GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' },
          encoding: 'utf8',
        });
      } catch {
        // the script's exit code is not what this checks
      }
      return /result=(\w+)/.exec(readFileSync(out, 'utf8'))?.[1];
    };
    // Attempt 1: only its own (red) report is read; attempt 99's is not this run's.
    expect(verdict('1')).toBe('failure');
    // BT-5716: had the run reached attempt 99, attempt 1's red would still count: every attempt counts.
    expect(verdict('99')).toBe('failure');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// BT-6600: edge-hourly counts an edge's attempt markers with ONE name-filtered query, never a listing of
// the repo's artifacts. This runs the real `moved` step script against a fake `gh`.
test('edge-hourly counts an edge\'s attempt markers by name, stops at MAX_ATTEMPTS and fails closed on a listing error (BT-6600)', () => {
  test.skip(process.platform === 'win32', 'drives the step script with bash and a POSIX fake gh');
  const y = wf('edge-hourly.yml');
  const step = /- name: Did edge move since the last complete run\?[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(y);
  expect(step, 'the moved step').not.toBeNull();
  const script = step![1]!.replace(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'edge-hourly-'));
  try {
    const marker = 'edge-tested-0.9.1-edge.7';
    const art = (name: string, run: number) => ({ name, expired: false, workflow_run: { id: run } });
    const three = { artifacts: [art(`${marker}-attempt`, 1), art(`${marker}-attempt`, 2), art(`${marker}-attempt`, 3)] };
    const one = { artifacts: [art(`${marker}-attempt`, 1)] };
    writeFileSync(join(dir, 'three.json'), JSON.stringify(three));
    writeFileSync(join(dir, 'one.json'), JSON.stringify(one));
    writeFileSync(join(dir, 'empty.json'), JSON.stringify({ artifacts: [] }));
    // A fake `gh api <path> [--jq <expr>]`: the workflow id, each run (an Edge hourly run on main),
    // the exact-name lookup (none: not tested yet) and the paged listing.
    const gh = [
      '#!/usr/bin/env bash',
      'path="$2"; jqexpr=""; [ "${3:-}" = "--jq" ] && jqexpr="$4"',
      'case "$path" in',
      '  */actions/workflows/edge-hourly.yml) body=\'{"id": 42}\' ;;',
      '  */actions/runs/*) body=\'{"workflow_id": 42, "head_branch": "main"}\' ;;',
      `  *"artifacts?name=${marker}-attempt&"*) [ -n "\${FAIL_LISTING:-}" ] && exit 1; body="$(cat '${dir}/'"\${ATTEMPTS:-three}"'.json')" ;;`,
      `  *"artifacts?name="*) body="$(cat '${dir}/'"\${TESTED:-empty}"'.json')" ;;`,
      '  *artifacts*) echo "unfiltered artifact listing: $path" >&2; exit 1 ;;',
      `  *) body="$(cat '${dir}/empty.json')" ;;`,
      'esac',
      'if [ -n "$jqexpr" ]; then jq -r "$jqexpr" <<<"$body"; else echo "$body"; fi',
    ].join('\n');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), gh, { mode: 0o755 });
    writeFileSync(join(dir, 'step.sh'), script);
    const run = (extra: Record<string, string> = {}) => {
      const out = join(dir, `out-${Math.random()}`);
      writeFileSync(out, '');
      const r = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'jamesc/beamtalk-uat', SKIPPED: 'false', SUPERSEDED: 'false', MARKER: marker, VERSION: '0.9.1-edge.7', FORCE: 'false', MAX_ATTEMPTS: '3', ...extra },
      });
      return { code: r.status, stdout: r.stdout, output: readFileSync(out, 'utf8') };
    };
    // Three attempts already: give up on this edge.
    const r = run();
    expect(r.code, r.stdout).toBe(0);
    expect(r.output).toContain('run=false');
    expect(r.stdout).toContain('did not report cleanly in 3 attempts');
    // Fewer than MAX_ATTEMPTS: test it again.
    const again = run({ ATTEMPTS: 'one' });
    expect(again.code, again.stdout).toBe(0);
    expect(again.output).toContain('run=true');
    // Already tested (the "tested" marker exists): nothing to do.
    const done = run({ TESTED: 'one' });
    expect(done.code, done.stdout).toBe(0);
    expect(done.output).toContain('run=false');
    expect(done.stdout).toContain('was already tested');
    // A listing that cannot be read is not "no attempts": the step fails.
    const bad = run({ FAIL_LISTING: '1' });
    expect(bad.code).not.toBe(0);
    expect(bad.output).not.toContain('run=true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linked-issues.yml runs the incubation check on main only, with full history and both tokens (BT-5889)', () => {
  const y = wf('linked-issues.yml').replace(/^\s*#.*$/gm, '');
  expect(y).toMatch(/on:\s*\n\s*push:\s*\n\s*branches: \[main\]/);
  expect(y).not.toMatch(/pull_request/);
  expect(y).toContain("if: github.ref == 'refs/heads/main'");
  // the ceiling dates each test from the commit that added it
  expect(y).toMatch(/fetch-depth: 0/);
  const step = /- name: No incubating test is over[^\n]*\n([\s\S]*?)(?=\n\s*- |\s*$)/.exec(y);
  expect(step, 'incubation step').not.toBeNull();
  expect(step![1]).toContain('LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}');
  expect(step![1]).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
  expect(step![1]).toContain('npx tsx scripts/governance/check-incubation.ts');
});
