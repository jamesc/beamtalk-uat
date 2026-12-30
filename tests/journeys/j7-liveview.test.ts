// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J7 LiveView IDE (ADR 0154 § 6 J7, § 13; BT-5326): the PUBLISHED IDE against the published
// bundle of the same release, the way a user meets it.
//
//  - The IDE archive (`beamtalk-ide-<version>-<target>.tar.gz`) is the release asset resolve
//    downloaded and sha256-verified (lib/ide.ts). The installed bundle builds an application
//    project and starts its workspace (`beamtalk run .`, which loads the project's classes, as
//    the CLI's own hint says); the archive's documented `bin/server <workspace-id>` attaches to
//    it, zero-config, on loopback.
//  - Playwright, as a user: the page loads and is attached to that workspace; an expression
//    evaluates in the IDE; its list of classes has the project's class; a method edited and
//    compiled in the IDE is what the workspace runs, checked through the CLI
//    (`beamtalk run --workspace <id> Greeter run`), not through the IDE that made the change.
//  - Two sets of screens (BT-7459): an IDE whose start page is the new one (from 0.12 on) is driven
//    there and nowhere else; an IDE up to 0.11.x has the REPL tab and the System Browser, which the
//    tests' names still say (graduation counts by name). The IDE itself says which it is
//    (`openStart`), and one of 0.12 or later without the new start page is RED.
//  - Linux, a nightly (since 2026-12-27, BT-7006) or a release candidate: the same journey with the CANDIDATE image
//    `ghcr.io/jamesc/beamtalk-ide@<ide_image digest>` (ghcr is public: no secret) run with
//    `--network host` against the installed workspace, loopback-only and without OIDC.
//  - A channel that publishes no IDE archive or image (edge) has nothing to test:
//    the test SKIPS with that reason, never passing vacuously. A channel that MUST publish this
//    target's archive (targets.toml `ide_required`) and did not is RED (BT-5723), never a skip: it
//    files a Bug now, and fails the gate once the test is blocking. Windows has no IDE host build (ADR 0091;
//    targets.toml excludes it). The image is optional even on a release (a payload carries
//    `ide_image` only when an image was pushed, ADR § 3), so its test keeps its skip.
//
// Since BT-5396 a workspace node honours `ERL_EPMD_PORT`, so each test runs every child on its
// own epmd (`uat.privateEpmdForAll()`, BT-5627): the installed workspace, `bin/server` (a child
// of the test) and, via its env file, the image. Each test checks its workspace registered
// there and not on the shared epmd, stops its own workspace and checks that nothing of ITS
// workspace is left (ownWorkspaceIds + remainingWorkspaceProcs, which look on both epmds). The IDE and the image are first-party: this runs in normal legs.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from '@playwright/test';
import {
  candidateImageRef,
  docker,
  ideContainerName,
  IdePage,
  installIde,
  launchBrowser,
  locateIde,
  metadataNamesNode,
  locateIdeImage,
  NextIdePage,
  openStart,
  startIdeImage,
  startIdeServer,
  workspaceCookieFile,
  workspaceNodeFromStatus,
  type RunningIde,
} from '../../lib/ide.ts';
import { workspaceRegistrations } from '../../lib/project.ts';
import { externalFailure, looksLikeNetworkFailure } from '../../lib/classify.ts';
import { expect, ownWorkspaceIds, remainingWorkspaceProcs, scaffold, test, writeSource, type Uat } from '../../lib/index.ts';
import { hostTarget, loadTargets, requiredButMissing } from '../../lib/targets.ts';

const TAGS = ['@max-otp', '@j7'];
const SLOW = { timeoutMs: 180_000 };
const NO_IDE_HOST = 'no IDE host build (ADR 0091)';

/** Red, not a skip, when this channel must publish the host's IDE archive and did not (BT-5723). */
function expectIdePublished(loc: Awaited<ReturnType<typeof locateIde>>): void {
  const required = loadTargets().targets[hostTarget()]?.ide_required ?? [];
  expect(requiredButMissing(loc, required, `the ${hostTarget()} LiveView IDE archive`), 'a release that failed to publish its IDE archive').toBeNull();
}

