// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * An INTERACTIVE REPL session in a real terminal, for J6 (BT-5322): the test sends one
 * line, reads its result, edits files on disk, and sends the next. `lib/pty.ts` scripts a
 * whole session up front and cannot do that.
 *
 * The terminal is a relay, written in stdlib Python (test tooling, not something a user
 * installs, like lib/pty.ts): Node writes keystrokes to the relay's stdin, the relay
 * writes them to the terminal, and copies everything the terminal shows to its stdout.
 * Its exit code is the REPL's.
 *  - POSIX: `pty.fork`.
 *  - Windows: a ConPTY pseudo console (`CreatePseudoConsole`, through ctypes), so the REPL
 *    sees a console, as it does in Windows Terminal. No native Node dependency.
 *
 * Line editors drop keystrokes typed while a line is being evaluated, so {@link
 * ReplSession.eval} sends one line and waits for the next prompt before it returns. The
 * test asserts on the VALUE the line printed (see {@link resultText}), never on the
 * REPL's formatting.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { plain } from './project.ts';
import { sleep, type Proc } from './proc.ts';
import type { Uat } from './index.ts';

export const RELAY = String.raw`
import json, os, sys
spec = json.loads(sys.argv[1])
cmd, args, cwd = spec["cmd"], spec["args"], spec["cwd"]

def posix():
    import pty, select
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execvpe(cmd, [cmd] + args, os.environ)
    inp, out = sys.stdin.fileno(), sys.stdout.fileno()
    fds = [fd, inp]
    while True:
        r, _, _ = select.select(fds, [], [], 0.2)
        if fd in r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                d = b""
            if not d:
                break
            os.write(out, d)
        if inp in r:
            d = os.read(inp, 65536)
            if d:
                os.write(fd, d)
            else:
                fds.remove(inp)
    _, st = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(st)
    return code if code >= 0 else 128 - code

def windows():
    import ctypes, subprocess, threading
    from ctypes import wintypes as w
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    def check(ok):
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())
    class COORD(ctypes.Structure):
        _fields_ = [("X", w.SHORT), ("Y", w.SHORT)]
    class STARTUPINFOW(ctypes.Structure):
        _fields_ = [("cb", w.DWORD), ("lpReserved", w.LPWSTR), ("lpDesktop", w.LPWSTR), ("lpTitle", w.LPWSTR),
                    ("dwX", w.DWORD), ("dwY", w.DWORD), ("dwXSize", w.DWORD), ("dwYSize", w.DWORD),
                    ("dwXCountChars", w.DWORD), ("dwYCountChars", w.DWORD), ("dwFillAttribute", w.DWORD),
                    ("dwFlags", w.DWORD), ("wShowWindow", w.WORD), ("cbReserved2", w.WORD),
                    ("lpReserved2", ctypes.c_void_p), ("hStdInput", w.HANDLE), ("hStdOutput", w.HANDLE),
                    ("hStdError", w.HANDLE)]
    class STARTUPINFOEXW(ctypes.Structure):
        _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]
    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [("hProcess", w.HANDLE), ("hThread", w.HANDLE), ("dwProcessId", w.DWORD), ("dwThreadId", w.DWORD)]
    k32.CreatePseudoConsole.argtypes = [COORD, w.HANDLE, w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE)]
    k32.CreatePseudoConsole.restype = ctypes.c_long
    k32.ClosePseudoConsole.argtypes = [w.HANDLE]
    k32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, w.DWORD, w.DWORD, ctypes.POINTER(ctypes.c_size_t)]
    k32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, w.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
    k32.CreateProcessW.argtypes = [w.LPCWSTR, w.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, w.BOOL, w.DWORD, ctypes.c_void_p, w.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p]
    k32.ReadFile.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD), ctypes.c_void_p]
    k32.WriteFile.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD), ctypes.c_void_p]
    k32.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    k32.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
    k32.CloseHandle.argtypes = [w.HANDLE]
    def pipe():
        r, wr = w.HANDLE(), w.HANDLE()
        check(k32.CreatePipe(ctypes.byref(r), ctypes.byref(wr), None, 0))
        return r, wr
    in_r, in_w = pipe()    # we write keystrokes to in_w; the console reads in_r
    out_r, out_w = pipe()  # the console renders to out_w; we read out_r
    hpc = w.HANDLE()
    hr = k32.CreatePseudoConsole(COORD(200, 50), in_r, out_w, 0, ctypes.byref(hpc))
    if hr != 0:
        raise OSError("CreatePseudoConsole failed: 0x%08x" % (hr & 0xFFFFFFFF))
    k32.CloseHandle(in_r)
    k32.CloseHandle(out_w)
    size = ctypes.c_size_t(0)
    k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
    attrs = (ctypes.c_byte * size.value)()
    check(k32.InitializeProcThreadAttributeList(attrs, 1, 0, ctypes.byref(size)))
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
    check(k32.UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, ctypes.sizeof(w.HANDLE), None, None))
    si = STARTUPINFOEXW()
    si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
    # STARTF_USESTDHANDLES with NULL handles: the child must not inherit our redirected
    # stdio; it gets the pseudo console's.
    si.StartupInfo.dwFlags = 0x100
    si.lpAttributeList = ctypes.cast(attrs, ctypes.c_void_p)
    pi = PROCESS_INFORMATION()
    line = ctypes.create_unicode_buffer(subprocess.list2cmdline([cmd] + args))
    EXTENDED_STARTUPINFO_PRESENT, CREATE_UNICODE_ENVIRONMENT = 0x00080000, 0x00000400
    check(k32.CreateProcessW(None, line, None, None, False, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, None, cwd, ctypes.byref(si), ctypes.byref(pi)))
    out = sys.stdout.buffer
    def read_console():
        buf = ctypes.create_string_buffer(65536)
        n = w.DWORD()
        while k32.ReadFile(out_r, buf, 65536, ctypes.byref(n), None) and n.value:
            out.write(buf.raw[: n.value])
            out.flush()
    def write_console():
        n = w.DWORD()
        while True:
            d = os.read(0, 65536)
            if not d or not k32.WriteFile(in_w, d, len(d), ctypes.byref(n), None):
                return
    reader = threading.Thread(target=read_console, daemon=True)
    reader.start()
    threading.Thread(target=write_console, daemon=True).start()
    k32.WaitForSingleObject(pi.hProcess, 0xFFFFFFFF)
    code = w.DWORD()
    k32.GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
    # Closing the console flushes its last frame and ends the reader; drain it first.
    k32.ClosePseudoConsole(hpc)
    reader.join(10)
    return code.value

sys.exit(windows() if os.name == "nt" else posix())
`;

