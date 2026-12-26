// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * Erlang/OTP provisioning (ADR 0154 § 1, § 9).
 *
 * Two ways OTP gets onto a runner:
 *  - every test except J1: `erlef/setup-beam` installs one OTP per major (gate.yml
 *    keys its tool cache by target + major); the OTP install itself is not under test.
 *  - J1: performs the *documented* install for the target (`documentedInstall`),
 *    because that install is part of what a user has.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ANSI } from './classify.ts';
import type { TargetName } from '../schemas/index.ts';

const exec = promisify(execFile);

/** The OTP major of the `erl` on PATH (or of `env.PATH`), e.g. 28. */
export async function detectOtpMajor(env: NodeJS.ProcessEnv = process.env, opts: { cwd?: string } = {}): Promise<number> {
  // `cwd` matters behind a version manager's shims: asdf and mise pick the version from the
  // nearest .tool-versions above the working directory (BT-5636).
  const { stdout } = await exec(
    'erl',
    ['-noshell', '-eval', 'io:format("~s",[erlang:system_info(otp_release)]),halt().'],
    { env, timeout: 60_000, ...(opts.cwd ? { cwd: opts.cwd } : {}) },
  );
  const major = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(major)) throw new Error(`could not parse OTP release from ${JSON.stringify(stdout)}`);
  return major;
}

/** Fail fast if the runner's OTP is not the major the matrix leg asked for. */
export function assertOtpMajor(actual: number, expected: number | undefined): void {
  if (expected !== undefined && actual !== expected) {
    throw new Error(`OTP major mismatch: leg expects ${expected}, erl on PATH is ${actual}`);
  }
}

export interface InstallStep {
  cmd: string;
  args: string[];
  /** Human-readable description for the transcript. */
  note: string;
}

/**
 * The documented OTP install for a target, as data (J1 runs it; harness tests
 * pin it). Versions are an OTP major; the helper resolves the newest patch.
 */
export function documentedInstall(target: TargetName, major: number): InstallStep[] {
  switch (target) {
    case 'macos-arm64':
      // brew installs the newest erlang; versioned formulae exist as erlang@<major>.
      return [{ cmd: 'brew', args: ['install', `erlang@${major}`], note: `brew install erlang@${major}` }];
    case 'windows-x86_64':
      return windowsDocumentedInstall(major);
    case 'macos-x86_64':
      // Homebrew publishes no erlang / erlang@N bottles for Intel Macs (Tier 3, BT-5876), and
      // the docs lead with a prebuilt OTP from erlef/otp_builds (BT-5965, jamesc/beamtalk PR
      // #6210); asdf is their slower alternative (a source build).
      return [otpBuildsMacosInstall(major)];
    case 'linux-x86_64':
      // `apt install erlang` is older than the supported window on ubuntu-24.04
      // (ADR 0154 § 1). The docs lead with a prebuilt OTP from builds.hex.pm (BT-6428, jamesc/beamtalk
      // PR #6693); asdf is their slower alternative (a 30+ minute source build that cannot finish
      // inside the test's cap), so it is no longer the route under test.
      return [otpBuildsLinuxInstall(major)];
  }
}

/** Where docs/beamtalk-installation.md puts a prebuilt Ubuntu 24.04 OTP: `$HOME/.otp/otp-<version>/OTP-<version>`. */
export const HEX_OTP_BUILDS_URL = 'https://builds.hex.pm/builds/otp/ubuntu-24.04';

/**
 * The documented Ubuntu 24.04 route (BT-6428), as docs/beamtalk-installation.md gives it: pick the
 * newest `OTP-<major>.x` release from builds.hex.pm's `builds.txt` (the docs' "pick a supported
 * OTP-<version> from the builds.txt list"; release candidates are skipped), then
 * `mkdir -p "$HOME/.otp/otp-$OTP_VERSION"`,
 * `curl -fsSL .../OTP-$OTP_VERSION.tar.gz | tar xz -C "$HOME/.otp/otp-$OTP_VERSION"` and
 * `"$HOME/.otp/otp-$OTP_VERSION/OTP-$OTP_VERSION/Install" -minimal "$HOME/.otp/otp-$OTP_VERSION/OTP-$OTP_VERSION"`
 * (the archive has no `bin/` until `Install -minimal` runs). The PATH line is {@link documentedPath}.
 */
