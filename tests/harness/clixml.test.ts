// BT-6145: a failing PowerShell step reports its error message, not `#< CLIXML`. Hermetic: no Windows.
import { expect, test } from '@playwright/test';
import { documentedInstall, powershell } from '../../lib/otp.ts';
import { decodeClixml, run } from '../../lib/proc.ts';

const CLIXML = [
  '#< CLIXML',
  '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">',
  '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><PR N="Record"><AV>Preparing modules</AV></PR></Obj>',
  '<S S="Error">Invoke-WebRequest : The underlying connection was closed: Could not establish trust_x000D__x000A_</S>',
  '<S S="Error">At line:1 char:9 &lt;here&gt; &amp; more_x000D__x000A_</S>',
  '</Objs>',
].join('');

test('decodeClixml turns a CLIXML error stream into the plain message first (BT-6145)', () => {
  const text = decodeClixml(CLIXML);
  expect(text.split('\n')[0]).toBe('Invoke-WebRequest : The underlying connection was closed: Could not establish trust');
  expect(text).toContain('At line:1 char:9 <here> & more');
  expect(text).not.toMatch(/CLIXML|_x000D_|Preparing modules|<S /);
});

test('decodeClixml leaves plain text alone', () => {
  expect(decodeClixml('plain\nerror')).toBe('plain\nerror');
  expect(decodeClixml('')).toBe('');
});

test('PowerShell steps ask for plain-text output and keep the encoded script (BT-6145)', () => {
  const s = powershell("Write-Output 'x'", 'note');
  expect(s.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  expect(Buffer.from(s.args[3]!, 'base64').toString('utf16le')).toBe("Write-Output 'x'");
  expect(s.args.slice(4)).toEqual(['-OutputFormat', 'Text']);
  for (const step of documentedInstall('windows-x86_64', 29)) expect(step.args.slice(4)).toEqual(['-OutputFormat', 'Text']);
});

test('run decodes CLIXML from a powershell-named command (BT-6145)', async () => {
  test.skip(process.platform === 'win32', 'uses a sh stand-in');
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'clixml-'));
  try {
    const fake = join(dir, 'powershell');
    writeFileSync(fake, `#!/bin/sh\ncat >&2 <<'EOF'\n${CLIXML}\nEOF\nexit 1\n`);
    chmodSync(fake, 0o755);
    const r = await run(fake, []);
    expect(r.stderr.split('\n')[0]).toMatch(/^Invoke-WebRequest : /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
