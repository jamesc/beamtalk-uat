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

- Tests live under `tests/`: `cli/` (Layer 1, one file per command, path mirroring it),
  `journeys/` (Layer 2: J1, J2, J4, the interim LSP/MCP tests) and `smoke/` are **gated** (the
  Playwright projects in `GATED_PROJECTS`, `lib/targets.ts`; listed in `targets.toml`);
  `harness/` holds tests *of the harness* (hermetic, not gated by `targets.toml`).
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
