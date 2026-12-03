# Avalon Flow

`main` is the trunk for Avalon Flow: the place where a team's people and AI agents work together in chats, built on this fork of [T3 Code](https://github.com/pingdotgg/t3code). New to Avalon Flow? Start with the [handover brief](docs/kin/KT.md). The design is in [docs/kin/DESIGN.md](docs/kin/DESIGN.md), the phase 1 plan in [docs/kin/PLAN.md](docs/kin/PLAN.md) and the specs in [docs/kin/specs/](docs/kin/specs/). The mistakes a check now refuses, and which check, are in [docs/kin/RULES.md](docs/kin/RULES.md). The earlier lineages design and code are kept at the tag `archive/kin-lineages-2026-11-07`.

- Avalon Flow work lands on the fork's `main` (`origin/main` or `mine/main`, depending on your remote name). T3 Code's branch is `upstream/main`; never reset the fork's `main` to it.
- Put Avalon Flow code in its own files (`packages/contracts/src/kinChat.ts`, `apps/server/src/kin/`, `apps/mobile/src/features/chats/`, `apps/web/src/kin/`). Touch shared upstream files only with the smallest hook you can, such as one line in a layer list or a route map.
- **Don't rename upstream's text in source.** T3 Code's own files keep T3 Code's name, so merges never conflict over branding. `scripts/kin-brand.ts` rewrites that text at build time from `branding/rules.yaml`, and applies Avalon Flow's icons and app identities (below).
- **Avalon Flow's own text says Avalon Flow in source.** What a person reads in Avalon Flow's own files (screens, notices, terminal output, host set-up text, docs) uses the name directly.
- **Identifiers keep `kin`.** The product was called Kin, and its identifiers keep that name: the `kin` terminal command and `t3 kin` subcommands, folder and file names (`apps/server/src/kin/`, `docs/kin/`, this file), `KIN_*` environment variables, `kin_*` tool names, `kin://` links, bundle ids, `~/.kin`, branch prefixes such as `kin/write/`, script names (`scripts/kin-brand.ts`, `pnpm kin:*`), the `/kin` call and the `kin` label on GitHub. Don't rename them.

## Branding at build time

`scripts/kin-brand.ts` turns a checkout into Avalon Flow inside the build, on a copy. Its output is never committed. Run `node scripts/kin-brand.ts` to write the copy to `../<checkout>-kin` (or `--target <dir>` outside the checkout), and add `--check` before shipping a build. The copy holds the tracked files plus the uncommitted branding files. `--scan` brands in memory and reports the same leaks, dead rules and stale assets without a copy; `vp run check:changed` runs it on every branch through `scripts/kin-branch-checks.ts`.

