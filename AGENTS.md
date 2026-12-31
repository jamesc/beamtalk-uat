# AGENTS.md — beamtalk-uat

This repo is the **acceptance gate** for Beamtalk: it installs a *released* toolchain
bundle (the artifact a user gets) and drives it the way a user would
(Linear epic BT-5302, ADR 0154). **[`CLAUDE.md`](./CLAUDE.md) is the full guide and
this file must say the same thing. If they disagree, `CLAUDE.md` wins and this file is
the bug.**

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

## Enforcement, and who opens the PR

- The enforced gate is the required checks: `Governance`, a tripwire that needs the owner's
  APPROVED review (a user, not an App) on the head SHA when a PR deletes or edits an
  `expect(`/`.parse(` statement or deletes a `test(`/`step(` block, adds
  `.skip`/`.fixme`/`.only`/`test.fail`/`test.slow` or an `expect.soft` downgrade, drops a
  `@fast`/`@max-otp` tag or adds `@thirdparty`/`@install`, changes the `lib/bench.ts` or
  `lib/triage.ts` constants, weakens `targets.toml` (a semantic diff), touches `.github/**`,
  `scripts/governance/**`, `playwright.config.ts`, `package*.json`, `CODEOWNERS` or
  `bench/thresholds.toml`, or changes an existing `schemas/**` file or deletes a `fixtures/**`
  file or BUnit assertion (BT-5715); and the Claude review. A bot
  PR (`bot/graduation`, `bot/triage-links`) may only raise statuses or add issue links.
  `CODEOWNERS` (`schemas/**`, `bench/thresholds.toml`, `targets.toml`,
  `playwright.config.ts`, `package*.json`, `fixtures/**`, `.github/**`, `CODEOWNERS`,
  `scripts/governance/**`) is advisory: it auto-requests the owner, it does not block a
  merge. Treat those paths as owner-gated anyway.
- **Agents open PRs as the Claude GitHub App, never under the owner's user account**:
  an author cannot approve their own PR, so the owner could not review it. (Agent sessions may currently only have the owner's identity: say so in the PR.)
- Every new test lands `incubating` in `targets.toml` (a red files a Bug but does not
  fail the gate) and graduates to `blocking` after 10 consecutive green nightlies.
  Demotion needs the owner. `advisory` (never blocks, never graduates) is only for what
  the ADR says must never block (J9's new-warning and default-branch passes, J1
  unflagged after a promotion); moving any other test to it is weakening. So is adding or
  narrowing a test's `channels` (J7 and the .vsix test: nightly and release only).
- **Third-party code (J9, J3, ADR § 7)** runs only in `.github/workflows/j9.yml`
  (`permissions: {}`, no secrets, no cache, only JUnit/report uploads); `report.yml`
  reads those artifacts as data and never executes them. Never run it anywhere else.
  Such a test carries `@thirdparty` (its file listed in `ISOLATED_SUITES`,
  `lib/targets.ts`), and every other workflow runs `--grep-invert @thirdparty`. An
  adversarial test that points the toolchain at a malicious registry (BT-5319) is isolated
  per test: `isolated = "adv"` in `targets.toml`, tagged `@thirdparty @adv`, local fixtures only.
- **Adversarial layer (BT-5319, ADR § 7)**: `tests/adversarial/`, one file per category,
  every test `incubating`. Its fast subset is chosen in `targets.toml` (`fast = true`, and
  the test is tagged `@fast` exactly then).
- **User-level perf (BT-5321)** runs only in `.github/workflows/perf.yml` (isolated like
  j9.yml; the measurements run registry code). The method in `lib/bench.ts` is governed
  (the tripwire watches its constants). The gate is the ratio to the previous
  release, measured in the same job; its limit in `bench/thresholds.toml` is owner-gated. perf.yml's report job recomputes every
  gate from the raw samples.
- Branch protection is a repo setting only the owner changes. Do not try it.

## Filing a Bug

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

## Filing a Bug

`triage.yml` files the reds of Gate runs (ADR 0154 § 11): one Bug per fingerprint
`(layer, test, step, target, otp, normalised first error line)`, a comment on the open
Bug for a repeat, so do not file those by hand. Every red has one failure class
(`toolchain` by default, `performance`, `security`, `downstream`, `docs`, `infra`,
`superseded`, `harness`); a step that can tell sets it with `annotateFailureClass`.
`infra` is re-run once then escalated, `superseded` files nothing, red-then-green on a
rerun is `flaky`, and an incubating red's Bug is linked from `targets.toml`. Reds the
gate cannot see (a crash while developing a test, contract drift by hand) are still
yours to file with the Linear MCP; the full recipe is in `CLAUDE.md`. A red in a
`Post-promotion` run is filed at priority 2.

With `{"tracker": "github"}` in `.github/issue-tracker.json`, Bugs are issues on GitHub instead
(BT-7559): see `CLAUDE.md` § Linear or GitHub. A security finding never goes to a public repository.

## The promotion handshake (BT-5314)

Only `blocking` tests decide a gate run, and the result is one of three values:
- `success`.
- `failure`; also for a release candidate whose private security tests did not run (BT-7006).
- `inconclusive`: only `infra` reds, a leg with no result, or a report error. It is
  re-run once.

Incubating and advisory reds never enter it.

Once a `beamtalk-artifact` Gate run has completed, `handshake.yml` (on `workflow_run`)
posts `uat/<channel>/<version>` on beamtalk (release and nightly; display only). For `channel: release` it also sends
`repository_dispatch` `uat-gate` back to jamesc/beamtalk with
`{tag, sha, version, assets, ide_image, result, run_id}`. Both use one token,
`BEAMTALK_STATUS_TOKEN`, which needs Commit statuses: write and Contents: write.

After promote.yml promotes, it dispatches `beamtalk-promoted` `{tag, version, sha}`, and
`post-promotion.yml` runs J1 unflagged on every target. The initial blocking set is
marked `blocking_set = "phase2"` in `targets.toml`. Since BT-5314 every new test lands
`incubating`. (The BT-5305 recorded exception also landed the interim LSP/MCP tests
`blocking`; they gate the result, but `phase2` does not list them.) The full description is in `CLAUDE.md` § "The promotion handshake".

## Everything else

See [`CLAUDE.md`](./CLAUDE.md) for the harness workflow (`just install`, `just test`,
`just uat`), where each layer of test lives (`tests/cli/`, `tests/journeys/`,
`tests/adversarial/`), and how to
add a gated test.