function otpBuildsLinuxInstall(major: number): InstallStep {
  const script = [
    'set -eu',
    // Fetched first, on its own: a failed curl (network) then stops the script with its own message.
    `list=$(curl -fsSL ${HEX_OTP_BUILDS_URL}/builds.txt) || { echo "could not fetch builds.hex.pm builds.txt" >&2; exit 1; }`,
    `v=$(printf '%s\\n' "$list" | sed -n 's|^OTP-\\(${major}\\(\\.[0-9][0-9]*\\)*\\)[[:space:]].*|\\1|p' | sort -t. -k1,1n -k2,2n -k3,3n -k4,4n -k5,5n | tail -n 1)`,
    `[ -n "$v" ] || { echo "no OTP ${major} release in builds.hex.pm builds.txt" >&2; exit 1; }`,
    'echo "OTP_VERSION=$v"',
    `d="$HOME/${OTP_BUILDS_DIR}/otp-$v"`,
    'mkdir -p "$d"',
    `curl -fsSL "${HEX_OTP_BUILDS_URL}/OTP-$v.tar.gz" | tar xz -C "$d"`,
    '"$d/OTP-$v/Install" -minimal "$d/OTP-$v"',
    '[ -x "$d/OTP-$v/bin/erl" ] || { echo "no bin/erl in $d/OTP-$v after Install -minimal" >&2; exit 1; }',
  ].join('\n');
  return { cmd: 'sh', args: ['-c', script], note: `prebuilt OTP ${major} (newest) from builds.hex.pm into ~/${OTP_BUILDS_DIR}/otp-<version>/OTP-<version>` };
}

/** Where docs/beamtalk-installation.md puts a prebuilt Intel macOS OTP: `$HOME/.otp/otp-<version>`. */
export const OTP_BUILDS_DIR = '.otp';

/**
 * The documented Intel macOS route (BT-5965), as docs/beamtalk-installation.md gives it: pick
 * the newest `OTP-<major>.x` release of erlef/otp_builds (the docs' "pick a supported
 * OTP-<version> from the releases page", read from the repository's tags with git, so no API
 * rate limit applies; release candidates are skipped), then
 * `mkdir -p "$HOME/.otp/otp-$OTP_VERSION"` and
 * `curl -fsSL .../OTP-$OTP_VERSION-macos-amd64.tar.gz | tar xz -C "$HOME/.otp/otp-$OTP_VERSION"`.
 * The PATH line is {@link documentedPath}.
 */
function otpBuildsMacosInstall(major: number): InstallStep {
  const script = [
    'set -eu',
    // Listed first, on its own: a failed `git` (network) then stops the script with its own
    // message instead of looking like "no release of this major" through a pipe.
    `tags=$(git ls-remote --tags --refs https://github.com/erlef/otp_builds 'OTP-${major}*') || { echo "could not list the erlef/otp_builds tags (git ls-remote failed)" >&2; exit 1; }`,
    `v=$(printf '%s\\n' "$tags" | sed -n 's|.*refs/tags/OTP-\\(${major}\\(\\.[0-9][0-9]*\\)*\\)$|\\1|p' | sort -t. -k1,1n -k2,2n -k3,3n -k4,4n -k5,5n | tail -n 1)`,
    `[ -n "$v" ] || { echo "no OTP ${major} release on erlef/otp_builds" >&2; exit 1; }`,
    'echo "OTP_VERSION=$v"',
    `d="$HOME/${OTP_BUILDS_DIR}/otp-$v"`,
    'mkdir -p "$d"',
    'curl -fsSL "https://github.com/erlef/otp_builds/releases/download/OTP-$v/OTP-$v-macos-amd64.tar.gz" | tar xz -C "$d"',
    '[ -x "$d/bin/erl" ] || { echo "no bin/erl in $d after extracting the archive" >&2; exit 1; }',
  ].join('\n');
  return { cmd: 'sh', args: ['-c', script], note: `prebuilt OTP ${major} (newest) from erlef/otp_builds into ~/${OTP_BUILDS_DIR}/otp-<version>` };
}

