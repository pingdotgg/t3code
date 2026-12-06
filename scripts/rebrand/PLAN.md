# L3 Code rebrand plan

Planned against `origin/task/l3-rebrand` @ `848f7ce4`, read-only via `git grep`/`git show`. The working tree is clean. The checkout's branch changed to `task/l3-rebrand--logo` during my session; I did not switch it.

**Order:** remove T3 services and old update machinery, then run one rename codemod, then build the L3 features, then verify. Removing first deletes about 450 service-touching files before the codemod sees them.

## Findings that change the brief

1. **Analytics is on by default and points at T3.** `apps/server/src/telemetry/AnalyticsService.ts:71-75` defaults to a PostHog key and `https://ingest.t3.codes`. An L3 build would send usage data to T3. Remove it first.
2. **Electron userData is `<appData>/t3code-v2`, not `~/.config/t3code`.** The dev profile is `t3code-dev`. The old names `T3 Code (Alpha)` and `t3code` are legacy only (`apps/desktop/src/app/DesktopUserData.ts:42-44`).
3. **The desktop updater is already electron-updater with a GitHub provider.** The feed comes from `app-update.yml`, built from `GITHUB_REPOSITORY` (`scripts/build-desktop-artifact.ts:2730-2754`). The updater job is mostly deletion.
4. **Local and Tailscale pairing already exists.** `apps/server/src/cli/pair.ts` prints a QR code and a `/pair#token=` URL, with `--tailscale` using `packages/tailscale`. Mobile accepts host plus code or a QR scan (`apps/mobile/src/features/connection/pairing.ts`). No new pairing path is needed.
5. **Mobile has no checked-in `ios/` or `android/` projects.** Info.plist, strings.xml and Gradle ids all come from `apps/mobile/app.config.ts`, the config plugins and 12 local `modules/t3-*`.
6. **There is no tray icon.** `apps/desktop/src` has no `Tray` usage.
7. **i18n catalogs are keyed by a hash of the English text.** Renaming "T3 Code" in source orphans every translation that contains it. The codemod must re-key the catalogs.
8. **Some `t3` names are persisted data formats.** Git refs (`refs/t3/...`), link schemes in transcripts, event types and theme ids live in user repos and databases. See open question 1.
9. **`~/.local/bin/t3code-fork-update` is not on this Mac.** I planned its changes from your description, not from its contents.

## A. Rename inventory

Counts exclude `.repos/`, `pnpm-lock.yaml` and `third-party-licenses/`, and were taken before the removals. The non-vendored tree is about 9,700 files; about 6,700 contain some `t3` token.

| Pattern | Files | Lines |
|---|---|---|
| `@t3tools/` | 4,843 | 11,682 |
| `T3 Code` | 778 | 4,474 |
| `t3code` | 1,123 | 4,120 |
| `t3-code` / `T3-Code` / `T3Code` / `t3_code` / `T3_CODE` | 170 / 22 / 65 / 73 / 20 | 565 / 125 / 163 / 175 / 97 |
| `T3CODE_` (169 distinct vars, 24 `__T3CODE_*__` build defines) | 294 | 1,356 |
| `T3_` constants and env vars (271 distinct; `T3_HOME` alone has 436 hits) | 309 | 1,511 |
| `T3` followed by a capitalised word (`T3Wordmark`, `hasT3Mcp`) | 318 | 1,479 |
| Standalone `T3` other than "T3 Code" and "T3 Connect" | 723 | 4,290 |
| `t3_*` MCP tool names / `mcp__t3[-_]code` | 265 / 37 | 1,131 / 185 |
| CLI invocations (`t3 pair`, `t3 serve`) | 222 | 998 |
| `.t3` paths / `t3.json` | 159 / 101 | 555 / 298 |
| `com.t3tools` ids | 84 | 164 |
| `pingdotgg` | 186 | 861 |
| `t3code/<rule>` lint-rule references | 628 | 820 of them in `oxlint-disable` comments |
| `T3 Connect` (removed before the rename) | 240 | 2,414 |

- **URL schemes:** `t3-thread://` 240, `t3-context://` 177, `t3code://` 78, `t3code-dev://` 39, `t3-citation://` 13, `t3code-preview://` 2.
- **Paths to `git mv`:** 469 paths contain `t3`: 164 file basenames and 38 directories.
  - Top level: `oxlint-plugin-t3code/`, `t3.json`, `skills/t3-workflows/`, `.agents/skills/test-t3-{app,mobile}/`.
  - Desktop: `apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml`.
  - Mobile: `apps/mobile/modules/t3-*` (12 modules, including Kotlin package directories such as `expo/modules/t3terminal` and `com/margelo/nitro/t3highlights`), `T3Wordmark.tsx`, `assets/widget/T3Mark.svg`, Android drawables `t3_*.xml`.
  - Web and server: `T3AppIcon.tsx`, `T3ProjectFileLoader.ts`, `t3-sqlite-state.ts`, `t3ProjectFileDefaults.ts`.
  - Assets and docs: `assets/prod/t3-black-*` (7 files), `docs/user/t3-json.md`.