// The class J7 browses and edits. An instance method (`greeting`) and a class-side one (`motto`),
// each printed by a class-side entry point the CLI can call in the running workspace.
const GREETER = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Greeter: the class J7 edits from the LiveView IDE.
Value subclass: Greeter

  /// The greeting.
  greeting -> String => "j7-before"

  /// The motto.
  class motto -> String => "j7-class-before"

  /// Prints the greeting, for \`beamtalk run --workspace\`.
  class run => Console printLine: self new greeting

  /// Prints the motto, for \`beamtalk run --workspace\`.
  class printMotto => Console printLine: self motto
`;

interface Workspace {
  dir: string;
  id: string;
}

/** An application project with Greeter, started as a workspace by the installed bundle. */
async function startWorkspace(uat: Uat): Promise<Workspace> {
  await uat.privateEpmdForAll(); // just before the first node, `run .` (lib/node.ts)
  const dir = await scaffold(uat, 'j7app', { app: true });
  await writeSource(dir, 'src/greeter.bt', GREETER);
  return uat.step('beamtalk run . starts the project\'s workspace with its classes loaded', async () => {
    const r = await uat.bt(['run', '.'], { cwd: dir, timeoutMs: 170_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const ids = await ownWorkspaceIds(uat, dir);
    expect(ids, 'workspace list --project names exactly one workspace for the project').toHaveLength(1);
    return { dir, id: ids[0]! };
  }, SLOW).then(async (ws) => {
    // Hard checks (the node must be where the IDE looks): a failure stops the workspace here,
    // as the caller's `finally` never gets the handle.
    try {
      await uat.step('the workspace node registered on this test\'s private epmd, not the shared one (BT-5396)', async () => {
        const own = `beamtalk_workspace_${ws.id}`;
        // `run .` can return before the node registers: wait for the private registration.
        await expect
          .poll(async () => (await workspaceRegistrations(uat, [ws.id])).private, { timeout: 30_000, message: `${own} never registered on the private epmd` })
          .toEqual([expect.stringContaining(own)]);
        expect((await workspaceRegistrations(uat, [ws.id])).shared, 'registered on the shared epmd').toEqual([]);
      }, { timeoutMs: 60_000 });
    } catch (e) {
      await stopWorkspace(uat, ws).catch(() => {});
      throw e;
    }
    return ws;
  });
}

/**
 * Wait until the workspace's metadata names its node, which is what `bin/server <id>` reads.
 * `beamtalk run .` (and `workspace create --background`) return about 2s before it is written,
 * and bin/server started in that window exits with "Could not read node_name" (BT-5422). That
 * race is asserted on its own by the `straight after` test below, which stays red until it is
 * fixed; the other journeys wait here so that eval, browsing and editing are still checked.
 */
async function untilNodeRecorded(uat: Uat, ws: Workspace): Promise<void> {
  await uat.step('the workspace\'s metadata names its node (what bin/server reads)', async () => {
    await expect.poll(() => metadataNamesNode(uat, ws.id), { timeout: 30_000, message: `~/.beamtalk/workspaces/${ws.id}/metadata.json never named the node` }).toBe(true);
  });
}

/** `beamtalk run --workspace <id> Greeter <selector>`: what the running workspace answers. */
async function workspaceSays(uat: Uat, ws: Workspace, selector: string): Promise<string> {
  const r = await uat.bt(['run', '--workspace', ws.id, 'Greeter', selector], { cwd: ws.dir, timeoutMs: 60_000 });
  expect(r.code, r.stdout + r.stderr).toBe(0);
  return r.stdout;
}

/** Stop the workspace (as a user does) and return what is left of it. Best effort: call in `finally`. */
async function stopWorkspace(uat: Uat, ws: Workspace) {
  const stop = await uat.bt(['workspace', 'stop', ws.id], { cwd: ws.dir, timeoutMs: 45_000 });
  return { stop, left: await remainingWorkspaceProcs(uat, 15, [ws.id]) };
}

/** Open the IDE's start page in a new tab of `browser` and say in the report which screens it has. */
async function openIde(browser: Browser, ide: RunningIde): Promise<IdePage | NextIdePage> {
  const page = await openStart(await browser.newPage({ viewport: { width: 1600, height: 1000 } }), ide.url);
  const screens = page instanceof NextIdePage ? 'the new ones, from the start page on' : 'the old ones: this IDE has no new start page (up to 0.11.x)';
  test.info().annotations.push({ type: 'ide-screens', description: screens });
  return page;
}

/** The page is attached to `ws`, and not to another workspace. */
async function expectAttached(page: IdePage | NextIdePage, ws: Workspace): Promise<void> {
  if (page instanceof NextIdePage) {
    // The new screens don't write the node's name anywhere, so the node that evaluates says it.
    expect(await page.evalInRepl('(Erlang erlang) node'), 'the node that evaluates what is run in the IDE')
      .toMatch(new RegExp(`^#'beamtalk_workspace_${ws.id}@[^']+'$`));
    return;
  }
  await expect(page.attachStatus()).toContainText(`beamtalk_workspace_${ws.id}@`);
}