/**
 * The page docs/beamtalk-installation.md sends a Windows user to ("Windows: download from
 * erlang.org/downloads"), for one OTP major: it links that major's newest Windows installer.
 */
export const erlangOrgDownloads = (major: number) => `https://www.erlang.org/downloads/${major}`;

/** The link to OTP `major`'s 64-bit Windows installer (`otp_win64_<version>.exe`) on that page. */
export function windowsInstallerPattern(major: number): string {
  return `https://[^\\s"'<>]+/otp_win64_${major}(?:\\.\\d+)*\\.exe`;
}

/**
 * The OTP `major` Windows installer that `page` (erlang.org/downloads/<major>) links: undefined
 * when it links none, and an error when it links more than one distinct installer (the page
 * links the major's newest; two would mean the assumption broke, and taking either is a guess).
 */
export function windowsInstallerLink(page: string, major: number): string | undefined {
  const links = [...new Set([...page.matchAll(new RegExp(windowsInstallerPattern(major), 'g'))].map((m) => m[0]))];
  if (links.length > 1) throw new Error(`${links.length} OTP ${major} Windows installers are linked, expected one: ${links.join(', ')}`);
  return links[0];
}

/** `text` as a PowerShell single-quoted string. */
const psQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/**
 * Run `script` in Windows PowerShell, passed as -EncodedCommand so no quoting can mangle it.
 * `-OutputFormat Text` keeps redirected streams plain text instead of CLIXML (BT-6145);
 * lib/proc.ts `run` decodes any CLIXML that still comes out.
 */
