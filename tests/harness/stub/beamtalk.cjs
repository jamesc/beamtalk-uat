#!/usr/bin/env node
// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// A STUB `beamtalk` for the harness's soundness self-test (BT-5723, tests/harness/gate-e2e.test.ts via stub-toolchain.ts).
// Never a toolchain under test: it implements just enough of the documented CLI for a few gated
// tests to pass against it, and `STUB_BT_FAULT` makes it misbehave in ONE way, so the self-test
// can show the gated test now fails on that wrong behaviour (and passed on the right one).
//
// Faults (STUB_BT_FAULT):
//   help-missing     --help leaves out a documented command (deps)
//   help-extra       --help lists an undocumented command (frobnicate)
//   transcript-mute  `workspace transcript` connects and stays open, but never prints anything
//   follow-stale     `workspace logs --follow` prints its backlog, then never another line
//   beam-refuse      `build` refuses a corrupt .beam with a hint instead of rebuilding it
//   meta-silent      `workspace list` skips a corrupt metadata.json without a word
//   meta-status-ok   `workspace status` answers exit 0 on a corrupt metadata.json
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FAULT = process.env.STUB_BT_FAULT || '';
const argv = process.argv.slice(2).filter((a) => a !== '-v' && a !== '-vv' && a !== '--verbose');
const HOME = process.env.HOME;
const WS = path.join(HOME, '.beamtalk', 'workspaces');
const hint = (dir) => `  help: delete the workspace directory '${dir}' once it is stopped; the next \`beamtalk run\` starts it afresh`;

const COMMANDS = [
  ['build', 'Compile'], ['release', 'Build an OTP release'], ['run', 'Compile and start'], ['new', 'Create a project'],
  ['clean', 'Remove build artifacts'], ['repl', 'Interactive REPL'], ['check', 'Check source files'], ['fmt', 'Format'],
  ['fmt-check', 'Check formatting'], ['lint', 'Lint'], ['workspace', 'Manage workspaces'], ['test', 'Run tests'],
  ['doctor', 'Check the environment'], ['agents', 'AGENTS.md'], ['deps', 'Dependencies'], ['version', 'Print the version'],
  ['publish', 'Publish'], ['registry', 'Registry'], ['generate', 'Generate code'], ['ide', 'Start the IDE'], ['doc', 'Docs'],
  ['type-coverage', 'Type coverage report'],
];

function out(s) { process.stdout.write(s); }
function err(s) { process.stderr.write(s); }
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function topHelp() {
  let cmds = COMMANDS.filter(([c]) => !(FAULT === 'help-missing' && c === 'deps'));
  if (FAULT === 'help-extra') cmds = [...cmds, ['frobnicate', 'Not a documented command']];
  cmds = [...cmds, ['help', 'Print this message or the help of the given subcommand(s)']];
  out('Beamtalk compiler command-line interface\n\nUsage: beamtalk [OPTIONS] [COMMAND]\n\nCommands:\n');
  for (const [c, d] of cmds) out(`  ${c.padEnd(14)} ${d}\n`);
  out('\nOptions:\n  -v, --verbose...   Increase logging verbosity (-v: debug, -vv+: trace)\n      --print-sysroot  Print the installation prefix (sysroot) and exit\n  -h, --help         Print help\n  -V, --version      Print version\n');
}

function subHelp(words) {
  out(`Stub\n\nUsage: beamtalk ${words.join(' ')} [OPTIONS]\n\nOptions:\n  -v, --verbose...  Increase logging verbosity (-v: debug, -vv+: trace)\n  -h, --help        Print help\n`);
}

/** The workspace a project directory belongs to: its directory name (the real CLI hashes the path). */
const wsFor = (dir) => path.basename(dir);
const wsDir = (name) => path.join(WS, name);
const logFile = (name) => path.join(wsDir(name), 'workspace.log');
const transcriptFile = (name) => path.join(wsDir(name), 'transcript.log');
const logLine = (level, msg) => JSON.stringify({ level, msg, time: new Date().toISOString() }) + '\n';

function writeMeta(name, project) {
  fs.mkdirSync(wsDir(name), { recursive: true });
  fs.writeFileSync(path.join(wsDir(name), 'metadata.json'), JSON.stringify({ workspace_id: name, project_path: project, created_at: 1 }, null, 2));
}

function readMeta(name) {
  const f = path.join(wsDir(name), 'metadata.json');
  try {
    return { meta: JSON.parse(fs.readFileSync(f, 'utf8')), file: f };
  } catch {
    return { meta: null, file: f };
  }
}

function startWorkspace(name, project) {
  writeMeta(name, project);
  fs.appendFileSync(logFile(name), logLine('info', 'workspace started'));
  fs.appendFileSync(transcriptFile(name), '');
}

/** Print what `file` holds from `from`, then every line appended to it, until killed. */
function follow(file, from) {
  let pos = from;
  setInterval(() => {
    let buf;
    try { buf = fs.readFileSync(file); } catch { return; }
    if (buf.length > pos) { out(buf.subarray(pos).toString('utf8')); pos = buf.length; }
  }, 100);
}

function lastLines(file, n) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return text.split('\n').filter(Boolean).slice(-n).map((l) => l + '\n').join('');
}

