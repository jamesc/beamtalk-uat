// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5773: edge-hourly posted no `uat/edge/<version>` status on jamesc/beamtalk after 2026-12-02.
// Its resolve job counted an edge's attempt markers among every page of the repo's artifacts
// (BT-5650) by passing the growing accumulator to jq as an ARGUMENT (`--argjson acc "$acc"`).
// Once the listing passed Linux's per-argument limit (128 KiB) jq could not start ("Argument
// list too long"), the step failed, and the report job that posts the status never ran.
// These tests run the real step scripts with bash and a fake `gh`.

import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const wf = (name: string) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');

// GitHub Actions runs a `run:` step with exactly these flags.
const BASH = ['--noprofile', '--norc', '-eo', 'pipefail'];
// The edge-hourly step needs bash 4 (`declare -A`) and jq; stock macOS has bash 3.2.
const hasTools = spawnSync('bash', ['-c', 'declare -A x=(); command -v jq']).status === 0;

/** The `run: |` body of the step named `name` in `yml`, de-indented. */
function stepScript(yml: string, name: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`- name: '?${esc}'?\\n[\\s\\S]*?\\n( +)run: \\|\\n((?:\\1  .*\\n|\\n)+)`).exec(yml);
  expect(m, `step ${name}`).not.toBeNull();
  const indent = m![1]!.length + 2;
  return m![2]!.replace(new RegExp(`^ {${indent}}`, 'gm'), '');
}