### Ordered mapping

Apply case-sensitively, top to bottom, to file contents and then to paths.

| # | From | To |
|---|---|---|
| 1 | `pingdotgg/t3code` (not on lines matching `/(pull\|issues)/\d+`) | `luinbytes/l3code` |
| 2 | `@t3tools/` | `@l3tools/` |
| 3 | `t3tools` | `l3tools` |
| 4 | `T3CODE_` | `L3CODE_` |
| 5 | `T3 Code` | `L3 Code` |
| 6 | `T3Code`, `T3-Code`, `T3_CODE` | `L3Code`, `L3-Code`, `L3_CODE` |
| 7 | `t3code`, `t3-code`, `t3_code`, `t3Code` | `l3code`, `l3-code`, `l3_code`, `l3Code` |
| 8 | `T3_` before an uppercase letter | `L3_` |
| 9 | `T3` before an uppercase-then-lowercase pair | `L3` |
| 10 | `T3` not adjacent to a letter or digit | `L3` |
| 11 | `t3` not preceded by a letter or digit and not followed by a digit | `l3` |

- Rule 11 covers `t3.json`, `.t3`, `t3 pair`, `t3-thread`, `t3_thread_read`, `t3.cmd`, the `t3` package name, `t3highlights` and `t3terminal`.
- **Resulting ids:** appId and bundle ids `com.l3tools.l3code` (plus `.dev`, `.preview`), WMClass `com.l3tools.L3Code`, schemes `l3code` and `l3code-dev`, binary `l3`, executable `l3code`, artifact `L3-Code-${arch}.AppImage`, env `L3CODE_HOME`.
- **Domains are not rewritten.** The codemod exits non-zero if it meets `t3.codes`, `t3coderelay.com`, `t3tools.com`, `t3.sh`, `t3.gg` or `pinglabs.workers.dev` outside the allow-list. The removal jobs must have deleted them already.

### Must not be renamed

- **Number suffixes:** `default32` (6,400 hits), `uint32` (665), `Float32Array`, `Int32Array`, `React3`, `CONCAT3`, `Bit32`. Rules 10 and 11 exclude them by their boundaries.
- **Vendored and generated:**
  - `.repos/**` (24,498 files).
  - `third-party-licenses/**`.
  - `pnpm-lock.yaml`: regenerate it with `pnpm install`, never with sed. It holds 188 `@t3tools/` keys plus integrity hashes.
- **Third-party fork versions:** `react-native-enriched-markdown-1.2.0-t3.20-*.tgz`, `react-native-screens-5.0.0-t3.63.tgz`, `pierre-words-0.2.2-t3.4-*.tgz`, their `package.json` references and `pnpm-workspace.yaml:26`.
- **Binary files and hash-like tokens:** skip any unbroken base64-style run of 32 or more characters. About 200 files contain one with `t3` inside.
- **Legal text:** `LICENSE` and the entity name "T3 Tools, Inc." (27 files, 64 lines; handle by hand).
- **Another product:** `T3 Chat`, `t3.chat` and the `t3-chat*` theme ids.
- **Migrations:** in `apps/server/src/persistence/Migrations/**` rewrite import paths only. Migration 095 matches the stored string `mcp__t3_code__delegate_task`.
- **Protocol versions:** the `v1` and `v2` markers in `t3-thread://v1/` stay; only the scheme prefix changes.
- **Replay fixtures:** 140 `*.ndjson` and `*.snap` files. Rename them consistently with the code and let the tests arbitrate; exclude any that turn out to be hash-pinned.
- **Upstream references:** PR and issue links, and git history.
- **Persisted formats,** if you accept open question 1: `refs/t3/…`, `refs/t3code/…`, the event types `t3.rollback_barrier`, `t3.ui_request_expired` and `t3.settle_probe`, and the theme ids `t3-ocean`, `t3-iris`, `t3-grove`, `t3-ember`.

### Mobile name surfaces

