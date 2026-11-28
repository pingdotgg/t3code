@AGENTS.md

# Our fork (gils-studio/t3code)

AGENTS.md is upstream's (pingdotgg/t3code) and stays untouched. Where it conflicts with our house rules, these lines win:

- Lead: Gerrit. Main only: the fork runs on our hosts and phones. One hosted part: the Worker `gils-voice` (`tools/voice-server/cloud`, shared Gils Cloudflare account, deployed by hand from `main` with `pnpm run deploy`).
- PRs into the fork are always wanted (house rules). No PRs to upstream unless asked; `gh` here defaults to upstream, so always pass `-R gils-studio/t3code`.
- Upstream's CI does not run here (GitHub Actions is off). `vp run check:changed` plus the tests of what you touched is the whole check; run it on pop-os with `PATH=$HOME/fleet/tools/node24/bin:$PATH` (the local checkout is sparse, and under Node 22 it exits 0 without checking anything).
- `~/.t3/userdata` is the live install every Claude session runs in; AGENTS.md's "writing to the live install" applies doubly.
- Desktop: `tools/windows-desktop` (README there) builds and ships the Windows desktop app from this fork (autostart, no update feed; its switch script waits until no agent works). The PC used to run it; since its reinstall it is the Linux host gerrit-pc and runs the headless service below.
- Hosts (gerrit-pc, debian-nils, laptop-gerrit, pop-os): the headless T3 service runs this fork, never upstream's release. The home repo's hosts jobs `t3-fork-build` and `t3-fork-ship` build every new `main` and switch each host once it is quiet; by hand: `tools/server-runtime` (README there). Versions read `<upstream>-gils.<commit count>`; bump `tools/server-runtime/UPSTREAM_VERSION` with every upstream sync.
- Android: ship merged mobile changes with `tools/android-preview/build.sh` (README there), then `fleet phone install` on both phones. Voice transcription service: `tools/voice-server` on every host (`scripts/install.sh` on Linux, `scripts/install.ps1` on Windows).