/** The prompt the REPL draws when it is ready for a line. */
export const PROMPT = '> ';

/** An OSC sequence (ConPTY sets the window title with one): ESC ] ... BEL or ESC \. */
const OSC = String.raw`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`;
/** Escapes the terminal may put between a line start and the prompt (CR, colour, cursor, title). */
const NOISE = String.raw`(?:\r|\x1b\[[0-9;?]*[A-Za-z]|${OSC})*`;
/** A line start: a line break, or (ConPTY repaints) the cursor moved to column 1. */
const LINE_START = String.raw`(?:\n|\x1b\[[0-9]+;1H)`;

/**
 * How long the output must have been still before a prompt WITHOUT its trailing space is
 * believed (ms). ConPTY draws `>` and only later the blank after it, so a `>` that is the
 * last thing shown may be the first byte of text still on its way. It is a timing assumption:
 * a REPL that prints a bare `>` and then stalls longer than this is read as having prompted.
 */
export const SPACELESS_GRACE_MS = 300;

/** Only escapes and line breaks (and nothing visible) to the end of the output. */
const INVISIBLE_TO_END = String.raw`(?=(?:\r|\n|\x1b\[[0-?]*[ -/]*[@-~]|${OSC}|\x1b[ -/]*[0-~])*$)`;
/** A prompt that has no blank of its own is complete once an escape, a line break or the end follows it (as before BT-5419). */
const DELIMITED = String.raw`(?=\x1b|\r|\n|$)`;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The index of the first `prompt` at a line start, at or after `from`; -1 if none. A prompt
 * is the whole `prompt` string. With `spaceless` (ConPTY, which renders a line without its
 * trailing blanks until something follows them; see {@link SPACELESS_GRACE_MS}) the prompt
 * without its trailing blank also counts, but only as the LAST visible thing in the output:
 * a bare `>` that printed output follows (a value `>`, for one) is not a prompt.
 */