/**
 * Open the IDE's start page at `ide.url`; check that it is attached to `ws`, that eval
 * round-trips, and that the project's classes are listed. Returns the page for the edit steps.
 */
async function openAttached(uat: Uat, browser: Browser, ide: RunningIde, ws: Workspace): Promise<IdePage | NextIdePage> {
  const page = await uat.step('the start page is live and shows the project\'s class', async () => {
    const page = await openIde(browser, ide);
    if (!(page instanceof NextIdePage)) return page;
    await expect(page.page, 'the start page is the new one').toHaveURL(/\/next$/);
    await page.classEntry('Greeter').click();
    await expect(page.page.getByRole('heading', { level: 1, name: 'Greeter' })).toBeVisible();
    // The method's name comes from the workspace, so the page is attached and not only drawn.
    await expect(page.page.getByRole('main').getByText('greeting', { exact: true })).toBeVisible();
    return page;
  });

  await uat.step('the page loads and is attached to the workspace', async () => {
    await page.open(ide.url);
    await expect(page.page).toHaveTitle(/Beamtalk/);
    await expectAttached(page, ws);
  });

  await uat.step('eval round-trips: an expression and the project\'s class evaluate in the IDE', async () => {
    expect(await page.evalInRepl('123456 + 654321')).toBe('777777');
    expect(await page.evalInRepl('Greeter new greeting'), 'the IDE evaluates in the project\'s workspace').toBe('"j7-before"');
  });

  await uat.step('the IDE lists the project\'s classes', async () => {
    await page.showProjectClasses();
    await expect(page.classEntry('Greeter')).toBeVisible();
    await expect(page.classEntry('Main'), 'the scaffolded entry point is a project class too').toBeVisible();
  });
  return page;
}

/** The instance-method journey; the archive and image tests share it. */
async function editInstanceMethod(uat: Uat, page: IdePage | NextIdePage, ws: Workspace): Promise<void> {
  await uat.step('edit Greeter>>greeting in the IDE and compile it', async () => {
    const editor = await page.openMethod('Greeter', 'instance', 'greeting');
    await expect(editor, 'the method editor shows the method\'s source').toContainText('"j7-before"');
    await page.replaceSource(editor, '/// The greeting.\ngreeting -> String => "j7-after"');
    await page.compile();
  });

  await uat.step('the workspace runs the edited method (checked through the CLI)', async () => {
    await expect
      .poll(() => workspaceSays(uat, ws, 'run'), { timeout: 30_000, message: 'beamtalk run --workspace <id> Greeter run after the IDE compiled the edit' })
      .toMatch(/^j7-after\r?$/m);
  }, { timeoutMs: 90_000 });
}

test('J7: the published IDE archive attaches to a workspace of the same release; eval, the System Browser and a method edited in the IDE are live in the workspace', { tag: TAGS }, async ({ uat }) => {
  test.skip(process.platform === 'win32', NO_IDE_HOST);
  test.setTimeout(10 * 60_000);
  const loc = await locateIde(hostTarget(), undefined, undefined, uat.toolchain.selector);
  expectIdePublished(loc);
  test.skip(!loc.found, loc.found ? '' : `no LiveView IDE archive to test: ${loc.reason}`);
  if (!loc.found) return;
  test.info().annotations.push({ type: 'ide', description: `${loc.name} sha256 ${loc.sha256} from ${loc.tag}` });

  const install = await uat.step(`install ${loc.name}`, () => installIde(loc, join(uat.env.root, 'ide')), { timeoutMs: 120_000 });
  const ws = await startWorkspace(uat);
  let ide: Awaited<ReturnType<typeof startIdeServer>> | undefined;
  let browser: Browser | undefined;
  let done = false;
  try {
    await uat.step('before the IDE: the workspace runs the method as written', async () => {
      expect(await workspaceSays(uat, ws, 'run')).toMatch(/^j7-before\r?$/m);
    }, { timeoutMs: 90_000 });

    await untilNodeRecorded(uat, ws);
    ide = await uat.step('bin/server <workspace-id> serves the IDE on localhost', () => startIdeServer(uat, install, ws.id), { timeoutMs: 120_000 });
    browser = await uat.step('launch the browser', () => launchBrowser());
    const page = await openAttached(uat, browser, ide, ws);
    await editInstanceMethod(uat, page, ws);

    await uat.step('the edit lives in the workspace image; the source on disk is unchanged until the IDE saves it', async () => {
      expect(await readFile(join(ws.dir, 'src', 'greeter.bt'), 'utf8')).toBe(GREETER);
    });
    done = true;
  } finally {
    // Independent: a crashed or throwing browser must not skip stopping the IDE (and what follows).
    await browser?.close().catch(() => {});
    await ide?.stop().catch(() => {});
    const { stop, left } = await uat.step('workspace stop', () => stopWorkspace(uat, ws), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace or the IDE running').toEqual({ procs: [], names: [] });
    }
  }
});

