// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * An isolated environment for one test (ADR 0154 § 9): its own HOME, port
 * allocator, unique Erlang node names and cookies. Nothing from the runner's own
 * user state (config, credentials, tokens) reaches the toolchain under test.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

/** Variables that must not leak into the toolchain under test. */
const STRIP = [
  /^BEAMTALK_/i,
  /^RELEASE_/,
  /^ERL_/,
  /^REBAR/,
  /^HEX_/,
  /^GH_TOKEN$/,
  /^GITHUB_TOKEN$/,
  /^ACTIONS_/,
  /^NODE_OPTIONS$/,
  /^npm_/i,
  // Playwright's worker sets FORCE_COLOR=1, and a colour library lets it win over our
  // NO_COLOR=1: the toolchain would then print ANSI codes no user piping stderr sees
  // (BT-5634, BT-5635, BT-5638). A test that wants colour passes it explicitly.
  /^FORCE_COLOR$/i,
  /^CLICOLOR_FORCE$/i,
  // erlef/setup-beam exports INSTALL_DIR_FOR_OTP (its OTP dir) on the runner, and the erlang.org
  // Windows installer takes its install directory from it: J1's documented install then lands in
  // setup-beam's directory, not C:\Program Files\Erlang OTP, which a user following the docs
  // gets (BT-6203). A user has no such variable.
  /^INSTALL_DIR_FOR_OTP$/i,
];

const usedPorts = new Set<number>();

/** Allocate a free TCP port on loopback, never handing the same port out twice. */
export async function allocatePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => resolve(p));
      });
    });
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error('could not allocate a unique free port');
}

/**
 * Private epmd ports come from here, not from {@link allocatePort}. An ephemeral port
 * (what port 0 hands out) is also what every node's distribution listener takes, so
 * one picked minutes before epmd binds it could be gone by then, and another worker
 * process could be handed it too. This range is below the ephemeral range of Linux
 * (32768+), macOS and Windows (49152+), and a pick is checked free on every
 * interface (epmd listens on all of them unless pinned), so two workers collide only
 * if both pick the same one of 10,000 ports in the instant before either binds it.
 */
export const EPMD_PORT_RANGE = { min: 20_000, max: 29_999 } as const;

const canListen = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });

const randomEpmdPort = () => EPMD_PORT_RANGE.min + Math.floor(Math.random() * (EPMD_PORT_RANGE.max - EPMD_PORT_RANGE.min + 1));

/**
 * Where the workers of one machine record the epmd ports they handed out. A port is only
 * bound once the test's first node starts epmd, and a test that starts no node (J2's library
 * test) never binds it at all, so "free right now" says nothing about whether another worker
 * has already given it to its own test. Two tests on one epmd see each other's nodes: one
 * reports the other's workspace as a leak (BT-5904).
 */
export const EPMD_CLAIM_DIR = join(tmpdir(), 'beamtalk-uat-epmd-ports');

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Claim `port` for this process across every worker on the machine: an atomic `mkdir` of
 * `<dir>/<port>` holding the owner's pid. A claim whose owner has died (a crashed worker) is
 * taken over. Returns false when another live process holds it.
 */
export function claimEpmdPort(port: number, dir: string = EPMD_CLAIM_DIR): boolean {
  const claim = join(dir, String(port));
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(claim);
      writeFileSync(join(claim, 'pid'), String(process.pid));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let owner = NaN;
    try {
      owner = Number(readFileSync(join(claim, 'pid'), 'utf8'));
    } catch {
      // Just created and its pid not written yet, or just released: treat as held.
      return false;
    }
    if (owner === process.pid || pidAlive(owner)) return false;
    rmSync(claim, { recursive: true, force: true }); // a dead owner's claim
  }
  return false;
}

/** Give back a port this process claimed (the test's teardown, once its epmd is killed). */
export function releaseEpmdPort(port: number, dir: string = EPMD_CLAIM_DIR): void {
  usedPorts.delete(port);
  const claim = join(dir, String(port));
  try {
    if (Number(readFileSync(join(claim, 'pid'), 'utf8')) === process.pid) rmSync(claim, { recursive: true, force: true });
  } catch {
    // never claimed, or already released
  }
}

