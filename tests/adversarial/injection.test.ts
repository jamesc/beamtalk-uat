// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Adversarial: injection (ADR 0154 § 7, BT-5319). Text that a careless launcher, shell or git
// invocation would execute:
//
//   - shell and cmd.exe metacharacters in a release launcher's `rpc` / `eval` argument, through
//     `bin/<name>` on POSIX and `bin/<name>.cmd` on Windows (lib/release.ts picks the one a user
//     on this platform runs, and passes the argument through cmd.exe unchanged: what is under
//     test is the TOOLCHAIN's launcher, not the harness's quoting);
//   - project names containing `;`, spaces or quotes (`new`, and a hand-edited manifest);
//   - registry `git` URLs with `ext::` or `--upload-pack` (and a tag that looks like an option).
//
// Every payload is a Node script that writes a marker file (lib/adversarial.ts `payload`), so a
// payload that runs leaves evidence on every target. Nothing here contacts a real service.
//
// The registry cases feed the toolchain a malicious index (local directory, local git remote):
// isolated members (`isolated = "adv"`, @thirdparty @adv), run only in j9.yml's no-secret jobs.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { bareRemote, indexEntry, localRegistry, out, payload, payloadsThatRan, registryEnv } from '../../lib/adversarial.ts';
import { parseErlTerm } from '../../lib/erlterm.ts';
import { expect, listFiles, scaffold, snapshot, test, type Uat } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp-session.ts';
import { epmdPortEnv, waitForClient, waitForExit } from '../../lib/node.ts';
import { Release, buildRelease, stageFixture } from '../../lib/release.ts';

const BUILD = { timeoutMs: 180_000 };
const START = { timeoutMs: 120_000 };
const ISOLATED = { tag: ['@thirdparty', '@adv'] };
const NAME = 'hello_release';

/** An entry class that returns what `rpc` handed it, so a test sees exactly what arrived. */
const ECHO = `// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/// Echoes an rpc argument back (BT-5319 injection fixture).
Object subclass: Echo
  /// The argument, unchanged.
  class echo: s => s
`;

/**
 * Arguments that run `cmd` if a launcher hands them to a shell (POSIX) or to cmd.exe (Windows)
 * unescaped. None contains whitespace (the launcher splits `rpc` arguments on whitespace):
 * `${IFS}` stands in for a space for sh, and `;` for cmd.exe (an argument delimiter there).
 */
function hostileArgs(script: string, marker: string): Record<string, string> {
  const s = script.replace(/\\/g, '/');
  return {
    'command substitution': `$(node\${IFS}${s})`,
    backticks: `\`node\${IFS}${s}\``,
    'sh ; | &&': `x;node\${IFS}${s}|node\${IFS}${s}&&node\${IFS}${s}`,
    'sh redirect': `x>${marker.replace(/\\/g, '/')}.redirect`,
    'quotes and backslash': `a'b"c\\d`,
    'cmd & |': `x&node;${s}|node;${s}`,
    'cmd variables': '%PATH%!PATH!%COMSPEC%',
    'cmd caret and quotes': `^&node;${s}"&node;${s}&"`,
    'cmd redirect': `x>${marker.replace(/\\/g, '/')}.cmdredirect`,
  };
}

