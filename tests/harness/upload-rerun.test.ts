// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// BT-5799 (after BT-5797, fast-set.yml): upload-artifact refuses a second artifact of one name in a
// run (409). A re-run of a job uploads its artifacts again, so an upload whose name is fixed for
// the run fails on the re-run, and the steps after it are skipped. Every upload in every workflow
// therefore names `github.run_attempt` (each attempt keeps its own) or sets `overwrite: true` (the
// re-run's replaces the earlier one, only where that is safe: see the comment on each).

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');
const WORKFLOWS = join(ROOT, '.github', 'workflows');
const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).sort();

interface Upload {
  file: string;
  line: number;
  name: string;
  overwrite: boolean;
}

const indent = (l: string) => l.length - l.trimStart().length;

/**
 * Every `actions/upload-artifact` step of a workflow, read step by step (from its `- ` to the next
 * line at that indent or less), so an `if:` or a comment between `uses:` and `with:` hides nothing.
 */
function uploads(file: string): Upload[] {
  const lines = readFileSync(join(WORKFLOWS, file), 'utf8').split('\n');
  const out: Upload[] = [];
  lines.forEach((l, i) => {
    if (!/^\s*(- )?uses: actions\/upload-artifact@/.test(l)) return;
    let start = i;
    while (start >= 0 && !/^\s*- /.test(lines[start]!)) start--;
    expect(start, `${file}:${i + 1}: the step of this upload`).toBeGreaterThanOrEqual(0);
    const dash = indent(lines[start]!);
    let end = start + 1;
    while (end < lines.length && (lines[end]!.trim() === '' || indent(lines[end]!) > dash)) end++;
    const step = lines.slice(start, end);
    const w = step.findIndex((s) => /^\s*with:\s*$/.test(s));
    expect(w, `${file}:${i + 1}: the upload has a with: block`).toBeGreaterThan(-1);
    const keys = new Map<string, string>();
    for (const s of step.slice(w + 1)) {
      if (indent(s) !== indent(step[w]!) + 2) continue;
      const m = /^\s*([\w-]+):\s*(.*)$/.exec(s);
      if (m) keys.set(m[1]!, m[2]!.trim());
    }
    out.push({ file, line: i + 1, name: keys.get('name') ?? '', overwrite: keys.get('overwrite') === 'true' });
  });
  return out;
}

const all = files.flatMap(uploads);

test('the scan reads every upload-artifact step in every workflow', () => {
  for (const f of files) {
    const text = readFileSync(join(WORKFLOWS, f), 'utf8');
    expect(uploads(f).length, f).toBe([...text.matchAll(/uses: actions\/upload-artifact@/g)].length);
  }
  expect(all.length).toBeGreaterThan(20);
  for (const u of all) expect(u.name, `${u.file}:${u.line} names its artifact`).not.toBe('');
});

test('every upload in every workflow survives a re-run of its job: its name has the attempt, or it overwrites', () => {
  const bad = all.filter((u) => !u.name.includes('github.run_attempt') && !u.overwrite).map((u) => `${u.file}:${u.line} ${u.name}`);
  expect(bad).toEqual([]);
});

// The ones BT-5799 fixed, and how. The choice is pinned: flipping one is a decision, not a refactor.
test('BT-5799: each upload it fixed keeps the chosen fix', () => {
  const find = (file: string, name: string) => {
    const u = all.filter((x) => x.file === file && x.name.startsWith(name));
    expect(u.length, `${file} ${name}`).toBe(1);
    return u[0]!;
  };
  // Read by name by later runs and jobs: one artifact per run, overwritten by a re-run.
  expect(find('gate.yml', 'security-results')).toMatchObject({ name: 'security-results', overwrite: true });
  expect(find('triage.yml', 'analysis-input')).toMatchObject({ name: 'analysis-input', overwrite: true });
  expect(find('triage.yml', 'analysis-notes')).toMatchObject({ name: 'analysis-notes', overwrite: true });
  expect(find('triage.yml', 'triage-')).toMatchObject({ name: 'triage-${{ github.event.workflow_run.id || inputs.run_id }}-${{ env.ATTEMPT }}', overwrite: true });
  // Reports for people only: each attempt keeps its own, so a re-run never erases a red attempt's.
  for (const [file, name] of [
    ['ci.yml', 'harness-report-'],
    ['ci.yml', 'smoke-report'],
    ['ci.yml', 'gate-edge-report'],
  ] as const) {
    const u = find(file, name);
    expect(u.name, `${file} ${name}`).toMatch(/-\$\{\{ github\.run_attempt \}\}$/);
    expect(u.overwrite, `${file} ${name}`).toBe(false);
  }
});

// A download by pattern that merges several artifacts into one directory must never meet an
// attempt-scoped upload: two attempts' files of one name would overwrite each other in an order
// nobody chose (triage.yml's link job reads `triage-*` this way).
test('no merged download by pattern matches an attempt-scoped upload of the same workflow', () => {
  let merged = 0;
  for (const f of files) {
    const text = readFileSync(join(WORKFLOWS, f), 'utf8');
    for (const m of text.matchAll(/uses: actions\/download-artifact@[^\n]*\n(?:\s+#[^\n]*\n)*(\s+)with:\n((?:\1 {2}[^\n]*\n)+)/g)) {
      const block = m[2]!;
      const pattern = /\n\s+pattern: ([^\n]*)/.exec(`\n${block}`)?.[1]?.trim();
      if (!pattern || !/\n\s+merge-multiple: true\n/.test(`\n${block}`)) continue;
      merged++;
      const prefix = pattern.replace(/\*.*$/, '');
      const hits = uploads(f).filter((u) => u.name.startsWith(prefix) && u.name.includes('github.run_attempt'));
      expect(hits.map((u) => `${f}:${u.line} ${u.name}`), `${f}: download ${pattern}`).toEqual([]);
    }
  }
  expect(merged).toBeGreaterThan(0);
});

// Why `overwrite` is safe for the security record: a re-run of the security-results job sees the
// same dispatch payload, and the record is rebuilt from that payload alone, before targets.toml is
// read. So a re-run can only write the bytes a reader may already have recorded, never others.
test('BT-5799: the security record a re-run overwrites is the same bytes: rebuilt from the payload alone', () => {
  const script = readFileSync(join(ROOT, 'scripts', 'security-results.ts'), 'utf8');
  expect(script.indexOf("'security-results.json'")).toBeGreaterThan(-1);
  expect(script.indexOf("'security-results.json'")).toBeLessThan(script.indexOf('loadTargets()'));
  const payload = { results: { 'SEC-L01': 'pass', 'SEC-D01': 'fail' }, sha: '0123456789abcdef0123456789abcdef01234567', run_id: 42 };
  const record = () => {
    const dir = mkdtempSync(join(tmpdir(), 'uat-sec-rerun-'));
    try {
      try {
        execFileSync(process.execPath, ['--import', 'tsx', 'scripts/security-results.ts'], {
          cwd: ROOT,
          env: { ...process.env, PAYLOAD_JSON: JSON.stringify(payload), GITHUB_STEP_SUMMARY: '', RECORD_DIR: dir },
          encoding: 'utf8',
        });
      } catch {
        // A blocking red exits 1; the record is written either way.
      }
      return readFileSync(join(dir, 'security-results.json'), 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const first = record();
  expect(record()).toBe(first);
  expect(JSON.parse(first)).toEqual(payload);
});