test('edge-hourly counts attempt markers in a listing far larger than one argument (BT-5773)', () => {
  test.skip(process.platform === 'win32' || !hasTools, 'drives the step script with bash 4, jq and a POSIX fake gh');
  const script = stepScript(wf('edge-hourly.yml'), 'Did edge move since the last complete run?');
  const dir = mkdtempSync(join(tmpdir(), 'edge-status-'));
  try {
    const marker = 'edge-hourly-tested-0.7.0-edge_4077b19';
    const art = (name: string, run: number) => ({ id: run * 10, name, expired: false, size_in_bytes: 1024, workflow_run: { id: run, head_branch: 'main' } });
    // 40 full pages of realistically named artifacts (~350 KiB once compacted: well past the
    // 128 KiB a single argument may hold), then a last page holding this edge's 3 attempts.
    const PAGES = 40;
    mkdirSync(join(dir, 'pages'));
    for (let p = 1; p <= PAGES; p++) {
      const arts = Array.from({ length: 100 }, (_, i) => art(`leg-report-linux-x86_64-otp28-min-shard-${p}-${i}-of-4-attempt-1-run-47447096029`, 47_000_000_000 + p * 100 + i));
      writeFileSync(join(dir, 'pages', `${p}.json`), JSON.stringify({ total_count: PAGES * 100 + 3, artifacts: arts }));
    }
    // Attempt 3 is listed on two pages (an upload while paging shifts every later page by one):
    // it is still one attempt, so 2 + 1 = 3 distinct attempts.
    const last = [1, 2, 3].map((n) => art(`${marker}-attempt-${n}`, n));
    const page40 = JSON.parse(readFileSync(join(dir, 'pages', `${PAGES}.json`), 'utf8')) as { artifacts: unknown[] };
    page40.artifacts[99] = last[2];
    writeFileSync(join(dir, 'pages', `${PAGES}.json`), JSON.stringify(page40));
    writeFileSync(join(dir, 'pages', `${PAGES + 1}.json`), JSON.stringify({ artifacts: last }));
    const gh = [
      '#!/usr/bin/env bash',
      'path="$2"; jqexpr=""; [ "${3:-}" = "--jq" ] && jqexpr="$4"',
      'case "$path" in',
      '  */actions/workflows/edge-hourly.yml) body=\'{"id": 42}\' ;;',
      '  */actions/runs/*) body=\'{"workflow_id": 42, "head_branch": "main"}\' ;;',
      '  *"artifacts?name="*) body=\'{"artifacts": []}\' ;;',
      `  *"&page="*) p="\${path##*page=}"; f='${dir}/pages/'"$p"'.json'; if [ -f "$f" ]; then body="$(cat "$f")"; else body='{"artifacts": []}'; fi ;;`,
      '  *) body=\'{"artifacts": []}\' ;;',
      'esac',
      'if [ -n "$jqexpr" ]; then jq -r "$jqexpr" <<<"$body"; else printf "%s\\n" "$body"; fi',
    ].join('\n');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), gh, { mode: 0o755 });
    writeFileSync(join(dir, 'step.sh'), script);
    const out = join(dir, 'out');
    writeFileSync(out, '');
    mkdirSync(join(dir, 'tmp'));
    const run = (maxAttempts: string) => spawnSync('bash', [...BASH, join(dir, 'step.sh')], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: join(dir, 'tmp'), PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'jamesc/beamtalk-uat', SKIPPED: 'false', SUPERSEDED: 'false', MARKER: marker, VERSION: '0.7.0-edge+4077b19', FORCE: 'false', MAX_ATTEMPTS: maxAttempts, MAX_PAGES: '200' },
    });
    const r = run('3');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stderr).not.toContain('Argument list too long');
    // All three attempts were found past the 40 full pages: the edge is given up on.
    expect(r.stdout).toContain('did not report cleanly in 3 attempts');
    expect(readFileSync(out, 'utf8')).toContain('run=false');
    // The duplicate is not a fourth attempt: with 4 allowed, this edge is tested again.
    writeFileSync(out, '');
    const again = run('4');
    expect(again.status, `${again.stdout}\n${again.stderr}`).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('run=true');
    // The pages are written to a temporary directory and removed.
    expect(readdirSync(join(dir, 'tmp'))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The repo's artifact listing only grows, so no workflow step may carry it in an argument.
test('edge-hourly never passes the artifact listing to jq as an argument (BT-5773)', () => {
  const code = wf('edge-hourly.yml').replace(/^\s*#.*$/gm, '');
  // No jq argument carries a shell variable: every listing reaches jq on stdin or as a file.
  expect(code).not.toMatch(/--(arg|argjson|args|jsonargs)\b[^\n]*"\$/);
  expect(code).not.toMatch(/\bjq\b[^\n|<]*"\$(arts|acc|body)"/);
});

// BT-5773 acceptance: the status goes on the tested commit with the run as target_url, and a status
// that cannot be posted is a warning on the run, not a notice or a failed job.
test('the J9 report posts uat/edge/<version> on the full sha, and warns when it cannot (BT-5773)', () => {
  test.skip(process.platform === 'win32', 'drives the step script with bash and a POSIX fake gh');
  const script = stepScript(wf('report.yml'), 'Post the commit status');
  const dir = mkdtempSync(join(tmpdir(), 'edge-status-'));
  try {
    writeFileSync(join(dir, 'step.sh'), script);
    // A fake `gh api`: FAIL=resolve fails the commit lookup, FAIL=post fails the POST (a 403).
    const gh = [
      '#!/usr/bin/env bash',
      'echo "$*" >> "$GH_LOG"',
      'case "$*" in',
      '  *"-X POST"*) [ "${FAIL:-}" = post ] && { echo "HTTP 403" >&2; exit 1; }; echo "{}" ;;',
      '  *commits/*) [ "${FAIL:-}" = resolve ] && { echo "HTTP 404" >&2; exit 1; }; echo 4077b19aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;',
      'esac',
    ].join('\n');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), gh, { mode: 0o755 });
    const post = (env: Record<string, string>) => {
      const log = join(dir, `gh-${Math.random()}.log`);
      writeFileSync(log, '');
      const r = spawnSync('bash', [...BASH, join(dir, 'step.sh')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GH_LOG: log, GH_TOKEN: 'x', APP_TOKEN: 'true', CONTEXT: 'uat/edge/0.7.0-edge+4077b19', REF: '4077b19', STATE: 'success', DESCRIPTION: 'J9: 0 blocking-class', TARGET_URL: 'https://example.invalid/run', ...env },
      });
      return { ...r, calls: readFileSync(log, 'utf8') };
    };
    // No token: a warning, and no call.
    const none = post({ GH_TOKEN: '', APP_TOKEN: 'false' });
    expect(none.status, none.stdout).toBe(0);
    expect(none.stdout).toMatch(/^::warning title=no status token::.*uat\/edge\/0\.7\.0-edge\+4077b19/m);
    expect(none.stdout).not.toContain('::notice');
    expect(none.calls).toBe('');
    // A token: the status goes on the full sha, with the run as its target_url.
    const ok = post({});
    expect(ok.status, ok.stdout).toBe(0);
    expect(ok.calls).toContain('-X POST repos/jamesc/beamtalk/statuses/4077b19aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(ok.calls).toContain('context=uat/edge/0.7.0-edge+4077b19');
    expect(ok.calls).toContain('target_url=https://example.invalid/run');
    expect(ok.stdout).toContain('posted uat/edge/0.7.0-edge+4077b19=success');
    expect(ok.stdout).not.toContain('::warning');
    // A post that fails (a 403) or a commit that does not resolve: a warning on the run, and the
    // step does not fail, so the attempt and "tested" markers after it are still recorded.
    for (const fail of ['post', 'resolve']) {
      const r = post({ FAIL: fail });
      expect(r.status, `${fail}: ${r.stdout}`).toBe(0);
      expect(r.stdout, fail).toMatch(/^::warning title=status not posted::.*uat\/edge\/0\.7\.0-edge\+4077b19/m);
      expect(r.stdout, fail).not.toContain('posted uat/edge');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