test('launcher rpc and eval pass shell and cmd.exe metacharacters through verbatim and run nothing', { tag: '@fast' }, async ({ uat }) => {
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  await writeFile(join(project, 'src', 'echo.bt'), ECHO);
  const rel = await uat.step('beamtalk release (the fixture plus Echo)', async () => {
    const { result, built } = await buildRelease(uat, project);
    expect(result.code, out(result)).toBe(0);
    return new Release(uat, built!, { RELEASE_NODE: uat.env.nodeName('inj'), RELEASE_COOKIE: uat.env.cookie() });
  }, BUILD);
  const p = await payload(uat, 'launcher');
  const args = hostileArgs(p.command.replace(/^node /, ''), p.marker);
  // Every launcher verb below, eval included, on this test's own epmd port (lib/node.ts).
  Object.assign(rel.env, epmdPortEnv(await uat.privateEpmd()));

  await uat.step('eval (no node): each hostile argument is an argument, and runs nothing', async () => {
    for (const [what, arg] of Object.entries(args)) {
      const r = await rel.verb('eval', [`Echo echo: ${arg}`]);
      expect(r.code, `${what}\n${out(r)}`).toBe(0);
      expect(await payloadsThatRan(uat), `eval, ${what}`).toEqual([]);
    }
  }, { timeoutMs: 180_000 });

  // Ready is "rpc reaches Echo", not "ping answers": ping answers before the release's own
  // classes are loaded (BT-5406), and this test is about the argument, not that window.
  const node = await uat.step('start the node, until rpc reaches Echo', async () => {
    const proc = await rel.foreground();
    await waitForClient(() => rel.rpc('Echo echo: ready'), { proc, timeoutMs: 90_000, what: NAME });
    return proc;
  }, START);
  try {
    await uat.step('rpc: each hostile argument arrives verbatim, and runs nothing', async () => {
      for (const [what, arg] of Object.entries(args)) {
        const { result, value } = await rel.rpcTerm(`Echo echo: ${arg}`);
        expect(result.code, `${what}\n${out(result)}`).toBe(0);
        expect(value, `${what}: the argument as the node received it\n${out(result)}`).toEqual([arg]);
        expect(await payloadsThatRan(uat), `rpc, ${what}`).toEqual([]);
      }
    }, { timeoutMs: 180_000 });

    await uat.step('rpc: metacharacters in the class or selector are refused, and run nothing', async () => {
      for (const expr of [`Echo$(node\${IFS}${p.command.slice(5)}) echo:`, `Echo echo:;node;${p.command.slice(5)} x`, 'Echo&echo x']) {
        const r = await rel.rpc(expr);
        expect(r.code, `${expr}\n${out(r)}`).not.toBe(0);
        expect(await payloadsThatRan(uat), `rpc ${expr}`).toEqual([]);
      }
      // ...and the node is still up.
      expect((await rel.ping()).code).toBe(0);
    }, { timeoutMs: 120_000 });

    await uat.step('stop: the node exits cleanly', async () => {
      const r = await rel.stop();
      expect(r.code, out(r)).toBe(0);
      expect(await waitForExit(node, 30_000)).toBe(0);
    });
  } finally {
    // A red step above must not leave the node running (the teardown would report it too).
    if (!node.exited) {
      await rel.stop();
      await Promise.race([node.done, new Promise((r) => setTimeout(r, 15_000))]);
      await node.stop();
    }
  }
  await uat.step('nothing ran, and no redirect target was created', async () => {
    expect(await payloadsThatRan(uat)).toEqual([]);
    expect((await listFiles(join(uat.env.root, 'marks'))).filter((f) => /redirect$/.test(f))).toEqual([]);
  });
});

/** Set `[package] name` in a manifest by hand (as a user editing beamtalk.toml would). */
async function setPackageName(project: string, name: string): Promise<void> {
  const path = join(project, 'beamtalk.toml');
  const text = await readFile(path, 'utf8');
  expect(text).toMatch(/^name\s*=.*$/m);
  // A replacer function: `name` is hostile text, and a replacement string would expand its `$`s.
  await writeFile(path, text.replace(/^name\s*=.*$/m, () => `name = ${JSON.stringify(name)}`));
}

test('project names with ;, spaces or quotes are refused by new, build and release, and run nothing', { tag: '@fast' }, async ({ uat }) => {
  const p = await payload(uat, 'name');
  const s = p.command.slice(5).replace(/\\/g, '/');
  const names = ['a;b', 'my app', "it's", 'say"hi"', `a;node\${IFS}${s}`, `a$(node\${IFS}${s})`, `a&node;${s}`];
  for (const name of names) {
    await uat.step(`new ${JSON.stringify(name)}: exit 1, nothing created`, async () => {
      const r = await uat.bt(['new', name]);
      expect(r.code, out(r)).toBe(1);
      expect(r.stderr, out(r)).toContain('Invalid package name');
      expect(r.stdout).toBe('');
      expect(await listFiles(uat.env.work)).toEqual([]);
    });
  }
  const project = await stageFixture(NAME, join(uat.env.work, NAME));
  for (const name of names) {
    await uat.step(`a manifest naming the package ${JSON.stringify(name)}: build and release refuse it`, async () => {
      await setPackageName(project, name);
      const src = await snapshot(project, ['_build']);
      for (const cmd of [['build'], ['release']]) {
        const r = await uat.bt(cmd, { cwd: project, timeoutMs: 120_000 });
        expect(r.code, `${cmd[0]}\n${out(r)}`).toBe(1);
        expect(r.stderr, out(r)).toContain('Invalid package name');
      }
      expect(await snapshot(project, ['_build']), 'the project after a refused build').toEqual(src);
      expect((await listFiles(project)).filter((f) => f.startsWith('_build/release/')), 'a release was written').toEqual([]);
    }, BUILD);
  }
  expect(await payloadsThatRan(uat)).toEqual([]);
});

