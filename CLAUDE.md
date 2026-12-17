@AGENTS.md

# Our fork (gils-studio/t3code)

AGENTS.md is upstream's (pingdotgg/t3code) and stays untouched. Where it conflicts with our house rules, these lines win:

## Project facts

- Lead: Gerrit (git profile `gerrit`). Main only: the fork runs on our hosts and phones.
- **Mobile first:** Gerrit and Nils drive T3 mostly from their phones (Android app), so mobile is the primary surface, not desktop. Design and check every user-facing change on mobile first (`apps/mobile`), then web/desktop; a change that only lands on web is not done (Gerrit, 2026-12-01).
- Production: one hosted part, the Worker `gils-voice` (https://gils-voice.gils.workers.dev, `tools/voice-server/cloud`), shared Gils Cloudflare account, deployed by hand from `main` with `pnpm run deploy` through the deploy guard (gils:shipping).

## Notes

- PRs into the fork are always wanted (house rules). No PRs to upstream unless asked; `gh` here defaults to upstream, so always pass `-R gils-studio/t3code`.
- Upstream's CI does not run here (GitHub Actions is off). `vp run check:changed` plus the tests of what you touched is the whole check; run it under the Node of `engines` in package.json (26.13.1 since the v0.1.13 sync): on the PC `PATH=$HOME/.local/share/fnm/node-versions/v26.13.1/installation/bin:$PATH`, on a fleet node a Node 26 you put first on `PATH` (the fleet's `tools/node24` makes some server tests fail, e.g. `statement.stat`; under Node 22 the check exits 0 without checking anything). Use the workspace's `node_modules/.bin/vp` after `vp i`: the nodes' global vp can be older than the catalog's vite-plus.
- Kotlin native lint (`node scripts/mobile-native-static-check.ts`, which `check:changed` leaves to CI) runs for every change to `apps/mobile/modules/*/android`. No host has its tools installed: put ktlint 1.8.0 (2.0 flags upstream's whole code) and detekt-cli 1.23.8 (the `-all.jar` behind a `detekt` wrapper) from their GitHub releases on `PATH` for the run.
- Upstream syncs run through `tools/upstream-sync` (README there). Each fork line in an upstream file can conflict at every sync, so put fork behaviour and fork tests in fork-owned files and give upstream files only the hook that calls them (Gerrit, 2026-12-06, #291).
- `~/.t3/userdata` is the live install every Claude session runs in; AGENTS.md's "writing to the live install" applies doubly.
- Desktop: `tools/windows-desktop` (README there) builds and ships the Windows desktop app from this fork (autostart, no update feed; its switch script waits until no agent works). The PC used to run it; since its reinstall it is the Linux host gerrit-pc and runs the headless service below.
- Hosts (gerrit-pc, debian-nils, laptop-gerrit, pop-os): the headless T3 service runs this fork, never upstream's release. The home repo's hosts jobs `t3-fork-build` and `t3-fork-ship` build every new `main` and switch each host once it is quiet; by hand: `tools/server-runtime` (README there). Versions read `<upstream>-gils.<commit count>`; bump `tools/server-runtime/UPSTREAM_VERSION` with every upstream sync.
- Android: ship merged mobile changes with `tools/android-preview/build.sh` (README there), then `fleet phone install` on both phones (a build older than the installed one is skipped). Voice transcription service: `tools/voice-server` on every host (`scripts/install.sh` on Linux, `scripts/install.ps1` on Windows).
