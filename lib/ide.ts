// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * The published LiveView IDE, as J7 (BT-5326, ADR 0154 § 6 J7, § 13) meets it.
 *
 *  - The archive: `beamtalk-ide-<version>-<target>.tar.gz` (nightly: `beamtalk-ide-nightly-...`),
 *    a self-contained, ERTS-embedded release. `resolve` downloads it with the other assets and
 *    verifies its sha256 against the payload (or, for a selector run, GitHub's digest or the
 *    published `.sha256`). {@link locateIde} only LOCATES it in the resolve artifact and checks the
 *    hash again, so the test never runs bytes resolve did not verify. {@link installIde} extracts it
 *    the way a user does; {@link startIdeServer} runs its documented `bin/server <workspace-id>`,
 *    which finds the workspace's node and cookie under the (isolated) HOME.
 *  - The candidate image (Linux): `ghcr.io/jamesc/beamtalk-ide@<ide_image digest>` from the
 *    payload, run with `--network host` against the same installed workspace, loopback-only and
 *    without OIDC (`BT_ATTACH_BIND_IP=127.0.0.1`), as docs/deployment/remote-liveview-ide.md says.
 *  - The browser: Playwright drives the page. {@link openStart} opens the start page and finds out
 *    which screens the IDE has: the new ones ({@link NextIdePage}, from 0.12 on) or only the old ones
 *    ({@link IdePage}, up to 0.11.x). Both only LOCATE things and read what a user sees; every
 *    expectation of what the IDE shows is in the test.
 *
 * A channel that publishes no IDE archive or image (edge), or a selector run, which has no image, has nothing
 * to test: the locate functions say so and the test skips with that reason, never passing vacuously.
 * A channel that MUST publish the target's archive (targets.toml `ide_required`) and did not is red,
 * never a skip (BT-5723).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import { Manifest, type Channel, type TargetName } from '../schemas/index.ts';
import { sha256File } from './hash.ts';
import type { Uat } from './index.ts';
import { artifactDir } from './install.ts';
import { sleep, type Proc } from './proc.ts';
import { isIdeArchive, parseIdeArchiveName } from './resolve.ts';
import { extractArchive } from './toolchain.ts';
import { releasedSince } from './version.ts';

export { isIdeArchive, parseIdeArchiveName };

/** The repository the candidate image is published to (ADR 0154 § 10). Only its digest comes from the payload. */
export const IDE_IMAGE_REPO = 'ghcr.io/jamesc/beamtalk-ide';

export type IdeLocation =
  | { found: true; path: string; name: string; label: string; sha256: string; tag: string }
  /** `channel`: the channel of the toolchain's own release that has none, when there is one to ask. */
  | { found: false; reason: string; channel?: Channel };

/**
 * The resolve artifact's manifest for the toolchain under test (`selector`: ToolchainInfo.selector),
 * or why there is none. A `local:` toolchain has no release assets: an artifact left in `.uat` by an
 * earlier run belongs to another build, so it is never used. Any other selector must be the
 * artifact's own tag (the toolchain was installed from it).
 */
async function manifestFor(dir: string, selector: string | undefined, byHand: string): Promise<{ manifest: Manifest } | { reason: string }> {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) return { reason: `no resolve artifact at ${dir} (a local: selector has no release assets); set ${byHand} to test by hand` };
  const manifest = Manifest.parse(JSON.parse(await readFile(file, 'utf8')));
  if (selector?.startsWith('local:')) {
    return { reason: `the toolchain under test is ${selector}, and the resolve artifact at ${dir} is ${manifest.tag}, another build; set ${byHand} to test by hand` };
  }
  if (selector && selector !== manifest.tag) {
    throw new Error(`the resolve artifact at ${dir} is ${manifest.tag}, but the toolchain under test is ${selector}: re-run npm run install-toolchain`);
  }
  return { manifest };
}