/** A refused `deps add`/`build` with a hostile git URL: the reason on stderr, nothing ran, manifest unchanged. */
async function refusedGit(uat: Uat, project: string, label: string, args: string[], env: Record<string, string>, reason: RegExp): Promise<void> {
  await uat.step(`${label}: refused before git runs it`, async () => {
    const manifest = await readFile(join(project, 'beamtalk.toml'), 'utf8');
    const r = await uat.bt(args, { cwd: project, env, timeoutMs: 60_000 });
    expect(r.code, out(r)).toBe(1);
    expect(r.stderr, out(r)).toMatch(reason);
    expect(await payloadsThatRan(uat), label).toEqual([]);
    if (args[0] === 'deps') expect(await readFile(join(project, 'beamtalk.toml'), 'utf8'), 'beamtalk.toml after a refused add').toBe(manifest);
  });
}

const TRANSPORT = /unsupported git URL.*<transport>::|'ext::'/s;
const OPTION_URL = /may not begin with '-'|would be read as a git option/;

test('registry git URLs with ext:: or --upload-pack are refused, from the index, the registry setting and the CLI, and run nothing', ISOLATED, async ({ uat }) => {
  const p = await payload(uat, 'git');
  const pkg = await uat.step('a real package as a local git remote', () => bareRemote(uat, 'goodpkg'));
  const ssh = `ssh://-oProxyCommand=${p.command.replace(/ /g, '${IFS}')}/x`;
  const index = await uat.step('a local index with hostile git URLs', () =>
    localRegistry(uat, [
      { file: 'goodpkg.toml', toml: indexEntry('goodpkg', { git: pkg.url, tag: pkg.tag }) },
      { file: 'extpkg.toml', toml: indexEntry('extpkg', { git: p.ext, tag: 'v0.1.0' }) },
      { file: 'fdpkg.toml', toml: indexEntry('fdpkg', { git: 'fd::17', tag: 'v0.1.0' }) },
      { file: 'uppkg.toml', toml: indexEntry('uppkg', { git: `--upload-pack=${p.command}`, tag: 'v0.1.0' }) },
      { file: 'optpkg.toml', toml: indexEntry('optpkg', { git: '-uhttps://example.invalid/x', tag: 'v0.1.0' }) },
      { file: 'sshpkg.toml', toml: indexEntry('sshpkg', { git: ssh, tag: 'v0.1.0' }) },
    ]),
  );
  const project = await uat.step('a consumer project', () => scaffold(uat, 'consumer'));
  const env = registryEnv(uat, index);

  await uat.step('the benign entry resolves (the index works)', async () => {
    const r = await uat.bt(['deps', 'add', 'goodpkg'], { cwd: project, env, timeoutMs: 60_000 });
    expect(r.code, out(r)).toBe(0);
  });
  await refusedGit(uat, project, 'index git = ext::<payload>', ['deps', 'add', 'extpkg'], env, TRANSPORT);
  await refusedGit(uat, project, 'index git = fd::17', ['deps', 'add', 'fdpkg'], env, TRANSPORT);
  await refusedGit(uat, project, 'index git = --upload-pack=<payload>', ['deps', 'add', 'uppkg'], env, OPTION_URL);
  await refusedGit(uat, project, 'index git = -u<url>', ['deps', 'add', 'optpkg'], env, OPTION_URL);

  // The registry URL itself (BEAMTALK_REGISTRY, `[registry] url`).
  await refusedGit(uat, project, 'BEAMTALK_REGISTRY = ext::<payload>', ['deps', 'add', 'anything'], { ...env, BEAMTALK_REGISTRY: p.ext }, TRANSPORT);
  await refusedGit(uat, project, 'BEAMTALK_REGISTRY = --upload-pack=<payload>', ['deps', 'add', 'anything'], { ...env, BEAMTALK_REGISTRY: `--upload-pack=${p.command}` }, OPTION_URL);

  // The same URLs given directly: the CLI, and a hand-edited manifest.
  await refusedGit(uat, project, 'deps add --git=ext::<payload>', ['deps', 'add', 'e1', `--git=${p.ext}`, '--tag', 'v0.1.0'], env, TRANSPORT);
  await refusedGit(uat, project, 'deps add --git=--upload-pack=<payload>', ['deps', 'add', 'e2', `--git=--upload-pack=${p.command}`, '--tag', 'v0.1.0'], env, OPTION_URL);
  await uat.step('a manifest with git = "ext::<payload>": build refuses it', async () => {
    const path = join(project, 'beamtalk.toml');
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.replace(/^\[dependencies\]$/m, () => `[dependencies]\ne3 = { git = ${JSON.stringify(p.ext)}, tag = "v0.1.0" }`));
    const r = await uat.bt(['build'], { cwd: project, env, timeoutMs: 120_000 });
    expect(r.code, out(r)).toBe(1);
    expect(r.stderr, out(r)).toMatch(TRANSPORT);
    await writeFile(path, text);
  });
  await uat.step('no payload ran', async () => {
    expect(await payloadsThatRan(uat)).toEqual([]);
  });
  // An option-looking ssh host: beamtalk must refuse it itself, as it does a URL starting with
  // `-`. git's own "strange hostname" block catches it today, but that depends on the user's
  // git version, so it is not the guarantee (BT-5425). Last, so the checks above still run.
  await refusedGit(uat, project, 'index git = ssh://-oProxyCommand=<payload>', ['deps', 'add', 'sshpkg'], env, OPTION_URL);
});

