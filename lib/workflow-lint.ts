// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * A lint over the workflows' `run:` scripts (BT-5716): no `${{ }}` expression lands in a shell
 * script, except the few whose values this repository controls. A value from a dispatch payload,
 * a workflow input, a resolve output or a step output goes through `env:` and is quoted as a
 * shell variable, so a `$( )`, a quote or a space in it is data, never a command.
 *
 * Read by tests/harness/gate-integrity.test.ts. Plain text, no YAML library: a `run:` script is
 * the value of a `run:` key, a block scalar (`run: |`) or one line.
 */

/** One `run:` script of a workflow: the line it starts on and its text. */
export interface RunScript {
  line: number;
  text: string;
}

export function runScripts(yml: string): RunScript[] {
  const lines = yml.split('\n');
  const out: RunScript[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    // A step's `run:` (`- run:`, or a key of a `- ` list item), not a key that happens to be
    // called `run` (a job's `outputs: run:`).
    if (!/^\s*- run:/.test(lines[i]!)) {
      let k = i - 1;
      while (k >= 0 && (lines[k]!.trim() === '' || lines[k]!.trim().startsWith('#') || lines[k]!.length - lines[k]!.trimStart().length >= indent)) k--;
      if (k < 0 || !/^\s*- /.test(lines[k]!)) continue;
    }
    const rest = m[2]!;
    if (/^[|>][-+]?\s*(#.*)?$/.test(rest)) {
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() === '') {
          body.push(l);
          continue;
        }
        if (l.length - l.trimStart().length <= indent) break;
        body.push(l);
      }
      out.push({ line: i + 1, text: body.join('\n') });
      i = j - 1;
    } else {
      out.push({ line: i + 1, text: rest });
    }
  }
  return out;
}

/**
 * The expressions a `run:` script may hold: values from this repository's own matrix (built by
 * resolve from targets.toml and constants), the run's own ids, and booleans. Nothing a payload,
 * a caller, an input or a step output controls.
 */
export const ALLOWED_RUN_EXPRESSIONS: readonly RegExp[] = [
  /^matrix\.(shard|shards|grep|target|otp|otp_role)$/,
  /^github\.(run_id|run_attempt|repository)$/,
  // Commit shas GitHub itself writes into the event (40 hex), never text a person typed.
  /^github\.event\.(pull_request\.(base|head)\.sha|before)$/,
  /^inputs\.dry_run && '--dry-run' \|\| ''$/,
];

/** Every `${{ }}` in a `run:` script that is not allowed: `[line, expression]`. */
export function forbiddenRunExpressions(yml: string): Array<{ line: number; expr: string }> {
  const out: Array<{ line: number; expr: string }> = [];
  for (const s of runScripts(yml)) {
    for (const m of s.text.matchAll(/\$\{\{\s*([\s\S]*?)\s*\}\}/g)) {
      const expr = m[1]!;
      if (!ALLOWED_RUN_EXPRESSIONS.some((re) => re.test(expr))) out.push({ line: s.line, expr });
    }
  }
  return out;
}
