// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * TLS distribution material for a release (`RELEASE_DISTRIBUTION=tls`, BT-5233).
 *
 * What an operator does, with what an operator has: `openssl` makes a private CA and
 * one node certificate signed by it (SAN `DNS:localhost` and `IP:127.0.0.1`, both
 * server and client auth, since a TLS distribution peer is both), and an
 * `ssl_dist` option file names them and turns on peer verification on both sides,
 * which the launcher's TLS preflight requires (`{verify, verify_peer}` on both
 * sides, `{fail_if_no_peer_cert, true}` on the server side).
 *
 * The subject goes in the config file rather than `-subj`, so no shell or MSYS path
 * conversion can mangle a `/CN=...` argument on Windows.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunResult } from './proc.ts';

export interface DistTls {
  dir: string;
  ca: string;
  cert: string;
  key: string;
  /** The `ssl_dist` option file: RELEASE_SSL_DIST_OPTFILE. */
  optfile: string;
}

/** An Erlang string literal for `s` (a path): forward slashes, `"` and `\\` escaped. */
export function erlString(s: string): string {
  return '"' + s.replace(/\\/g, '/').replace(/"/g, '\\"') + '"';
}

/** The `-ssl_dist_optfile` contents for one node identity signed by `ca`. */
export function renderSslDistOptfile(p: { ca: string; cert: string; key: string }): string {
  const common = `{certfile, ${erlString(p.cert)}}, {keyfile, ${erlString(p.key)}}, {cacertfile, ${erlString(p.ca)}}, {verify, verify_peer}, {secure_renegotiate, true}`;
  return `[{server, [${common}, {fail_if_no_peer_cert, true}]},\n {client, [${common}]}].\n`;
}

const reqConfig = (cn: string) => `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${cn}
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[v3_node]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth,clientAuth
subjectAltName = DNS:localhost,IP:127.0.0.1
`;

/**
 * Generate a CA, a node certificate and the option file under `dir`, running
 * `openssl` through `run` (the `uat` handle, so each command is transcribed).
 */
export async function generateDistTls(
  dir: string,
  run: (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<RunResult>,
): Promise<DistTls> {
  await mkdir(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  await writeFile(f('ca.cnf'), reqConfig('beamtalk-uat test CA'));
  await writeFile(f('node.cnf'), reqConfig('localhost'));
  const steps: [string, string[]][] = [
    ['CA', ['req', '-x509', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-keyout', f('ca.key'), '-out', f('ca.pem'), '-config', f('ca.cnf'), '-extensions', 'v3_ca']],
    ['node CSR', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', f('node.key'), '-out', f('node.csr'), '-config', f('node.cnf')]],
    ['node cert', ['x509', '-req', '-sha256', '-days', '2', '-in', f('node.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-out', f('node.pem'), '-extfile', f('node.cnf'), '-extensions', 'v3_node']],
  ];
  for (const [what, args] of steps) {
    const r = await run('openssl', args, { cwd: dir });
    if (r.code !== 0) throw new Error(`openssl (${what}) failed with exit ${r.code}:\n${r.stdout}${r.stderr}`);
  }
  const tls = { dir, ca: f('ca.pem'), cert: f('node.pem'), key: f('node.key'), optfile: f('ssl_dist.conf') };
  await writeFile(tls.optfile, renderSslDistOptfile(tls));
  return tls;
}