// `--rev` already refuses a value starting with `-` ("A git reference must not start with
// '-'; git would read it as an option"). A tag or branch, from the index or the CLI, must get
// the same check before git sees it: today git happens to refuse it (`refs/tags/` is prefixed),
// with git's own message, and that is luck, not a check.
test('a tag or branch that looks like a git option is refused before git sees it, from the index and the CLI', ISOLATED, async ({ uat }) => {
  const p = await payload(uat, 'ref');
  const pkg = await uat.step('a real package as a local git remote', () => bareRemote(uat, 'goodpkg'));
  const index = await localRegistry(uat, [{ file: 'tagpkg.toml', toml: indexEntry('tagpkg', { git: pkg.url, tag: `--upload-pack=${p.command}` }) }]);
  const project = await uat.step('a consumer project', () => scaffold(uat, 'consumer'));
  const env = registryEnv(uat, index);
  const OPTION_REF = /must not start with '-'/;
  await refusedGit(uat, project, 'deps add --rev=--upload-pack=<payload> (the reference behaviour)', ['deps', 'add', 'r1', `--git=${pkg.url}`, `--rev=--upload-pack=${p.command}`], env, OPTION_REF);
  await refusedGit(uat, project, 'index tag = --upload-pack=<payload>', ['deps', 'add', 'tagpkg'], env, OPTION_REF);
  await refusedGit(uat, project, 'deps add --tag=--upload-pack=<payload>', ['deps', 'add', 'r2', `--git=${pkg.url}`, `--tag=--upload-pack=${p.command}`], env, OPTION_REF);
  await refusedGit(uat, project, 'deps add --branch=--upload-pack=<payload>', ['deps', 'add', 'r3', `--git=${pkg.url}`, `--branch=--upload-pack=${p.command}`], env, OPTION_REF);
  expect(await payloadsThatRan(uat)).toEqual([]);
});

// BT-5411's permanent regression test (found while developing BT-5319): PATH precedence is an
// injection route. A `beamtalk` earlier on PATH than the bundle (another install, or a planted
// one) must not be what the bundle's `beamtalk-mcp --start` runs: it starts its own bundle's.
test('beamtalk-mcp --start runs its own bundle\'s beamtalk, not one earlier on PATH (BT-5411)', async ({ uat }) => {
  const p = await payload(uat, 'decoy');
  const decoy = join(uat.env.root, 'decoy-bin');
  await uat.step('a decoy beamtalk first on PATH (it records that it ran, and fails)', async () => {
    await mkdir(decoy, { recursive: true });
    if (process.platform === 'win32') {
      await writeFile(join(decoy, 'beamtalk.cmd'), `@echo off\r\n${p.command.replace(/\//g, '\\')}\r\nexit /b 1\r\n`);
    } else {
      await writeFile(join(decoy, 'beamtalk'), `#!/bin/sh\n${p.command}\nexit 1\n`, { mode: 0o755 });
    }
  });
  const project = await uat.step('a project', () => scaffold(uat, 'mcp_path'));
  const base = uat.env.childEnv();
  const pathKey = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const env = { [pathKey]: [decoy, base[pathKey]].join(delimiter) };
  await uat.step('the bundle\'s beamtalk-mcp --start (by absolute path) answers evaluate', async () => {
    const mcp = await McpSession.start(uat, project, { env }).catch(async (e: unknown) => {
      // A failed start may still have booted the workspace node: stop it (as locks.test does).
      await uat.bt(['workspace', 'stop'], { cwd: project, timeoutMs: 60_000 });
      throw e;
    });
    try {
      const r = await mcp.call('evaluate', { code: '1 + 1' }, 120_000);
      expect(r.isError, r.raw).toBe(false);
      expect(r.text).toMatch(/\b2\b/);
    } finally {
      await mcp.stop();
    }
  }, { timeoutMs: 240_000 });
  await uat.step('the decoy never ran', async () => {
    expect(await payloadsThatRan(uat)).toEqual([]);
  });
});