/** The IDE archive for `target` in the resolve artifact, hash re-checked; or why there is none. */
export async function locateIde(
  target: TargetName,
  dir: string = artifactDir(),
  override = process.env.BEAMTALK_UAT_IDE_ARCHIVE,
  toolchainSelector?: string,
): Promise<IdeLocation> {
  if (override) {
    if (!existsSync(override)) throw new Error(`BEAMTALK_UAT_IDE_ARCHIVE points at ${override}, which does not exist`);
    const name = override.split(/[\\/]/).pop()!;
    const parsed = parseIdeArchiveName(name);
    if (!parsed) throw new Error(`BEAMTALK_UAT_IDE_ARCHIVE: ${name} is not a LiveView IDE archive name (beamtalk-ide-<version>-<target>.tar.gz)`);
    if (parsed.target !== target) throw new Error(`BEAMTALK_UAT_IDE_ARCHIVE: ${name} is built for ${parsed.target}, not ${target}`);
    const { sha256 } = await sha256File(override);
    return { found: true, path: override, name, label: parsed.label, sha256, tag: 'local' };
  }
  const m = await manifestFor(dir, toolchainSelector, 'BEAMTALK_UAT_IDE_ARCHIVE=<path>');
  if ('reason' in m) return { found: false, reason: m.reason };
  const { manifest } = m;
  const names = Object.keys(manifest.assets).filter((n) => parseIdeArchiveName(n)?.target === target);
  if (names.length === 0) {
    return {
      found: false,
      channel: manifest.channel,
      reason: `${manifest.channel} release ${manifest.tag} publishes no LiveView IDE archive for ${target} (assets: ${Object.keys(manifest.assets).join(', ') || 'none'})`,
    };
  }
  if (names.length > 1) throw new Error(`release ${manifest.tag} lists several LiveView IDE archives for ${target} (${names.join(', ')}); J7 expects one`);
  const name = names[0]!;
  const path = join(dir, 'assets', name);
  const want = manifest.assets[name]!.sha256;
  const got = (await sha256File(path)).sha256;
  if (got !== want) throw new Error(`artifact corrupted: ${name} sha256 ${got} != manifest ${want}`);
  return { found: true, path, name, label: parseIdeArchiveName(name)!.label, sha256: got, tag: manifest.tag };
}

/** The archive's single top-level directory, which must be `beamtalk-ide-<label>/`. */
export function ideRootIn(entries: Array<{ name: string; dir: boolean }>, label: string): string {
  const want = `beamtalk-ide-${label}`;
  if (entries.length !== 1 || !entries[0]!.dir) {
    throw new Error(`unexpected layout in the IDE archive: ${entries.map((e) => e.name).join(', ') || '(empty)'}; expected one top-level ${want}/`);
  }
  if (entries[0]!.name !== want) throw new Error(`the IDE archive holds ${entries[0]!.name}/; expected one top-level ${want}/`);
  return want;
}

export interface IdeInstall {
  /** The extracted release root, `<dest>/beamtalk-ide-<label>`. */
  root: string;
  /** `bin/server`, the documented launcher. */
  server: string;
}

/** Extract the archive into `dest` as a user does, and check it is the documented layout. */
export async function installIde(loc: { path: string; label: string }, dest: string): Promise<IdeInstall> {
  await rm(dest, { recursive: true, force: true });
  await extractArchive(loc.path, dest);
  const entries = (await readdir(dest, { withFileTypes: true })).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  const root = join(dest, ideRootIn(entries, loc.label));
  const server = join(root, 'bin', 'server');
  if (!existsSync(server)) throw new Error(`the IDE archive has no bin/server under ${root}: the documented launcher is missing`);
  return { root, server };
}

/** `ghcr.io/jamesc/beamtalk-ide@sha256:<digest>`: the payload's digest, never its repository. */
export function candidateImageRef(ideImage: string): string {
  const m = /@sha256:([0-9a-f]{64})$/.exec(ideImage);
  if (!m) throw new Error(`ide_image ${JSON.stringify(ideImage)} has no sha256 digest`);
  return `${IDE_IMAGE_REPO}@sha256:${m[1]}`;
}