function promptAtLineStart(output: string, from: number, prompt: string, spaceless: boolean): number {
  const core = prompt.trimEnd();
  const tail = escapeRe(prompt.slice(core.length));
  const end = !tail ? DELIMITED : spaceless ? INVISIBLE_TO_END : '(?!)';
  const re = new RegExp(`${LINE_START}${NOISE}(${escapeRe(core)})(?:${tail || '(?!)'}|${end})`, 'dg');
  re.lastIndex = from;
  const m = re.exec(output);
  return m ? m.indices![1]![0] : -1;
}

/**
 * Where the next prompt starts in `output`, searching from `from`: the first {@link PROMPT}
 * at the START of a line (escapes aside) after the first line break at or after `from`. So
 * neither the line editor redrawing the prompt while it echoes the typed line (no line
 * break) nor a `> ` inside printed output (`=> 1`, `a -> b`) counts. -1 until it appears.
 * `spaceless`: see {@link promptAtLineStart}; the caller allows it only on Windows, after the grace.
 */
export function promptAfter(output: string, from: number, prompt = PROMPT, spaceless = false): number {
  const nl = output.indexOf('\n', from);
  return nl < 0 ? -1 : promptAtLineStart(output, nl, prompt, spaceless);
}

/** The first prompt of a session: {@link PROMPT} at the very start of the output or of a line. */
export function firstPrompt(output: string, prompt = PROMPT, spaceless = false): number {
  const at = promptAtLineStart(`\n${output}`, 0, prompt, spaceless);
  return at < 0 ? -1 : at - 1;
}

/**
 * What one line printed: the text between the submitted line (the echo, up to the first
 * line break) and the next prompt, with colour/cursor escapes and CRs removed, trimmed.
 */
export function resultText(output: string, from: number, promptAt: number): string {
  const seg = output.slice(from, promptAt);
  return plain(seg.slice(seg.indexOf('\n') + 1).replace(new RegExp(OSC, 'g'), ''))
    .replace(/\r/g, '')
    .trim();
}

export class ReplSession {
  private constructor(
    private readonly uat: Uat,
    readonly proc: Proc,
    /** Believe a prompt without its trailing blank after the grace period (ConPTY, so Windows by default). */
    private readonly spaceless: boolean,
    private readonly graceMs: number,
  ) {}

