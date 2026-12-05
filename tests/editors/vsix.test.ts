// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Editors (ADR 0154 § 6, BT-5323): the CANDIDATE VS Code extension, installed the way a user
// installs it, against a project with a broken .bt file, must get a diagnostic from the bundle's
// language server.
//
//  - The .vsix is the release asset resolve downloaded and sha256-verified (a payload asset, or
//    the release listing for a selector run). A channel that publishes none has nothing to
//    test: the test SKIPS with that reason; it never passes vacuously. A channel that must
//    publish one (targets.toml `[editors] vsix_required`) and did not is RED (BT-5723).
//  - @vscode/test-electron downloads a pinned VS Code (update.code.visualstudio.com), installs
//    the .vsix into a throwaway extensions dir with VS Code's own CLI, then runs
//    fixtures/vsix-host/run.cjs inside the extension host. That script only records what
//    it sees; every expectation is here.
//  - The .vsix is first-party, so this runs in the normal gate legs (not @thirdparty). Tauri
//    desktop is out of scope.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { promisify } from 'node:util';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';
import { external } from '../../lib/classify.ts';
import { expect, scaffold, test, writeSource } from '../../lib/index.ts';
import { loadTargets, requiredButMissing } from '../../lib/targets.ts';
import { REPO_ROOT, uatDir } from '../../lib/toolchain.ts';
import { locateVsix, readVsixManifest } from '../../lib/vsix.ts';

const exec = promisify(execFile);
/** Arguments for a .cmd run through the shell on Windows must survive spaces in paths. */
const q = (a: string): string => (process.platform === 'win32' ? `"${a}"` : a);

/** Pinned so a VS Code release cannot turn this red; bump deliberately. */
const VSCODE_VERSION = process.env.BEAMTALK_UAT_VSCODE_VERSION || '1.96.4';
const HOST = join(REPO_ROOT, 'fixtures', 'vsix-host');

// Same broken source the CLI contract uses (cli/build): a syntax error on the second line.
const BROKEN = 'Object subclass: Broken\n  class greet => )\n';
const BROKEN_LINE = 1; // 0-based line of the `)`
const SEVERITY_ERROR = 0; // vscode.DiagnosticSeverity.Error

interface HostResult {
  stage?: string;
  extensionId: string;
  extensionFound: boolean;
  activated: boolean;
  languageId: string | null;
  diagnostics: Array<{ message: string; severity: number; source: string | null; startLine: number; startCharacter: number }>;
  error: string | null;
}

