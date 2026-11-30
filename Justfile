# Copyright 2026 James Casey
# SPDX-License-Identifier: Apache-2.0

# List available recipes
default:
    @just --list

# Install the harness's dependencies (exact versions from package-lock.json)
install:
    npm ci

# Typecheck the harness
typecheck:
    npm run typecheck

# The harness's tests of itself (hermetic: no toolchain, no network)
test:
    npx playwright test --project=harness

# Run the gate against a released toolchain: latest | edge | nightly | vX.Y.Z | local:<path>.
# (J1 installs a published release, so it needs a published selector, not local:<path>.)
# Examples:  just uat              (latest release)
#            just uat v0.4.0       (a specific release)
#            just uat edge         (the rolling edge pre-release)
uat version="latest":
    BEAMTALK_UAT_VERSION={{version}} npm run uat

# Run against an already-installed `beamtalk` binary (local dev), leaving out J1.
# BEAMTALK_UAT_VERSION is set for `install-toolchain` ONLY (the shell scopes a `VAR=x cmd`
# prefix to that one command): it persists the selection to .uat/toolchain.json, which the
# tests then read, so `uat:local` needs no selector of its own.
uat-local bin:
    BEAMTALK_UAT_VERSION=local:{{bin}} npm run install-toolchain && npm run uat:local
