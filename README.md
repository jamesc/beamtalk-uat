# beamtalk-uat

The external **acceptance gate** for [Beamtalk](https://github.com/jamesc/beamtalk)
(Linear epic BT-5302, [ADR 0154](https://github.com/jamesc/beamtalk/blob/main/docs/ADR/0154-uat-external-acceptance-gate-for-full-environments.md)).
It follows the Swamp gate pattern:
<https://stack72.dev/the-gate-between-our-agent-code-and-our-users/>.

**The published artifacts are what's under test, never source.** The gate installs
the release bundle a user installs, with only what a user has (their OS, their
Erlang/OTP, the public registry), and drives it. See `CLAUDE.md` for the rules.

> **Migration state (BT-5303, Phase 0).** The harness is a TypeScript project on
> Playwright Test + Zod. The legacy Rust harness (`src/`, `tests/*.rs`, `Cargo.*`,
> `projects/`, `uat.yml`, the sections marked *legacy* below) stays until BT-5305's
> J1/J2 and first contracts are green on all four targets against `latest`; the PR
> that switches `uat.yml` deletes it.

## Quick start

```sh
just install                       # npm ci
just test                          # the harness's tests of itself (hermetic)
just uat                           # the gate vs the latest release (needs gh, Erlang/OTP)
just uat edge                      # ... vs the rolling edge pre-release
just uat v0.4.0                    # ... vs one release
just uat-local ~/.beamtalk/bin/beamtalk   # ... vs a binary you already have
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
| `lib/project.ts`, `lib/rpc.ts`, `lib/pty.ts`, `lib/install.ts` | Scaffold/snapshot helpers; hand-rolled stdio JSON-RPC (LSP `Content-Length`, MCP newline) with no JSON-RPC library; a pty driver (POSIX, stdlib python3) for REPL tests; the installer channel flag and candidate artifact for J1. |
| `lib/otp.ts` | OTP major detection/assertion, and the documented per-target OTP install used by J1 (`documentedInstall`). |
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
| `tests/journeys/` | User journeys (ADR § 6, project `journeys`): J1 install (the documented `install.sh`), J2 project lifecycle, `j4-releases.test.ts` (release verbs, TLS + loopback client, `--upgrade-from`, restart upgrade), the interim LSP/MCP tests (`j6-interim`, absorbed into J6 by BT-5322), and `j9-canaries.test.ts` (downstream canaries, run only in `j9.yml`). Adversarial tests arrive in later phases (ADR § 5). |
| `fixtures/` | Real Beamtalk packages the journeys copy and drive (`hello_release`: J4). |
| `lib/release.ts`, `lib/node.ts`, `lib/tls.ts`, `lib/erlterm.ts` | Build a release and drive its launcher (`bin/<n>`, `bin/<n>.cmd`); node readiness, bounded exit and the per-test private epmd; a test CA + `ssl_dist` option file via `openssl`; a reader for the Erlang terms `rpc` prints. |
| `lib/registry.ts`, `lib/canary.ts` | J9: the registry index (latest tag, `min-beamtalk`, sharding), the consumer and `--warnings-as-errors` passes, and the per-package records. |
| `lib/j9-report.ts`, `scripts/j9-report.ts` | The J9 report job: reads the isolated jobs' artifacts as data and computes the result. |
| `.github/workflows/gate.yml` | The gate: `resolve` -> `gate` (target x OTP x shard) + `j9` -> `result` (success/failure/inconclusive). Also weekly on `latest`. |
| `.github/workflows/handshake.yml` | After a beamtalk-dispatched Gate run completes: the `uat/<channel>/<version>` status and the `uat-gate` dispatch to beamtalk. |
| `.github/workflows/post-promotion.yml`, `tests/promotion/` | After a promotion: J1 unflagged on every target (project `promotion`, never a gate project); a red is a priority-2 Bug. |
| `lib/gate-result.ts`, `scripts/gate-verdict.ts` | A leg's gate result from its report and `targets.toml`, and the run's result from every leg (`runVerdict`). |
| `lib/handshake.ts`, `scripts/handshake.ts` | What a decided run sends back to beamtalk: the `uat/<channel>/<version>` status and the `uat-gate` dispatch. |
| `.github/workflows/fast-set.yml` | Reusable: the `@fast` tests on one target and OTP role over N shards, with the gate's resolve/superseded/verdict rules. Called by `edge-fast.yml` and `edge-hourly-macos.yml`. |
| `.github/workflows/j9.yml`, `report.yml` | J9's isolated jobs (`permissions: {}`, no secrets) and the report job that reads their artifacts as data (ADR § 7). |
| `.github/workflows/edge-hourly.yml` | Hourly, if edge moved: J9 on the latest edge (4 shards) and a `uat/edge/<version>` status on the merged commit. |

## How a run works

1. **`resolve`** takes the trigger (a `beamtalk-artifact` payload, a legacy
   `beamtalk-release` payload, or a selector). It downloads every asset **once**,
   checks each sha256 (the payload's `assets` map; for the legacy type the published
   `.sha256` files) and uploads one workflow artifact: `assets/` + `manifest.json`.
2. A hash that no longer matches means the rolling release (`edge`/`nightly`) was
   replaced mid-flight. The run ends **`superseded`**: cancelled, nothing filed.
   A mismatch on a tagged release is a real integrity failure. Concurrency groups
   cancel the older run for `edge` and `nightly`, never for a release.
3. **`gate`** runs one job per leg in `targets.toml`: `linux-x86_64`
   (`ubuntu-24.04`, OTP min and max), `macos-arm64` (`macos-15`, max),
   `macos-x86_64` (`macos-15-intel`, min), `windows-x86_64` (`windows-2022`, max).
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
registered on that port as a leak, then kills that epmd.

**Every gated test (everything under `tests/` except `tests/harness/`) needs a `[[test]]` entry in
`targets.toml`**, id `<file under tests/>::<title>`, status `incubating`. A test that
runs but is not listed fails its leg, and the harness self-test
`every test in the gated project is listed` fails the PR. A red `incubating` test
files a Bug but never fails the gate result; after 10 consecutive green nightlies on a
target, `graduate.yml` opens a PR that makes it `blocking` there.

## Governance

The rules are in [`CLAUDE.md`](./CLAUDE.md) (and `AGENTS.md`, which says the same).
ADR 0154 § 2 and § 10 define the mechanisms; this section is how they are wired and
what the **owner** has to switch on.

| Mechanism | Where | What it does |
| --- | --- | --- |
| Code owners (advisory) | `CODEOWNERS` | `schemas/**`, `bench/thresholds.toml`, `targets.toml`, `playwright.config.ts`, `.github/**`, `CODEOWNERS` and `scripts/governance/**` are owned by the owner, who is auto-requested as reviewer when a PR touches them. All expected values that are not inline in a test step live there. **Advisory:** branch protection does not require a code-owner review (owner decision, see below). |
| Tripwire | `.github/workflows/governance.yml` (required check `Governance`) | Diffs `tests/**` and `lib/**` against the base. Fails, pending an APPROVED review from the owner (read from the reviews API: the owner's login, `type: User` not an App, on the **head SHA**), when a PR deletes a line with `expect(` or `.parse(`, deletes a `test(` or `step(` block, adds `.skip`/`.fixme`/`.only`, or changes the constants in `lib/bench.ts`. `governance-rerun.yml` re-runs it for the head SHA when a review is submitted or dismissed. The checker runs from the **base** revision, and the owner login is read from the base's `CODEOWNERS`, so a PR cannot weaken the check that judges it. It is a **tripwire, not proof**: a re-indented or moved line is not a deletion, and a determined refactor can evade it. Together with the Claude review it is the enforced gate. Fixture tests: `tests/harness/governance.test.ts`. |
| Incubating / blocking | `targets.toml`, `scripts/governance/gate-result.ts`, `gate.yml` | Each leg's result is computed from `targets.toml`, not from Playwright's exit code: a red `blocking` test (on a target and OTP role it declares), an unlisted test or a report error fails the leg; a red `incubating` test is a warning plus a Bug to file. |
| Graduation bot | `.github/workflows/graduate.yml`, `scripts/governance/graduate.ts` | Daily. Reads the last 10 completed nightly gate runs (the `gate-result-*` artifacts) and opens one PR (`bot/graduation`) flipping a test to `blocking` on each target where it was green in all 10. It never demotes. |
| Triage | `.github/workflows/triage.yml`, `lib/classify.ts`, `lib/triage.ts`, `scripts/triage/` | After every Gate run (and by `workflow_dispatch` with a run id). Files each red as a Linear Bug, deduplicated by fingerprint; failure classes, `infra` re-run, `flaky`, incubating links. Secrets `LINEAR_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` (missing = dry run). |

**Who opens PRs.** The policy (ADR 0154 § 2) is that agents open PRs as the **Claude
GitHub App**, never under the owner's user account, because an author cannot approve
their own PR. *Today* the agent sessions authenticate as the owner's account, so an
agent PR that fires the tripwire cannot get the owner's approval from GitHub.
Resolving that is an owner action (give agents the App identity, or have the owner
decide how such a PR merges).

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
   - `Harness (typecheck, self-tests) · windows-2022`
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
(b) `claude-review.yml` only reviews PRs authored by `jamesc`; a PR authored by the App
is skipped by it (a skipped required job counts as passing).
Composed, (a) and (b) leave a gap once agents use the App identity: an App-authored PR
that touches an owner-gated path outside `tests/**`/`lib/**` (`schemas/**`,
`targets.toml`, `bench/thresholds.toml`, `playwright.config.ts`, `scripts/governance/**`)
gets no review from any mechanism. It is moot today (agents authenticate as the owner,
so the Claude review runs). Widen `claude-review.yml`'s author condition before that
changes.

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

A tag whose index entry has `min-beamtalk` newer than the candidate (from
`beamtalk --version`) is skipped with a note. A red names its first
`(package, file, diagnostic)`. mint's latest tag carries the BT-5283/BT-5290
`x isError ifTrue: [^x]` regression.

**Isolation (ADR § 7).** J9 runs third-party code, so it runs only in `j9.yml`:
`permissions: {}`, no secrets, no cache, and it uploads only `report.json`, the JUnit XML
and the `j9/*.json` records. `report.yml` is a separate job that parses those as data
(Zod), computes each leg's result from `targets.toml`, escapes everything it prints, and
never executes anything it downloaded.

**Triage.** The report job also uploads one `report-j9-<target>-otp<role>-<attempt>`
artifact per target, shaped like a gate leg's (the merged `report.json` and the gate result
the report job computed), so `triage.yml` files J9 reds like any other, for Gate runs and
for `edge-hourly` runs. A J9 red's message names its first `(package, file, diagnostic)`;
triage decides `toolchain` or `downstream`.

**When it runs.** `edge-hourly.yml`: hourly, only if edge moved (a marker artifact per
edge version), linux, 4 shards, posting `uat/edge/<version>` on the merged commit.
`gate.yml`: nightly and release candidates on linux; weekly on `latest` on every target
(`[[j9.leg]]` in `targets.toml`).

Local run: `BEAMTALK_UAT_J9_PACKAGES=mint,hpack npx playwright test --project=journeys`
(`BEAMTALK_UAT_J9_SHARD=i/n` for one shard, `BEAMTALK_UAT_REGISTRY=<url|dir>` for
another index).

**Secret the owner adds:** `BEAMTALK_STATUS_TOKEN` (already used by `uat.yml`): a
fine-grained token on `jamesc/beamtalk` with *Commit statuses: write*. `edge-hourly`'s
report job uses it to post `uat/edge/<version>`; without it the status is skipped with a
notice. It is passed to the report job only, never to a J9 job.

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

- **Result.** Only `blocking` tests count; incubating and advisory reds never do.
  - `success`: every blocking test passed on every leg it gates on, including J9's
    latest-tag canaries.
  - `failure`: a blocking red of any class but `infra`/`superseded`, a blocking test that
    did not run, an unlisted test, or a failed resolve.
  - `inconclusive`: nothing failed, but a blocking red is `infra`/`superseded`, a leg
    left no result, or a report has errors. For `infra`, triage.yml re-runs the failed
    jobs once. Legs install from resolve's artifact, and the re-run sends a fresh result.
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
- **Post-promotion.** `post-promotion.yml` runs on `beamtalk-promoted` `{tag, version,
  sha}`, or by hand with the same inputs. One leg per target follows
  docs/beamtalk-installation.md with no flags:
  - Linux and macOS: `curl -fsSL https://beamtalk.dev/install.sh | sh`.
  - Windows: the latest release's zip, with `bin\` on PATH.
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
- **Legacy.** uat.yml still posts the old `uat-gate` *commit status*. It stays until
  promote.yml consumes the dispatch.

**Secret the owner sets** (owner decision: one token). `BEAMTALK_STATUS_TOKEN` is a
repository secret of beamtalk-uat. Without it, each handshake step skips with a notice.

| Token | Permissions on `jamesc/beamtalk` only | Used for |
| --- | --- | --- |
| Fine-grained PAT, resource owner `jamesc`, *Only select repositories*: `jamesc/beamtalk` | **Commit statuses: Read and write** and **Contents: Read and write** (`POST /repos/{owner}/{repo}/dispatches` requires Contents: write; GitHub has no dispatch-only permission) | the `uat/<channel>/<version>` status, the `uat-gate` dispatch, and uat.yml's legacy `uat-gate` status |

If the dispatch answers 403 or 404, the job logs "token lacks Contents: write on
jamesc/beamtalk". Widen the token at *GitHub → Settings → Developer settings →
Fine-grained tokens*.

## Workflow triggers

`post-promotion.yml` runs on `repository_dispatch` `beamtalk-promoted` (from beamtalk's
promote.yml) and `workflow_dispatch` with a tag.

`gate.yml` runs on `repository_dispatch` `beamtalk-artifact` (the ADR § 3 payload),
`repository_dispatch` `beamtalk-release` (legacy `{version, tag}`, accepted until the
release after Phase 0) and `workflow_dispatch` with a selector. `ci.yml` runs the
harness self-tests (Linux and Windows) and a smoke against `edge` on every PR.
`governance.yml` runs on every PR and review; `graduate.yml` runs daily.
`gate.yml` also runs weekly on `latest`; `edge-hourly.yml` runs hourly (J9 on edge).

The fast set (ADR § 10, through `fast-set.yml`): `edge-fast.yml` runs on every
`beamtalk-artifact` dispatch for the **edge** channel (linux-x86_64, OTP min-major,
2 shards; a newer edge cancels the run in flight). `edge-hourly-macos.yml` runs hourly
(macos-arm64, OTP max-major, 2 shards) and only when edge moved: it remembers the
sha256 of the macOS archive it last ran (an Actions cache marker) and skips the same
build. Both also take `workflow_dispatch` (against `edge`).

---

# Legacy Rust harness (removed at switch-over)

## Requirements

- `gh` (authenticated), Erlang/OTP on PATH, and `cargo` + `just`.

In a fresh cloud session (Claude Code on the web), run `scripts/setup-cloud.sh`
to install the missing pieces — it provisions **Erlang/OTP** (pinned by
`.tool-versions`, installed via `mise` — the same mechanism CI's `setup-beam`
and the beamtalk repo use, so the OTP version never drifts from what the
released bundle is built against) and **just** (Rust/cargo, `gh`, `tar`/`unzip`
are assumed present) and skips anything already installed. A `SessionStart`
hook (`.claude/settings.json`) runs it automatically on the first session,
guarded by a marker file. The script deliberately installs
no Elixir/Mix toolchain: the LiveView IDE isn't part of the released bundle UAT
drives, and the gate-consistent way to test it later is a self-contained
`mix release` OTP tarball that needs no host Elixir.

## CI

Two workflows, with distinct jobs:

- **`.github/workflows/ci.yml`** — PR CI for the *harness itself*, on every
  `pull_request` and push to `main`. A hermetic `check` job (fmt, clippy, the
  lib unit tests, a build, shellcheck on the setup scripts — no network/Erlang)
  and an `e2e` job that installs Erlang/OTP and runs the full `#[ignore]d`
  scenario suite against **edge** on one Linux leg, so harness changes meet a
  real toolchain before merge. Edge (not `latest`) because the harness is
  developed against the toolchain tip — `edge` is the rolling Linux pre-release
  beamtalk republishes on every merge to `main` (`edge.yml`), so it always
  carries features that have landed but aren't in a tagged release yet, with no
  nightly-cadence lag. Validating a *specific* released version is the release
  gate's job (below).
- **`.github/workflows/uat.yml`** — the release acceptance gate (below).

The `uat.yml` gate installs a released bundle and runs the full scenario suite
across the release platforms (Linux, macOS x86_64 / arm64, Windows). It runs on:

- **`repository_dispatch`** (event-type `beamtalk-release`) — fired by
  jamesc/beamtalk's `release.yml` (BT-2449) after a release is published; tests
  that exact version (read from `client_payload.version`).
- **`workflow_dispatch`** — manual run with a `version` input
  (`latest` / `nightly` / `vX.Y.Z`).
- **`schedule`** — nightly cron against the rolling `nightly` release.

Job status reflects pass/fail and failed scenarios are surfaced in the job
summary. See `CLAUDE.md` for the gate philosophy and how to add scenarios.

### Reporting back onto the beamtalk release (BT-2453)

On the **`repository_dispatch`** path — i.e. a real published release — a final
`report` job posts the UAT outcome as a **GitHub commit status** (context
`uat-gate`) on the commit the released tag points at, in `jamesc/beamtalk`. The
result is then visible from the originating release/tag, and the status's
`target_url` links straight to this UAT run, so a failure is one click away from
the failing logs.

This is **non-blocking / reporting mode**: the status is informational and does
not (yet) gate the release. The job:

- fires **only** on `repository_dispatch` (manual `workflow_dispatch` and
  nightly `schedule` runs post nothing — they don't map to a tagged release);
- runs with `if: always()` and derives pass/fail from the matrix job result, so
  a failing or cancelled leg reports `failure`, never a false `success`;
- resolves the dispatch payload's `tag` (e.g. `v0.4.0`) → commit SHA via the
  GitHub API, then `POST`s `/repos/jamesc/beamtalk/statuses/{sha}`.

It needs **`secrets.BEAMTALK_STATUS_TOKEN`** — a PAT / fine-grained token scoped
to `jamesc/beamtalk` with *commit statuses: write* (classic scope `repo:status`),
provisioned separately as a repo secret. This is **distinct** from beamtalk's
`UAT_DISPATCH_TOKEN` (BT-2449): that token writes the dispatch *into* this repo;
`BEAMTALK_STATUS_TOKEN` writes the status *into* beamtalk. `GITHUB_TOKEN` can't
be used because it has no write access to another repository.

### Flipping to a blocking promotion gate (follow-up)

> Superseded by [The promotion handshake](#the-promotion-handshake-adr-0154--10-step-3-bt-5314)
> (BT-5314): promotion keys off the `uat-gate` **dispatch**, not this commit status.

Today the gate **reports**; it does not block. The path to a true
[promote-on-pass gate](https://stack72.dev/the-gate-between-our-agent-code-and-our-users/)
— where a failing UAT run prevents the release from reaching users — is:

1. **Publish as a pre-release.** beamtalk's `release.yml` tags and uploads the
   bundle but marks the GitHub release `prerelease: true`, and `install.sh`'s
   `latest` pointer is **not** moved to it yet. Users on `latest` keep the prior
   known-good version.
2. **Dispatch UAT.** The existing `repository_dispatch` (BT-2449) fires; this
   suite installs the pre-release bundle and runs every scenario across all
   platforms — exactly as now.
3. **Promote on pass.** When the gate is green, a promotion step (in beamtalk,
   keyed off the `uat-gate` commit status this job posts) flips the release from
   pre-release → full release **and** advances the `install.sh` `latest`
   pointer to the new version.
4. **Failure blocks promotion.** A red `uat-gate` status leaves the release as a
   pre-release and `latest` unchanged, so the regression never reaches users on
   the default install path; the failing run is linked from the status for
   triage.

Flipping requires no change to the assertion surface — only wiring the existing
`uat-gate` status into beamtalk's release flow as a required, promotion-gating
check. It is intentionally deferred until the reporting signal is trusted.
