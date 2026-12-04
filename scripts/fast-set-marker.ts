// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// fast-set.yml's once-per-build check (BT-5650, lib/fast-set-marker.ts): writes `hit=true` when a
// run of this run's own workflow on main uploaded the marker artifact for this build, else
// `hit=false`. A lookup that fails is a miss (with a warning): the build is tested again.
//
//   MARKER             the marker artifact's name (fast-set-ran-<target>-<role>-<sha256>)
//   GITHUB_RUN_ID, GITHUB_REPOSITORY, GH_TOKEN (actions: read)
import { writeOutput } from '../lib/gh-output.ts';
import { ghMarkerApi, markerSeen } from '../lib/fast-set-marker.ts';

const name = process.env.MARKER ?? '';
if (!/^fast-set-ran-[a-z0-9_-]+-(min|max)-[0-9a-f]{64}$/.test(name)) {
  console.error(`MARKER is not a fast-set marker name: ${JSON.stringify(name)}`);
  process.exit(2);
}
let hit = false;
try {
  const repo = process.env.GITHUB_REPOSITORY || 'jamesc/beamtalk-uat';
  hit = await markerSeen(ghMarkerApi(repo), name, Number(process.env.GITHUB_RUN_ID), repo);
} catch (e) {
  console.log(`::warning title=fast set::could not look up ${name} (${(e as Error).message.split('\n')[0]?.replace(/[\r\n%]/g, ' ')}); testing this build`);
}
console.log(hit ? `${name}: this build already ran (a run of this workflow on main recorded it)` : `${name}: not run yet`);
writeOutput('hit', String(hit));