- **`apps/mobile/app.config.ts`:**
  - `:82-102`: the three variants' `appName`, `scheme`, `iosBundleIdentifier`, `androidPackage`; delete `relyingParty`.
  - `:244`: slug `t3-code`.
  - `:141-142`: widget bundle id and App Group `group.<bundle>`.
  - `:223`: share-extension `appGroupId`.
  - `:274`: keychain access group.
  - `:151`, `:203`: widget descriptions.
  - `:285-290`, `:415-435`: permission strings.
  - `:144` of `src/App.tsx`: linking prefixes.
- **T3-owned values to replace or delete in the same file:** `appleTeamId` `ARK85ZXQ4Z` (`:267`), Expo updates URL (`:257`), EAS `projectId` (`:515`), `owner: "pingdotgg"` (`:519`), `associatedDomains` (`:268-271`), the Android `app.t3.codes` intent filter (`:325-329`), the Axiom default (`:510`).
- **EAS and scripts:** `eas.json` (`SOURCEMAP_FILE` path, `T3CODE_MOBILE_VERSION`), `package.json` scripts with `--scheme t3code-dev`.
- **Plugins:** `withShareExtensionDisplayName.cjs`, `withWidgetLogoAsset.cjs`, the marker in `withIosCocoaPodsUuidCache.cjs`.
- **Native modules:** podspecs, Kotlin packages, generated nitrogen files, the C symbols `t3_highlights` and the JNI file `t3_terminal_jni.cpp`. JNI function names encode the package path, so they must change in step.
- **App source:** `T3Wordmark.tsx`, `BrandMark.tsx`, `CompactBrandTitle.tsx`, `brandAssets.ts`, `mobileBranding.ts`, the `t3code:` QR prefix in `pairing.ts:86`, widget deep links in `widgets/AgentActivity*.tsx`, storage keys `t3.mobile.*`.
- **Catalogs:** `apps/mobile/src/i18n` has 11 files and 1,694 lines containing the brand.
- **Not checked:** I did not find where the mobile user agent or the notification channel titles are set. The mobile job must grep for both.

### Desktop identity and Linux launcher

- **Launcher entry name:** `resolveLinuxDesktopEntryName` (`DesktopEarlyElectronStartup.ts:34`), applied by `setDesktopName` (`DesktopPreReadyPlatform.ts:182`).
- **Self-registration:** `DesktopLinuxUrlHandler.ts` writes the URL-handler `.desktop` file, copies the icon into `hicolor/256x256/apps/`, and runs `xdg-mime default` (lines 88-94, 130, 209-211, 318-322, 357).
- **electron-builder Linux config:** `scripts/build-desktop-artifact.ts:66` (`DESKTOP_APP_ID`), `:2825` (artifact name), `:2922-2929` (mac protocols), `:2970-2985` (`executableName`, protocols, `StartupWMClass`), `:2991` (AppImage name), `:2998` (metainfo).
- **Windows and macOS ids:** AppUserModelId at `DesktopEnvironment.ts:233`, dev bundle id at `apps/desktop/scripts/electron-launcher.mjs:18-19`, `resources/installer.nsh`.
- **Capture helpers:** `com.t3tools.T3Code.KdeCapture.desktop` (`KdeSnapShot.ts:18`), D-Bus name `com.t3tools.SnapShot` (`linuxCaptureSession.ts:21`), `native/kde-snap-shot`, `native/hyprland-snap-shot`, `gnome-extension/metadata.json`.
- **Runtime icons:** `DesktopAssets.ts:66-73` (icon file names), `DesktopWindow.ts:163-168,466` (window icon), `DesktopAppIdentity.ts` (app name, mac dock icon in dev).
- **Old T3 launcher files:** leave them. Every L3 name is disjoint (`com.l3tools.L3Code*.desktop`, `l3code*.desktop`, `l3code.png`, `x-scheme-handler/l3code`), so L3 never touches a T3 file. Verification asserts this with a sandboxed `HOME`.

## B. T3-owned services: removal scope