/** A free private epmd port. `pick` proposes candidates (random in the range; injectable for tests). */
export async function allocateEpmdPort(pick: () => number = randomEpmdPort, claimDir: string = EPMD_CLAIM_DIR): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const port = pick();
    if (usedPorts.has(port)) continue;
    if (!((await canListen(port, '0.0.0.0')) && (await canListen(port, '127.0.0.1')))) continue;
    if (!claimEpmdPort(port, claimDir)) continue;
    usedPorts.add(port);
    return port;
  }
  throw new Error(`could not find a free epmd port in ${EPMD_PORT_RANGE.min}-${EPMD_PORT_RANGE.max}`);
}

export class UatEnv {
  /** Short unique id; prefixes node names so epmd leaks are attributable. */
  readonly id: string;
  /** Everything for this test lives under here. */
  readonly root: string;
  readonly home: string;
  readonly work: string;
  readonly tmp: string;
  private seq = 0;
  private readonly extraPath: string[];
  /** Entries every child gets unless the call overrides them (see {@link setChildDefault}). */
  private readonly defaults: Record<string, string> = {};

  private constructor(root: string, id: string, extraPath: string[]) {
    this.root = root;
    this.id = id;
    this.home = join(root, 'home');
    this.work = join(root, 'work');
    this.tmp = join(root, 'tmp');
    this.extraPath = extraPath;
  }

  static async create(opts: { bin?: string; extraPath?: string[] } = {}): Promise<UatEnv> {
    // realpath: macOS tmp is a symlink, and leak scans match on the real path.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'btuat-')));
    const id = 'u' + randomBytes(3).toString('hex');
    const path = [...(opts.bin ? [dirname(opts.bin)] : []), ...(opts.extraPath ?? [])];
    const env = new UatEnv(root, id, path);
    for (const d of [env.home, env.work, env.tmp]) await mkdir(d, { recursive: true });
    return env;
  }

  /** A unique Erlang short node name, e.g. `u1a2b3c_1`. Valid for -sname. */
  nodeName(label = 'n'): string {
    const clean = label.toLowerCase().replace(/[^a-z0-9]/g, '');
    return `${this.id}_${clean}${++this.seq}`;
  }

  /** A fresh random Erlang cookie. */
  cookie(): string {
    return randomBytes(12).toString('hex').toUpperCase();
  }

  port(): Promise<number> {
    return allocatePort();
  }

  /**
   * From now on, every child of this test gets `key=value` (after the stripping above, so a
   * stripped name such as `ERL_EPMD_PORT` can be set this way), unless a call's `extra`
   * overrides it (`undefined` there removes it for that call). `Uat.privateEpmdForAll()` uses it.
   */
  setChildDefault(key: string, value: string): void {
    this.defaults[key] = value;
  }

  /** The value {@link setChildDefault} set for `key`, if any. */
  childDefault(key: string): string | undefined {
    return this.defaults[key];
  }

  /**
   * Put `dirs` first on every later child's PATH, as a user's shell profile does after an
   * install (J1's documented OTP install, BT-5636). Earlier calls stay behind later ones.
   */
  addToPath(...dirs: string[]): void {
    this.extraPath.unshift(...dirs);
  }

  /** The environment handed to every child process. */
  childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || STRIP.some((re) => re.test(k))) continue;
      out[k] = v;
    }
    const pathKey = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    out[pathKey] = [...this.extraPath, out[pathKey] ?? ''].filter(Boolean).join(delimiter);
    Object.assign(out, {
      HOME: this.home,
      USERPROFILE: this.home,
      APPDATA: join(this.home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(this.home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: join(this.home, '.config'),
      XDG_CACHE_HOME: join(this.home, '.cache'),
      XDG_DATA_HOME: join(this.home, '.local', 'share'),
      TMPDIR: this.tmp,
      TEMP: this.tmp,
      TMP: this.tmp,
      NO_COLOR: '1',
    });
    Object.assign(out, this.defaults);
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return out;
  }

  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