- **It changes only what's listed** in `branding/rules.yaml`. Upstream has about 800 uses of "T3 Code" across 370 files, and some must not change: the Codex `clientInfo`, MCP server ids, `T3CODE_*` environment variables, `@t3tools/*` package names, storage keys, and agent instructions. So the list says what to change, not what to skip.
- **Text** is replaced in string, template, regex and JSX text, found with `ast-grep`. Strings that are code are never touched: import, `require`, `require.resolve`, `import.meta.resolve` and `new URL(_, import.meta.url)` paths, type literals, object keys, member names, subscripts. They're still scanned for leaks. Text that empties a JSX element removes the element, so a `gap-*` row keeps no empty item. In files it can't parse (Kotlin, Swift, shell, XML), a quoted string on one line is a literal. Tests are skipped.
- **Assets:** files in `branding/assets/` are copied over upstream's (app icons, the wordmarks, the Linux metainfo, the web favicon). A copied source file, such as a wordmark `.tsx`, has its upstream sha256 in `sourceAssets` in the rules (other assets, such as the metainfo, may have one too), and the run fails once upstream changes that file, so the copy gets reviewed against the change. Files in `remove` are left out of the copy. The branded `.well-known` files claim no apps until Avalon Flow signing identities are verified.
- **App identities** get new values so Avalon Flow installs and runs alongside T3 Code without sharing anything: bundle ids and URL schemes, the schemes the server, pairing and sign-in links accept, the desktop app id and data folders, the boot service, the `kin` terminal command the desktop app installs (with its own marker, so neither app removes the other's), the systemd slices for agents, the git ref kept before a branch refresh, and the data home, `~/.kin` instead of `~/.t3`. Commits the branded build makes (checkpoints, stack rebases) are by `Avalon Flow <noreply@kin.invalid>`. A `T3CODE_HOME` set in the shell still overrides the server's data home, so don't export one that points at `~/.t3`; the desktop app reads `KIN_HOME` instead, so it never opens T3 Code's.
- **No T3 releases.** Avalon Flow publishes none yet, so the copy's `t3 update`, `t3 service install` and `t3 up` (which installs the service) stop with "Avalon Flow doesn't publish releases yet; run Avalon Flow from source." (`scripts/lib/kinBrandGuards.ts`). `t3 triage`, which files into T3 Code's repository, and `vp run mobile:install`, which installs T3's prebuilt dev client, also stop with a message. An Avalon Flow server reports no triage, so the app's "Triage an issue" entry is hidden on web and mobile, and the startup error page drops its `t3 triage` suggestion; its bug report link and the desktop startup recovery links go to Avalon Flow's repository (`Questili/avalon-flow`). The copy has no `.task-cache.json`, so builds never use T3's remote cache. SSH remote launch still downloads T3's published `t3` to run on the remote host, but on Avalon Flow's own `~/.kin` home, state and runtime folder there and with `T3CODE_TELEMETRY_ENABLED=false`, so it never adopts or restarts a T3 Code server on that host or reports to T3. The settings row that links to T3 Code's mobile app is hidden.
- **Mobile accounts:** the branded `apps/mobile/app.config.ts` drops T3's Apple team, EAS project and OTA updates, Expo owner, and Clerk links. The Android HTTPS intent filter and mobile editor use `app.avalonflow.app`; iOS advertises the same Associated Domain for the production store bundle, not for preview, development or Personal Team builds. Mobile passkey sign-in (Clerk `relyingParty`) is off. Set `KIN_APPLE_TEAM_ID`, `KIN_EAS_PROJECT_ID` and `KIN_EXPO_OWNER` for a store or OTA build; `--check` warns about each one that is unset. OTA updates also need `KIN_UPDATES_CODE_SIGNING_CERT`, the path (from `apps/mobile`) to the update code-signing certificate; without it updates stay off, so only signed bundles can ever load.
- **Shared with T3 Code on purpose:**
  - Managed policy: Avalon Flow reads T3 Code's macOS policy plist (`com.t3tools.t3code`) and Windows policy key, so admin policy for T3 Code also governs Avalon Flow.
  - Telemetry is off by default, on the Avalon Flow server and on SSH hosts it launches, and the copy has no default PostHog key or host (upstream's are T3's project). Set `T3CODE_TELEMETRY_ENABLED=true` with Avalon Flow's own `T3CODE_POSTHOG_KEY` and `T3CODE_POSTHOG_HOST` to turn it on.
  - Shared names: PR checkout branches (`t3code/pr-<n>`) and the committed `.t3code` and `t3.json` project files, so a project set up for T3 Code works the same in Avalon Flow.
  - The GNOME Shell SnapShots extension is installed under upstream's uuid, so the two apps share it. It answers only T3 Code's D-Bus names, so expect GNOME snapshots from Avalon Flow to fail with "Only T3 Code may request a snapshot."
- **The run fails** when a rule, `remove` entry or guard matches nothing, an asset has no upstream file to replace, or the copy still has T3's identity (`t3code://`, `com.t3tools.t3code`, a `~/.t3` home, T3's Apple, Expo or Clerk ids, any `t3.codes` domain, T3's PostHog key) that `leaks.allow` in the rules doesn't excuse with a reason. Files the rules ignore whole are still scanned.
- **`--check` also** fails on upstream identity text missing from `branding/drift-baseline.txt`, so an upstream sync shows only what's new. A second identical literal in a file counts as new. Brand it, ignore it, or accept it with `--update-drift-baseline`. Then it installs and typechecks the copy.
- **Scopes** in the rules name a set of files to brand alone: `--scope web` brands only the web app's name, title, manifest, icons and marks. The Avalon Flow host's `update.sh` applies it and the host scope with `--in-place` to its throwaway build worktree, to ship the server's startup grace and recovery guidance while retaining `~/.t3`, upstream runtime identities and upstream hosted sign-in and approval URLs. A plain build, or `vp run dev`, stays T3 Code.
- If upstream ever adds a central place for the app's name and assets, use it instead and shrink this script to a config file.

## Hosted web app

Fully branded builds generate thread, prompt, pairing, and agent approval links for `https://app.avalonflow.app`. Override the generated link origin with `T3CODE_HOSTED_APP_URL` on the server or `VITE_HOSTED_APP_URL` for a web build. Fully branded provider auth accepts the exact Avalon Flow and T3 hosted origins, not preview origins.

Run `ops/kin/hosted-app/publish.sh --build-only` to prepare the static output in a fresh temporary directory. It has no configured cloud sign-in, relay, telemetry exporter, or release-channel switch; it can connect to a server through an explicit pairing link. Pass the printed directory to `ops/kin/hosted-app/publish.sh --preview <directory>` to publish one Vercel preview. Vercel forces the first deployment on a project to be production, so preview publishing refuses if it cannot verify an existing production deployment. The script never attaches a domain.

For phone links, set `KIN_APPLE_TEAM_ID` (the 10-character Apple team ID) and `KIN_ANDROID_CERT_SHA256` (one or more comma-separated SHA-256 fingerprints of the certificates that sign the distributed Android app) when running `--build-only`. This generates both `.well-known` files for the production app; if an identity is missing, its file makes no claim. For Google Play, use the Play app signing certificate, not the upload certificate. Before building iOS, enable Associated Domains on the production App ID and regenerate its signing provisioning profile. Avalon Flow opens coding thread URLs at its home screen, with setup available if the phone has no team connected.

## CI on the fork

Upstream's CI runs on Blacksmith runners. The Questili organization has Blacksmith too, so `ci.yml`'s Linux jobs use the same runners as upstream. Avalon Flow changes two things:

- The macOS job in `ci.yml` and `mobile-fingerprint-check.yml` run on GitHub-hosted runners (`macos-26`, `ubuntu-24.04`), which are free for public repos. If a merge from upstream conflicts on one of those `runs-on:` lines, keep the GitHub-hosted one; the `sed` in the sync steps below puts back any that upstream re-adds.
- Workflows that only make sense for upstream (releases, deploys, preview builds, AUR, the contributor vouch list, issue triage, Windows tests) are turned off in the fork's Actions settings, not deleted, so the files still merge cleanly. Turn one back on with `gh workflow enable <file> --repo Questili/avalon-flow`.

No upstream secrets exist here. CI's task cache token is optional, so CI runs without it, just slower.

## Syncing upstream

A sync takes hours, not minutes. Measured from the merge commit to the merged sync PR (elapsed time, not hours worked): 339 upstream commits on 20 Nov conflicted in 34 files and 60 hunks and took 3.4 hours; 2,212 on 17 Nov conflicted in 63 files and 148 hunks and took 6.2 hours. That is about an hour plus two minutes a conflicting hunk, so a week of upstream (about 1,300 commits) costs about six hours. The hunks are Avalon Flow's lines inside T3's files, most of them Avalon Flow's cases in T3's test files and Avalon Flow's part of the eval runner. Sync often, since the hunks grow with the commits taken, and move Avalon Flow's code out of T3's files (the footprint rule in [RULES.md](docs/kin/RULES.md)): each move is a conflict the next sync doesn't have.

```sh
git fetch origin
git fetch upstream
git switch -c "sync/upstream-$(git rev-parse --short upstream/main)" origin/main
git merge upstream/main -m "Merge upstream/main into main" -m "Sync-upstream: $(git rev-parse --short upstream/main)"
sed -i.bak -E 's/runs-on: blacksmith-[0-9]+vcpu-macos-[0-9]+/runs-on: macos-26/' .github/workflows/ci.yml .github/workflows/mobile-fingerprint-check.yml && sed -i.bak -E 's/runs-on: blacksmith-[0-9]+vcpu-ubuntu-2404/runs-on: ubuntu-24.04/' .github/workflows/mobile-fingerprint-check.yml && rm .github/workflows/*.bak
vp i
vp run check:changed upstream/main
(cd apps/server && vp test run kin-contract)
node scripts/kin-brand.ts --target /tmp/kin-brand-sync --check && rm -rf /tmp/kin-brand-sync  # every sync: the drift list and the copy's typecheck
git push -u origin HEAD
```

Open the sync PR against the fork's `main`.
