# beamtalk-uat

The external **acceptance gate** for [Beamtalk](https://github.com/jamesc/beamtalk)
(Linear epic BT-5302, [ADR 0154](https://github.com/jamesc/beamtalk/blob/main/docs/ADR/0154-uat-external-acceptance-gate-for-full-environments.md)).
It follows the Swamp gate pattern:
<https://stack72.dev/the-gate-between-our-agent-code-and-our-users/>.

**The published artifacts are what's under test, never source.** The gate installs
the release bundle a user installs, with only what a user has (their OS, their
Erlang/OTP, the public registry), and drives it. See `CLAUDE.md` for the rules.

> **Migration state (BT-5305, ADR 0154 Phase 0).** The legacy Rust harness is gone.
> Layer 1 contracts, J1, J2 and the interim LSP/MCP tests run on the TypeScript harness.
> Every old scenario maps to a new test (see the BT-5305 PR).

## Quick start

```sh
just install                       # npm ci
just test                          # the harness's tests of itself (hermetic)
just uat                           # the gate vs the latest release (needs gh, Erlang/OTP)
just uat edge                      # ... vs the rolling edge pre-release
just uat v0.4.0                    # ... vs one release
just uat-local ~/.beamtalk/bin/beamtalk   # ... vs a binary you already have (leaves J1 out: it installs a published release)
```

The version selector is `latest | edge | nightly | vX.Y.Z | local:<path>`
(`BEAMTALK_UAT_VERSION`). `BEAMTALK_UAT_OTP=<major>` makes the run assert that `erl`
on `PATH` is that major.

## Layout

| Path | What |
| --- | --- |
| `lib/env.ts` | Per-test isolated environment: private `HOME`/`USERPROFILE`, port allocator, unique node names and cookies; strips runner secrets and `BEAMTALK_*`/`RELEASE_*`/`ERL_*` from the child env. |
| `lib/toolchain.ts` | Installs the toolchain under test from a resolve artifact (re-checking its sha256) or a selector; `local:<path>` uses a binary as-is. |
| `lib/selector.ts` | The version selector grammar. |
| `lib/resolve.ts`, `lib/github.ts` | The `resolve` logic (download once, verify, `superseded`) and its GitHub source; `buildMatrix` turns a manifest + `targets.toml` into the workflow matrix. |
| `lib/otp.ts` | OTP major detection/assertion, and the documented per-target OTP install used by J1 (`documentedInstall`). |
| `lib/project.ts`, `lib/rpc.ts`, `lib/pty.ts`, `lib/install.ts` | Scaffold/snapshot helpers; hand-rolled stdio JSON-RPC (LSP `Content-Length`, MCP newline) with no JSON-RPC library; a pty driver (POSIX, stdlib python3) for REPL tests; the installer channel flag and candidate artifact for J1. |
| `lib/repl.ts`, `lib/mcp.ts`, `lib/lsp.ts` | J6's real clients (BT-5322): an interactive REPL in a terminal (stdlib Python relay: a pty on POSIX, ConPTY on Windows), the official MCP TypeScript SDK, and `vscode-jsonrpc` for the LSP. J6 only; the interim tests keep `lib/rpc.ts`. |
| `lib/ide.ts` | J7 (BT-5326): locate the LiveView IDE archive for the host target in the resolve artifact (hash re-checked) and the payload's candidate image (`ide_image`, pinned to `ghcr.io/jamesc/beamtalk-ide@<digest>`), install the archive, start `bin/server <workspace-id>` or the image (`--network host`, loopback, no OIDC), find out from its start page which screens it has, and drive them with Playwright. `BEAMTALK_UAT_IDE_ARCHIVE` / `BEAMTALK_UAT_IDE_IMAGE` test them by hand; `BEAMTALK_UAT_CHROMIUM` picks a browser binary (default: the installed Google Chrome). |
| `lib/proc.ts` | `run`/`Proc.spawn`, readiness (`waitForOutput`/`waitForPort`), per-step transcripts, hang guards, process-tree kill, process/epmd scans. |
| `lib/artifacts.ts` | The failure bundle. |
| `lib/index.ts` | The test API: `test`, `expect`, and the per-test `uat` handle (`uat.bt`, `uat.run`, `uat.spawn`, `uat.step`). |
| `schemas/` | Zod: the dispatch payloads, the resolve manifest, the installed-toolchain record, a release's `releaseInfo` and `shapes.json`, `lint --format json`, `type-coverage --format json`. |
| `targets.toml` | Targets, runner images, the per-target OTP legs, and every gated test's status (`incubating`/`blocking`), declared targets and exclusions (owner-gated). |
| `CODEOWNERS` | The owner-gated paths (see [Governance](#governance)). |
| `scripts/governance/` | The `governance.yml` tripwire (`check-diff.ts`, `rules.ts`), the per-leg gate result (`gate-result.ts`) and the graduation bot (`graduate.ts`). Owner-gated. |
| `scripts/resolve.ts` | Entry point of the `resolve` job. `scripts/prepare-toolchain.ts` installs the toolchain before `playwright test`. |
| `tests/harness/` | Tests **of the harness** (project `harness`): resolver, matrix, selector, proc, env, and a nested run that proves the failure bundle and leak checks. |
| `tests/cli/` | Layer 1 (project `cli`): one file per command, path mirroring it (`new`, `fmt`, `fmt-check`, `lint`, `type-coverage`, `build`, `--help`): global flags, exit codes, stream routing, file-system effects, Zod-validated `--format json`. |
| `tests/smoke/` | A plumbing smoke against the real bundle (project `smoke`), and pinned regression fixtures (`regressions.test.ts`). |
| `tests/journeys/` | User journeys (ADR § 6, project `journeys`): J1 install (the documented `install.sh`, plus its edge cases: install twice, a prefix with a space or without write permission, two OTPs, OTP 27), J2 project lifecycle (including `build --escript`), `j10-workspaces.test.ts` (a named workspace across shells, create to prune), `j4-releases.test.ts` (release verbs, TLS + loopback client, `--upgrade-from`, restart upgrade), `j5-cluster.test.ts` (J5: two release nodes connect, a named send and a class reference cross the wire, a hot reload announces skew, a killed node is seen `NodeDown`), `j8-upgrade.test.ts` (J8: the previous release installed the documented way, then the candidate over it: the same project builds, tests and releases, `--upgrade-from` is clean, the old `~/.beamtalk` state is harmless), `j6-live-dev.test.ts` (J6: REPL `:sync` hot reload of a running actor, the MCP agent flow through the official SDK, the LSP in workspace mode on a project with a path dependency; also in edge-hourly on linux), `j7-liveview.test.ts` (J7: the published LiveView IDE archive, and on Linux the candidate image, attached to a workspace of the installed bundle: page, eval, the project's classes, a method edited in the IDE seen by the CLI; on the new screens where the IDE starts with them (from 0.12 on), else on the old ones (up to 0.11.x); red where `targets.toml` `ide_required` says the channel must publish the target's IDE archive and it did not, a skip where the channel publishes none or no image, and on Windows), the interim LSP/MCP tests (`j6-interim`, kept until J6 graduates), `j6-framing.test.ts` (the LSP and MCP servers over the hand-rolled framing of `lib/rpc.ts`; stays after j6-interim goes), `j3-packages.test.ts` (J3: a registry package serving HTTP, and offline builds; run only in `j9.yml`) and `j9-canaries.test.ts` (downstream canaries, run only in `j9.yml`). |
| `tests/adversarial/` | The adversarial layer (ADR § 7, BT-5319, project `adversarial`): one file per category (path traversal, injection, signals and atomic writes, locks, concurrency and hot reload, exhaustion and corrupt state). The fast subset is `fast = true` in `targets.toml` (tag `@fast`, edge-fast); the tests that point the toolchain at a malicious registry are `isolated = "adv"` (tag `@thirdparty @adv`) and run only in `j9.yml`'s `[[adv.leg]]` jobs. Fixtures are local (`lib/adversarial.ts`, `lib/tarball.ts`). |
| `playwright.config.ts` | Projects: `harness` (tests of the harness) and the gated `smoke`, `cli`, `journeys`, `editors` and `adversarial` (`GATED_PROJECTS` in `lib/targets.ts`: what `gate.yml` and `npm run uat` run, with `--grep-invert @thirdparty`). |
| `fixtures/` | Real Beamtalk packages the journeys copy and drive (`hello_release`: J4; `farm_cluster`: J5; `orchard` and `orchard_seeds`: J8). `counter_load` (adversarial: an actor hot-reloaded under load, BT-5319). |
| `lib/release.ts`, `lib/node.ts`, `lib/tls.ts`, `lib/erlterm.ts` | Build a release and drive its launcher (`bin/<n>`, `bin/<n>.cmd`); node readiness, bounded exit and the per-test private epmd; a test CA + `ssl_dist` option file via `openssl`; a reader for the Erlang terms `rpc` prints. |
| `lib/version.ts` | Versions: semver precedence, the version in `beamtalk --version`, and from which release on a contract holds (`releasedSince`). |
| `lib/registry.ts`, `lib/canary.ts` | J9: the registry index (latest tag, `min-beamtalk`, sharding), the consumer and `--warnings-as-errors` passes, and the per-package records. |
| `lib/j9-report.ts`, `scripts/j9-report.ts` | The J9 report job: reads the isolated jobs' artifacts as data and computes the result. |
| `lib/bench.ts`, `bench/thresholds.toml` | User-level perf (BT-5321): the method (2 warmup + 5 measured runs, 15 for two on macos-arm64, p50/p75/p95, the gate on the ratio to the previous stable release, on linux-x86_64 and macos-arm64; its constants are governed) and the gate's owner-gated limit (`ratio_limit = 1.5`, BT-5407). |
| `tests/bench/`, `lib/perf.ts`, `fixtures/bench_app` | The 14 measurements (project `bench`, `@perf @thirdparty`), the candidate and the previous stable release measured interleaved, and the in-VM actor/cluster fixture. |
| `.github/workflows/perf.yml`, `lib/perf-report.ts`, `scripts/perf-report.ts` | One isolated perf job per target (`permissions: {}`, no secrets) and the trusted report job that recomputes every gate from the raw samples. |
| `.github/workflows/gate.yml` | The gate: `resolve` -> `gate` (target x OTP x shard) + `j9` -> `result` (success/failure/inconclusive). Also weekly on `latest`. |
| `.github/workflows/handshake.yml` | After a beamtalk-dispatched Gate run completes: the `uat/<channel>/<version>` status and the `uat-gate` dispatch to beamtalk. |
| `.github/workflows/post-promotion.yml`, `tests/promotion/` | After a promotion: J1 unflagged on every target (project `promotion`, never a gate project); a red is a priority-2 Bug. |
| `lib/gate-result.ts`, `scripts/gate-verdict.ts` | A leg's gate result from its report and `targets.toml`, and the run's result from every leg (`runVerdict`). |
| `lib/handshake.ts`, `scripts/handshake.ts` | What a decided run sends back to beamtalk: the `uat/<channel>/<version>` status and the `uat-gate` dispatch. |
| `.github/workflows/fast-set.yml` | Reusable: the `@fast` tests on one target and OTP role over N shards, with the gate's resolve/superseded/verdict rules. Called by `edge-fast.yml` and `edge-hourly-macos.yml`. |
| `.github/workflows/pr-gate.yml` | Reusable, for beamtalk PRs (`ci:uat`, BT-5327): the edge-fast set against a bundle the caller built and uploaded in its own run (`version: local:<artifact>`). `contents: read` only, no secrets. See [PR gate](#pr-gate-called-from-a-beamtalk-pr). |
| `.github/workflows/j9.yml`, `report.yml` | J9's isolated jobs (`permissions: {}`, no secrets) and the report job that reads their artifacts as data (ADR § 7). |
| `.github/workflows/edge-hourly.yml` | On every edge publish and hourly, if edge moved: J9 on the latest edge (4 shards), J3 (one isolated leg) and a `uat/edge/<version>` status on the merged commit. |

## How a run works

1. **`resolve`** takes the trigger (a `beamtalk-artifact` payload or a selector). It downloads every asset **once**,
   checks each sha256 (the payload's `assets` map; for a selector GitHub's asset digest,
   else the published `.sha256` file) and uploads one workflow artifact: `assets/` + `manifest.json`
   (`beamtalk-artifact-<run_id>-<attempt>`). It also uploads that `manifest.json` alone, as
   `beamtalk-manifest-<run_id>-<attempt>` (BT-5759), for promote.yml (below).
2. A hash that no longer matches means the rolling release (`edge`/`nightly`) was
   replaced mid-flight. The run ends **`superseded`**: cancelled, nothing filed.
   A mismatch on a tagged release is a real integrity failure. Concurrency groups
   cancel the older run for `edge` and `nightly`, never for a release.
3. **`gate`** runs one job per leg in `targets.toml`: `linux-x86_64`
   (`ubuntu-24.04`, OTP min and max), `macos-arm64` (`macos-15`, max),
   `macos-x86_64` (`macos-15-intel`, min). Windows is no longer supported (owner decision, 2026-12-30, BT-7532).
   The OTP majors come from the dispatch payload (`otp-support.toml`), so a window
   bump needs no edit here. Each leg installs the bundle from the run's artifact
   and never touches the release again.
4. Every test records a **transcript per step**. A red test attaches a **failure
   bundle**: transcripts, workspace and release logs, `erl_crash.dump`,
   `epmd -names`, the process tree, `beamtalk --version` and `doctor`, and a one-line
   repro. **Teardown is checked**: a process or epmd registration left behind is a
   red step. A step has a hang guard (default 60s) that names the step.

## Writing a test

```ts
import { expect, test } from '../../lib/index.ts';

test('the bundle reports a version', { tag: '@max-otp' }, async ({ uat }) => {
  await uat.step('beamtalk --version', async () => {
    const r = await uat.bt(['--version']);
    expect(r.code, r.stderr).toBe(0);
  });
});
```

Stop every long-lived process you `uat.spawn` before the test ends. Tag a test
`@max-otp` to include it in linux's max-major leg, and `@fast` to include it in the
fast set (contracts, J1, J2, J4: edge-fast and the hourly macOS run).

A test that starts Erlang nodes (a release, a cluster) takes its own epmd port:
`const port = await uat.privateEpmd()`, then pass `epmdPortEnv(port)` (`lib/node.ts`)
to every launcher and `erl` it runs. Tests run in parallel, and epmd is one daemon
per port that the first node starts, so a shared epmd would let one test's cleanup
pull the registry from under another's node. Teardown reports anything still
registered on that port as a leak, then kills that epmd. A test whose nodes the toolchain
starts (`run .`, `repl`, `beamtalk-mcp --start`, `workspace create --background`) calls
`await uat.privateEpmdForAll()` first instead: every child of the test, those nodes included,
gets the port.

**Every gated test (everything under `tests/` except `tests/harness/`) needs a `[[test]]` entry in
`targets.toml`**, id `<file under tests/>::<title>`, status `incubating`. A test that
runs but is not listed fails its leg, and the harness self-test
`every test in the gated project is listed` fails the PR. A red `incubating` test
files a Bug but never fails the gate result; after it meets the [graduation bar](#graduation-bar-bt-5718) on a
target, `graduate.yml` opens a PR that makes it `blocking` there.

## External dependencies

A red may not be the candidate's fault when a test reaches a service the candidate does not control
(BT-5723). Each such dependency has a class, so triage re-runs an outage once and tells the owner
instead of filing a toolchain Bug (ADR 0154 § 11). The rule is narrow on purpose: a failure counts as
`infra` only when the evidence says the network failed (no answer, a timeout, a 5xx, a 408 or a 429).
An answer from the service, such as a 404 or "not found", keeps its class, and so does anything the
candidate itself could have caused. The service names (`EXTERNAL_SERVICES` in `lib/classify.ts`) are
in the first column; `tests/harness/external.test.ts` checks that each is listed here and used by a test.

| Dependency | Tests | `infra` when | How |
|---|---|---|---|
| `github-previous-release`: GitHub assets of the release **before** the candidate | J8 | no answer, a 5xx, 408 or 429 (a 404 is an answer) | `fetchExternalAsset()`, bounded below the step's hang guard |
| GitHub API: which release is the previous one | J8 | it cannot be read | `ReleaseLookupError` (`lib/upgrade.ts`) |
| `registry-index`: the live registry index (github.com/jamesc/beamtalk-registry) | J9 | the harness's own clone or fetch times out or `looksLikeNetworkFailure()` | `externalFailure()`; a stale cache or a missing ref keeps its class |
| `registry-network`: the network under `deps add` from the live registry | J3 | the output looks like a network failure **and** the harness cannot reach the registry either | `looksLikeNetworkFailure()` + `hostReachable()`: the candidate's own TLS or proxy failing while the host is up is the candidate's red |
| `vscode-download`: the pinned VS Code, update.code.visualstudio.com | editors | any failure of the download (it runs nothing of the candidate) | `external()` around `downloadAndUnzipVSCode`, whose idle timeout ends a stall |
| `ghcr`: ghcr.io, for the candidate IDE image | J7 | `docker pull` times out, or its output looks like a network failure | `externalFailure()`; any answer (not there, not public, wrong platform) is the candidate's |
| GitHub assets of a **rolling** candidate (`edge`, `nightly`) | J1 | transient (BT-5586) | `fetchReleaseAsset` (`lib/install.ts`) |
| GitHub assets of a **version-tag** candidate | J1 | never, on purpose | the candidate's own published assets: a missing or broken one is a finding |
| OTP downloads: erlang.org, builds.hex.pm, erlef/otp_builds, brew, asdf | J1 | a setup step fails | `provisioning()` (BT-5450); a *documented* install step that runs and fails is `docs`, one cut off, that cannot spawn, or whose Homebrew download lost the network (BT-7210) is `infra` (`documentedStepClass`) |
| beamtalk.dev and the promoted release's assets | J1 unflagged | never, on purpose | the project's own install path after a promotion: a red is the priority-2 Bug users would hit |
| A registry package's repository | J9 | not a test red | the J9 report records the ref as untested (`lib/canary.ts`, `lib/j9-report.ts`) |
| The registry under perf's `deps add` (buccaneer) | perf | a red of `registry.resolve.*` when the candidate cannot resolve; when only the previous release cannot, there is no ratio and the benchmark is report-only | `perf.yml` |
| Release downloads in the `resolve` job | every leg | a rolling release that moved is `superseded`; a tagged one is an integrity failure | `lib/resolve.ts`; a leg with no report is `infra` (`lib/triage.ts`) |

## Governance

The rules are in [`CLAUDE.md`](./CLAUDE.md) (and `AGENTS.md`, which says the same).
ADR 0154 § 2 and § 10 define the mechanisms; this section is how they are wired and
what the **owner** has to switch on.

### What is enforced, and what is advisory (BT-5715)

**Enforced** (a required check fails, so the PR cannot merge):

| Mechanism | Where | What it enforces |
| --- | --- | --- |
| Tripwire | `.github/workflows/governance.yml` (required check `Governance`), `scripts/governance/rules.ts`, `targets-diff.ts` | Diffs the PR against its merge base. Fails, pending an APPROVED review from the owner (read from the reviews API: the owner's login, `type: User` not an App, on the **head SHA**), when the PR does any of the following. **`tests/**` and `lib/**`:** deletes a line with `expect(` or `.parse(`, or changes a line inside a multi-line `expect(`/`.parse(` statement (`changed-assertion`); deletes a `test(` or `step(` block; adds `.skip` (a conditional `test.skip(cond)`, `testInfo.skip(...)`, `test['skip']` and `const { skip } = test` included), `.fixme` or `.only`; adds `test.fail`, `test.describe.fail`, `testInfo.fail(...)` or a `fail` annotation (`added-test-fail`); adds `test.slow` (`added-test-slow`); downgrades an assertion to `expect.soft` or configures `soft: true` (`soft-assertion`); removes a `@fast` or `@max-otp` tag, or adds `@thirdparty` or `@install`, wherever the tag is written (a `tag:` option on its own line included); renames a watched file out of its directory; changes a constant of `lib/bench.ts` or `lib/triage.ts`. **`targets.toml`, semantically** (both revisions parsed with the runner's own loader): lowers a status on any target (`blocking` to anything, anything to `advisory`), adds a new entry that does not land `incubating` (blocking, or in the blocking set; BT-5314), removes an entry that is blocking anywhere or in the blocking set, adds an exclusion, narrows `targets` or `otp`, leaves the blocking set or narrows `blocking_set_targets`, isolates a test, drops `fast = true`, removes a leg (gate, J9, J3, perf, adversarial) or changes its channels, cadences or `grep`, adds or narrows a test's `channels`, removes a target or one of its `required` channels, narrows a target's `ide_required` or `[editors] vsix_required` (what a channel must publish beyond the toolchain, BT-5723), or no longer loads. Raising a status, adding an issue link or a new incubating test does **not** fire. **Any change at all** to `.github/**`, `scripts/governance/**`, `playwright.config.ts`, `package*.json`, `CODEOWNERS` or `bench/thresholds.toml`. **`schemas/**`:** a removed or changed line of an existing schema file, or an added loosening (`.optional(`, `.passthrough(`, `z.any(`, ...); a new schema file does not fire. **`fixtures/**`:** a deleted fixture file, or a removed BUnit assertion (`assert:`, `deny:`, `should:`...) or test method. `governance-rerun.yml` re-runs the check for the head SHA when a review is submitted or dismissed. The checker runs from the **base** revision, and the owner login is read from the base's `CODEOWNERS`, so a PR cannot weaken the check that judges it. Fixture tests: `tests/harness/governance.test.ts`. |
| Bot PRs | the same check | A PR whose head branch is `bot/graduation` (graduate.yml) may change only `targets.toml`, and only by **raising** statuses; one from `bot/triage-links` (triage.yml's link job) only by **adding issue links**. Anything else fails, and an owner approval does **not** waive it (open an ordinary PR instead). |
| Incubating / blocking | `targets.toml`, `scripts/governance/gate-result.ts`, `gate.yml` | Each leg's result is computed from `targets.toml`, not from Playwright's exit code: a red `blocking` test (on a target and OTP role it declares), an unlisted test or a report error fails the leg; a red `incubating` test is a warning plus a Bug to file. On `edge` and `nightly`, a leg whose only such reds are `blocking` tests proved `superseded` (J1, J8: the release was replaced while they ran) ends `superseded`: its job does not fail, but the test still counts as red in the leg's data, so a Gate run is `inconclusive`, never `success` (`legEnding`, BT-7553). |
| Harness self-tests | `ci.yml` (required `Harness ...` checks) | `tests/harness/blocking-set.test.ts`: every member of the blocking set is `blocking`, or `incubating` with a linked Bug (hermetic: it checks that a link is present, not that it is open). |

**Checked after merge, not per PR:**

| Mechanism | Where | What it does |
| --- | --- | --- |
| Linked issues | `.github/workflows/linked-issues.yml`, `scripts/governance/linked-issues.ts` | On every push to `main`, daily, and by hand on `main`: every `incubating` test (and security test) that links issues must link only issues that exist. A Duplicate or Canceled link fails, naming the original. An open link holds. A Done link holds only while the test was green in the latest completed nightly Gate run (read from its `gate-result-*` artifacts with the workflow's own token) on every target it is incubating on that a nightly runs it on; a red on any leg, a missing result on such a target, or a nightly that cannot be read fails (BT-5736). Otherwise the run is red: graduate the test or link the open Bug. It needs `LINEAR_API_KEY`, so it never runs for a pull request or a fork; without the key it warns and checks nothing. A failed run files a `[harness]` issue the same way as the graduation bot's. |
| Graduation bot | `.github/workflows/graduate.yml`, `scripts/governance/graduate.ts` | Daily. Reads the completed edge, nightly and release gate runs (the `gate-result-*` artifacts) and opens one PR (`bot/graduation`) flipping a test to `blocking` on each target where it meets the [bar](#graduation-bar-bt-5718). It never demotes, and the tripwire refuses its PR if it does anything else. The PR's description counts the graduations by target and file; the full list is in the run's job summary. A failed run shows on the status page and files a `[harness]` issue in this repository (one open issue, commented on by later failures). |
| Triage | `.github/workflows/triage.yml`, `lib/classify.ts`, `lib/triage.ts`, `scripts/triage/` | After every Gate run (and by `workflow_dispatch` with a run id). Files each red as a Linear Bug, deduplicated by fingerprint; failure classes, `infra` re-run, `flaky`, incubating links (the `bot/triage-links` PR, which the tripwire holds to adding links). Secrets `LINEAR_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` (missing = dry run). The analysis agent runs in its own permissionless job with only its model token and one tool; its notes are validated as data before they are uploaded or posted (BT-5717, `lib/triage-analysis.ts`). |

**Advisory** (nothing blocks a merge on it):

| Mechanism | Where | What it does |
| --- | --- | --- |
| Code owners | `CODEOWNERS` | `schemas/**`, `bench/thresholds.toml`, `targets.toml`, `playwright.config.ts`, `package.json`, `package-lock.json`, `fixtures/**`, `.github/**`, `CODEOWNERS` and `scripts/governance/**` are owned by the owner, who is auto-requested as reviewer. Branch protection does not require a code-owner review (owner decision, below); the tripwire is what enforces those paths. |
| `CLAUDE.md` rule 2 | `CLAUDE.md`, `AGENTS.md` | The rules themselves. |

**What the tripwire does not see** (it is a **tripwire, not proof**): a re-indented or moved line
is not a deletion; a change to a `lib/` helper that weakens a check without touching an
assertion line, a test or step line, a tag or a governed constant; an assertion's meaning
changed on its own first line in a way that leaves the line identical; a test whose
title (and so its `targets.toml` id) is unchanged while its body is rewritten with new
assertions. A determined refactor can evade it. The Claude review is the second line on
those; neither is proof.

**Who opens PRs.** The policy (ADR 0154 § 2) is that agents open PRs as the **Claude
GitHub App**, never under the owner's user account, because an author cannot approve
their own PR. *Today* the agent sessions authenticate as the owner's account, so an
agent PR that fires the tripwire cannot get the owner's approval from GitHub.
Resolving that is an owner action (give agents the App identity, or have the owner
decide how such a PR merges).

### Graduation bar (BT-5718)

Owner decisions of 2026-12-02 (ADR 0154 § 10 records them):

1. **The bar.** A test graduates to `blocking` **on a target** when all hold: its last **10** gate runs
   that ran a leg on that target are all green for it; at least one of those is a **release-candidate**
   run (the rest edge or nightly); **no linked issue is open** (an issue whose state cannot be read
   holds the test, so `graduate.yml` needs `LINEAR_API_KEY`); and none of the 10 is **flaky**
   (red on any attempt of a run is red, so a result that went green on a re-run never counts).
   `status_by_target` therefore differs while a target catches up. Code: `lib/graduation.ts`
   `heldBack`/`findGraduations`; each run's title gives its channel. A dry run prints how many
   (test, target) pairs each condition holds back, so the missing runs are visible.
   Which runs count (BT-7006): a test of an isolated suite (J9, J3, perf, the isolated adversarial
   tests) is counted over the runs that include that suite's leg there, so an edge gate run, which never
   runs it, is not one of its runs. `graduate.yml` runs daily and when a release candidate's gate run
   completes: edge runs push the candidate out of a target's last 10 within hours.
2. **Order.** J8 and J10 first (user-data risk); then `cli/release` with `adversarial/signals` and
   `locks`; then J5; then the security tests; then the remaining Layer-1 contracts and adversarial tests.
   The bot applies the bar to every test, so the order is the order they are expected to meet it, not a
   gate the bot enforces.
3. **Windows** has no targets any more (owner decision, 2026-12-30, BT-7532).
4. **Security.** A red `blocking` security test fails the handshake by sha (`lib/security-tie.ts`,
   BT-5433), and an unlisted or missing ID fails `security-results`. The IDs graduate by the 10-night
   count of BT-5433 (not yet the release-candidate rule); the details stay private.
5. **Ceiling.** An incubating test with no open linked issue for more than **14 days** must graduate or
   be deleted, and a red incubating test must link an open issue
   (`lib/incubation.ts`, `scripts/governance/check-incubation.ts`, a step of `linked-issues.yml`: main and
   daily, because Linear is not reachable from a PR's checks). The clock runs from the commit that added
   the test, or from the day its last linked issue closed, and never before 2026-12-07, the day the
   check landed (`CEILING_STARTS`), so the first overdue is 2026-12-22. A perf test's clock does not count
   a target where perf is report-only by design (`GATED_TARGETS` in `lib/bench.ts`): it can never be
   green there (owner decision 2026-12-26, BT-7006). Nor does any test's clock count a target it is
   excluded on, where it never runs.
6. **Perf** graduates by the same bar, on linux-x86_64 and macos-arm64 only: there a green is a ratio to
   the previous release within `bench/thresholds.toml`'s limit (BT-5407). On a report-only target, or with
   no previous release measured, its green counts as skipped.
7. **Channels.** A test of an asset only some channels publish names them (`channels` in its entry): the
   J7 IDE tests and the .vsix test are `["nightly", "release"]` (owner decision 2026-12-26, BT-7006). A run
   of any other channel does not count them, neither for its result nor for graduation. On the channels
   it names, a skip still is not green, and once `blocking` a skip fails the leg.

Each gate run's step summary ends with a tally of (test, target) observations: blocking and incubating,
green and red, with the incubating reds listed (`lib/gate-tally.ts`), so a red that cannot fail the gate
is still visible at promotion time.

### Enforcement: checks only (owner decision)

The owner decided **not** to require a code-owner review on `main`. The enforced gate is
the required status checks: the `Governance` tripwire plus the Claude review.
`CODEOWNERS` stays so the owner is auto-requested on the owner-gated paths, but that is
**advisory**: nothing blocks a merge on it. (ADR 0154 § 2 describes a required code-owner
review; this repo deliberately enforces less, and this section is the record of that.)

### Settings only the owner can apply

Branch protection is a repository setting. Agents do not change it (and cannot). The
owner applies the following under **Settings → Rules → Rulesets → New branch ruleset**
(or classic branch protection) for target `main`:

1. **Require a pull request before merging.** Required approvals: **0**. Do **not**
   enable *Require review from Code Owners*.
2. **Require status checks to pass.** Do **not** require the branch to be up to date.
   Add these, with exactly these names:
   - `Governance`
   - `Claude BeamTalk Review`
   - `Harness (typecheck, self-tests) · ubuntu-24.04`
   - `Smoke vs edge (selector path)`
3. **No bypass list** (no admin bypass).
4. **Block force pushes** and **restrict deletions**.
5. **Settings → Actions → General:** enable *Allow GitHub Actions to create and
   approve pull requests* (the `Claude Review` bot posts an APPROVE).
6. **Graduation token:** add the repository secret `GRADUATION_BOT_TOKEN` (a
   fine-grained token or GitHub App token with `contents: write` and
   `pull-requests: write`). A PR opened with the default `GITHUB_TOKEN` does not start
   other workflows, so its required checks would never run. The graduation PR changes
   only `targets.toml`, so with these settings it merges once its checks pass.

Consequences to know: (a) a PR that fires the tripwire needs the owner's APPROVED review
as a user, which GitHub does not allow when the owner is also the author; with no bypass
such a PR can only merge if it is authored under another identity (the Claude App).
(b) Since BT-5715, `claude-review.yml` reviews every same-repo PR, whoever the author (the owner,
the Claude App, a bot branch). The job has no `if:`, so it is never skipped (a skipped required
job counts as passing): a draft or a fork PR fails it instead (the review needs a secret a fork
must not reach). A PR that touches `targets.toml`, `bench/thresholds.toml`,
`playwright.config.ts`, `package*.json`, `CODEOWNERS`, `.github/**`, `schemas/**`, `fixtures/**`
or `scripts/governance/**` always gets the full model, never the smaller config-only one, and
`fixtures/**` is in the review diff. (c) `anthropics/claude-code-action` will not review a PR
that changes `claude-review.yml` itself (the workflow must match the default branch), so such a
PR fails the review closed and only the owner can merge it.

## J9: downstream canaries

`tests/journeys/j9-canaries.test.ts` (BT-5310, ADR 0154 § 6) reads every
`packages/*.toml` of [beamtalk-registry](https://github.com/jamesc/beamtalk-registry), so
a new package is covered with no edit here. For each package it tests the **latest tag**
(the highest version in the index) and the **default branch**, records the commit each
resolved to, and runs two passes on fresh copies of the checkout:

| Test | What | Blocks? |
| --- | --- | --- |
| `latest tag › consumer` | `beamtalk build` + `beamtalk test` | blocking-class: `incubating`, then `blocking` once graduated |
| `latest tag › new warnings` | the same with `--warnings-as-errors`; red only if the consumer pass was green | never (`advisory`) |
| `default branch › consumer` / `› new warnings` | as above | never (`advisory`) |

**Canary repositories (`[[j9.repo]]`, BT-6584).** A repository of several packages that is
not in the registry index is listed in `targets.toml` as a `[[j9.repo]]` (`name`, an https
`git` URL), e.g. [beamtalk-examples](https://github.com/jamesc/beamtalk-examples). The
`J9 canary repos › default branch` tests clone it at its default branch (it has no tags) and run
both passes, as above, on every top-level directory with a `beamtalk.toml`; its record is
`j9/repo.<repo>.<dir>.json` (package `<repo>--<dir>`), a key no registry package's record can
have (a registry name has no `.`), and a `[[j9.repo]]` name may not contain `--`. They run in the same isolated J9 legs, sharded by repository. The consumer
test is `incubating` (it can graduate to blocking: the default branch is the only ref these
repositories have); the new-warnings test is `advisory`. A repository with no packages, or a
package directory whose name cannot be a record name, is a red. Removing a `[[j9.repo]]` is
weakening.

A tag whose index entry has `min-beamtalk` newer than the candidate (from
`beamtalk --version`) is skipped with a note. A red names its first
`(package, file, diagnostic)`. mint's latest tag carries the BT-5283/BT-5290
`x isError ifTrue: [^x]` regression.

**Isolation (ADR § 7).** J9 runs third-party code, so it runs only in `j9.yml`:
`permissions: {}`, no secrets, no cache, and it uploads only `report.json`, the JUnit XML
and the `j9/*.json` records. `report.yml` is a separate job that parses those as data
(Zod), computes each leg's result from `targets.toml`, escapes everything it prints, and
never executes anything it downloaded.

**Provenance (BT-5650, `lib/provenance.ts`).** A name proves nothing about who uploaded an
artifact, so no consumer reads one for its name. Each leg (a gate leg, a J9/J3/adversarial leg,
a perf leg) records the sha256 of every file it uploads as its job's `p<matrix.slot>` output, in a
step after its tests (on Linux, after the third-party user is stopped), and its consumer reads a
file only when its sha256 matches. `j9.yml` and `perf.yml` run their Linux legs (isolated, as
`uat-thirdparty`) in a job of their own, apart from the macOS and Windows legs, so no job that
runs third-party code as the runner user can write the outputs that vouch for a Linux leg. The
gate's `result` job records what it read and what it uploads (`gate-result-verdict-<attempt>`, the
J9 and perf report jobs' gate results) as one `uat-provenance` notice on its own job: a later
attempt's result job, graduate.yml, the linked-issues check and the status page read a file only
on that record. A file with no matching digest is absent: `inconclusive`, never `success`.

Since BT-5766 the same holds for the rest of what a Gate run's consumers read:
- **The handshake input.** The `Gate result` job writes `handshake-input-<attempt>` itself and
  records its sha256 in the same record. handshake.yml (`scripts/handshake-input.ts`), the security
  tie and the status page read it only on that record; an unrecorded one makes handshake.yml red
  and sends nothing.
- **The resolve bundle and the perf baseline.** The resolve job outputs the sha256 of each bundle's
  `manifest.json` (`manifest_sha256`, `baseline_manifest_sha256`). Every leg checks the bundle it
  downloads against it before installing: manifest.json hashes to it, every asset it lists is
  there with its sha256 and size, and nothing else is (`lib/provenance.ts` `verifyBundle`). The
  result job records the digest for the bundle and for `beamtalk-manifest-<run_id>-<attempt>`, whose
  name and contents are unchanged (promote.yml reads them by name). promote.yml could later check
  the manifest it downloads against that record: the `uat-provenance` notice of the run's `Gate
  result` job, entry `beamtalk-manifest-<run_id>-<attempt>`, file `manifest.json`.
- **Triage.** A Gate run's `report-*` bundles are read only on its records: each gate leg records
  the two files triage reads (`test-results/report.json`, `gate-result.json`) as its `r<slot>`
  output, and the J9 and perf report jobs export theirs as `triage_provenance`. An unrecorded
  bundle is a malformed leg (a harness issue), never a Bug of its own. Runs of the workflows in
  `lib/triage-input.ts` `BY_NAME_WORKFLOWS` hold no job that runs third-party code as the runner
  user, and are read by name.

**Triage.** The report job also uploads one `report-j9-<target>-otp<role>-<attempt>`
artifact per target, shaped like a gate leg's (the merged `report.json` and the gate result
the report job computed), so `triage.yml` files J9 reds like any other, for Gate runs and
for `edge-hourly` runs. A J9 red's message names its first `(package, file, diagnostic)`;
triage decides `toolchain` or `downstream`.

**When it runs.** `edge-hourly.yml`: on every edge publish (BT-5793) and hourly as a fallback, only if edge moved (a marker artifact per
edge version), linux, 4 shards, posting `uat/edge/<version>` on the merged commit.
`gate.yml`: nightly and release candidates on linux; weekly on `latest` on every target
(`[[j9.leg]]` in `targets.toml`).

Local run: `BEAMTALK_UAT_J9_PACKAGES=mint,hpack npx playwright test --project=journeys`
(`BEAMTALK_UAT_J9_SHARD=i/n` for one shard, `BEAMTALK_UAT_REGISTRY=<url|dir>` for
another index; `BEAMTALK_UAT_J9_PACKAGES` also selects canary repositories by name, and
`BEAMTALK_UAT_J9_REPOS=name=<https URL>[#branch],...` tests those canary repositories in place of
`targets.toml`'s, e.g. a branch with a deliberately broken example).

**Secret the owner adds:** `BEAMTALK_STATUS_TOKEN` (already used by `uat.yml`): a
fine-grained token on `jamesc/beamtalk` with *Commit statuses: write*. `edge-hourly`'s
report job uses it to post `uat/edge/<version>`; without it, or when the post fails, the
status is skipped with a warning (BT-5773). It is passed to the report job only, never to a J9 job.

## J3: registry packages

`tests/journeys/j3-packages.test.ts` (BT-5317, ADR 0154 § 5, § 6) is a newcomer's first
service. It runs `new --app`, then `deps add buccaneer` from the real registry, and checks
the lockfile (`schemas/lockfile.ts`) pins the closure. The `fixtures/hello_web` sources
are overlaid on `src/`, and the project builds with `build --warnings-as-errors`. `run .`
must print the `Started hello_web v` banner on stderr, and `GET /` on `$PORT` must answer
`200 hello from beamtalk` (`lib/http.ts`, which never reads a proxy). Then `workspace stop`
must leave nothing behind, followed by `deps update` and a warm rebuild. A second test
cuts the network (every proxy variable at a dead port): the locked project still builds
from its cache, and an uncached `deps add` fails, naming the package and the network. A third (BT-7271) builds an escript that
uses `http` from the registry and runs it with no `beamtalk` on PATH: it must print the body of
`HTTPClient get:` from a server on loopback.

J3 runs registry code, so it is `@thirdparty` and runs only in `j9.yml`, on its own leg
(`[[j3.leg]]`: linux, min-major; edge-hourly, nightly, release, weekly). The J9 report job reads
its result like a J9 shard's. Local run: `npm run uat:j3`.

## User-level perf (ADR 0154 § 8, BT-5321)

`tests/bench/perf.test.ts` measures what a user waits for, on the released bundle:
`compile.cold`, `compile.warm` (hello_web on buccaneer, offline), `lifecycle.new_build_test`,
`repl.startup`, `repl.eval_rtt`, `release.start`, `actor.throughput`, `actor.latency`,
`cluster.send` (in-VM, `fixtures/bench_app`), `registry.resolve.cold`/`.warm` (the real
registry) and `lsp.hover`/`.completion`/`.definition`. Each is a duration in ms.

- **Method** (`lib/bench.ts`, governed): 2 warmup + 5 measured runs; nearest-rank p50, p75,
  p95, reported. On macos-arm64 `release.start` and `actor.throughput` take 15 measured runs
  (`MORE_MEASURED_RUNS`, owner decision on BT-7254): single runs there vary up to tenfold, so the
  median of five pairs crossed the limit for an unchanged release.
- **The gate: the paired ratio** (owner decision on BT-5407). The previous stable release (resolved and verified by the resolve job)
  runs interleaved with the candidate, iteration by iteration, alternating which goes
  first. The median of the per-iteration ratios must be at most `ratio_limit` (1.5) in
  `bench/thresholds.toml`, on linux-x86_64 and macos-arm64; macos-x86_64 is
  report-only. A slow runner slows both sides, so it mostly cancels out. There are no fixed
  limits in ms.
- **No ratio**: with no previous release, or one that cannot run the scenario, a benchmark is
  report-only: skipped for graduation, and `inconclusive` once its test is `blocking`.
- **What it cannot see**: a slow drift over several releases, each below 1.5x. A release that
  deliberately does more work in a measured step breaches until it becomes the baseline (0.7.0's
  `ping`, which began to wait for the applications to start, was such a case for `release.start`).
- **Where**: `perf.yml`, three dedicated jobs per target that run nothing else (`[[perf.leg]]`:
  linux and macos-arm64 every nightly; every target on a release candidate and the weekly
  run; never edge). Two benchmarks, `lifecycle.new_build_test` and `repl.eval_rtt`, run in a
  job each (BT-5891), because their measure budgets (about 149 and 134 min with a baseline)
  cannot share one 150-min timeout; the other twelve share the third job. The measurements run registry code, so the jobs are isolated like J9's;
  perf.yml's report job reads their records as data and recomputes every statistic and gate
  against its own `bench/thresholds.toml`.
- **Result**: a breach is a `performance` red (triage files a performance Bug). It fails the
  gate result only once the test has graduated to `blocking` on that target.
- ci.yml's non-required **Perf suite vs edge** runs the linux leg against edge on a PR that
  changes the perf code, so a measurement meets a real toolchain before merge.
- Local run: `BEAMTALK_UAT_BASELINE=v0.10.0 npm run uat:perf` (no `BEAMTALK_UAT_BASELINE`:
  no ratio, so report-only).

## The promotion handshake (ADR 0154 § 10 step 3, BT-5314)

```
beamtalk release.yml ──beamtalk-artifact {channel: release, …}──▶ uat gate.yml
                                                                   │ resolve: download once, verify sha256
                                                                   │ every [[leg]] × layer, + J9 (release cadence)
                                                                   │ result: success | failure | inconclusive
                                                                   │ (run completes)
beamtalk ◀── status uat/release/<version> (display only) ──────────┤ handshake.yml (workflow_run)
beamtalk promote.yml ◀── uat-gate {tag, sha, version, assets, ─────┘
                          ide_image, result, run_id}
beamtalk promote.yml ──beamtalk-promoted {tag, version, sha}──▶ uat post-promotion.yml
                                                                   J1 unflagged on every target; red ⇒ P2 Bug
```

- **Result.** Only `blocking` tests count, on the channels they name; incubating and advisory reds never do.
  - `success`: every blocking test passed on every leg it gates on, including J9's
    latest-tag canaries.
  - `failure`: a blocking red of any class but `infra`/`superseded`, a blocking test that
    did not run, an unlisted test, a failed resolve, or a release candidate whose private security
    tests did not run (owner decision 2026-12-26, BT-7006). If their run was not started, the Gate
    run itself fails and says why; if it was started and recorded no results, the Gate run stands and
    the `uat-gate` sent is `failure`, until the results arrive and a fresh one is sent. A nightly
    only reports it.
  - `inconclusive`: nothing failed, but a blocking red is `infra`/`superseded`, a leg
    left no result, or a report has errors. For `infra`, triage.yml re-runs the failed
    jobs once, only when no red in the run fails the gate (BT-5716). Legs install from
    resolve's artifact, and the re-run sends a fresh result.
  - **How (BT-5716).** The `result` job runs apart from the legs, from its own checkout,
    and evaluates each leg's raw report (`leg-report-*`) against its own `targets.toml`.
    Every attempt counts: a re-run that passes does not clear an earlier red. A grepped
    leg's expected tests are listed from that checkout; a leg that ran no tests is red.
  - The run is green only on `success`.
- **When.** `handshake.yml` runs on `workflow_run` once the Gate run has **completed**,
  so promote.yml sees a concluded run. It reads the `result` job's
  `handshake-input-<attempt>` artifact. `success` is sent only for a run that concluded
  `success`. A cancelled run sends nothing.
- **Status.** `uat/<channel>/<version>` on the payload's commit, for release and nightly
  runs (`success` / `failure` / `error`). Display only: a failed post is a warning.
  `uat/edge/<version>` is edge-hourly's.
- **Dispatch.** `channel: release` only: `repository_dispatch` `uat-gate` to
  jamesc/beamtalk.
  - Payload: `schemas/dispatch.ts` `UatGatePayload`, which is strict. `assets` is echoed
    unchanged, `ide_image` is `null` when the candidate had none, and `run_id` is a number.
  - promote.yml (BT-5315) verifies it and promotes only on `success`.
- **The manifest artifact (BT-5759).** promote.yml reads the gate run's `manifest.json` from
  `beamtalk-manifest-<run_id>-<attempt>`: resolve's `manifest.json` alone (`schemas/manifest.ts`),
  byte for byte the one inside `beamtalk-artifact-<run_id>-<attempt>`, uploaded by the same
  `resolve` job whenever it uploads the bundle, kept 7 days (as the bundle: promote.yml has 7
  days from the gate). `<attempt>` is resolve's attempt, so a re-run of failed jobs leaves
  `-<n>` at the attempt that resolved: both artifacts always carry the same suffix, and
  promote.yml's attempt rule for `beamtalk-artifact-<run_id>-<n>` applies unchanged. Like every
  artifact of a run that executes the candidate or third-party code (on macOS and Windows as the
  runner user: the residual risk in CLAUDE.md § Third-party code), a name proves nothing about who
  uploaded it: promote.yml treats the manifest as data and cross-checks it against the `uat-gate`
  payload (`tag`, `sha`, `assets`). Downloading the whole bundle (every target's archives, ~500 MB)
  just for that file ran into GitHub's artifact egress limit for v0.7.0. The name, the job and
  the contents are pinned by `tests/harness/manifest-artifact.test.ts`; changing them changes
  promote.yml's contract.
- **Post-promotion.** `post-promotion.yml` runs on `beamtalk-promoted` `{tag, version,
  sha}`, or by hand with the same inputs. One leg per target follows
  docs/beamtalk-installation.md with no flags:
  - Linux and macOS: `curl -fsSL https://beamtalk.dev/install.sh | sh`.
  It asserts:
  - `releases/latest` is the promoted tag;
  - the installed binaries are that tag's archive bytes;
  - `--version` is the dispatched version;
  - `doctor` is healthy.
  Any red fails the leg; triage.yml files it at priority 2.
- **Blocking set.** `blocking_set = "phase2"` in `targets.toml` marks the initial set:
  - contracts for the 7 commands;
  - J1;
  - J2;
  - J4 on linux and macOS;
  - J9's latest-tag build and test.
  Each member is `blocking`, or `incubating` with its Bug linked.
- **Legacy.** gate.yml's `report` job still posts the old `uat-gate` *commit status*. It stays until
  promote.yml consumes the dispatch.

**Preferred: the gate's GitHub App (BT-5716).** Create a GitHub App owned by `jamesc` with
**Commit statuses: Read and write** and **Contents: Read and write**, install it on
`jamesc/beamtalk` only, and set the repository variable `BEAMTALK_GATE_APP_ID` and the secret
`BEAMTALK_GATE_APP_KEY` (its private key) here. Each step then mints a one-hour token for
jamesc/beamtalk with only the permission it needs (a status: statuses write and contents read;
the dispatch: contents write). Until they are set, the steps fall back to the PAT below and warn.
Once the App works, delete `BEAMTALK_STATUS_TOKEN`.

**Fallback secret** (owner decision: one token). `BEAMTALK_STATUS_TOKEN` is a
repository secret of beamtalk-uat. Without it (and without the App), each handshake step skips with a notice.

| Token | Permissions on `jamesc/beamtalk` only | Used for |
| --- | --- | --- |
| Fine-grained PAT, resource owner `jamesc`, *Only select repositories*: `jamesc/beamtalk` | **Commit statuses: Read and write** and **Contents: Read and write** (`POST /repos/{owner}/{repo}/dispatches` requires Contents: write; GitHub has no dispatch-only permission) | the `uat/<channel>/<version>` status, the `uat-gate` dispatch, and gate.yml's legacy `uat-gate` status |

If the dispatch answers 403 or 404, the job logs "token lacks Contents: write on
jamesc/beamtalk". Widen the token at *GitHub → Settings → Developer settings →
Fine-grained tokens*.

## Workflow triggers

`post-promotion.yml` runs on `repository_dispatch` `beamtalk-promoted` (from beamtalk's
promote.yml) and `workflow_dispatch` with a tag.

`gate.yml` runs on `repository_dispatch` `beamtalk-artifact` (the ADR § 3 payload),
and `workflow_dispatch` with a selector. `ci.yml` runs the
harness self-tests and a smoke against `edge` on every PR.
`governance.yml` runs on every PR and review; `graduate.yml` runs daily.
A `repository_dispatch` of any other type (the retired `beamtalk-release` included) triggers nothing, silently.
`gate.yml` also runs weekly on `latest`; `edge-hourly.yml` runs on every edge publish and hourly as a fallback (J9 on edge).
`gate.yml` calls `perf.yml` (user-level perf, BT-5321) on a nightly, a release candidate and
the weekly run, never on edge.

`status.yml` rewrites the **UAT status** issue (label `uat-status`, a hidden marker) after
every Gate run, daily, and by hand: the latest run per channel, the newest nightly and edge
legs as a target × OTP grid, the targets.toml counts and the green streaks toward graduation,
the latest nightly's incubating reds with their linked issues, the linked-issues check and the
graduation workflow's last run
(`lib/status-page.ts`, `scripts/status-page.ts`). It has only the run's token (`contents: read`,
`actions: read`, `issues: write`). The Gate artifacts are read as untrusted data, exactly as
graduate.yml reads them, and the page prints only listed test ids, targets, counts, statuses
and `BT-n` links, never an error line. Pinning the issue is a one-time owner action.

The fast set (ADR § 10, through `fast-set.yml`): `edge-fast.yml` runs on every
`beamtalk-artifact` dispatch for the **edge** channel (linux-x86_64, OTP min-major,
2 shards; a newer edge cancels the run in flight). `edge-hourly-macos.yml` runs on every edge
publish and hourly as a fallback (macos-arm64, OTP max-major, 2 shards) and only when edge
moved: it remembers the sha256 of the macOS archive it last ran (a marker artifact, BT-5650)
and skips the same build. GitHub dropped most scheduled runs of both edge-hourly workflows
(about one a day), so the edge `beamtalk-artifact` dispatch wakes them too (BT-5793); each
still resolves the current edge by selector, and a nightly or release dispatch does nothing. Both also take `workflow_dispatch` (against `edge`).

## PR gate (called from a beamtalk PR)

`pr-gate.yml` (BT-5327, ADR 0154 § 10 Phase 8) runs the **edge-fast set** (contracts, J2, J4:
the `@fast` tests, `--grep-invert '@thirdparty|@install'`) on **linux-x86_64, OTP min-major,
2 shards** against a bundle a beamtalk PR built itself. The result is informational: beamtalk
decides whether to require it. **J1 and J8 do not run here:** every `@install` test
(J1, J8) drives `install.sh` or the previous *published* release (`lib/install.ts`), which a local
bundle is not; they are covered by the release gate and post-promotion. It is a separate reusable workflow, not `fast-set.yml` or
`gate.yml`: a called workflow gets at most the caller's token, and fast-set's resolve job holds
`actions: write` (to cancel a superseded rolling release), so a caller granting only
`contents: read` could not start it. A local bundle is never superseded, so this one needs no write
permission. (`github.repository` in a called workflow is also the *caller's*, so every checkout
here names `jamesc/beamtalk-uat` and a ref.)

**The call** (from a beamtalk job, after the job that uploaded the artifact):

```yaml
uat:
  needs: build-bundle
  permissions:
    contents: read          # all pr-gate asks for; it cannot take more than the caller grants
  uses: jamesc/beamtalk-uat/.github/workflows/pr-gate.yml@<uat-sha>   # pin a sha of uat's main
  with:
    version: local:beamtalk-pr-bundle     # local:<name of the artifact uploaded in THIS run>
    layers: edge-fast                     # the only value (default); anything else fails resolve
    sha256: ${{ needs.build-bundle.outputs.sha256 }}   # of the archive; empty: use a .sha256 file
    uat_ref: <uat-sha>                    # required: the SAME sha as in `uses:`
  # no `secrets:`: pr-gate declares none, and never pass it any
```

| Input | Required | Meaning |
|---|---|---|
| `version` | yes | `local:<artifact>`: the Actions artifact (a name of letters, digits, `.` `_` `-`) the caller uploaded **earlier in the same run**. A called workflow runs inside the caller's run, so `download-artifact` finds it with no `run-id`. |
| `layers` | no | `edge-fast` (default). The only supported set. |
| `sha256` | no | Hex sha256 of the `linux-x86_64` archive. It wins over a sidecar. |
| `uat_ref` | yes | The beamtalk-uat ref the tests are taken from. Pass the same sha as in `uses:`, so a re-run of a PR tests with the rules it started with. |

**The artifact** holds, at its top level: `beamtalk-<version>-linux-x86_64.tar.gz` (exactly one;
the name and layout `package-release.sh` gives a release archive), and optionally
`beamtalk-<version>-linux-x86_64.tar.gz.sha256` (used only if the `sha256` input is empty) and
`otp-support.toml` (the PR's own OTP window; else `main`'s is read). With neither a `sha256` input
nor a sidecar, resolve fails: there is no unverified path. A sidecar travels in the same artifact as
the archive, so it catches corruption, not tampering: pass `sha256` from the building job's output for that. A checksum mismatch is an integrity
failure, never `superseded`.

**What it leaves in the caller's run:** artifacts `uat-pr-artifact-<run>-<attempt>` (the verified
bundle), `uat-report-linux-x86_64-otp<N>-<shard>-<attempt>` (reports and failure bundles) and
`uat-leg-report-linux-x86_64-otp<N>-<shard>-<attempt>` (the leg's report.json alone, BT-5716), jobs
`Resolve the local bundle`, `linux-x86_64 · OTP <N> · <shard>/2` and `PR gate result`. `PR gate result`
is red when resolve failed or a **blocking** test is red; a red `incubating` test does not fail it
(`targets.toml` decides, as in every gate). Since BT-5716 it decides from the legs' raw reports in its
own job: a blocking `@fast` test that ran on no shard, or a shard that ran no tests, is red too. It caches nothing in the caller's scope.

Reds of a PR gate run are **not** filed by `triage.yml` (it only sees uat's own runs): the PR author
reads the run.

## Requirements

- `gh` (authenticated, to resolve releases), Node 22, Erlang/OTP on `PATH`, `just`, and `tar`/`unzip`.
- `python3` on POSIX (`python` on Windows), for the REPL terminal tests (stdlib only).

In a fresh cloud session (Claude Code on the web), `scripts/setup-cloud.sh` provisions
**Erlang/OTP** (pinned by `.tool-versions`, installed via `mise`, the same mechanism CI's
`setup-beam` and the beamtalk repo use) and **just**, and skips anything already
installed. A `SessionStart` hook (`.claude/settings.json`) runs it on the first session.

## CI

- **`ci.yml`**, on every PR and push to `main`: `harness` (typecheck, the harness
  self-tests on Linux and Windows, shellcheck of the setup scripts), `smoke` (plumbing
  smoke against `edge` through the selector path) and `gate-edge` (the whole suite against
  `edge` on one Linux leg; a red `blocking` test fails it, a red `incubating` one does not).
- **`gate.yml`**: the acceptance gate (above). Its `report` job posts the `uat-gate`
  commit status (context `uat-gate`, states `success` / `failure`) on the beamtalk release
  tag, for **release-channel `repository_dispatch` runs only**: the same status, context and
  trigger condition the retired `uat.yml` posted, and the signal beamtalk's promotion flow
  keys off. It reads the secret `BEAMTALK_STATUS_TOKEN` (commit statuses: write on
  `jamesc/beamtalk`) by name and skips cleanly when it is absent. It stays for backward
  compatibility until promote.yml (BT-5315) reads the `uat-gate` dispatch; a failure to post
  it is a warning (see [The promotion handshake](#the-promotion-handshake-adr-0154--10-step-3-bt-5314)).
- **`handshake.yml`** and **`post-promotion.yml`**: the promotion handshake (above).