  /**
   * Start `beamtalk <args>` (e.g. `['repl']`) in a terminal in `cwd`, and wait (up to
   * `timeoutMs`) for its first prompt. The process is tracked by `uat`, so teardown
   * reports it if the test does not end the session.
   */
  static start(uat: Uat, args: string[], opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; spaceless?: boolean; graceMs?: number }): Promise<ReplSession> {
    return ReplSession.launch(uat, uat.toolchain.bin, args, { ...opts, label: `beamtalk ${args.join(' ')} (terminal)` });
  }

  /** {@link start} for any command (the harness self-tests drive a fake REPL with it). */
  static async launch(
    uat: Uat,
    cmd: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; label?: string; spaceless?: boolean; graceMs?: number },
  ): Promise<ReplSession> {
    const relay = join(uat.env.tmp, 'repl-relay.py');
    await writeFile(relay, RELAY);
    const python = process.platform === 'win32' ? 'python' : 'python3';
    const spec = JSON.stringify({ cmd, args, cwd: opts.cwd });
    const proc = await uat.spawn(python, ['-I', relay, spec], { cwd: opts.cwd, env: opts.env, label: opts.label ?? `${cmd} (terminal)` });
    const session = new ReplSession(uat, proc, opts.spaceless ?? process.platform === 'win32', opts.graceMs ?? SPACELESS_GRACE_MS);
    try {
      await session.waitForPrompt(0, opts.timeoutMs ?? 120_000, 'the first prompt');
    } catch (e) {
      await proc.stop();
      throw e;
    }
    return session;
  }

  /** Everything the terminal has shown so far (raw, with escapes). */
  get output(): string {
    return this.proc.stdout;
  }

  private async waitForPrompt(from: number, timeoutMs: number, what: string): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let seen = this.output.length;
    let changedAt = Date.now();
    for (;;) {
      if (this.output.length !== seen) {
        seen = this.output.length;
        changedAt = Date.now();
      }
      // The very first prompt has no submitted line before it.
      const find = (spaceless: boolean) => (from === 0 ? firstPrompt(this.output, PROMPT, spaceless) : promptAfter(this.output, from, PROMPT, spaceless));
      let at = find(false);
      // ConPTY (Windows only) may leave the prompt's blank off until something follows it:
      // believe that only once the output has been still for a grace period.
      if (at < 0 && this.spaceless && Date.now() - changedAt >= this.graceMs) at = find(true);
      if (at >= 0) return at;
      if (this.proc.exited) throw new Error(`the REPL exited (code ${this.proc.exitCode}) before ${what}\n${this.tail()}`);
      if (Date.now() > deadline) throw new Error(`no prompt within ${timeoutMs}ms after ${what}\n${this.tail()}`);
      await sleep(25);
    }
  }

  /** Send one line, wait for the next prompt, and return what the line printed. */
  async eval(line: string, timeoutMs = 60_000): Promise<string> {
    const from = this.output.length;
    await this.uat.transcript.write(`[repl] ${line}\n`);
    this.proc.write(`${line}\r`);
    const at = await this.waitForPrompt(from, timeoutMs, JSON.stringify(line));
    const result = resultText(this.output, from, at);
    await this.uat.transcript.write(`[repl result] ${result}\n`);
    return result;
  }

  /**
   * Send a line that asks for confirmation (`[y/N]`), answer it with `answer`, wait for the next
   * prompt, and return everything the two printed (BT-5722: `:remove-class`, `:rename-*`, ...).
   */
  async confirm(line: string, answer: 'y' | 'n', timeoutMs = 60_000): Promise<string> {
    const from = this.output.length;
    await this.uat.transcript.write(`[repl] ${line}  (answer ${answer})\n`);
    this.proc.write(`${line}\r`);
    const deadline = Date.now() + timeoutMs;
    while (!/\[y\/N\]/.test(plain(this.output.slice(from)))) {
      if (this.proc.exited) throw new Error(`the REPL exited before asking to confirm ${JSON.stringify(line)}\n${this.tail()}`);
      if (Date.now() > deadline) throw new Error(`${JSON.stringify(line)} did not ask for confirmation within ${timeoutMs}ms\n${this.tail()}`);
      await sleep(25);
    }
    const asked = this.output.length;
    this.proc.write(`${answer}\r`);
    const at = await this.waitForPrompt(asked, timeoutMs, `the answer to ${JSON.stringify(line)}`);
    const result = resultText(this.output, from, at);
    await this.uat.transcript.write(`[repl result] ${result}\n`);
    return result;
  }

  /**
   * End the session the way a user does (`:exit`) and return the REPL's exit code. Throws
   * if it is still running after `timeoutMs`; the caller's `stop()` then kills it.
   */
  async exit(timeoutMs = 30_000): Promise<number | null> {
    this.proc.write(':exit\r');
    await Promise.race([this.proc.done, sleep(timeoutMs)]);
    if (!this.proc.exited) throw new Error(`the REPL did not exit within ${timeoutMs}ms of :exit\n${this.tail()}`);
    this.proc.stopped = true;
    return this.proc.exitCode;
  }

  /** Kill the session (idempotent). For `finally` blocks; a clean end is {@link exit}. */
  async stop(): Promise<void> {
    await this.proc.stop();
  }

  private tail(): string {
    return `--- last terminal output ---\n${plain(this.output).split('\n').slice(-20).join('\n')}`;
  }
}