export type IdeImageLocation = { found: true; image: string; tag: string } | { found: false; reason: string };

/** The candidate image of this run (the payload's `ide_image`), or why there is none. */
export async function locateIdeImage(
  dir: string = artifactDir(),
  override = process.env.BEAMTALK_UAT_IDE_IMAGE,
  toolchainSelector?: string,
): Promise<IdeImageLocation> {
  if (override) return { found: true, image: candidateImageRef(override), tag: 'local' };
  const m = await manifestFor(dir, toolchainSelector, `BEAMTALK_UAT_IDE_IMAGE=${IDE_IMAGE_REPO}@sha256:<digest>`);
  if ('reason' in m) return { found: false, reason: m.reason };
  const { manifest } = m;
  if (!manifest.ide_image) {
    return { found: false, reason: `${manifest.channel} ${manifest.tag} carries no ide_image (only the dispatch of a nightly or a release candidate whose image was pushed does)` };
  }
  return { found: true, image: candidateImageRef(manifest.ide_image), tag: manifest.tag };
}

/** The `Node:` line of `beamtalk workspace status <id>`. */
export function workspaceNodeFromStatus(text: string): string {
  const m = /^Node:\s+(\S+)\s*$/m.exec(text);
  if (!m) throw new Error(`workspace status printed no Node: line:\n${text}`);
  return m[1]!;
}

/** The workspace's metadata file, where bin/server reads the node name (BtAttach.BeamtalkHome). */
export function workspaceMetadataFile(uat: Uat, id: string): string {
  return join(uat.env.home, '.beamtalk', 'workspaces', id, 'metadata.json');
}

/** Does the workspace's metadata.json name its node yet? (False while it is absent or partial.) */
export async function metadataNamesNode(uat: Uat, id: string): Promise<boolean> {
  try {
    const m = JSON.parse(await readFile(workspaceMetadataFile(uat, id), 'utf8')) as { node_name?: unknown };
    return typeof m.node_name === 'string' && m.node_name.length > 0;
  } catch {
    return false;
  }
}

/** The workspace's cookie file, as bin/server and the deployment doc read it. */
export function workspaceCookieFile(uat: Uat, id: string): string {
  return join(uat.env.home, '.beamtalk', 'workspaces', id, 'cookie');
}

export interface RunningIde {
  /** Where a user opens it. `localhost`, as the IDE advertises (its origin check expects it). */
  url: string;
  stop(): Promise<void>;
}

/** The IDE's boot banner names the URL it serves. */
const BANNER = /Access BtAttachWeb\.Endpoint at (http:\/\/localhost:\d+)/;

/**
 * `bin/server <workspace-id>` from the archive, zero-config (no SECRET_KEY_BASE: it generates
 * one). The test's isolated HOME is where it finds the workspace. Returns once it serves.
 */
export async function startIdeServer(uat: Uat, ide: IdeInstall, workspaceId: string, timeoutMs = 90_000): Promise<RunningIde & { proc: Proc }> {
  const deadline = Date.now() + timeoutMs;
  const port = await uat.env.port();
  const proc = await uat.spawn(ide.server, [workspaceId], { cwd: ide.root, env: { PORT: String(port) }, label: 'ide-server' });
  try {
    const m = await proc.waitForOutput(BANNER, timeoutMs);
    await proc.waitForPort(port, '127.0.0.1', Math.max(1_000, deadline - Date.now()));
    return { url: `${m[1]}/`, proc, stop: () => proc.stop() };
  } catch (e) {
    // The caller never gets a handle to stop: stop it here, so a failed start leaves nothing.
    await proc.stop();
    throw e;
  }
}

/** `docker <args>` through the test's transcript. */
export async function docker(uat: Uat, args: string[], timeoutMs = 60_000) {
  return uat.run('docker', args, { timeoutMs });
}

/** The IDE container's name for this test (attributable, and known before it starts, for cleanup). */
export const ideContainerName = (uat: Uat): string => `${uat.env.id}-j7-ide`;