function repl(name) {
  out('> ');
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (chunk.includes('\x04')) process.exit(0);
    pending += chunk.replace(/\r/g, '\n');
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      if (!line) { out('> '); continue; }
      let m;
      if ((m = /^Transcript showCr: "(.*)"$/.exec(line))) fs.appendFileSync(transcriptFile(name), m[1] + '\n');
      else if ((m = /^Logger info: "(.*)"$/.exec(line))) fs.appendFileSync(logFile(name), logLine('info', m[1]));
      out('nil\n> ');
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

function workspace(args) {
  const [sub, ...rest] = args;
  const pos = rest.filter((a) => !a.startsWith('-'));
  const flag = (f) => rest.includes(f);
  const value = (f) => (rest.indexOf(f) >= 0 ? rest[rest.indexOf(f) + 1] : undefined);
  const named = () => pos.find((p) => p !== value('--recent') && p !== value('--level')) || wsFor(process.cwd());
  switch (sub) {
    case 'create': {
      const name = pos[0];
      startWorkspace(name, process.cwd());
      out(`Workspace '${name}' started\nPort: 40000\n`);
      return 0;
    }
    case 'stop':
      out('Workspace stopped\n');
      return 0;
    case 'attach':
      repl(named());
      return null;
    case 'transcript': {
      const name = named();
      if (!fs.existsSync(wsDir(name))) { err(`Error: Workspace '${name}' does not exist\n`); return 1; }
      if (FAULT === 'transcript-mute') { setInterval(() => {}, 1000); return null; }
      const recent = Number(value('--recent') || 0);
      out(lastLines(transcriptFile(name), recent));
      follow(transcriptFile(name), fs.statSync(transcriptFile(name)).size);
      return null;
    }
    case 'logs': {
      const level = value('--level');
      if (level && !['error', 'warning', 'info', 'debug', 'notice'].includes(level)) {
        err(`error: invalid value '${level}' for '--level <LEVEL>'\n`);
        return 2;
      }
      const name = named();
      if (!fs.existsSync(wsDir(name))) { err(`Error: Workspace '${name}' does not exist\n`); return 1; }
      out(lastLines(logFile(name), 50));
      if (!flag('--follow')) return 0;
      if (FAULT === 'follow-stale') { setInterval(() => {}, 1000); return null; }
      follow(logFile(name), fs.statSync(logFile(name)).size);
      return null;
    }
    case 'list': {
      for (const id of fs.existsSync(WS) ? fs.readdirSync(WS) : []) {
        if (!fs.existsSync(path.join(wsDir(id), 'metadata.json'))) continue;
        const { meta, file } = readMeta(id);
        if (meta) { out(`${id}  stopped  ${meta.project_path}\n`); continue; }
        if (FAULT !== 'meta-silent') err(`warning: workspace metadata file is empty or corrupt: ${file}\n${hint(wsDir(id))}\n`);
      }
      return 0;
    }
    case 'status': {
      const name = named();
      const { meta, file } = readMeta(name);
      if (meta) { out(`Workspace: ${name}\nStatus:    stopped\n`); return 0; }
      if (FAULT === 'meta-status-ok') { out(`Workspace: ${name}\nStatus:    stopped\n`); return 0; }
      err(`Error: workspace metadata file is empty or corrupt: ${file}\n${hint(wsDir(name))}\n`);
      return 1;
    }
    default:
      err(`stub beamtalk: workspace ${sub} is not stubbed\n`);
      return 2;
  }
}

function build() {
  const name = path.basename(process.cwd());
  const ebin = path.join(process.cwd(), '_build', 'dev', 'ebin');
  const beam = `bt@${name}@${name}.beam`;
  const want = `FOR1 stub beam of ${name}\n`;
  const hashes = path.join(ebin, '.beamtalk-beam-hashes.json');
  fs.mkdirSync(ebin, { recursive: true });
  const target = path.join(ebin, beam);
  if (fs.existsSync(hashes) && fs.existsSync(target) && sha(fs.readFileSync(target)) !== sha(want)) {
    if (FAULT === 'beam-refuse') {
      err(`error: ${beam} in _build is corrupt\n  help: run \`beamtalk build --force\` to rebuild it\n`);
      return 1;
    }
  }
  fs.writeFileSync(target, want);
  fs.writeFileSync(hashes, JSON.stringify({ [beam]: sha(want) }));
  out('Build complete\n');
  return 0;
}

function main() {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === '--help' || cmd === '-h') { topHelp(); return 0; }
  if (cmd === '--version' || cmd === '-V') { out('beamtalk 9.9.9-stub\n'); return 0; }
  if (cmd === '--print-sysroot') { out(path.dirname(__dirname) + '\n'); return 0; }
  if (rest.includes('--help')) { subHelp([cmd, ...rest.filter((a) => a !== '--help')]); return 0; }
  switch (cmd) {
    case 'new': {
      const dir = path.join(process.cwd(), rest[0]);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'beamtalk.toml'), `[package]\nname = "${rest[0]}"\nversion = "0.1.0"\n`);
      fs.writeFileSync(path.join(dir, 'src', `${rest[0]}.bt`), 'Object subclass: Stub\n');
      return 0;
    }
    case 'build':
      return build();
    case 'run': {
      const name = wsFor(process.cwd());
      startWorkspace(name, process.cwd());
      out(`Workspace '${name}' started\n`);
      return 0;
    }
    case 'doctor':
      out('stub doctor: ok\n');
      return 0;
    case 'workspace':
      return workspace(rest);
    default:
      if (COMMANDS.some(([c]) => c === cmd)) { err(`stub beamtalk: ${cmd} is not stubbed\n`); return 2; }
      err(`error: unrecognized subcommand '${cmd}'\n`);
      return 2;
  }
}

const code = main();
if (code !== null) process.exitCode = code;
