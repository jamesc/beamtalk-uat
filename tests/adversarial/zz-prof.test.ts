import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sleep, test } from '../../lib/index.ts';
import { McpSession } from '../../lib/mcp-session.ts';
import { stageFixture } from '../../lib/release.ts';
const P = process.env.PROF!;
test('zzprof', async ({ uat }) => {
  await uat.privateEpmdForAll();
  const project = await stageFixture('counter_load', join(uat.env.work, 'counter_load'));
  const source = join(project, 'src', 'live_counter.bt');
  const mcp = await McpSession.start(uat, project);
  try {
    const ev = async (code: string) => { const t = Date.now(); const r = await mcp.call('evaluate', { code, timeout_secs: 120 }, 130_000); return `${Date.now() - t}ms ${r.text.slice(0, 60)}`; };
    await ev('c := LiveCounter spawn'); await ev('t := Tally spawn');
    if (process.env.TRACE) { console.log(await ev(`(Erlang code) load_abs: #'${P}/uatprof'`)); console.log(await ev(`(Erlang code) load_abs: #'${P}/waitprobe'`)); }
    if (process.env.LOAD) console.log('LOAD', await ev('LoadDriver start: c senders: 4 batches: 500 limit: 15000 size: 40 pauseMs: 10 tally: t'));
    await sleep(500);
    const text = await readFile(source, 'utf8');
    if (process.env.TRACE) console.log(await ev(`(Erlang waitprobe) start: "${P}/wait.txt" with: "${project}"`));
    for (const v of Array.from({ length: Number(process.env.N ?? 3) }, (_, i) => `#v${i + 2}`)) {
      await writeFile(source, text.replace(/^(\s+)#v1$/m, `$1${v}`));
      console.log(v, 'sync', await ev('Workspace sync'));
      await sleep(1100);
    }
    if (process.env.TRACE) console.log(await ev('(Erlang waitprobe) stop')); if (process.env.LOAD) console.log(await ev('t report'));
  } finally { await mcp.stop(); }
});