| Service | Where it lives | Removal |
|---|---|---|
| Server analytics (PostHog via `ingest.t3.codes`) | `apps/server/src/telemetry/` (11 files, 23 importers), `anonymous-id` in `config.ts:176` | Delete the directory, the `T3CODE_TELEMETRY_*` vars and the `__T3CODE_TELEMETRY_CHANNEL__` define |
| T3 Connect relay and managed tunnels (`relay.t3.codes`, `*.t3coderelay.com`) | `infra/relay` (146), `apps/server/src/relay` (4), `packages/client-runtime/src/relay` (13), `apps/web/src/cloud` (22), `apps/mobile/src/features/cloud` (22), `contracts/src/relay*.ts`, `shared/src/{relayJwt,relayTracing,connectAuth}.ts` | Delete. In `apps/server/src/cloud` delete `CloudLink`, `CliTokenManager`, `ConnectReachability`, `ManagedEndpointRuntime`, `RelayClientLedger`, `cliAuthHtml`, `linkChecks`, `managedTunnelStartup`, `relayResponse`, `relayTracing`, `traceRelayRequest`, `http`, `publicConfig` |
| Clerk sign-in and passkeys (`clerk.t3.codes`) | `apps/web/src/components/clerk` (19), `DesktopClerk.ts` plus about 20 passkey files, mobile `CloudAuthProvider.tsx`, `clerk-theme.json`, six `scripts/lib` files, `build-desktop-artifact.ts:1129-1400` | Delete. Drop the seven `@clerk/*` packages, `electron-webauthn`, and `patches/@clerk__expo-native-components@0.4.8.patch` |
| Hosted web (`app.t3.codes`, nightly, latest, preview) | `apps/web/src/hostedPairing.ts`, `shared/src/threadLinks.ts:14,187`, `server/src/auth/mcpOAuthHttp.ts:29-150`, `McpOAuth.ts:622-645`, `apps/web/vercel.ts`, `apps/web/public/.well-known/*` | Delete hosted mode. Thread links become `l3-thread://` only. Serve the agent-approval page from the environment's own origin |
| Cloud accounts, cloud drafts, T3 Chat plan link | mobile `cloud-drafts.ts`, `cloudAccountService.ts`, web `T3Chat*`, `useT3ChatLink.ts` | Delete |
| Relay tracing to Axiom | web `observability/`, mobile `features/observability/`, `app.config.ts:24,510` | Delete. Keep the user-set `T3CODE_OTLP_*` exporter: it has no default endpoint |
| Mobile push through the relay | `server/src/relay/AgentAwarenessRelay.ts`, mobile `agent-awareness/remoteRegistration.ts`, `expo-notifications` | Delete remote push. Notifications then work only while the app is connected |
| Mobile over-the-air updates (`u.expo.dev`, T3's EAS project) | `apps/mobile/src/features/updates/`, `expo-updates` | Delete |
| npm package `t3`, AUR, Discord announce, CI task cache | `cloud/npmRelease.ts:66`, `scripts/npm-launcher`, `packaging/aur`, `scripts/notify-discord-release.ts`, `infra/task-cache` (64), `.task-cache.json` | Delete |
| Upstream GitHub endpoints | `ModelManifest.ts:29`, `shared/cliRelease.ts:6`, `apps/server/src/triage/*`, `GitHubStarPrompt.tsx:39`, in-app docs links (`environmentHttp.ts:531`, `WorkflowInbox.tsx:93`) | Repoint to the fork through mapping rule 1. Delete the star prompt |
| Marketing and docs sites | `apps/marketing` (107), `apps/docs` (7), `$schema: https://t3.codes/schema/t3.json` | See open question 2 |
| Store links, contact addresses | 8 App Store and 8 Play links, `hello@t3.codes`, `noreply@t3.codes` (`githubStackRebase.ts:76`) | Remove |

- **The "fork build" path was already inert.** Relay URL and Clerk keys are build-time values, so a build without them has cloud off. The deletion removes that dead path rather than a live one.
- **Triage would file L3 users' diagnostics on T3's tracker.** `TriageService.ts:19` targets `pingdotgg/t3code`. Repointing to the fork fixes it; keep `.github/triage/PLAYBOOK.md` and `ISSUE_TEMPLATE/via-triage.yml` for it.
- **Not checked:** `ptht05hbb1ssoooe.public.blob.vercel-storage.com` appears 4 times; I did not trace what uses it. `*.t3.sh` appears in docs examples.
- **Trademark:** `TRADEMARK.md` requires forks to use their own branding and be unmistakably unofficial. Replace it with a `NOTICE` stating "unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.", and repeat that in the README and About panel. Keep `LICENSE` unchanged.

**Domain check after removal** (must print nothing):

```
git grep -nIE 't3\.codes|t3coderelay|t3tools\.com|t3\.sh|t3\.gg|pinglabs|clerk|posthog|phc_|axiom\.co|u\.expo\.dev|registry\.npmjs\.org/t3|pingdotgg' -- . ':!.repos' ':!pnpm-lock.yaml' ':!third-party-licenses' | grep -vEf scripts/rebrand/allowlist.txt
```

## C. Data paths and first-launch choice

**Paths**

| | T3 | L3 |
|---|---|---|
| Server home, all platforms | `$T3CODE_HOME` or `~/.t3` | `$L3CODE_HOME` or `~/.l3` |
| Electron userData, Linux | `${XDG_CONFIG_HOME:-~/.config}/t3code-v2` | `…/l3code` |
| Electron userData, macOS | `~/Library/Application Support/t3code-v2` | `…/l3code` |
| Electron userData, Windows | `%APPDATA%\t3code-v2` | `…\l3code` |

- **Server home contents:** `userdata/` holds `statev2.sqlite` with its `-wal` and `-shm`, legacy `state.sqlite`, `server-owner.sqlite`, `settings.json`, `keybindings.json`, `themes/`, `attachments/`, `secrets/`, `environment-id`, `server-runtime.json`, `logs/` and the desktop files `desktop-settings.json`, `client-settings.json`, `saved-environments.json`. Beside it sit `dev/`, `worktrees/`, `workflows/`, `caches/`, `runtime/`, `ssh-launch/`, `device/`.
- **Where resolution lives:** `apps/server/src/os-jank.ts:302` (`resolveBaseDir`), `apps/server/src/config.ts:144-181` (`deriveServerPaths`), `apps/desktop/src/app/DesktopStatePaths.ts`, `DesktopEarlyElectronStartup.ts:52-68`, `DesktopUserData.ts:34`, `packages/shared/src/devHome.ts:65`. About 45 files reference `T3CODE_HOME` or `resolveBaseDir`; most go through these functions.

**Design**

1. **One pointer file:** `~/.l3/data-source.json` holding `{ version, mode: "l3" | "t3-in-place", t3Home }`. A new `packages/shared/src/dataHome.ts` resolves it synchronously; the server and desktop resolvers both call it.
2. **Resolution order:** `L3CODE_HOME` if set, with no prompt. Otherwise the pointer file. Otherwise detect.
3. **Detection:** prompt only when there is no pointer, no `~/.l3/userdata/statev2.sqlite`, and the T3 home has `userdata/statev2.sqlite` or `state.sqlite`. With no T3 data, write `mode: "l3"` silently.
4. **Electron userData is never shared or copied.** Electron's safeStorage key is tied to the app name, so L3 cannot decrypt T3's profile and would overwrite its encrypted files. I did not test this on Linux; the job must confirm it.
5. **Desktop-owned files always live under `~/.l3/desktop/`** in both modes, for the same reason: `saved-environments.json` holds safeStorage-encrypted secrets. This splits the desktop state directory from the backend home in `DesktopEnvironment.ts`. Saved remote environments must be re-paired once.
6. **Desktop prompt:** a native `dialog.showMessageBox` in `main.ts` after `app.whenReady()` and before the layers are built. Buttons: "Use T3 Code data in place", "Copy to L3 Code", "Start fresh", "Quit".
7. **Headless prompt:** `l3 serve` on a terminal shows an interactive select. Without a terminal it fails with one line naming the fix.
8. **Changing it later:** `l3 data status | use-t3 | copy-t3 | fresh`, plus `L3CODE_HOME`. No Settings surface.

**Safe copy**

1. Require T3 closed. Detect a live owner with the existing `server-owner.sqlite` lock probe (`DesktopHomeOwner.ts:43-63`, `serverOwnership.ts`). If T3 is running, show "Quit T3 Code, then Retry".
2. Copy `statev2.sqlite`, `-wal` and `-shm` with `fs.copyFile` into `~/.l3/.import-<pid>-XXXXXX/`. Open the copy, run `PRAGMA wal_checkpoint(TRUNCATE)` and `integrity_check`. Nothing is opened in the T3 directory, so nothing there is written.
3. Copy `settings.json`, `keybindings.json`, `themes/`, `attachments/`, `secrets/`, `environment-id`, `workflows/`.
4. Skip `server-runtime.json`, `server-owner.sqlite`, `anonymous-id`, `logs/`, `browser-artifacts/`, `caches/`, `runtime/`, `ssh-launch/`, `dev/`, and `worktrees/`. Git worktrees are registered inside each repo and cannot be copied.
5. Rename the staging directory to `~/.l3/userdata`, then write the pointer last. A crash leaves no half-imported home.

- **Why not `VACUUM INTO` on the live file:** the repo does that elsewhere (`initializeV2Database.ts:31-41`), but a read-only open of a WAL database can create `-shm` in the source directory. Copying the files avoids any write there.
- **In-place mode** also needs T3 closed; the existing ownership lock already enforces one server per home.
- **Proof for the acceptance test:** record path, size, mtime and sha256 of a fixture T3 home, make it read-only, run the copy, and compare. The copy must succeed and the listing must be identical.
- **Unverified:** whether rows in the database reference `environment-id`. The job must check `ServerEnvironment.ts` before finalising the copy set.

## D. Updater

**Delete**

- **Desktop:** `apps/desktop/src/updates/{DesktopRemoteUpdates,remoteUpdateFlow,updateChannels}.ts`, and the nightly and `policy.feedUrl` branches in `DesktopUpdates.ts:488,1199,1395-1403` and `DesktopUpdatePolicy.ts`.
- **Server:** `cli/update.ts`, `cli/updateProgress.ts`, `cloud/{selfUpdate,npmRelease,updateHandoff}.ts`, `desktopUpdate/*`. Trim `policy/managedUpdates.ts` to `mode` only.
- **Web:** `components/sidebar/{UpdateEverythingDialog,updateEverything*,useUpdateEverything}`, `ServerUpdateAction.tsx`, `settings/{UpdateTrackSwitchDialog,updateTrackSwitch.logic}`, and the nightly logic in `desktopUpdate.logic.ts`.
- **Mobile and shared:** `features/updates/`, `settings/{environmentUpdateCheck,OutdatedServerUpdateSection}`, `client-runtime/src/connection/outdatedHostUpdate.ts`, `state/outdatedServerUpdate.ts`.
- **Scripts:** `resolve-nightly-release.ts`, `merge-release-update-manifests.ts`, `merge-update-manifests.ts`, `notify-discord-release.ts`, `build-npm-launcher.ts`, `npm-launcher/`, `.github/scripts/check-nightly-release.cjs`.
- **Workflows:** all 29 in `.github/workflows`. Replace them with a small `ci.yml` and a new `release.yml`. Also delete `VOUCHED.td`, `TRIAGE_EXEMPTIONS.td`, `.coderabbit.config.ts` and `.macroscope/`.

**Keep**

- `ElectronUpdater.ts`, `updateMachine.ts`, the core of `DesktopUpdates.ts`, `releaseNotes.ts`, `patches/electron-updater@6.8.9.patch`, `scripts/mock-update-server.ts`, `update-release-package-versions.ts`.

**Change**

- `resolveGitHubPublishConfig`: default to `luinbytes/l3code` when no env var is set, always `releaseType: "release"`, no channel.
- `scripts/linux-glibc.ts:8`: read the ceiling from `L3CODE_GLIBC_BUILD_CEILING`, default `2.39`.
- Repo constants: `DesktopStartupRecovery.ts:23`, `desktopUpdate.logic.ts:15`, `shared/cliRelease.ts:6`.

**Versioning and trigger**

- Use plain semver starting at `1.0.0`, tagged `v1.0.N`. electron-updater reads a prerelease identifier as a channel name, so `0.1.13-l3.1` would look for `l3-linux.yml`. `1.0.0` also sorts above upstream's `0.1.13`.
- Trigger on a `v*.*.*` tag push, with `workflow_dispatch` taking a `version` input for rebuilds.

**`release.yml` outline**

```yaml
on: { push: { tags: ["v*.*.*"] }, workflow_dispatch: { inputs: { version: {} } } }
permissions: { contents: write }
jobs:
  linux:
    runs-on: ubuntu-24.04
    steps: checkout; setup node 26.13.1 + pnpm + rust; pnpm install --frozen-lockfile
           node scripts/update-release-package-versions.ts $VERSION
           vp run build:desktop
           vp run dist:desktop:linux        # L3-Code-x86_64.AppImage, .deb, latest-linux.yml
           node scripts/smoke-desktop-app.ts under xvfb-run
           upload artifacts
  mac:                                       # optional, continue-on-error
    runs-on: macos-15
    steps: same, then vp run dist:desktop:dmg:arm64   (unsigned)
  publish:
    needs: [linux]
    steps: gh release create v$VERSION --generate-notes <artifacts>
```

- **How the app finds updates:** electron-builder writes `resources/app-update.yml` with `provider: github, owner: luinbytes, repo: l3code`. electron-updater reads `latest-linux.yml` from the newest release and replaces the AppImage in place.
- **macOS:** an unsigned app cannot auto-update. Ship the DMG as a manual download.

**Local script**

Rename it `l3code-update`. Default: `gh release download --repo luinbytes/l3code --pattern 'L3-Code-x86_64.AppImage'` into `~/.local/share/l3code/L3-Code.AppImage`. After the first install the app updates itself, so this is for bootstrap and repair. Keep a `--local` flag that builds from a checkout with `L3CODE_GLIBC_BUILD_CEILING=2.42`, and make the upstream merge opt-in. Leave `~/.local/share/t3code/` alone.

## E. Atomic jobs

Run in order. The machine has 8 GB, so only one job at a time runs typecheck, tests or builds. Each job that drops dependencies runs `pnpm install` and commits the lockfile; no two of those overlap. `Sn` and `U0` run before the rename, so their package names are still `@t3tools/*`.

| ID | Concern | Owns | Acceptance | Needs | Role, model |
|---|---|---|---|---|---|
| S1 | Delete standalone T3 infra and CI | `infra/`, `packaging/aur`, `.task-cache.json`, `.github/**`, `scripts/npm-launcher`, `apps/web/vercel.ts`, `.well-known`, `.env.example`, whole-file doc deletes; `apps/marketing`, `apps/docs` per question 2 | `pnpm install` and `vp run typecheck` pass | none | routine, `gpt-6.2-sol` high |
| S2 | Web: remove Clerk, cloud, hosted mode | `apps/web/**` except update UI | web typecheck, changed tests, `vp run i18n:generate`; grep for `clerk\|hostedApp\|managedRelay` in `apps/web/src` is empty | S1 | hard, `claude-opus-5-5` high |
| S3 | Mobile: remove cloud, Clerk, push, OTA, Axiom | `apps/mobile/**` except `app.config.ts` identity fields | mobile typecheck and tests; same grep in `apps/mobile` | S1 | hard, `claude-opus-5-5` high |
| S4 | Desktop: remove Clerk and passkeys | `apps/desktop/**` except `src/updates`, `scripts/lib` Clerk files, passkey section of `build-desktop-artifact.ts` | desktop typecheck and tests | S1 | hard, `claude-opus-5-5` high |
| U0 | Delete old update machinery | the files in D "Delete", plus their call sites | typecheck for desktop, web, mobile, server; `vp run knip:check` | S2, S3, S4 | routine, `gpt-6.2-sol` high |
| S5 | client-runtime: remove relay | `packages/client-runtime/**` | package typecheck and tests; `knip:check` | S2, S3, S4 | routine, `gpt-6.2-sol` high |
| S6 | Server: remove cloud link, relay, analytics; local agent-approval page; repoint triage | `apps/server/**` | server typecheck, changed tests; domain check on `apps/server` | S5, U0 | hard, `claude-opus-5-5` high |
| S7 | contracts and shared: remove relay and hosted-link contracts | `packages/contracts/**`, `packages/shared/**` | `vp run typecheck`, `knip:check`, full domain check from section B | S6 | routine, `gpt-6.2-sol` high |
| R1 | Global rename codemod | new `scripts/rebrand/{l3-codemod.ts,rules.json,allowlist.txt,l3-codemod.test.ts}`, then every file it rewrites | see below | S7 | hard, `claude-opus-5-5` high |
| D1 | Data home, first-launch choice, safe copy, `l3 data` | `packages/shared/src/dataHome.ts`, `os-jank.ts`, new `apps/server/src/cli/data.ts`, `DesktopStatePaths.ts`, `DesktopEarlyElectronStartup.ts`, `DesktopEnvironment.ts`, `DesktopUserData.ts`, `main.ts` | unit tests for all three choices; the read-only fixture proof from section C | R1 | hard, `claude-opus-5-5` high |
| U1 | Release workflow, publish config, versioning, glibc override | `.github/workflows/{ci,release}.yml`, `scripts/build-desktop-artifact.ts`, `scripts/linux-glibc.ts`, `apps/desktop/package.json`, the three repo constants | `build-desktop-artifact.test.ts` passes; `actionlint`; a dispatch run on the fork produces `latest-linux.yml` | R1 | routine, `gpt-6.2-sol` high |
| A1 | Derive every icon from `branding/l3/` | `assets/**`, `scripts/lib/brand-assets.ts`, `scripts/export-brand-icons.ts`, `export-android-icons.ts`, `apps/web/public/*` icons and manifest, `apps/mobile/assets/android-*`, `assets/widget/L3Mark.svg`, `apps/desktop/resources/dmg/*`, `L3Wordmark.tsx` and `L3AppIcon.tsx` on web and mobile, docs images | `vp run icons:check` passes; no file under `assets/` matches an upstream blob hash | R1, logo branch merged | routine, `gpt-6.2-sol` high |
| M1 | Mobile identity | `apps/mobile/app.config.ts`, `eas.json`, `package.json` scripts, `plugins/**` | mobile typecheck, tests, `vp run lint:mobile`; `APP_VARIANT=production npx expo config --json` shows name `L3 Code`, scheme `l3code`, ids `com.l3tools.l3code`, no T3 team, project or domain; brand grep of `apps/mobile` minus allow-list is empty | R1, S3 | routine, `gpt-6.2-sol` high |
| X1 | Docs, README, `NOTICE`, AGENTS.md | `README.md`, `NOTICE`, `TRADEMARK.md` (removed), `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`, `docs/**` | `vp fmt --check`; no dead relative links | R1 | routine, `gpt-6.2-sol` high |
| V1 | Final verification, no edits | none | see below | all | routine, `gpt-6.2-sol` high |

**R1 detail.** Commit the script first, then its output as a second commit, so the run can be reproduced from the parent commit.

1. Apply the mapping to contents, with the exclusions from section A.
2. `git mv` the 469 paths.
3. Run `pnpm install` to regenerate the lockfile.
4. Re-key the i18n catalogs. Save each `en.json` before the rename, run `vp run i18n:generate`, then match old English to new English and move every locale's value to the new hash. Affected: web 11 files (4,037 lines), mobile 11 (1,694), desktop 11 (373).
5. Run `vp fmt`.

- **R1 acceptance:** a second run produces no diff; the script's own tests pass; `vp run typecheck`, `vp run lint` and `vp run i18n:check` pass; the brand grep below prints nothing.
- **R1 also makes link parsers accept both schemes.** `shared/src/threadLinks.ts:11,17` writes `l3-thread://` and reads `[tl]3-thread://`; the same for `-context` and `-citation`, and for the `t3_`/`l3_` tool-name matcher.

**V1 checks**

1. `vp run typecheck`, `vp run lint`, `vp run test`, `vp run i18n:check`, `vp run knip:check`. Run them one at a time.
2. `vp run build:desktop`, then `vp run dist:desktop:linux` on Linux or `dist:desktop:dmg:arm64` on this Mac.
3. Web smoke: `vp run dev`, open the app, send one message with the `Replay (dev)` provider.
4. Brand grep, must print nothing:
   ```
   git grep -nIP '(?<![A-Za-z0-9])[tT]3(?![0-9])|[a-z]T3(?=[A-Z])' -- . ':!.repos' ':!pnpm-lock.yaml' ':!third-party-licenses' | grep -vEf scripts/rebrand/allowlist.txt
   git ls-files | grep -v '^\.repos/' | grep -iE '(^|[/._-])t3' | grep -vEf scripts/rebrand/allowlist.txt
   ```
5. Endpoint audit on the built output, compared against a host allow-list (GitHub, provider APIs, Tailscale, localhost):
   ```
   grep -rhoE 'https?://[A-Za-z0-9.-]+' apps/server/dist apps/web/dist apps/desktop/dist-electron | sort -u
   ```
6. Linux launcher, on a Linux host: run the AppImage with `HOME=$(mktemp -d)` and assert only `com.l3tools.L3Code*` and `l3code*` files appear. This Mac cannot run that step.

## F. Open questions

1. **Persisted formats.** Should the git refs `refs/t3/*`, the stored event types and the theme ids keep their T3 spelling internally? **Recommended: yes.** They are never shown to the user. Renaming them loses checkpoints in existing repos and makes in-place mode unreadable by T3. Link schemes are renamed with dual read.
2. **Marketing and docs sites.** Your first decision says rebrand them; the later one says remove links to T3 domains, and L3 has no domain to host them. **Recommended: delete `apps/marketing` and `apps/docs`,** and keep `docs/` as rebranded markdown on GitHub.
3. **SSH remotes.** SSH is not T3-hosted, but its bootstrap downloads a CLI archive from T3's releases. **Recommended: keep SSH, repoint it to the fork, and add a linux-x64 CLI archive to `release.yml`.** Until that archive exists, SSH launch fails with a clear error.
4. **Mobile losses.** Removing the relay removes background push and over-the-air updates; the app is sideloaded under your own Apple team or the existing personal-team mode. **Recommended: accept.**
5. **Id namespace.** `com.l3tools.l3code` is what the token swap produces. **Recommended: keep it,** unless you want your own reverse-DNS; that needs one extra mapping rule.
6. **Repo rename timing.** `luinbytes/l3code` does not resolve until the repo is renamed, and the updater needs the repo public. **Recommended: rename before the first release run.**
7. **Worktrees in copy mode.** Existing threads keep pointing at `~/.t3/worktrees/…`, so continuing one writes there. **Recommended: accept.** New worktrees go to `~/.l3/worktrees`.
8. **Name proximity.** "L3 Code" is one character from a mark that `TRADEMARK.md` says is actively enforced. **Recommended: ship the unofficial-fork notice everywhere and make sure the logo does not echo the T3 mark.**

Next: answer question 1. It decides R1's keep-list, and R1 is the job everything after it builds on.