test('the candidate .vsix, installed in VS Code, gets a diagnostic for a broken .bt file from the bundle\'s LSP', { tag: ['@vsix', '@max-otp'] }, async ({ uat }, testInfo) => {
  test.setTimeout(15 * 60_000);

  const vsix = await locateVsix(undefined, undefined, uat.toolchain.selector);
  // A channel that must publish a .vsix (targets.toml `[editors] vsix_required`) and did not is
  // red, never a skip (BT-5723): it files a Bug now, and fails the gate once this test is blocking.
  expect(requiredButMissing(vsix, loadTargets().editors.vsix_required, 'a .vsix'), 'a release that failed to publish its .vsix').toBeNull();
  // A release without a .vsix is "nothing to test", said out loud (BT-5323): never a silent pass.
  test.skip(!vsix.found, vsix.found ? '' : `no .vsix to test: ${vsix.reason}`);
  if (!vsix.found) return;

  const pkg = await readVsixManifest(vsix.path);
  testInfo.annotations.push({ type: 'vsix', description: `${vsix.name} (${pkg.id}@${pkg.version}) sha256 ${vsix.sha256} from ${vsix.tag}` });
  const sandbox = join(uat.env.root, 'vscode');
  const extensionsDir = join(sandbox, 'extensions');
  const userDataDir = join(sandbox, 'user-data');
  const resultFile = join(sandbox, 'result.json');

  await uat.step('the .vsix declares a language for .bt files', async () => {
    expect(pkg.languages, `${vsix.name} contributes no language for the .bt extension`).not.toEqual([]);
  });

  // Point the extension at the CANDIDATE bundle's language server and CLI, not whatever is on PATH
  // (the extension's `beamtalk.server.path` / `beamtalk.binary.path`; empty means auto-discovery).
  let settings: Record<string, string> = {};
  await uat.step('the .vsix declares the settings that select the bundle\'s binaries', async () => {
    // `contributes.configuration` is one section or an array of sections.
    const cfg = (pkg.raw.contributes as { configuration?: unknown } | undefined)?.configuration;
    const sections = (Array.isArray(cfg) ? cfg : cfg ? [cfg] : []) as Array<{ properties?: Record<string, unknown> }>;
    const props = Object.assign({}, ...sections.map((c) => c.properties ?? {})) as Record<string, unknown>;
    for (const key of ['beamtalk.server.path', 'beamtalk.binary.path']) expect(Object.keys(props), `${vsix.name} does not declare ${key}`).toContain(key);
    const exe = process.platform === 'win32' ? '.exe' : '';
    const bin = dirname(uat.toolchain.bin);
    settings = { 'beamtalk.server.path': join(bin, `beamtalk-lsp${exe}`), 'beamtalk.binary.path': join(bin, `beamtalk${exe}`) };
  });

  const project = await scaffold(uat, 'editor');
  const broken = await writeSource(project, 'src/broken.bt', BROKEN);

  const code = await uat.step('download VS Code ' + VSCODE_VERSION, async () => {
    // VS Code's CDN is not the candidate: a failed download is infra (BT-5723).
    return external(test.info(), 'vscode-download', () => downloadAndUnzipVSCode({ version: VSCODE_VERSION, cachePath: join(uatDir(), 'vscode-cache') }));
  }, { timeoutMs: 10 * 60_000 });

  // Linux has no display on a runner: a virtual one for this test only, stopped before teardown.
  let xvfb: Awaited<ReturnType<typeof uat.spawn>> | undefined;
  // Only Linux needs a display; the number is per process so parallel workers do not collide.
  const display = process.env.DISPLAY || `:${100 + (process.pid % 800)}`;
  try {
    if (process.platform === 'linux' && !process.env.DISPLAY) {
      await uat.step('start Xvfb', async () => {
        xvfb = await uat.spawn('Xvfb', [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { label: 'xvfb' });
        await new Promise((r) => setTimeout(r, 1500));
        expect(xvfb.exited, 'Xvfb exited immediately (is it installed?)').toBeFalsy();
      });
    }

    await uat.step('install the .vsix with VS Code\'s own CLI', async () => {
      await mkdir(extensionsDir, { recursive: true });
      const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(code, { reuseMachineInstall: false });
      const r = await exec(q(cli!), [...cliArgs, '--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--install-extension', vsix.path].map(q), {
        env: { ...uat.env.childEnv(), ...(process.platform === 'linux' ? { DISPLAY: display } : {}) },
        shell: process.platform === 'win32',
        timeout: 5 * 60_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(r.stdout + r.stderr).toMatch(/successfully installed/i);
      const listed = await exec(q(cli!), [...cliArgs, '--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--list-extensions'].map(q), {
        env: { ...uat.env.childEnv(), ...(process.platform === 'linux' ? { DISPLAY: display } : {}) },
        shell: process.platform === 'win32',
        timeout: 2 * 60_000,
      });
      expect(listed.stdout.toLowerCase()).toContain(pkg.id.toLowerCase());
    }, { timeoutMs: 8 * 60_000 });

    await uat.step('open the project in VS Code and read the diagnostics', async () => {
      // Written right before the launch, after the CLI's first touch of the user-data dir, and read
      // back: the diagnostic must come through the candidate bundle's LSP, not a PATH fallback.
      await mkdir(join(userDataDir, 'User'), { recursive: true });
      await writeFile(join(userDataDir, 'User', 'settings.json'), JSON.stringify(settings, null, 2));
      expect(JSON.parse(await readFile(join(userDataDir, 'User', 'settings.json'), 'utf8'))).toEqual(settings);
      // The bundle's bin dir (uat.env.childEnv puts it first on PATH) is what the extension's
      // language-server lookup sees, as for a user who installed the bundle.
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(uat.env.childEnv())) if (v !== undefined) env[k] = v;
      // Nothing from the runner's own BEAMTALK_/ERL_/token variables reaches the extension host.
      for (const k of Object.keys(process.env)) if (!(k in env) && process.env[k] !== undefined) env[k] = '';
      Object.assign(env, process.platform === 'linux' ? { DISPLAY: display } : {}, {
        BT_UAT_EXTENSION_ID: pkg.id,
        BT_UAT_FILE: broken,
        BT_UAT_RESULT: resultFile,
        BT_UAT_WANT_LINE: String(BROKEN_LINE),
      });
      let runError: unknown;
      // Bounded inside the step so a stall reports where the host got to (its `stage`), not just a hang guard.
      const LAUNCH_BUDGET_MS = 5 * 60_000;
      let budget: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          runTests({
            vscodeExecutablePath: code,
            extensionDevelopmentPath: HOST,
            extensionTestsPath: join(HOST, 'run.cjs'),
            extensionTestsEnv: env,
            launchArgs: [
              project,
              '--extensions-dir', extensionsDir,
              '--user-data-dir', userDataDir,
              '--disable-workspace-trust',
              '--disable-gpu',
              '--disable-updates',
              '--skip-welcome',
              '--skip-release-notes',
              ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
              // The test's HOME is a throwaway dir with no login keychain: without a mock one, Chromium
              // on macOS can block on keychain access before the extension host ever runs.
              ...(process.platform === 'darwin' ? ['--use-mock-keychain', '--password-store=basic'] : []),
            ],
          }),
          new Promise<never>((_, reject) => {
            budget = setTimeout(() => reject(new Error(`VS Code did not finish within ${LAUNCH_BUDGET_MS / 1000}s`)), LAUNCH_BUDGET_MS);
          }),
        ]);
      } catch (e) {
        runError = e;
      } finally {
        clearTimeout(budget);
      }
      if (runError && !existsSync(resultFile)) {
        throw new Error(`VS Code never ran the host script (it never wrote ${resultFile}): ${String(runError)}`);
      }
      expect(existsSync(resultFile), `VS Code never wrote ${resultFile}: ${String(runError)}`).toBe(true);
      if (runError) throw new Error(`VS Code exited abnormally (${String(runError)}); the host last reported: ${await readFile(resultFile, 'utf8')}`);
    }, { timeoutMs: 8 * 60_000 });
  } finally {
    await xvfb?.stop();
  }

  const result = JSON.parse(await readFile(resultFile, 'utf8')) as HostResult;
  await uat.step('the extension host saw a diagnostic on the broken line', async () => {
    expect(result.error, 'the extension host reported an error').toBeNull();
    expect(result.extensionFound, `${pkg.id} is not installed in VS Code`).toBe(true);
    expect(result.activated, `${pkg.id} did not activate`).toBe(true);
    expect(pkg.languages, 'the .bt file opened with a language the .vsix contributes').toContain(result.languageId);
    expect(result.diagnostics, 'no diagnostic arrived from the language server for src/broken.bt').not.toEqual([]);
    const onLine = result.diagnostics.filter((d) => d.startLine === BROKEN_LINE);
    expect(onLine, `no diagnostic on line ${BROKEN_LINE + 1} of broken.bt: ${JSON.stringify(result.diagnostics)}`).not.toEqual([]);
    expect(onLine.some((d) => d.severity === SEVERITY_ERROR), `the diagnostic on the broken line is not an error: ${JSON.stringify(onLine)}`).toBe(true);
    expect(onLine.every((d) => d.message.trim().length > 0)).toBe(true);
  });
});
