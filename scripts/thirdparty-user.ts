// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Runs third-party code as a dedicated unprivileged user on a Linux runner (BT-5380;
// lib/thirdparty-user.ts says why and what). Used by j9.yml and perf.yml, as the runner user
// (which has sudo), around the steps that run registry code:
//
//   npx tsx scripts/thirdparty-user.ts setup            create the user (no sudo, no groups), copy
//                                                       the workspace for it, open only OTP and node
//   npx tsx scripts/thirdparty-user.ts run -- <cmd...>  run <cmd> as the user, in its copy, with the
//                                                       allowlisted environment; exits with <cmd>'s code
//   npx tsx scripts/thirdparty-user.ts collect          kill everything it left, lock it, and copy
//                                                       back only the leg's report files
//
// Any step that cannot be done exactly fails the step: third-party code never runs half-isolated.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { childEnv, installRoot, isResultFile, lockdownPlan, THIRDPARTY_HOME, THIRDPARTY_USER, THIRDPARTY_WS } from '../lib/thirdparty-user.ts';

const USER = THIRDPARTY_USER;
const ws = process.env.GITHUB_WORKSPACE ?? '';
const sudo = (args: string[], opts: { allowFail?: boolean } = {}) => {
  const r = spawnSync('sudo', ['-n', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`sudo ${args.join(' ')}: exit ${r.status}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r;
};
const fail = (msg: string): never => {
  console.log(`::error title=third-party user::${msg}`);
  process.exit(1);
};

function setup(): void {
  if (process.platform !== 'linux') fail('the dedicated third-party user is Linux-only (BT-5380)');
  if (!ws) fail('GITHUB_WORKSPACE is not set');
  // A user may not hard-link a file it cannot read, nor make the runner follow its symlinks in /tmp.
  for (const k of ['protected_hardlinks', 'protected_symlinks']) {
    if (readFileSync(`/proc/sys/fs/${k}`, 'utf8').trim() !== '1') fail(`fs.${k} is not 1 on this runner`);
  }
  sudo(['useradd', '--create-home', '--home-dir', THIRDPARTY_HOME, '--user-group', '--shell', '/usr/sbin/nologin', USER]);
  // No sudo, no group but its own (not sudo, adm, docker...).
  const l = sudo(['-l', '-U', USER], { allowFail: true });
  if (!/is not allowed to run sudo/.test(`${l.stdout}${l.stderr}`)) fail(`${USER} may run sudo`);
  const groups = execFileSync('id', ['-nG', USER], { encoding: 'utf8' }).trim();
  if (groups !== USER) fail(`${USER} is in groups: ${groups}`);
  sudo(['chmod', '0750', THIRDPARTY_HOME]);

  // Its own copy of the workspace: whatever it writes there, the runner never reads back (except
  // the report files `collect` copies as data).
  sudo(['cp', '-a', `${ws}/.`, THIRDPARTY_WS]);
  sudo(['rm', '-rf', join(THIRDPARTY_WS, 'test-results')]);
  sudo(['chown', '-R', `${USER}:${USER}`, THIRDPARTY_WS]);

  // Outside its HOME it reads only the OTP and node installs on PATH.
  const which = (bin: string) => realpathSync(execFileSync('bash', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim());
  const needed = [installRoot(which('erl')), installRoot(realpathSync(process.execPath))];
  const home = userInfo().homedir;
  const plan = lockdownPlan(needed, home, {
    entries: (dir) => sudo(['ls', '-A', dir]).stdout.split('\n').filter(Boolean),
    othersCanTraverse: (dir) => (statSync(dir).mode & 0o001) !== 0,
  });
  for (const o of plan) {
    if (o.op === 'traverse') sudo(['chmod', 'o+x', o.path]);
    else if (o.op === 'close') sudo(['chmod', 'o-rwx', o.path]);
    else sudo(['chmod', '-R', 'o+rX,o-w', o.path]);
  }
  console.log(`opened to ${USER}: ${needed.join(', ')}; closed ${plan.filter((o) => o.op === 'close').length} other entries under ${home}`);

  // Check what it can and cannot do, as it.
  const as = (cmd: string[]) => sudo(['-u', USER, '--', '/usr/bin/env', '-i', '-C', '/', `PATH=${process.env.PATH}`, ...cmd], { allowFail: true }).status === 0;
  if (as(['test', '-r', join(ws, 'package.json')]) || as(['test', '-w', ws])) fail(`${USER} can reach the runner's workspace`);
  const actions = join(home, 'work', '_actions');
  if (as(['test', '-w', actions]) || as(['test', '-r', actions])) fail(`${USER} can reach the runner's _actions`);
  if (!as(['erl', '-noshell', '-eval', 'halt().'])) fail(`${USER} cannot run erl`);
  if (!as(['node', '--version'])) fail(`${USER} cannot run node`);
  if (!as(['test', '-w', THIRDPARTY_WS])) fail(`${USER} cannot write its own copy`);
  console.log(`${USER} is ready: no sudo, no groups, its own copy at ${THIRDPARTY_WS}`);
}

function run(argv: string[]): void {
  if (!ws) fail('GITHUB_WORKSPACE is not set');
  if (argv.length === 0) fail('nothing to run');
  const env = childEnv(process.env, ws);
  // `env -C`: the runner cannot enter the user's HOME, so the user's process changes into its copy.
  const r = spawnSync('sudo', ['-n', '-u', USER, '--', '/usr/bin/env', '-i', '-C', THIRDPARTY_WS, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv], {
    stdio: 'inherit',
  });
  process.exit(r.status ?? 1);
}

function collect(): void {
  if (!ws) fail('GITHUB_WORKSPACE is not set');
  // setup failed before it created the user: nothing ran as it, nothing to collect.
  if (spawnSync('id', [USER]).status !== 0) {
    console.log(`::notice title=third-party user::${USER} was never created (setup failed first); nothing to collect`);
    return;
  }
  // Nothing it started may outlive this step: kill until none is left.
  for (let i = 0; ; i++) {
    sudo(['pkill', '-KILL', '-u', USER], { allowFail: true });
    if (sudo(['pgrep', '-u', USER], { allowFail: true }).status !== 0) break;
    if (i >= 20) fail(`processes of ${USER} survive pkill`);
    spawnSync('sleep', ['0.5']);
  }
  sudo(['usermod', '--lock', '--expiredate', '1', USER]);
  sudo(['crontab', '-r', '-u', USER], { allowFail: true });

  // Only the leg's report files, regular with one link, found without following a symlink.
  const src = join(THIRDPARTY_WS, 'test-results');
  const dest = join(ws, 'test-results');
  execFileSync('rm', ['-rf', dest]);
  mkdirSync(dest, { recursive: true });
  const found = sudo(['find', src, '-type', 'f', '-links', '1', '-size', '-64M', '-print0'], { allowFail: true });
  let copied = 0;
  let skipped = 0;
  const me = userInfo(); // numeric ids: the runner's primary group need not share its name
  for (const p of (found.stdout ?? '').split('\0').filter(Boolean)) {
    const rel = p.slice(src.length + 1);
    if (!p.startsWith(`${src}/`) || !isResultFile(rel)) {
      skipped++;
      continue;
    }
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    sudo(['install', '-m', '0644', '-o', String(me.uid), '-g', String(me.gid), p, join(dest, rel)]);
    copied++;
  }
  console.log(`copied ${copied} report file(s) back from ${USER}'s run; left ${skipped} other file(s)`);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'setup') setup();
  else if (cmd === 'run') run(rest[0] === '--' ? rest.slice(1) : rest);
  else if (cmd === 'collect') collect();
  else fail(`usage: thirdparty-user.ts setup | run -- <cmd...> | collect`);
} catch (e) {
  fail((e as Error).message.split('\n')[0] ?? 'failed');
}