// Red until BT-5421: the IDE compiles a class-side edit onto the instance side.
test('J7: a class-side method edited and compiled in the published IDE is live on the class side of the workspace', { tag: TAGS }, async ({ uat }) => {
  test.skip(process.platform === 'win32', NO_IDE_HOST);
  test.setTimeout(10 * 60_000);
  const loc = await locateIde(hostTarget(), undefined, undefined, uat.toolchain.selector);
  expectIdePublished(loc);
  test.skip(!loc.found, loc.found ? '' : `no LiveView IDE archive to test: ${loc.reason}`);
  if (!loc.found) return;

  const install = await uat.step(`install ${loc.name}`, () => installIde(loc, join(uat.env.root, 'ide')), { timeoutMs: 120_000 });
  const ws = await startWorkspace(uat);
  let ide: Awaited<ReturnType<typeof startIdeServer>> | undefined;
  let browser: Browser | undefined;
  let done = false;
  try {
    await untilNodeRecorded(uat, ws);
    ide = await uat.step('bin/server <workspace-id> serves the IDE on localhost', () => startIdeServer(uat, install, ws.id), { timeoutMs: 120_000 });
    browser = await uat.step('launch the browser', () => launchBrowser());
    const tabs = browser;
    const page = await uat.step('the page loads and is attached to the workspace', async () => {
      const page = await openIde(tabs, ide!);
      await expectAttached(page, ws);
      await page.showProjectClasses();
      return page;
    });

    await uat.step('edit Greeter class>>motto in the IDE and compile it', async () => {
      const editor = await page.openMethod('Greeter', 'class', 'motto');
      await expect(editor, 'the class-side editor shows the class-side source').toContainText('class motto');
      await page.replaceSource(editor, '/// The motto.\nclass motto -> String => "j7-class-after"');
      await page.compile();
    });

    await uat.step('the workspace runs the edited class-side method (checked through the CLI)', async () => {
      await expect
        .poll(() => workspaceSays(uat, ws, 'printMotto'), { timeout: 30_000, message: 'beamtalk run --workspace <id> Greeter printMotto after the IDE compiled the edit' })
        .toMatch(/^j7-class-after\r?$/m);
    }, { timeoutMs: 90_000 });
    done = true;
  } finally {
    // Independent: a crashed or throwing browser must not skip stopping the IDE (and what follows).
    await browser?.close().catch(() => {});
    await ide?.stop().catch(() => {});
    const { stop, left } = await uat.step('workspace stop', () => stopWorkspace(uat, ws), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace or the IDE running').toEqual({ procs: [], names: [] });
    }
  }
});

// Red until BT-5422: bin/server reads metadata.json, which names the node ~2s after `run .` returns.
test('J7: bin/server <workspace-id> attaches straight after beamtalk run . reports the workspace started', { tag: TAGS }, async ({ uat }) => {
  test.skip(process.platform === 'win32', NO_IDE_HOST);
  test.setTimeout(10 * 60_000);
  const loc = await locateIde(hostTarget(), undefined, undefined, uat.toolchain.selector);
  expectIdePublished(loc);
  test.skip(!loc.found, loc.found ? '' : `no LiveView IDE archive to test: ${loc.reason}`);
  if (!loc.found) return;

  const install = await uat.step(`install ${loc.name}`, () => installIde(loc, join(uat.env.root, 'ide')), { timeoutMs: 120_000 });
  const ws = await startWorkspace(uat);
  let ide: Awaited<ReturnType<typeof startIdeServer>> | undefined;
  let done = false;
  try {
    // No pause: `run .` said the workspace started, which is what bin/server documents it needs.
    ide = await uat.step('bin/server <workspace-id>, with no pause, serves the IDE on localhost', () => startIdeServer(uat, install, ws.id), { timeoutMs: 120_000 });
    await uat.step('it is attached to that workspace', async () => {
      expect(ide!.proc.stdout + ide!.proc.stderr).toContain(`beamtalk_workspace_${ws.id}@`);
    });
    done = true;
  } finally {
    await ide?.stop();
    const { stop, left } = await uat.step('workspace stop', () => stopWorkspace(uat, ws), { timeoutMs: 90_000 });
    if (done) {
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace or the IDE running').toEqual({ procs: [], names: [] });
    }
  }
});