/**
 * The image's env file lines. Under `uat.privateEpmdForAll()` the container (`--network host`,
 * so its node talks to the host's epmd) gets the test's private epmd port, so it finds the
 * workspace where the workspace registered (BT-5627). Not a secret, unlike the cookie.
 */
export function ideImageEnvLines(opts: { secretKeyBase: string; port: number; node: string; cookie: string; epmdPort?: string }): string[] {
  return [
    `SECRET_KEY_BASE=${opts.secretKeyBase}`,
    `PORT=${opts.port}`,
    'BT_ATTACH_BIND_IP=127.0.0.1',
    `BT_WORKSPACE_NODE=${opts.node}`,
    `BT_WORKSPACE_COOKIE=${opts.cookie}`,
    ...(opts.epmdPort === undefined ? [] : [`ERL_EPMD_PORT=${opts.epmdPort}`]),
  ];
}

/**
 * The candidate image against the installed workspace on this host: `--network host` so the
 * distribution link stays on loopback, bound to 127.0.0.1 with no OIDC, nothing published.
 * The cookie goes in through an env file, never argv (it is a secret; argv shows in `ps`).
 */
export async function startIdeImage(
  uat: Uat,
  image: string,
  ws: { node: string; cookie: string },
  timeoutMs = 90_000,
): Promise<RunningIde & { name: string }> {
  const port = await uat.env.port();
  const name = ideContainerName(uat);
  const envFile = join(uat.env.tmp, 'ide.env');
  await writeFile(
    envFile,
    ideImageEnvLines({
      secretKeyBase: randomBytes(48).toString('base64'),
      port,
      node: ws.node,
      cookie: ws.cookie,
      epmdPort: uat.env.childDefault('ERL_EPMD_PORT'),
    }).join('\n') + '\n',
    { mode: 0o600 },
  );
  // No --rm: a container that exits at boot keeps its logs for the error; stop() removes it.
  const r = await docker(uat, ['run', '-d', '--name', name, '--network', 'host', '--env-file', envFile, image]);
  const stop = async () => {
    await docker(uat, ['rm', '-f', name], 60_000);
  };
  if (r.code !== 0) {
    await stop();
    throw new Error(`docker run ${image} failed (${r.code}):\n${r.stdout}${r.stderr}`);
  }
  const deadline = Date.now() + timeoutMs;
  let logs = '';
  for (;;) {
    const l = await docker(uat, ['logs', name], 15_000);
    logs = l.stdout + l.stderr;
    const m = BANNER.exec(logs);
    if (m) return { url: `http://localhost:${port}/`, name, stop };
    const st = await docker(uat, ['inspect', '-f', '{{.State.Running}}', name], 15_000);
    if (st.code !== 0 || st.stdout.trim() !== 'true') {
      await stop();
      throw new Error(`the IDE container exited before serving:\n${logs.slice(-3000)}`);
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`the IDE container did not serve within ${timeoutMs}ms:\n${logs.slice(-3000)}`);
    }
    await sleep(500);
  }
}

/**
 * A browser for the page. `BEAMTALK_UAT_CHROMIUM` names a Chromium binary; otherwise the
 * runner's installed Google Chrome (GitHub's ubuntu and macOS images ship it), as a user has.
 */
export async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.BEAMTALK_UAT_CHROMIUM;
  return executablePath ? chromium.launch({ executablePath }) : chromium.launch({ channel: 'chrome' });
}

/** The first release whose start page is the new screens (BT-7339, ADR 0169 of jamesc/beamtalk). */
const NEW_START_SINCE = '0.12.0';

/** Where the start page of an IDE with the new screens leads. */
const NEW_START = '/next';

/**
 * Which screens an IDE has, by what it says itself: the address its start page led to, and the
 * release it reports. The new start page decides. Without it the IDE must be of a release from
 * before there was one: from 0.12 on a missing new start page is a defect, never a reason to
 * drive the old screens (BT-7459).
 */
