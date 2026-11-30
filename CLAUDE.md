# beamtalk-uat — agent guide

This repo is the **acceptance gate** for Beamtalk (Linear epic BT-5302,
[ADR 0154](https://github.com/jamesc/beamtalk/blob/main/docs/ADR/0154-uat-external-acceptance-gate-for-full-environments.md)).
It is a *separate consumer* of Beamtalk, modelled on the Swamp gate pattern
(<https://stack72.dev/the-gate-between-our-agent-code-and-our-users/>).

## The rules (ADR 0154 § 2)

Read these before you touch anything. They are not suggestions.

1. **Tests are more accurate than the code under test.** When a test fails, the
   default assumption is that Beamtalk (the toolchain, IDE, extension or
   installer) must change, not the test.
2. **Never weaken, relax, skip or update a test, schema or threshold to match
   current behaviour unless the owner explicitly asks you to update the UAT.**
   That covers:
   - loosening a Zod schema;
   - raising a perf threshold or multiplier;
   - widening a timeout, or adding a retry;
   - adding a target or OTP exclusion;
   - demoting a `blocking` test to `incubating`;
   - changing the perf method;
   - `.skip`, `.fixme`, `.only`, or deleting an `expect(`, a `.parse(`, a `test(`
     or a `step(`.
3. **Every red files a Linear Bug** against `BT`. `triage.yml` files the reds of Gate
   runs (BT-5309); you file the ones it cannot see (a crash while developing a test, a
   contract drift by hand). See [Filing a Bug](#filing-a-bug).
4. **Every regression gets a permanent test.** A bug found against a published
   artifact by hand, by a user or by a downstream package is not closed until uat
   has a test that fails on the broken release and passes on the fixed one.
   BT-5283 and BT-5264 are the first two.
5. **Independence.** uat never imports, vendors or builds Beamtalk source. The
   *published artifacts* are what is under test, installed the way a user installs
   them, with only what a user has (ADR § 1, the user-only rule).

Adding tests, steps, assertions or schemas needs no owner review: the suite is
meant to compound. Making it weaker does, and it is enforced (next section).

## What enforces rule 2

`CLAUDE.md` alone is not a gate. Two things back it up, and the owner has decided that
**these checks are the enforced gate; a required code-owner review is not**:

- **`governance.yml` (a tripwire, not proof; required check `Governance`).** It diffs
  `tests/**` and `lib/**` and fails, pending an APPROVED review from the owner (a
  user, not an App) on the head SHA, if a PR deletes a line with `expect(` or
  `.parse(`, deletes a `test(` or `step(` block, adds `.skip`/`.fixme`/`.only`, or
  changes the constants in `lib/bench.ts`. A determined refactor can evade it. Do not
  restructure code to dodge it. If it fires on a legitimate change, say so in the PR
  and let the owner decide.
- **The Claude review (`Claude BeamTalk Review`, required).**
- **`CODEOWNERS` is advisory.** Every expected value that is not written inline in a
  test step lives in an owner-gated path: `schemas/**`, `bench/thresholds.toml`,
  `targets.toml`, `playwright.config.ts`, `.github/**`, `CODEOWNERS`, and
  `scripts/governance/**` (the tripwire's own code). The owner is auto-requested as
  reviewer on them, but branch protection does not require that review. Treat these
  paths as owner-gated anyway (rule 2). Branch protection is a repo setting only the
  owner changes (see [README § Governance](./README.md#governance)); do **not** try.

**Agents open PRs as the Claude GitHub App, never under the owner's user account.**
GitHub does not let an author approve their own PR, so a PR opened as the owner can
never get the owner's review (the tripwire needs one). If the only identity you have is
the owner's, say so in
the PR and do not present a self-authored PR as reviewed.

## Incubating and blocking (`targets.toml`)

Every gated test is listed in `targets.toml` with a status, its declared targets and
OTP legs, and any exclusion with its **product** reason (ADR § 10):

- Every new test, step, target or OTP leg **lands `incubating`**. It runs
  everywhere and a red files a Bug, but a red incubating test **never fails the gate
  result**. This is how a test that is red on purpose can land without freezing a release.
- It graduates to `blocking` after **10 consecutive green nightlies on that
  target**. `graduate.yml` opens that PR; graduation only makes the gate stricter,
  so it needs no review of its substance.
- **Demotion back to `incubating` is weakening (rule 2) and needs the owner.**
- **Recorded exception (owner, 2026-11-30, see BT-5305):** the BT-5305 Phase 2 blocking set
  (Layer 1 contracts, J1, J2, the interim LSP/MCP tests) and the BT-5311 J4 tests landed
  `blocking`, not `incubating` (Linear BT-5305, comment `31e7e5fa`). A test red because of a filed toolchain Bug is `incubating`
  with the issue linked (`issues = ["BT-n"]`).
- A test that runs but is **not listed** in `targets.toml` fails its leg: add it
  (as `incubating`) in the same PR.
- `advisory` is only for a test the ADR says must **never** block (J9's new-warning
  and default-branch passes, ADR § 10): its red is filed like an incubating one, it
  never graduates, and it carries an `advisory` reason. Moving any other test to
  `advisory` is weakening (rule 2) and needs the owner.
- **Since BT-5314 the exception is closed:** every new test lands `incubating`, with
  no exceptions.

## The promotion handshake (ADR § 10 step 3, BT-5314)

uat decides whether a release candidate reaches users. beamtalk only acts on uat's answer.

1. **beamtalk → uat.** `release.yml` publishes the candidate as a pre-release and sends
   `repository_dispatch` `beamtalk-artifact` with `channel: release` and the ADR § 3
   payload `{channel, version, tag, sha, otp, assets: {name: sha256}}`, plus `ide_image`
   only when an rc image was pushed (`schemas/dispatch.ts` `ArtifactPayload`).
2. **The gate (`gate.yml`).** `resolve` downloads every asset in the payload once and
   checks each sha256. On a tagged release a mismatch is an integrity failure, not
   `superseded`. A candidate runs every `[[leg]]` of `targets.toml` (every target and OTP
   role, every layer) plus the release-cadence J9 legs. The run is never cancelled.
3. **The result (`result` job, `scripts/gate-verdict.ts`, `lib/gate-result.ts`
   `runVerdict`).** Only **blocking** tests count. The values are the ADR's:
   - **`success`**: every blocking test that gates on a leg passed, including J9's.
   - **`failure`**: a blocking test is red (any class except `infra`/`superseded`), a
     blocking test was skipped or did not run, a test is unlisted, or resolve failed.
   - **`inconclusive`**: nothing failed, but every red blocking observation is `infra`:
     a blocking red classed `infra` (or `superseded`), a leg with no result, or a report
     with global errors (triage classes those `infra` too). For an `infra` red triage.yml
     re-runs the failed jobs once. The re-run installs from resolve's artifact, completes
     the same run, and sends a fresh dispatch. A `superseded` red is not re-run, because
     the release moved on; the next candidate's run decides.
   - `incubating` and `advisory` reds never enter the result. The run (and its `result`
     job) is green only on `success`. promote.yml checks the run concluded successfully.
4. **uat → beamtalk (`handshake.yml`, `lib/handshake.ts`).** This runs on `workflow_run`
   once the Gate run has **completed**, so promote.yml can verify the run's conclusion
   when the dispatch arrives. It reads the run's `handshake-input-<attempt>` artifact,
   written by the `result` job, as data. `success` is sent only for a run that concluded
   `success`. A cancelled run sends nothing.
   - A `uat/<channel>/<version>` commit status on the payload's `sha`:
     `success`/`failure`/`error`. It goes out for release and nightly runs and is
     **display only**: a failure to post it is a warning. `uat/edge/<version>` belongs to
     edge-hourly.
   - For `channel: release`, `repository_dispatch` **`uat-gate`** back to jamesc/beamtalk
     with exactly `{tag, sha, version, assets, ide_image, result, run_id}`
     (`schemas/dispatch.ts` `UatGatePayload`, strict). `assets` is echoed unchanged;
     `ide_image` is `null` when the payload had none, so the key always exists; `run_id`
     is a number.
   - Superseded or skipped runs, legacy `beamtalk-release` dispatches, manual runs and
     the weekly run send nothing.
5. **Promotion (beamtalk `promote.yml`, BT-5315, not this repo).** It refuses unless the
   tag still resolves to `sha`, every asset re-hashes to `assets`, the image digest matches
   `ide_image`, `run_id` is a successful gate.yml run on uat's main for this `version` and
   `sha`, and `result` is `success`. Then it makes the release `latest`.
6. **Post-promotion (`post-promotion.yml`).** promote.yml then sends
   `repository_dispatch` **`beamtalk-promoted`** with `{tag, version, sha}`. That is the
   interface BT-5315 must send; `workflow_dispatch` takes the same inputs. uat runs **J1
   unflagged** on every target (`tests/promotion/`; the `promotion` project, never a gate
   project), as docs/beamtalk-installation.md gives it:
   - Linux and macOS: `curl -fsSL https://beamtalk.dev/install.sh | sh`.
   - Windows: the latest release's zip, with `bin\` on PATH.
   It asserts that `releases/latest` is the promoted tag, that the installed binaries are
   that tag's bytes, that `--version` is the dispatched version, and that `doctor` is
   healthy. Any red fails the leg, and triage.yml files it as a **priority-2 Bug**.

**The blocking set** (`blocking_set = "phase2"` in `targets.toml`) is what the issue lists:
- contracts for the 7 commands;
- J1 (install.sh, and the Windows zip);
- J2;
- J4 on linux and macOS;
- J9's latest-tag build and test.
Each member is `blocking`, or `incubating` with the Bug that keeps it red linked
(`tests/harness/blocking-set.test.ts`). Removing a member is weakening.

**Secret** (owner decision: one token). `BEAMTALK_STATUS_TOKEN` is a repository secret of
beamtalk-uat, read by name. It is fine-grained, on jamesc/beamtalk only, with **Commit
statuses: Read and write** (the status) **and Contents: Read and write** (`POST
/repos/{owner}/{repo}/dispatches` requires it; GitHub has no dispatch-only permission).
Without the secret, each step skips with a notice. A 403/404 on the dispatch is logged as
"token lacks Contents: write on jamesc/beamtalk".

**Legacy, kept until promote.yml reads `uat-gate`:** uat.yml still posts the old
`uat-gate` commit status (context `uat-gate`). The BT-5305 Rust-removal PR moves that
to a gate.yml job. Do not remove it before BT-5315 lands in beamtalk.

## Third-party code (J9, ADR § 7)

`tests/journeys/j9-canaries.test.ts` builds and tests every registry package, which is
code its authors control. It runs **only** in `.github/workflows/j9.yml`: jobs with
`permissions: {}`, no secrets, no cache, uploading only JUnit and report data. The
verdict is computed by `report.yml`, a separate job that reads those artifacts as data
(`scripts/j9-report.ts`) and never executes them. Never run J9 (or any other
third-party code) in a job that holds a token permission or a secret, and never pass
`secrets:` to `j9.yml`. A J9 red names its first `(package, file, diagnostic)`; file
the Bug with the package's tag and commit, and say whether it looks `toolchain` or
`downstream` (ADR § 11).

## Filing a Bug

**`triage.yml` files the reds of Gate runs for you** (ADR 0154 § 11, `lib/triage.ts`).
After each Gate run it files one Bug per fingerprint
`(layer, test, step, target, otp, normalised first error line)` and comments on the
open Bug on a repeat, so do not file those by hand. Reds from your own local runs, and
anything the gate cannot see, are still yours to file as below.

- **Failure class.** Every red has one: `toolchain` (the default), `performance`,
  `security`, `downstream`, `docs`, `infra`, `superseded` or `harness`. A step that can
  tell sets it with `annotateFailureClass(test.info(), 'performance')` (`lib/classify.ts`).
  `infra` gets one re-run of the failed jobs and then notifies the owner; `superseded`
  files nothing; a typo'd class is a `harness` red. Never use a class to explain away a
  toolchain failure.
- **Flaky.** A test red then green on a rerun of the same run is filed with the `flaky`
  label. There are no automatic retries.
- **Post-promotion.** A red in a `Post-promotion` run (J1 unflagged after a promotion)
  is filed at priority 2: users on the default install path already have that release.
- **Routing (ADR § 11).** `toolchain`/`performance`/`docs`/`security` file BT Bugs (`performance` label, area `docs`, security priority 2 with no log); `harness` files an issue in this repo; `downstream` files in the package repo (`annotateDownstream(info, "owner/name")`) with a BT Bug linking it; `infra` and `superseded` file nothing in BT.
- **Incubating reds** file a Bug too; `triage.yml` opens a bot PR that links it from
  `targets.toml` (`issues = ["BT-n"]`).
- **Secrets** (repo-scoped): `LINEAR_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`, read by name
  by the triage job only, on `main`, never for a PR or fork. Missing means a dry run.
  Run it by hand: `npx tsx scripts/triage/run.ts --dir <dir of report-* artifacts> --run-id N --dry-run`.

The gate exists to **catch toolchain regressions**, so a failure is a finding, not a
chore to route around. **On any red, file a Linear issue (type `Bug`) against the
Beamtalk (`BT`) project.** That covers:

- a red test on any target, **including a red `incubating` test**;
- a crash, panic or unexpected behaviour from the released bundle hit *while
  developing* tests (build / run / CLI / REPL / MCP / LSP), even if no test asserts it yet;
- a contract drift you notice by hand against the installed toolchain.

Do **not** silently work around a toolchain bug or weaken a test to make it pass.
If a test must change because the *contract* was wrong, say so in the issue and the
commit, and get the owner's explicit say-so first (rule 2).

Use the Linear MCP `save_issue` tool (`streamlinear-cli` is not installed here):

- Team `BT`, assignee `me`, priority 3 (raise for data loss or a crash on trivial input).
- Labels: `Bug` (issue type) + one **Item Area** (`cli`, `repl`, `runtime`, `codegen`,
  `parser`, `stdlib`, `class-system`, `lsp`) + one **Item Size** (`S`/`M`/`L`/`XL`) +
  `agent-ready` (or `needs-spec` if under-specified).
- Body: the failing test ID and command, the **released version under test**
  (`BEAMTALK_UAT_VERSION`, or the version in `.uat/toolchain.json`), expected vs
  actual, and a minimal repro. Note it was surfaced by beamtalk-uat.
- If a test stays red until the bug is fixed, link the issue from the test.

Example: BT-2476 (`beamtalk new` scaffolds a project that fails its own `fmt-check`)
was found by the `cli_*` scenarios, which is exactly the drift this gate is for.

## Working on the harness (TypeScript: Playwright Test + Zod)

`README.md` has the layout and how a run works. In short:

```sh
just install    # npm ci
just test       # the harness's tests of itself (hermetic, no toolchain, no network)
just uat        # the gate vs the latest release (needs gh, Erlang/OTP)
just uat edge   # ... vs the rolling edge pre-release
just uat-local ~/.beamtalk/bin/beamtalk   # ... vs a binary you already have (leaves J1 out)
```

Selectors: `latest | edge | nightly | vX.Y.Z | local:<path>` (`BEAMTALK_UAT_VERSION`).
If a rolling pre-release (`edge`/`nightly`) is not published yet, the leg is
**skipped** cleanly; a missing pinned version or `latest` fails loudly.

- Tests live in `tests/smoke/`, `tests/cli/` (Layer 1, one file per command, path mirroring
  it) and `tests/journeys/` (Layer 2: J1, J2, J4, the interim LSP/MCP tests): gated, listed in
  `targets.toml`, `GATED_PROJECTS` in `lib/targets.ts`; `tests/promotion/` (J1 unflagged,
  run only by `post-promotion.yml`; listed in `targets.toml` but never a gate project); and
  `tests/harness/` (tests *of the harness*; hermetic, not gated by `targets.toml`).
  Import `test`/`expect` from `lib/index.ts`; drive the toolchain through the `uat`
  handle (`uat.bt`, `uat.run`, `uat.spawn`, `uat.step`). Stop every process you spawn.
  A test that starts Erlang nodes takes its own epmd port from `uat.privateEpmd()`
  (`lib/node.ts`), never the shared 4369. Tag `@fast` for the edge-fast/macOS-hourly
  set (contracts, J1, J2, J4) and `@max-otp` for linux's max-major leg.
- A new gated test needs a `[[test]]` entry in `targets.toml` (`incubating`). The
  harness self-test `every test in the gated project is listed` enforces it.
- Zod schemas in `schemas/` are owner-gated: you may add to them, not loosen them.
- Run `just test` and `npm run typecheck` before you push.
- Setup or the pre-push hook failing is a finding too: report the error. Never work
  around it with `--no-verify`.

## Layer 1 and the journeys: what the tests check

- **Layer 1 (`tests/cli/`)**: every command is checked for the global flags (`-v`,
  `--help`), the documented exit codes, stream routing (human diagnostics to **stderr**;
  program output and machine formats to **stdout**) and file-system effects (what is
  created, changed or left alone). `--format json` output is parsed with a Zod schema in
  `schemas/` (`lint`, `type-coverage`). Put a new command in `tests/cli/<command>.test.ts`.
- **J1 install** needs a *published* release (`install.sh` downloads the archive itself),
  so it cannot run with `local:<path>`; `just uat-local` leaves it out (`@install`).
- **J2** asserts the documented `run .` contract: it starts a background workspace and
  returns; it is stopped with `workspace stop`. (ADR 0154's "Ctrl+C" step was wrong; BT-5372.)
- The LSP and MCP clients are **hand-rolled** (`lib/rpc.ts`) on purpose: a generic
  JSON-RPC library could paper over a framing bug in the toolchain under test. Do not
  swap one in. BT-5322 moves these tests into J6.
- A red caused by a toolchain bug stays red: file the Bug, mark that one test
  `incubating` in `targets.toml` with the issue linked (see BT-5370, BT-5371), and leave the
  assertion alone.

## Migration state (BT-5303 / BT-5305, ADR 0154 Phase 0)

The TypeScript harness owns `just uat`, `just uat-local` and `just test`, but it only
runs a plumbing smoke so far. The **legacy Rust harness** (the sections below, plus
`src/`, `tests/*.rs`, `projects/*/expect.toml`, `Cargo.*`, `uat.yml`) keeps running
until BT-5305 switches `uat.yml` and deletes it. Until then run it with
`just legacy-uat [version]`, `just legacy-uat-local <bin>` and `just legacy-test`.
A green `just uat` does **not** mean the legacy scenarios passed. Rules 1 to 5 apply to
the legacy scenarios too: do not weaken an `expect.toml`.

## Legacy Rust harness — layout

| Path | What |
| --- | --- |
| `src/lib.rs` | Harness: installs/caches a release bundle, exposes a `Toolchain`, stages projects. |
| `src/scenario.rs` | Scenario driver: discovery, `expect.toml` parsing, normalization, build/run/assert. |
| `src/lsp.rs` | Dependency-free LSP stdio client (Content-Length framing + handshake) used by the `lsp` surface. |
| `src/mcp.rs` | Dependency-free MCP stdio client (newline-delimited framing + handshake) used by the `mcp` surface. |
| `projects/<name>/` | A real Beamtalk package under test — `beamtalk.toml`, sources in `src/`, optional BUnit tests in `test/`, and an `expect.toml` declaring the assertion surface. |
| `tests/scenarios.rs` | General driver test — auto-discovers and runs all `expect.toml` scenarios. |
| `tests/smoke.rs` | Original smoke test (version check + direct BUnit invocation). |
| `Justfile` | `just legacy-uat [version]` runs the legacy suite; `just legacy-uat-local <bin>` against a local binary. |

### Legacy assertion surfaces

* **`beamtalk test` (BUnit)** — the default. Deterministic pass/fail via exit
  code; a `test/*.bt` `TestCase` asserts with `self assert: expr equals: value`.
  Preferred because it sidesteps script mode's `halt(0)` truncating stdout.
* **Interactive REPL (via tmux)** — for scenarios that need a *returned value*
  from a live session. `beamtalk run ClassName selector` (script mode) does
  **not** print return values reliably (the node halts before async I/O
  flushes); the REPL evaluates and echoes the value. Drive it by starting
  `beamtalk repl` in a tmux pane, polling for the `>` backend prompt (it appears
  only after the project compiles + connects — *not* at the banner), sending the
  expression, and polling the pane for the result.
* **CLI (`surface = "cli"`)** — drives a `beamtalk <args>` subcommand directly
  and asserts exit code + stdout/stderr **substrings**. This covers the offline
  build/tooling commands that have no REPL op (`new`, `fmt`, `fmt-check`, `lint`,
  `type-coverage`, `build`, `--help`). One scenario per command/behaviour
  (`projects/cli_*`). Note the stdout/stderr split: human-readable diagnostics
  go to **stderr**, machine formats (`--format json`) to **stdout** — assert the
  right stream. Most `cli_*` scenarios are Rust-only and run anywhere; the ones
  that compile (`cli_build`) need Erlang/OTP, so they only go green on the CI
  legs.
* **LSP (`surface = "lsp"`)** — drives the bundled `beamtalk-lsp` server over
  stdio JSON-RPC (`src/lsp.rs`, a hand-rolled dependency-free client) and asserts
  a **substring** of one request's response. The server runs standalone in
  **AST mode** (no workspace, no BEAM), so `lsp_*` scenarios cover editor
  capabilities (`documentSymbol`, `hover`, `completion`, `definition`, …) and go
  green on **every** platform leg, not just the ones with Erlang. Assert on value
  substrings (`"self"`, `Extends:`, a filename) that don't depend on the server's
  JSON key spacing. The capabilities share one fixture, `projects/lsp/`, fanned
  out with a `[[scenario]]` per capability (BT-2480).
* **MCP (`surface = "mcp"`)** — drives the bundled `beamtalk-mcp` server over
  stdio JSON-RPC (`src/mcp.rs`; **newline-delimited**, unlike LSP's
  `Content-Length`), calls one tool, and asserts a **substring** of the result.
  Launched with `--start`, which spawns a live `beamtalk repl` workspace — so
  `mcp_*` scenarios need a BEAM runtime (the CI legs), and the harness prepends
  the bundle `bin/` to `PATH` because `--start` shells out to `beamtalk`. The
  `code = "…"` key is a shortcut for `evaluate`-style tools (`{"code": …}`);
  other tools take raw `arguments` JSON. One scenario per tool/behaviour
  (`projects/mcp_*`).

### Running the legacy harness

```sh
just legacy-uat              # latest release
just legacy-uat v0.4.0       # a specific release
just legacy-uat nightly      # rolling nightly
just legacy-uat-local ~/.beamtalk/bin/beamtalk   # an already-installed binary
```

Selection env vars: `BEAMTALK_UAT_VERSION` (`latest`/`nightly`/`edge`/`vX.Y.Z`)
and `BEAMTALK_UAT_BIN` (skip download, use this binary). `edge` is a rolling
Linux-only pre-release that beamtalk republishes on every merge to `main`
(`edge.yml`), so it tracks the toolchain tip with no nightly-cadence lag — it is
what `ci.yml`'s per-PR e2e gate installs. If a rolling pre-release
(`edge`/`nightly`) isn't published yet, the harness **skips** the leg cleanly
rather than failing it (BT-2497); a missing *pinned* version (`vX.Y.Z`) or
`latest` still fails loudly.

### Legacy requirements

* `gh` (authenticated) — downloads release assets from `jamesc/beamtalk`.
* Erlang/OTP on PATH — `beamtalk build`/`run` need a BEAM runtime.
* `tar` (Unix) / `unzip` (Windows) — archive extraction.

The harness keeps its **transport dependency-free** (std + subprocess only): the
MCP/LSP stdio clients (`src/mcp.rs`, `src/lsp.rs`) are hand-rolled on purpose, so
a generic JSON-RPC crate can't paper over a framing bug in the toolchain under
test. The one sanctioned exception is **config parsing** — `expect.toml` files
are our own data, not the artifact under test — so scenario parsing uses `toml` +
`serde` (which is what makes the `[[scenario]]` / `[[step]]` tables below
possible). Don't re-litigate this; see BT-2480.

### Adding a legacy scenario

The general scenario driver (BT-2450) auto-discovers every `projects/<name>/`
directory that contains an `expect.toml`. No per-scenario Rust test code needed.

1. `cd projects && beamtalk new <name>` to scaffold a real package.
2. Put the behaviour under test in `src/*.bt` (multi-file projects are fine).
3. Add an `expect.toml` in the project root:

   **BUnit scenario** (preferred — deterministic pass/fail):
   ```toml
   surface = "bunit"
   ```
   Then write assertions in `test/*.bt` (`TestCase` using
   `self assert: … equals: …`).

   **Run scenario** (assert stdout / exit code from script mode):
   ```toml
   surface = "run"
   entrypoint = "MyClass mySelector"
   stdout = "expected output"
   exit_code = 0
   ```
   At least one of `stdout` or `exit_code` is required.

   **CLI scenario** (drive a `beamtalk` subcommand directly):
   ```toml
   surface = "cli"
   args = "lint --format json"   # whitespace-split, appended to `beamtalk`
   exit_code = 1                 # optional, defaults to 0
   stdout_contains = "summary"   # optional substring assertion
   stderr_contains = "redundant" # optional substring assertion
   ```
   Runs in the staged (temp-copied) project dir. `args` is required;
   assertions are substring matches. Name CLI scenarios `cli_<command>` and
   keep one command/behaviour per scenario.

   **LSP scenario** (drive the `beamtalk-lsp` server over stdio):
   ```toml
   surface = "lsp"
   method = "textDocument/hover"   # the LSP request to send
   source = "src/LspHover.bt"      # project-relative file to open
   line = 4                        # 0-based cursor (position requests only)
   character = 18                  # 0-based cursor
   response_contains = "Extends:"  # substring asserted in the response
   ```
   The harness opens `source`, sends `method`, and substring-checks the
   response. `documentSymbol` / `formatting` need no `line`/`character`; the
   others do. Assert on value substrings that don't depend on JSON key spacing.
   Prefer the shared `projects/lsp/` fixture and add a `[[scenario]]` per
   capability (see below) rather than a new `lsp_*` package.

   **MCP scenario** (call a `beamtalk-mcp` tool against a live workspace):
   ```toml
   surface = "mcp"
   tool = "evaluate"          # the MCP tool to call
   code = "1 + 1"             # shortcut → {"code": "1 + 1"} arguments
   # arguments = "{}"         # …or raw JSON arguments for other tools
   response_contains = "2"    # substring asserted in the tool result
   ```
   `--start` boots a `beamtalk repl` workspace from the staged project, so the
   project must compile and these need BEAM (CI legs). Name MCP scenarios
   `mcp_<tool-or-behaviour>`, one per tool/behaviour.

   **Multiple scenarios per fixture** (`[[scenario]]`, BT-2480) — when several
   assertions share one package's source, list them instead of scaffolding a
   package each. Display names become `<dir>/<name>` (e.g. `lsp/hover`):
   ```toml
   [[scenario]]
   name = "hover"
   surface = "lsp"
   method = "textDocument/hover"
   source = "src/Counter.bt"
   line = 4
   character = 18
   response_contains = "Extends:"

   [[scenario]]
   name = "document_symbol"
   surface = "lsp"
   method = "textDocument/documentSymbol"
   source = "src/Counter.bt"
   response_contains = "increment:"
   ```
   Fixtures that need *different source* (e.g. lint-clean vs lint-detects) stay
   separate packages — that's not sprawl.

   **Multi-step scenario** (`[[step]]`, BT-2480) — an ordered sequence against
   **one live session**, so a later step observes an earlier step's side effect.
   Only valid on session-backed surfaces (`lsp`, `mcp`); rejected on
   `cli`/`run`/`bunit` (fresh process per step, no shared state). A step's
   `response_contains` is optional in a sequence — a side-effect step need only
   not error. Failures report the step index (`step 2/3`).
   ```toml
   surface = "mcp"            # one workspace for the whole sequence
   [[step]]
   tool = "evaluate"
   code = "Counter spawn"     # side effect: create an actor
   [[step]]
   tool = "workspace_actors"  # observe it
   response_contains = "Counter"
   ```
   Combine both forms with `[[scenario.step]]` (a stepped scenario inside a
   fanned-out file).

4. Done — `just legacy-uat` picks it up automatically via `tests/scenarios.rs`.
