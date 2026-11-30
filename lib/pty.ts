// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Drive a command in a real pseudo-terminal, without a native dependency.
 *
 * POSIX: a tiny stdlib-only Python helper (`pty.fork`) -- python3 is on every
 * ubuntu/macos runner and is test tooling, not part of what a user installs.
 * Windows has no pty module, so the command runs with piped stdin and the control
 * character is delivered as it would be to a non-tty (Ctrl+D is end of input there).
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, type RunResult, type Transcript } from './proc.ts';

const HELPER = `
import os, pty, select, sys, time, json
spec = json.loads(sys.argv[1])
t0 = time.monotonic()
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec["cwd"])
    os.execvpe(spec["cmd"], [spec["cmd"]] + spec["args"], os.environ)
out = b""
pos = 0  # a wait only matches text after the previous wait's match, like waitsMet
def pump(seconds, until=None):
    global out, pos
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                d = os.read(fd, 4096)
            except OSError:
                return False
            if not d:
                return False
            out += d
        if until:
            at = out.decode("utf8", "replace").find(until, pos)
            if at >= 0:
                pos = at + len(until)
                return True
    return until is None
ok = True
marks = []  # per step: seconds since the fork when its wait matched and when its keys were sent
for step in spec["steps"]:
    mark = {}
    marks.append(mark)
    if not pump(step["timeout"], step.get("waitFor")):
        if step.get("waitFor"):
            ok = False
            break
    elif step.get("waitFor"):
        mark["met"] = time.monotonic() - t0
    if "send" in step:
        os.write(fd, step["send"].encode())
        mark["sent"] = time.monotonic() - t0
status = None
deadline = time.time() + spec["exitTimeout"]
while time.time() < deadline:
    pump(0.2)
    p, st = os.waitpid(pid, os.WNOHANG)
    if p:
        status = os.waitstatus_to_exitcode(st)
        break
if status is None:
    try:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
    except OSError:
        pass
print(json.dumps({"status": status, "ok": ok, "marks": marks, "output": out.decode("utf8", "replace")}))
`;

export interface PtyStep {
  /** Text (e.g. a prompt) to wait for in the output before sending. */
  waitFor?: string;
  /** Keystrokes to send once waited, e.g. "1 + 1\\r" or "\\x04" (Ctrl+D). */
  send?: string;
  timeoutSeconds?: number;
}

/** When a step's wait matched and when its keys were sent, in ms since the command started. */
export interface PtyMark {
  met?: number;
  sent?: number;
}

export interface PtyResult {
  /** The process exit code, or null if it had to be killed. */
  code: number | null;
  /** Every step's waitFor appeared. */
  allWaitsMet: boolean;
  output: string;
  /** POSIX only (the pty helper's clock): one mark per step that was reached. */
  marks?: PtyMark[];
}

/** Whether every step's `waitFor` text actually appeared in the output. */
export function waitsMet(steps: PtyStep[], output: string): boolean {
  // In order: each wait must be found after the previous one's match, so one occurrence
  // cannot satisfy two steps and a later prompt cannot count before an earlier one.
  let cursor = 0;
  for (const s of steps) {
    if (!s.waitFor) continue;
    const at = output.indexOf(s.waitFor, cursor);
    if (at < 0) return false;
    cursor = at + s.waitFor.length;
  }
  return true;
}

export async function runInPty(
  dir: string,
  cmd: string,
  args: string[],
  steps: PtyStep[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; transcript?: Transcript; exitTimeoutSeconds?: number },
): Promise<PtyResult> {
  if (process.platform === 'win32') {
    // No pty: pipe the keystrokes. Ctrl+D (\\x04) becomes end of input.
    const input = steps.map((s) => (s.send ?? '').replace(/\x04/g, '')).join('') ;
    const r: RunResult = await run(cmd, args, { cwd: opts.cwd, env: opts.env, input, timeoutMs: (steps.reduce((n, s) => n + (s.timeoutSeconds ?? 60), 0) + (opts.exitTimeoutSeconds ?? 30) + 30) * 1000, transcript: opts.transcript });
    const output = r.stdout + r.stderr;
    // Piped stdin cannot wait for a prompt, but the prompt must still have appeared.
    return { code: r.timedOut ? null : r.code, allWaitsMet: waitsMet(steps, output), output };
  }
  const helper = join(dir, 'pty-helper.py');
  await writeFile(helper, HELPER);
  const spec = JSON.stringify({
    cmd,
    args,
    cwd: opts.cwd,
    exitTimeout: opts.exitTimeoutSeconds ?? 30,
    steps: steps.map((s) => ({ waitFor: s.waitFor, send: s.send, timeout: s.timeoutSeconds ?? 60 })),
  });
  const total = steps.reduce((n, s) => n + (s.timeoutSeconds ?? 60), 0) + (opts.exitTimeoutSeconds ?? 30) + 30;
  const r = await run('python3', ['-I', helper, spec], { cwd: opts.cwd, env: opts.env, timeoutMs: total * 1000, transcript: opts.transcript });
  const last = r.stdout.trim().split('\n').pop() ?? '';
  let parsed: { status: number | null; ok: boolean; output: string; marks?: Array<{ met?: number; sent?: number }> };
  try {
    parsed = JSON.parse(last);
  } catch {
    throw new Error(`pty helper failed (${r.code}): ${r.stdout}\n${r.stderr}`);
  }
  await opts.transcript?.write(`[pty output]\n${parsed.output}\n[pty exit] ${parsed.status}\n`);
  const ms = (s?: number) => (s === undefined ? undefined : s * 1000);
  const marks = (parsed.marks ?? []).map((m) => ({ ...(m.met !== undefined ? { met: ms(m.met) } : {}), ...(m.sent !== undefined ? { sent: ms(m.sent) } : {}) }));
  return { code: parsed.status, allWaitsMet: parsed.ok, output: parsed.output, marks };
}