export function screensOf(startPath: string, version: string): 'new' | 'old' {
  if (startPath === NEW_START) return 'new';
  if (releasedSince(version, NEW_START_SINCE)) {
    throw new Error(`the IDE of ${version} opens at ${startPath}, not at its new start page ${NEW_START}`);
  }
  return 'old';
}

/** The release that the IDE at `url` reports on `/readiness`: that of the workspace it is attached to. */
async function reportedVersion(tab: Page, url: string): Promise<string> {
  const r = await tab.request.get(new URL('/readiness', url).href);
  const body = await r.text();
  if (!r.ok()) throw new Error(`the IDE's /readiness answered ${r.status()}: ${body}`);
  const version = (JSON.parse(body) as { version?: { runtime_version?: unknown } }).version?.runtime_version;
  if (typeof version !== 'string') throw new Error(`the IDE's /readiness names no runtime_version: ${body}`);
  return version;
}

/** Go to `url` and wait until LiveView marks its root: before the socket joins nothing on the page is live. */
async function gotoLive(tab: Page, url: string, timeoutMs: number): Promise<void> {
  await tab.goto(url);
  await tab.locator('[data-phx-main].phx-connected').waitFor({ timeout: timeoutMs });
}

/** Open the IDE's start page in `tab`, as a user does, and return the screens it has. */
export async function openStart(tab: Page, url: string, timeoutMs = 30_000): Promise<IdePage | NextIdePage> {
  await gotoLive(tab, url, timeoutMs);
  const path = new URL(tab.url()).pathname;
  // Only an IDE that did not lead to the new start page has to say how old it is.
  const version = path === NEW_START ? '' : await reportedVersion(tab, url);
  return screensOf(path, version) === 'new' ? new NextIdePage(tab) : new IdePage(tab);
}

/** Replace an editor's whole text, as a user selecting all and typing over it. */
async function typeOver(tab: Page, editor: Locator, source: string): Promise<void> {
  await editor.click();
  await tab.keyboard.press('ControlOrMeta+a');
  // insertText, not type: the editor's auto-indent and bracket closing would rewrite keystrokes.
  await tab.keyboard.insertText(source);
}

/**
 * The IDE's new screens (the start page from 0.12 on), as a user sees them. The same operations
 * as {@link IdePage} under the same names, so that the test asks both for the same things.
 */
export class NextIdePage {
  constructor(readonly page: Page) {}

  /** Open the start page. */
  async open(url: string, timeoutMs = 30_000): Promise<void> {
    await gotoLive(this.page, url, timeoutMs);
  }

  /** Run `expr` in the Workspace panel and return the result as displayed (an error's text, if it failed). */
  async evalInRepl(expr: string, timeoutMs = 30_000): Promise<string> {
    const panel = this.page.getByRole('region', { name: 'Workspace', exact: true });
    const box = panel.getByRole('textbox', { name: /^Code to run\b/ });
    // The server empties the box after a run: what is typed before that would be lost.
    await box.locator('.cm-placeholder').waitFor({ timeout: timeoutMs });
    const entries = panel.getByRole('log').locator('.entry');
    const before = await entries.count();
    await box.click();
    await this.page.keyboard.insertText(expr);
    // The box's own "Control-Enter runs": Enter alone would first take an offered completion.
    await this.page.keyboard.press('Control+Enter');
    const result = entries.nth(before).locator('.value, .bad').first();
    await result.waitFor({ timeout: timeoutMs });
    return (await result.innerText()).replace(/^\s*→\s*/, '').trim();
  }

  /** Show the classes: the Code view, where the project's package is open. */
  async showProjectClasses(): Promise<void> {
    await this.page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Code', exact: true }).click();
  }

  /** A class in the list, in the group of the project's own package (`j7app`), not of another one or *Recent*. */
  classEntry(name: string): Locator {
    return this.page
      .getByRole('navigation', { name: 'Classes' })
      .locator('.group')
      .filter({ has: this.page.getByRole('link', { name: /^Package j7app\b/ }) })
      .getByRole('link', { name, exact: true });
  }