export function powershell(script: string, note: string): InstallStep {
  return { cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'), '-OutputFormat', 'Text'], note };
}

/**
 * The documented Windows OTP install (BT-5655): what docs/beamtalk-installation.md says,
 * "download from erlang.org/downloads", done as a user does it: open erlang.org's page for the
 * major, take the Windows installer it links, and run it with its defaults (silently, `/S`; it
 * installs to `C:\Program Files\Erlang OTP`). Nothing else: the docs name no package
 * manager (the runner has no winget); the PATH step is {@link documentedPath}.
 */
function windowsDocumentedInstall(major: number): InstallStep[] {
  const page = erlangOrgDownloads(major);
  const exe = `Join-Path ([IO.Path]::GetTempPath()) ${psQuote(`otp_win64_${major}.exe`)}`;
  return [
    powershell(
      [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
        `$page = (Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(page)}).Content`,
        // Exactly one distinct installer link, as windowsInstallerLink: never a guess between two.
        `$links = @([regex]::Matches($page, ${psQuote(windowsInstallerPattern(major))}) | ForEach-Object { $_.Value } | Sort-Object -Unique)`,
        `if ($links.Count -eq 0) { throw ${psQuote(`no OTP ${major} Windows installer (otp_win64_${major}*.exe) is linked from ${page}`)} }`,
        `if ($links.Count -gt 1) { throw (${psQuote(`more than one OTP ${major} Windows installer is linked from ${page}: `)} + ($links -join ', ')) }`,
        "Write-Output ('installer: ' + $links[0])",
        `Invoke-WebRequest -UseBasicParsing -Uri $links[0] -OutFile (${exe})`,
      ].join('\n'),
      `download the OTP ${major} Windows installer linked from ${page}`,
    ),
    powershell(
      [
        "$ErrorActionPreference = 'Stop'",
        `$p = Start-Process -FilePath (${exe}) -ArgumentList '/S' -Wait -PassThru`,
        "Write-Output ('installer exit code: ' + $p.ExitCode)",
        'exit $p.ExitCode',
      ].join('\n'),
      `erlang.org installer for OTP ${major} (its defaults, silent)`,
    ),
  ];
}

/**
 * The registry keys the erlang.org Windows installer reads its default install directory from
 * (its NSIS `InstallDirRegKey`): `HKLM\\SOFTWARE\\Ericsson\\Erlang\\<erts>` in either view.
 */
export const WINDOWS_OTP_REGISTRY_KEYS = ['HKLM:\\SOFTWARE\\Ericsson\\Erlang', 'HKLM:\\SOFTWARE\\WOW6432Node\\Ericsson\\Erlang'] as const;

/**
 * Windows, before the documented install (BT-6271): forget the OTP that erlef/setup-beam installed
 * on the runner. Its installer run registers its directory (`D:\\a\\_temp\\.setup-beam\\otp`) under
 * {@link WINDOWS_OTP_REGISTRY_KEYS}, and the erlang.org installer takes that registered directory
 * as its default for the same OTP, so a "defaults, silent" run reinstalls over setup-beam's copy
 * and leaves `C:\\Program Files\\Erlang OTP` empty. A user following the docs has no such key.
 * Prints each key it finds and removes it, so the transcript names what was there.
 */
export function windowsForgetRunnerOtp(): InstallStep {
  const keys = WINDOWS_OTP_REGISTRY_KEYS.map(psQuote).join(', ');
  return powershell(
    [
      "$ErrorActionPreference = 'Stop'",
      `foreach ($key in @(${keys})) {`,
      "  if (-not (Test-Path -LiteralPath $key)) { Write-Output ('no registered Erlang: ' + $key); continue }",
      "  foreach ($k in Get-ChildItem -LiteralPath $key) { Write-Output ('registered: ' + $k.Name + ' = ' + $k.GetValue('')) }",
      "  Remove-Item -LiteralPath $key -Recurse -Force",
      "  Write-Output ('removed: ' + $key)",
      '}',
    ].join('\n'),
    "forget the runner's setup-beam OTP, which a user does not have (registered install dirs)",
  );
}

/** Windows, after the documented install: where it went (a diagnostic; it never fails). */
export function windowsOtpInstallReport(env: NodeJS.ProcessEnv = {}): InstallStep {
  const keys = WINDOWS_OTP_REGISTRY_KEYS.map(psQuote).join(', ');
  const root = psQuote(windowsErlangRoot(env));
  return powershell(
    [
      "$ErrorActionPreference = 'Continue'",
      `Write-Output ('documented dir exists: ' + (Test-Path -LiteralPath ${root}) + ' (' + ${root} + ')')`,
      `foreach ($key in @(${keys})) { if (Test-Path -LiteralPath $key) { foreach ($k in Get-ChildItem -LiteralPath $key) { Write-Output ('registered: ' + $k.Name + ' = ' + $k.GetValue('')) } } }`,
      'exit 0',
    ].join('\n'),
    'where the installer put OTP',
  );
}

/** A directory the documented install puts first on PATH: fixed, or a command's output + a suffix. */
export type PathEntry = { dir: string } | { cmd: string; args: string[]; suffix: string; note: string };

/**
 * What docs/beamtalk-installation.md puts first on PATH after {@link documentedInstall}, in
 * order (the user's shell-profile `export PATH=...` line), as data:
 *  - Linux (builds.hex.pm, BT-6428): `export PATH="$HOME/.otp/otp-$OTP_VERSION/OTP-$OTP_VERSION/bin:$PATH"`;
 *  - Intel macOS (erlef/otp_builds): `export PATH="$HOME/.otp/otp-$OTP_VERSION/bin:$PATH"`, the one
 *    `otp-<major>.*` directory the install made;
 *  - Apple Silicon macOS: the versioned formula is keg-only: `export PATH="$(brew --prefix erlang@N)/bin:$PATH"`;
 *  - Windows: the erlang.org installer does not touch PATH; the docs add its `bin` (BT-5738).
 */
export function documentedPath(target: TargetName, major: number, home: string, env: NodeJS.ProcessEnv = {}): PathEntry[] {
  switch (target) {
    case 'linux-x86_64':
      // $OTP_VERSION is the version the install step chose: the one directory of this major.
      return [
        {
          cmd: 'sh',
          args: ['-c', `set -- "$HOME"/${OTP_BUILDS_DIR}/otp-${major}.*/OTP-${major}.*; [ $# -eq 1 ] && [ -d "$1" ] || { echo "expected one ~/${OTP_BUILDS_DIR}/otp-${major}.*/OTP-${major}.* directory, found: $*" >&2; exit 1; }; echo "$1"`],
          suffix: 'bin',
          note: `$HOME/${OTP_BUILDS_DIR}/otp-$OTP_VERSION/OTP-$OTP_VERSION/bin`,
        },
      ];
    case 'macos-x86_64':
      // $OTP_VERSION is the version the install step chose: the one directory of this major.
      return [
        {
          cmd: 'sh',
          args: ['-c', `set -- "$HOME"/${OTP_BUILDS_DIR}/otp-${major}.*; [ $# -eq 1 ] && [ -d "$1" ] || { echo "expected one ~/${OTP_BUILDS_DIR}/otp-${major}.* directory, found: $*" >&2; exit 1; }; echo "$1"`],
          suffix: 'bin',
          note: `$HOME/${OTP_BUILDS_DIR}/otp-$OTP_VERSION/bin`,
        },
      ];
    case 'macos-arm64':
      return [{ cmd: 'brew', args: ['--prefix', `erlang@${major}`], suffix: 'bin', note: `$(brew --prefix erlang@${major})/bin` }];
    case 'windows-x86_64':
      // The installer does not put `erl` on PATH; docs/beamtalk-installation.md (BT-5738) says to
      // add the installed `bin` (`C:\Program Files\Erlang OTP\bin` by default) to the user PATH.
      // The runner's own setup-beam erl is on PATH ahead of the install, which a user never has,
      // so the entry goes first, as on the other targets.
      return [{ dir: join(windowsErlangRoot(env), 'bin') }];
  }
}

/** The erlang.org installer's default directory (`C:\Program Files\Erlang OTP`). */
function windowsErlangRoot(env: NodeJS.ProcessEnv): string {
  return join(env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files', 'Erlang OTP');
}

/**
 * The directories of {@link documentedPath}, in order. A command entry is run through `run`
 * (the test's `uat.run`); its trimmed stdout joined with `suffix` is the directory. A command
 * that fails throws, with its result, so the caller can class it like a documented step.
 */
export async function resolveDocumentedPath(
  entries: PathEntry[],
  run: (cmd: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>,
): Promise<string[]> {
  const out: string[] = [];
  for (const e of entries) {
    if ('dir' in e) {
      out.push(e.dir);
      continue;
    }
    const r = await run(e.cmd, e.args);
    const base = r.stdout.trim();
    if (r.code !== 0 || !base) throw Object.assign(new Error(`${e.note}: ${e.cmd} ${e.args.join(' ')} failed\n${r.stdout}${r.stderr}`), { result: r });
    out.push(join(base, e.suffix));
  }
  return out;
}

/**
 * The failure class of one documented-install step's result (J1, BT-5450), or undefined when
 * it succeeded. No beamtalk runs in it, so it is never `toolchain`: the installer missing
 * from the runner (a spawn failure), a step cut off by its timeout or Homebrew's own download
 * losing the network (BT-7210) is `infra`; a documented step that ran and failed is `docs` (the
 * documented install does not work on this target).
 */
export function documentedStepClass(r: { code: number | null; stderr: string; timedOut: boolean }): 'infra' | 'docs' | undefined {
  if (r.code === 0) return undefined;
  if (r.timedOut || /^spawn error: /m.test(r.stderr) || brewLostTheNetwork(r.stderr)) return 'infra';
  return 'docs';
}

/**
 * Is every error Homebrew printed one of its curl calls failing in transport: host not resolved (6),
 * no connection (7), timeout or too slow (28), empty reply (52), reset (56)? An HTTP error (22) is an
 * answer, such as a formula or bottle that is gone, and any other `Error:` line is brew's own finding.
 */
function brewLostTheNetwork(stderr: string): boolean {
  const errors = stderr.replace(ANSI, '').split(/\r?\n/).filter((l) => l.startsWith('Error: '));
  return errors.length > 0 && errors.every((l) => /^Error: Failure while executing; `.*\/shims\/shared\/curl .*` exited with (?:6|7|28|52|56)\./.test(l));
}

/**
 * Where the documented OTP install for a target puts the `erl` a user then runs (J1,
 * BT-5450): `~/.otp` on Linux and Intel macOS, Homebrew's
 * prefixes on Apple Silicon macOS, and the erlang.org installer's default directory on Windows. setup-beam's OTP
 * (the runner's) is under none of them, so an `erl` found there proves the documented
 * install is the one in use.
 */
export function documentedErlRoots(target: TargetName, home: string, env: NodeJS.ProcessEnv = {}): string[] {
  switch (target) {
    case 'linux-x86_64':
    case 'macos-x86_64':
      return [join(home, OTP_BUILDS_DIR)];
    case 'macos-arm64':
      return ['/opt/homebrew', '/usr/local'];
    case 'windows-x86_64':
      return [windowsErlangRoot(env)];
  }
}

/** Whether `file` (or, when it is a symlink, what it resolves to) lies under one of `roots`. */
export function isUnderAny(file: string, roots: string[], platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string) => {
    const r = p.replace(/[\\/]+$/, '');
    return platform === 'win32' ? r.replace(/\//g, '\\').toLowerCase() : r;
  };
  const sep = platform === 'win32' ? '\\' : '/';
  const paths = [file];
  try {
    paths.push(realpathSync(file));
  } catch {
    // a missing file is checked by its name only
  }
  return paths.some((f) => roots.some((r) => norm(f).startsWith(norm(r) + sep)));
}

/** The key `PATH` has in `env` (`Path` on Windows), or `PATH` when there is none yet. */
export function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

/** `{PATH: <dirs...>;<the rest of env's PATH>}`, using the key `env` already has. */
export function prependPath(env: NodeJS.ProcessEnv, dirs: string[], platform: NodeJS.Platform = process.platform): Record<string, string> {
  const key = pathKey(env);
  return { [key]: [...dirs, env[key] ?? ''].filter(Boolean).join(platform === 'win32' ? ';' : ':') };
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * `pathValue` without the directories that hold an executable called `name`
 * (`beamtalk` for "no beamtalk on PATH"). Directories without one stay, in order.
 */
export function pathWithout(name: string, pathValue: string, platform: NodeJS.Platform = process.platform): string {
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return pathValue
    .split(sep)
    .filter((dir) => !dir || !exts.some((e) => isFile(join(dir, name + e))))
    .join(sep);
}

/**
 * Directories that may hold the `bin/` of an installed OTP of `major`, newest first, from the
 * version managers a user has (mise, asdf), the documented prebuilt directory (`~/.otp/otp-<version>`), Homebrew's versioned formula and an explicit
 * `BEAMTALK_UAT_OTP<major>_BIN`. Only paths that exist are returned. The caller confirms the
 * major with {@link detectOtpMajor}, so a stale name never passes for a version.
 */
export function otpBinCandidates(
  major: number,
  opts: { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; extraRoots?: string[] } = {},
): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const out: string[] = [];
  const explicit = env[`BEAMTALK_UAT_OTP${major}_BIN`];
  if (explicit && existsSync(explicit)) out.push(explicit);
  if (platform !== 'win32') {
    const roots = [
      join(home, '.local', 'share', 'mise', 'installs', 'erlang'),
      '/usr/local/share/mise/installs/erlang',
      join(home, '.asdf', 'installs', 'erlang'),
      join(home, OTP_BUILDS_DIR),
      ...(opts.extraRoots ?? []),
    ];
    for (const root of roots) {
      let names: string[];
      try {
        names = readdirSync(root);
      } catch {
        continue;
      }
      const versions = names
        .filter((n) => new RegExp(`^(?:OTP-|otp-)?${major}(?:\\.\\d+)*$`).test(n))
        .sort((a, b) => b.replace(/^(?:OTP|otp)-/, '').localeCompare(a.replace(/^(?:OTP|otp)-/, ''), undefined, { numeric: true }));
      for (const v of versions) {
        const bin = join(root, v, 'bin');
        if (existsSync(join(bin, 'erl'))) out.push(bin);
      }
    }
    for (const bin of [`/opt/homebrew/opt/erlang@${major}/bin`, `/usr/local/opt/erlang@${major}/bin`, `/home/linuxbrew/.linuxbrew/opt/erlang@${major}/bin`]) {
      if (existsSync(join(bin, 'erl'))) out.push(bin);
    }
  }
  return out;
}

/**
 * The `bin/` of an installed OTP of exactly `major`, or undefined. Each candidate is asked
 * what it is, so a directory named 27 that holds another release is skipped.
 */
export async function findOtpBin(major: number, opts: Parameters<typeof otpBinCandidates>[1] = {}): Promise<string | undefined> {
  const base = opts.env ?? process.env;
  for (const bin of otpBinCandidates(major, opts)) {
    const env = { ...base, ...prependPath(base, [bin]) };
    if ((await detectOtpMajor(env).catch(() => undefined)) === major) return bin;
  }
  return undefined;
}

// ── A second, unsupported OTP for J1's edge cases (BT-5318, BT-5450) ─────────

/** A prebuilt OTP, pinned by version and sha256. */
export interface OtpBuild {
  version: string;
  url: string;
  sha256: string;
  /**
   * How to lay it out: `hex` (builds.hex.pm tarball with a top directory, then
   * `./Install -minimal <dir>`), `otp-builds` (erlef/otp_builds, relocatable, no top
   * directory) or `nsis` (the erlang.org Windows installer, `/S /D=<dir>`).
   */
  kind: 'hex' | 'otp-builds' | 'nsis';
}

/**
 * The second OTP J1's "two OTPs on PATH" and "OTP 27 on PATH" tests need, per target: the
 * same builds erlef/setup-beam installs, pinned and hash-checked. The gate workflow
 * provisions it OFF PATH (`scripts/provision-otp.ts`) and exports
 * `BEAMTALK_UAT_OTP27_BIN`, which {@link otpBinCandidates} reads. This is a fixture, not
 * the install under test: J1's documented install is {@link documentedInstall}.
 */
export const SECOND_OTP: Readonly<Record<number, Readonly<Record<TargetName, OtpBuild>>>> = {
  27: {
    'linux-x86_64': {
      version: '27.3.4.9',
      url: 'https://builds.hex.pm/builds/otp/amd64/ubuntu-24.04/OTP-27.3.4.9.tar.gz',
      sha256: 'a9864f486e575e5e1c8e507641168bc31dbb43d7cfa8e124d5e8b67a6f6248d2',
      kind: 'hex',
    },
    'macos-arm64': {
      version: '27.3.4.9',
      url: 'https://github.com/erlef/otp_builds/releases/download/OTP-27.3.4.9/OTP-27.3.4.9-macos-arm64.tar.gz',
      sha256: '44315d70b8fe8fc87195eba5e6a29ba9d574b988749607fd13968fc3ad191e24',
      kind: 'otp-builds',
    },
    'macos-x86_64': {
      version: '27.3.4.9',
      url: 'https://github.com/erlef/otp_builds/releases/download/OTP-27.3.4.9/OTP-27.3.4.9-macos-amd64.tar.gz',
      sha256: '3e9bfb7a2647bcdb2d6b0f44b73fb7ace1651683251225e4f837683261944048',
      kind: 'otp-builds',
    },
    'windows-x86_64': {
      version: '27.3.4.9',
      url: 'https://github.com/erlang/otp/releases/download/OTP-27.3.4.9/otp_win64_27.3.4.9.exe',
      sha256: '218a5ce6c19f9fc3f053f4fb91c4744444e5aef4f9f60cc3a652e91fd03328d2',
      kind: 'nsis',
    },
  },
};

/** The commands that lay out `archive` (a downloaded {@link OtpBuild}) in `dir`, as data. */
export function otpBuildSteps(build: OtpBuild, archive: string, dir: string): InstallStep[] {
  switch (build.kind) {
    case 'hex':
      return [
        { cmd: 'tar', args: ['xzf', archive, '--strip-components=1', '-C', dir], note: `extract OTP ${build.version}` },
        { cmd: join(dir, 'Install'), args: ['-minimal', dir], note: `Install -minimal (OTP ${build.version})` },
      ];
    case 'otp-builds':
      return [{ cmd: 'tar', args: ['xzf', archive, '-C', dir], note: `extract OTP ${build.version}` }];
    case 'nsis':
      // NSIS reads /D raw (last, never quoted), and Node quotes an argument with a space, so
      // such a directory would be ignored and the installer would pick its default: refuse it.
      if (/\s/.test(dir)) throw new Error(`the NSIS installer cannot take a directory with a space: ${dir}`);
      return [{ cmd: archive, args: ['/S', `/D=${dir}`], note: `erlang.org installer for OTP ${build.version} (silent)` }];
  }
}
