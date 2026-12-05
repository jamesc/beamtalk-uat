// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// J1 unflagged, after a promotion (ADR 0154 § 6 and § 10, BT-5314): "The unpinned
// `releases/latest` path cannot see a candidate by design. It is exercised by a
// post-promotion smoke: J1, unflagged, on every target after `promote`." A user who
// follows docs/beamtalk-installation.md with no version or channel flag must get the
// release beamtalk just promoted.
//
//   Linux, macOS  `curl -fsSL https://beamtalk.dev/install.sh | sh` (redirects followed;
//                 the script installs releases/latest)
//   Windows       the latest release's beamtalk-<version>-windows-x86_64.zip, extracted,
//                 bin\ on PATH (there is no install.ps1)
//
// Runs ONLY in post-promotion.yml (the `promotion` project, never a gate project: during a
// candidate's gate `releases/latest` is still the previous release). The run's resolve
// artifact is the promoted tag, verified against its digests; the harness toolchain is
// installed from it. A red here is filed as a priority-2 Bug (triage.yml).

import { existsSync, lstatSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { external } from '../../lib/classify.ts';
import { expect, listFiles, plain, test, type Uat } from '../../lib/index.ts';
import { binariesNamed, latestRelease, loadCandidate, promoted, UNFLAGGED_INSTALLER, verifiedArchive } from '../../lib/install.ts';
import { sha256File } from '../../lib/hash.ts';
import { extractArchive } from '../../lib/toolchain.ts';
import { hostTarget } from '../../lib/targets.ts';

const IS_WIN = process.platform === 'win32';
const exe = (n: string) => (IS_WIN ? `${n}.exe` : n);

function pathWith(uat: Uat, dir: string): Record<string, string> {
  const env = uat.env.childEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { [key]: [dir, env[key] ?? ''].join(delimiter) };
}

async function download(url: string, dest: string): Promise<void> {
  // No answer at all (DNS, a reset, a timeout) is infra (BT-5723); any HTTP answer is checked below.
  const res = await external(test.info(), 'installer-host', () => fetch(url, { redirect: 'follow' }));
  expect(res.status, `GET ${url}`).toBe(200);
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

test('J1 unflagged: the plain installer installs the promoted release', { tag: ['@install', '@post-promotion'] }, async ({ uat }) => {
  const want = promoted();
  const cand = await loadCandidate(hostTarget());
  let prefix = '';

  await uat.step(`the run resolved the promoted tag ${want.tag}`, async () => {
    expect(cand.tag).toBe(want.tag);
  });

  await uat.step(`releases/latest is the promoted release ${want.tag}`, async () => {
    expect((await latestRelease(process.env.GITHUB_TOKEN)).tag).toBe(want.tag);
  });

  if (!IS_WIN) {
    const installer = join(uat.env.tmp, 'install.sh');
    await uat.step(`curl -fsSL ${UNFLAGGED_INSTALLER} | sh`, async () => {
      await download(UNFLAGGED_INSTALLER, installer);
      const r = await uat.run('sh', [installer], { timeoutMs: 300_000 });
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(plain(r.stdout + r.stderr)).toContain('Checksum verified');
    }, { timeoutMs: 320_000 });

    await uat.step('it installed one beamtalk under HOME', async () => {
      // Regular files only: an installer may also link the binary into another bin/.
      const found = binariesNamed(await listFiles(uat.env.home), 'beamtalk').filter((f) => lstatSync(join(uat.env.home, f)).isFile());
      expect(found, 'bin/beamtalk under HOME (regular files)').toHaveLength(1);
      prefix = join(uat.env.home, found[0]!, '..', '..');
    });
  } else {
    await uat.step('the latest release\'s Windows zip, extracted, is the documented install', async () => {
      const zipName = `beamtalk-${want.version}-windows-x86_64.zip`;
      const asset = (await latestRelease(process.env.GITHUB_TOKEN)).assets.find((a) => a.name === zipName);
      expect(asset, `releases/latest has ${zipName}`).toBeDefined();
      const zip = join(uat.env.tmp, zipName);
      await download(asset!.url, zip);
      expect((await sha256File(zip)).sha256, 'the zip is the promoted tag\'s').toBe(cand.archiveSha256);
      const staging = join(uat.env.tmp, 'zip');
      await extractArchive(zip, staging);
      const top = (await listFiles(staging)).map((f) => f.split('/')[0]!)[0]!;
      prefix = join(uat.env.work, 'beamtalk');
      for (const f of await listFiles(join(staging, top))) {
        await mkdir(join(prefix, f, '..'), { recursive: true });
        await copyFile(join(staging, top, f), join(prefix, f));
      }
    });
  }

  await uat.step('the installed binaries are the promoted release\'s archive', async () => {
    const out = join(uat.env.tmp, 'expected');
    await extractArchive(await verifiedArchive(cand), out);
    const top = (await listFiles(out)).map((f) => f.split('/')[0]!).find(Boolean)!;
    for (const b of ['beamtalk', 'beamtalk-lsp', 'beamtalk-mcp']) {
      const installed = join(prefix, 'bin', exe(b));
      expect(existsSync(installed), `${installed} must exist`).toBe(true);
      const sha = (await sha256File(join(out, top, 'bin', exe(b)))).sha256;
      expect((await sha256File(installed)).sha256, `${b} differs from the promoted archive`).toBe(sha);
    }
  });

  const bin = () => join(prefix, 'bin', exe('beamtalk'));
  await uat.step(`--version is the promoted version ${want.version}`, async () => {
    const r = await uat.run(bin(), ['--version'], { env: pathWith(uat, join(prefix, 'bin')) });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(want.version);
    expect(r.stdout.trim()).toBe(uat.toolchain.version);
  });

  await uat.step('doctor is healthy', async () => {
    const r = await uat.run(bin(), ['doctor'], { env: pathWith(uat, join(prefix, 'bin')) });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('All checks passed');
    expect(r.stdout).not.toContain('❌');
  });
});