test('J7: the candidate IDE image (Linux, --network host) attaches to the installed workspace; eval, the System Browser and a method edited in the IDE are live in the workspace', { tag: TAGS }, async ({ uat }) => {
  test.skip(process.platform !== 'linux', 'the candidate image runs on a Linux host (--network host)');
  test.setTimeout(15 * 60_000);
  const img = await locateIdeImage(undefined, undefined, uat.toolchain.selector);
  test.skip(!img.found, img.found ? '' : `no candidate IDE image to test: ${img.reason}`);
  if (!img.found) return;
  test.info().annotations.push({ type: 'ide-image', description: `${img.image} from ${img.tag}` });

  await uat.step(`docker pull ${img.image} (public ghcr, no credentials)`, async () => {
    const r = await docker(uat, ['pull', img.image], 10 * 60_000);
    // ghcr unreachable is infra (BT-5723), and only that: any answer from the registry (an image
    // that is not there, not public, or not built for this platform) is the candidate's.
    if (r.code !== 0 && (r.timedOut || looksLikeNetworkFailure(r.stdout + r.stderr))) externalFailure(test.info(), 'ghcr');
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const d = await docker(uat, ['image', 'inspect', '-f', '{{json .RepoDigests}}', img.image]);
    expect(d.stdout, 'the pulled image is the payload\'s digest').toContain(img.image.split('@')[1]!);
  }, { timeoutMs: 11 * 60_000 });

  const ws = await startWorkspace(uat);
  const container = ideContainerName(uat);
  let ide: Awaited<ReturnType<typeof startIdeImage>> | undefined;
  let browser: Browser | undefined;
  let done = false;
  try {
    // Not what the image reads, but the workspace is fully up once it is (BT-5422).
    await untilNodeRecorded(uat, ws);
    const node = await uat.step('workspace status names the workspace node', async () => {
      const r = await uat.bt(['workspace', 'status', ws.id], { cwd: ws.dir });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      return workspaceNodeFromStatus(r.stdout);
    });
    const cookie = await uat.step('the workspace\'s cookie file, as the deployment doc says to pass it', async () => {
      const c = (await readFile(workspaceCookieFile(uat, ws.id), 'utf8')).trim();
      expect(c, 'the cookie file is empty').not.toBe('');
      return c;
    });
    ide = await uat.step('the image serves the IDE on loopback with the workspace\'s node and cookie', () => startIdeImage(uat, candidateImageRef(img.image), { node, cookie }, 75_000), { timeoutMs: 150_000 });
    browser = await uat.step('launch the browser', () => launchBrowser());
    const page = await openAttached(uat, browser, ide, ws);
    await editInstanceMethod(uat, page, ws);
    done = true;
  } finally {
    // Independent: a crashed or throwing browser must not skip stopping the IDE (and what follows).
    await browser?.close().catch(() => {});
    await ide?.stop().catch(() => {});
    // What stopping the IDE left; then remove it in any case (the start step may have given up
    // before returning a handle). Asserted last, so the workspace is always stopped first.
    const leftover = await uat.step('the IDE container is gone', async () => {
      const r = await docker(uat, ['ps', '-a', '-q', '--filter', `name=^${container}$`]);
      await docker(uat, ['rm', '-f', container]);
      return r.stdout.trim();
    });
    const { stop, left } = await uat.step('workspace stop', () => stopWorkspace(uat, ws), { timeoutMs: 90_000 });
    if (done) {
      expect(leftover, `container ${container} left behind after the IDE was stopped`).toBe('');
      expect(stop.code, stop.stdout + stop.stderr).toBe(0);
      expect(left, 'workspace stop must leave nothing of this workspace running').toEqual({ procs: [], names: [] });
    }
  }
});