  /** Open `cls`'s method `selector` on `side` and edit it; returns the editor's text box. */
  async openMethod(cls: string, side: 'instance' | 'class', selector: string): Promise<Locator> {
    await this.classEntry(cls).click();
    const main = this.page.getByRole('main');
    await main.getByRole('heading', { level: 1, name: cls, exact: true }).waitFor();
    const name = side === 'class' ? `class ${selector}` : selector;
    await main.getByRole('link', { name, exact: true, expanded: false }).click();
    await main.getByRole('link', { name, exact: true, expanded: true }).waitFor();
    const method = main.locator('#open-method');
    await method.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = method.getByRole('textbox');
    await editor.waitFor();
    return editor;
  }

  /** Replace the method editor's whole text. */
  async replaceSource(editor: Locator, source: string): Promise<void> {
    await typeOver(this.page, editor, source);
  }

  /** The editor's Accept button (⌘S), which compiles the method into the workspace. */
  async compile(): Promise<void> {
    await this.page.locator('#open-method').getByRole('button', { name: /^Accept\b/ }).click();
  }
}

/**
 * The IDE's old screens, which are all that an IDE up to 0.11.x starts with, as a user sees them.
 * Locators prefer roles, labels and titles; the few ids used are the editors' own (the CodeMirror
 * hosts), which have no accessible name.
 */
export class IdePage {
  constructor(readonly page: Page) {}

  /** Open the start page. */
  async open(url: string, timeoutMs = 30_000): Promise<void> {
    await gotoLive(this.page, url, timeoutMs);
  }

  /** The header's attach status, e.g. `attached beamtalk_workspace_<id>@localhost · ...`. */
  attachStatus(): Locator {
    return this.page.getByText(/^attached$/).first().locator('xpath=..');
  }

  /** Evaluate `expr` in the IDE's REPL tab and return the result as displayed. */
  async evalInRepl(expr: string, timeoutMs = 30_000): Promise<string> {
    await this.page.getByRole('tab', { name: 'REPL', exact: true }).click();
    const entries = this.page.locator('#repl-scrollback > *');
    const before = await entries.count();
    await this.page.locator('[aria-placeholder="Evaluate an expression…"]').click();
    await this.page.keyboard.insertText(expr);
    await this.page.keyboard.press('Enter');
    const entry = entries.nth(before);
    const result = entry.locator('.repl-res');
    await result.waitFor({ timeout: timeoutMs });
    const value = entry.locator('.repl-val');
    if (await value.count()) return (await value.innerText()).trim();
    return (await result.innerText()).replace(/^\s*→\s*/, '').replace(/\s*Inspect\s*$/, '').trim();
  }

  /** Show only the project's classes in the System Browser. */
  async showProjectClasses(): Promise<void> {
    await this.page.getByRole('combobox', { name: 'Class source filter' }).selectOption('Proj');
  }

  /** A class in the System Browser's class tree. */
  classEntry(name: string): Locator {
    return this.page.getByTitle(name, { exact: true });
  }

  /** Open `cls`'s method `selector` on `side` in the method editor; returns the editor's text box. */
  async openMethod(cls: string, side: 'instance' | 'class', selector: string): Promise<Locator> {
    await this.classEntry(cls).click();
    await this.page.getByRole('tab', { name: side, exact: true }).click();
    await this.page.getByTitle(selector, { exact: true }).click();
    const editor = this.page.locator(`[id^="method-editor-cm-method:${cls}:${side}:${selector}"] [role="textbox"]`);
    await editor.waitFor();
    return editor;
  }

  /** Replace the method editor's whole text, as a user selecting all and typing over it. */
  async replaceSource(editor: Locator, source: string): Promise<void> {
    await typeOver(this.page, editor, source);
  }

  /** The editor's Compile button (⌘S). */
  async compile(): Promise<void> {
    await this.page.getByRole('button', { name: /^Compile\b/ }).click();
  }
}
