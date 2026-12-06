# The fork (inv2)

Base: upstream `main` (github.com/pingdotgg/t3code, remote `upstream`, push disabled), taken in by routine merges
(`fork/upstream-merge.sh`). Branch `inv2`, started from upstream `450925de8a674dec21afdf94b9e661ca116b7932`.

**Unofficial**: an app derived from the T3 Code source code (MIT), not affiliated with, endorsed by or maintained by
T3 Tools, Inc. `LICENSE` and `third-party-licenses/` are upstream's, untouched. Settings, About says so in the app
(`fork/attribution.ts`). The repository's front page is the fork's own `.github/README.md` (GitHub shows it before the root one), which
carries no T3 mark; the root `README.md` stays upstream's, so it merges.

inv2 is a thin layer: the fork's own files are in `fork/`, and upstream's files are edited only where a default decides
what the app touches, or where something of T3's is turned off. Everything else is upstream's, so a merge of upstream's
latest seldom meets an edit of ours.

## How it differs

1. **Wording, when a bundle is built.** `fork/rebrand.ts` is a Vite plugin in the web's, the server's and the desktop app's
   builds (never in a test or the dev server): T3's names become the fork's (`T3 Code` → Invincible, or Invincible
   Wrangler where it is the app's name as shown (10.), `T3CODE_*` →
   `INVAPP_*`, `t3code` → `invapp`, `t3-code`/`t3_*` tools → `invincible`/`inv_*`, the command `t3` → `invapp`, `t3.json` →
   `invincible.json`, `com.t3tools.t3code` → `sh.invincible.desk`, `refs/t3/` → `refs/invapp/`), what upstream calls an
   environment is a server and a provider an agent where a person reads it, and every T3 host, upstream's GitHub
   repository and its npm package go to `unset.invalid`, a name that never resolves. `fork/check-dist.mjs` fails a build
   that still carries a T3 host, id, name, key or home. Run from source, the words are upstream's; the defaults below
   still hold.
2. **Defaults that decide what it touches**, edited in the source, a line or two each (table below), so that even a run
   from source never shares state with a T3 Code on the same machine. Three are the build's alone, because upstream
   spells them in more places than a line: the URL scheme (`invapp`; a partial edit in the source made the desktop app
   register `invapp://` while it still made and read `t3code://` pairing and thread links, which upstream's DesktopClerk
   test caught), the Linux desktop entry's name, and the checkpoint refs (`refs/invapp/`). In what is built they are the
   fork's everywhere (`fork/check-dist.mjs` refuses a `t3code://` left in a build).
3. **Icons and public files, when a copy is built.** `fork/icons.mjs` draws the owner's I-beam over upstream's icons,
   writes the Mac's Icon Composer project, the web manifest's name, and removes the `.well-known` files that let T3's
   phone apps claim this server's links, in the copy a build runs in (`fork/ultra/build.sh`, `fork/mini-build.sh`); it
   refuses a git checkout. `fork/reword.mjs` does the same for the desktop packaging script, which runs unbundled, and
   points its afterPack at the fork's (`fork/mac/after-pack.cjs`: upstream's, then the Mac app's name, 10.).
4. **The phone app's identity, when its copy is built.** `fork/mobile/prepare.mjs` makes upstream's
   `apps/mobile/app.config.ts` end in `withFork(config)` (`fork/mobile/config.ts`: ids, name, version, icons, splash, no
   Clerk, relay, Expo updates or project, associated domains, app links or traces) and its Metro config take the wording
   and stand-ins for T3's account, updates, observation and push packages (`fork/mobile/metro.cjs`, `stubs/`); its Android
   build links no Expo observation either (`expo-observe`, whose manager throws with no Expo project, before the app is
   registered). Every image the app is given is the I-beam `fork/mobile/icons.mjs` draws into `fork/mobile/icon/`: the
   iPhone's icon (light, dark, tinted); Android's, as legacy icon, adaptive icon (the iPhone's ink-on-white proportions
   inside the 66 dp safe zone, a white ground, a monochrome layer for themed icons) and launcher shortcuts'; Android's
   splash (the bare I-beam in the page's ink, as the existing app's was; the iPhone's launch stays bare, as its was); and
   the notification icon (a white silhouette, in the system's colour). `node --test fork/mobile/brand.test.ts` fails when
   upstream's config names an image `withFork` leaves in place, or a file isn't what `icons.mjs` draws. The wording
   changes text, not drawings, so upstream's brand (`BrandMark`, `CompactBrandTitle`, `T3Wordmark` and `brandAssets` in
   `apps/mobile/src/components/`) resolves to stand-ins in `stubs/` with its exports and props, which draw the I-beam and
   say Invincible Wrangler (the header, the loading screen, the work log's own tools); `fork/mobile/plugin.cjs` puts the I-beam in
   the widgets' and Live Activity's mark. `node --test fork/mobile/brand.test.ts` fails when upstream changes what they
   stand in for. Metro bundles the translations as JSON, past the wording: `prepare.mjs` leaves out those that name T3,
   each of an English text the wording changed, whose hash nothing asks for. `fork/mobile/check-bundle.mjs` fails a built
   bundle (Metro's or Hermes', alone, in an `.app` or an unzipped APK) that still carries T3's name, wordmark or brand
   images, in its code, in the config Expo puts in the app, or as a file's name (`look-through.mjs` refuses those names in
   an `.app` too). Upstream's files and its own tests of them stay as they are.
5. **Off**: usage data (sent only if asked for, and a built server has no host to send to), releases and self-update
   (no npm package, GitHub repository or desktop update feed is reachable; no release lookup is offered), T3 Connect and
   the cloud relay (no Clerk key or relay address is ever set; their hosts are `unset.invalid`), store links, triage,
   agent feedback, hosted approval, the star prompt, the command installed on first launch. Translations are upstream's.
6. **The phone manages agents.** Each server's section on the phone's Providers page lists its agents, each with a switch
   and a page of its own (status, install or update, remove), and adds one, built in or from the ACP Registry, as the
   web's agent settings do (`apps/mobile/src/features/settings/agents/`). Those screens are left out of upstream's
   translation catalogs, so they read in English until the fork translates them.
7. **The phone edits API keys.** Each server's section on the phone's Providers page opens its API keys and secrets
   (`apps/mobile/src/features/settings/keys/`): every agent's environment variables, each a secret (typed in a masked
   field, kept in the server's secret store and never shown again), plain text, or a reference to a secret provider; and
   the server's secret providers, a 1Password account or Bitwarden Secrets Manager, added, edited and removed as the
   web's Secrets settings do. Those screens are left out of upstream's translation catalogs, so they read in English
   until the fork translates them.
8. **Tests.** Upstream's tests run as upstream's. Where one names a default the fork's source names otherwise (the
   table), `fork/test-names.ts` puts the fork's name in its place as the test is loaded, file by file and name by name;
   `node --test fork/test-names.test.ts` fails a rule that no longer meets its file. No upstream test is skipped.
9. **Added: Bitwarden Secrets Manager**, a secret provider beside upstream's 1Password
   (`packages/secret-provider-bitwarden`). It reads `bws://<secret id>` with the official `bws` CLI on the server, as a
   machine account whose access token is kept in the server's secret store, passed to `bws` only through its
   environment, and never sent to a client. Its settings form is in English until its words join the catalogs. A zone's
   server starts with upstream's `secret_providers` flag on (`fork/ultra/invz.service`), so its web and phone clients
   offer secret providers; `bws` is the machine's, root's copy in `/usr/local/bin`.
10. **Its name, where it is shown, is Invincible Wrangler** (`DISPLAY_NAME` in `fork/ids.ts`; the owner's, 5 Dec 2026):
    the Mac app's in Finder, the Dock, the menu bar and ⌘-Tab, and its windows, menus and About; the web page's title and
    splash (`fork/rebrand.ts`, in `apps/web/index.html` and `src/branding.ts` alone) and the PWA's (`fork/icons.mjs`); the
    phone's home screen, Android's launcher and the share sheet; and the name beside the I-beam in the phone's header and
    loading screen. It is only shown. The Mac app's file, `CFBundleName`, `CFBundleDisplayName` and program stay
    Invincible, and macOS shows a localized name over them (`fork/mac/display-name.sh`, run by electron-builder's
    afterPack before the app is signed): Electron finds its helpers by the unlocalized `CFBundleName`, and is still named
    `Invincible Beta`, which names its Keychain item. The phone's Expo `name` stays Invincible, as it names the Xcode
    project, its scheme and `Invincible.app`, which the phone's build and release go by; the names it shows are set apart
    (`fork/mobile/config.ts`, `plugin.cjs`, `share-name.cjs`). Every id, path, scheme and command stays as it was. A
    sentence that names the app says Invincible: the wording puts the same word in names things are kept under (an old
    profile's folder, the phone's photo album). App Store Connect's name for the iPhone app is the owner's, set there.

|                                        | T3 Code                                | Invincible (inv2)                                |
| -------------------------------------- | -------------------------------------- | ------------------------------------------------ |
| Name shown                             | T3 Code                                | Invincible Wrangler (Invincible in a sentence)   |
| Home                                   | `~/.t3`                                | `~/.invincible-app` (also on an SSH or WSL host) |
| Server port                            | 3773                                   | 7480                                             |
| Dev server ports                       | 13773, 5733                            | 17480, 5733                                      |
| URL scheme                             | `t3code`, `t3code-dev`                 | `invapp`, `invapp-dev` (in a build)              |
| Desktop id                             | `com.t3tools.t3code`                   | `sh.invincible.desk`                             |
| iPhone id                              | `com.t3tools.t3code`                   | `sh.invincible.bot` (the existing app)           |
| Android id                             | `com.t3tools.t3code`                   | `sh.invincible.bot` (the existing app)           |
| Chromium profile (Application Support) | `t3code-v2`                            | `invincible-app`                                 |
| Keychain item (Electron safe storage)  | T3 Code Beta                           | Invincible Beta                                  |
| Linux desktop entry                    | `com.t3tools.T3Code.desktop`           | `sh.invincible.desk.desktop` (in a build)        |
| Browser partitions                     | `persist:t3code-preview-`              | `persist:invapp-preview-`                        |
| Session cookies                        | `t3_session*`                          | `invapp_session*`                                |
| Background service                     | `t3code`, `com.t3tools.t3code.service` | `invincible-app`, `sh.invincible.desk.service`   |
| App control socket                     | `t3code-<uid>/…`                       | `invapp-<uid>/…`                                 |
| Managed policy                         | `/etc/t3code` and the like             | `/etc/invincible-app` and the like               |
| Command                                | `t3`                                   | `invapp`                                         |
| Worktree branches, checkpoint refs     | `t3/…`, `refs/t3/…`                    | `inv/…`, `refs/invapp/…` (refs: in a build)      |

Names and ids are set in `fork/ids.ts`; `node --test fork/rebrand.test.ts` holds the source to them.

## Upstream files edited

84 files, one row each; `fork/upstream-merge.sh` fails where this table and the edits differ.

| File                                                                           | Why                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/README.md`                                                            | Added: the repository's front page: what this is, unofficial, no T3 marks; the root README stays upstream's                                                                                                                                                                                              |
| `.github/workflows/fork.yml`                                                   | Added: the fork's own checks on every pull request and on main: its tests, its table of upstream files, a bundle looked through by `fork/check-dist.mjs`                                                                                                                                                 |
| `.github/workflows/release-mac.yml`                                            | Added: a `v*` tag builds the Mac app unsigned on a GitHub-hosted Mac (`fork/mac/build.sh`), then the Mac mini's release runner signs, notarizes and staples it (`fork/mac/release.sh`), kept as the run's artifact                                                                                       |
| `.github/workflows/upstream-sync.yml`                                          | Added: once a day, upstream's main merged on an `upstream-sync/` branch (`fork/upstream-merge.sh`) and opened as a pull request that lands itself when clean and green; the sync App's token is used by a job that runs nothing of the repository's                                                      |
| `.github/workflows/ultra.yml`                                                  | Added: on every push to main, Ultra's own runner gates the commit (`fork/ultra/tests.sh --release`) and puts it in zone inv2a if it passed; never from a pull request                                                                                                                                    |
| `.github/workflows/ci.yml`                                                     | Hosted runners, not Blacksmith's: `ubuntu-24.04`, and `macos-15-intel` for Mobile Native Static Analysis (arm64 Macs went unacquired); on 4 vCPUs (upstream's 8) Test is three jobs (the mobile app's tests, the six slowest packages', the rest's), two packages at a time; task cache stays upstream's |
| `.github/scripts/ci-changes.cjs`                                               | A change to the fork's own files runs none of upstream's jobs, but to the four its apps import (`fork/ci-changes.test.ts`)                                                                                                                                                                               |
| `apps/desktop/package.json`                                                    | Product name `Invincible` (Electron's app name and data folder)                                                                                                                                                                                                                                          |
| `apps/desktop/scripts/electron-launcher.mjs`                                   | A desktop run from source is `Invincible (Dev)`, id `sh.invincible.desk.dev.*`, not T3 Code's                                                                                                                                                                                                            |
| `apps/desktop/src/app/DesktopApp.ts`                                           | Port 7480; the command is not installed on first launch (Settings installs it)                                                                                                                                                                                                                           |
| `apps/desktop/src/app/DesktopCliCommand.ts`                                    | The command is `invapp`                                                                                                                                                                                                                                                                                  |
| `apps/desktop/src/app/DesktopCliShim.ts`                                       | The command's launcher is `invapp`                                                                                                                                                                                                                                                                       |
| `apps/desktop/src/app/DesktopEnvironment.ts`                                   | Name `Invincible` (and so the Keychain item), shown as `Invincible Wrangler`; app id `sh.invincible.desk`                                                                                                                                                                                                |
| `apps/desktop/src/app/DesktopStatePaths.ts`                                    | Home `~/.invincible-app`                                                                                                                                                                                                                                                                                 |
| `apps/desktop/src/app/DesktopUserData.ts`                                      | Chromium profile `invincible-app` (`-dev`); old profiles' names are the fork's in a build                                                                                                                                                                                                                |
| `apps/desktop/src/preview/BrowserSession.ts`                                   | Browser partitions `persist:invapp-preview-`                                                                                                                                                                                                                                                             |
| `apps/desktop/src/wsl/DesktopWslEnvironment.ts`                                | Home in WSL                                                                                                                                                                                                                                                                                              |
| `apps/desktop/tsconfig.json`                                                   | Lists the fork files its config imports (a composite project)                                                                                                                                                                                                                                            |
| `apps/desktop/vite.config.ts`                                                  | The wording in its build; the test names in its tests                                                                                                                                                                                                                                                    |
| `apps/mobile/gt.config.json`                                                   | The phone's agent and keys screens (`src/features/settings/agents/`, `keys/`) stay out of upstream's catalogs: English until the fork translates them                                                                                                                                                    |
| `apps/mobile/package.json`                                                     | Depends on the 1Password and Bitwarden secret providers' definitions, which the phone's provider forms check against                                                                                                                                                                                     |
| `apps/mobile/src/Stack.tsx`                                                    | Routes for the phone's agent page and Add agent, and its keys screens (`KEYS_SCREENS`)                                                                                                                                                                                                                   |
| `apps/mobile/src/features/settings/SettingsProviderAccountsRouteScreen.tsx`    | Each server's agents (switch, page, Add agent) above its sign-in rows; the section ends in a row to its API keys and secrets                                                                                                                                                                             |
| `apps/mobile/src/features/settings/agents/AgentRows.tsx`                       | Added: a server's agents on the phone's Providers page, each with its switch and its page, and Add agent                                                                                                                                                                                                 |
| `apps/mobile/src/features/settings/agents/SettingsAgentNewRouteScreen.tsx`     | Added: Add agent on the phone: a built-in agent, or one found in the ACP Registry and prepared, then its name                                                                                                                                                                                            |
| `apps/mobile/src/features/settings/agents/SettingsAgentRouteScreen.tsx`        | Added: one agent on the phone: its status, on or off, install or update, remove (or reset) after a confirmation                                                                                                                                                                                          |
| `apps/mobile/src/features/settings/agents/agent-hooks.ts`                      | Added: the server an agent screen works on, and its one server call at a time                                                                                                                                                                                                                            |
| `apps/mobile/src/features/settings/agents/agent-list.test.ts`                  | Added: the tests of `agent-list.ts`                                                                                                                                                                                                                                                                      |
| `apps/mobile/src/features/settings/agents/agent-list.ts`                       | Added: which agents a server lists and the settings writes that add, switch and remove them, as the web's agent settings do                                                                                                                                                                              |
| `apps/mobile/src/features/settings/keys/KeysEntryRow.tsx`                      | Added: the row on the Providers page that opens a server's API keys and secrets                                                                                                                                                                                                                          |
| `apps/mobile/src/features/settings/keys/SettingsAgentKeyRouteScreen.tsx`       | Added: adds, edits or removes one agent variable: a secret (masked, never shown back), plain text, or a secret provider reference, which it can check                                                                                                                                                    |
| `apps/mobile/src/features/settings/keys/SettingsAgentKeysRouteScreen.tsx`      | Added: one agent's variables, what each holds (never a secret's value), and Add                                                                                                                                                                                                                          |
| `apps/mobile/src/features/settings/keys/SettingsKeysRouteScreen.tsx`           | Added: one server's agents, each with its variables, and its secret providers                                                                                                                                                                                                                            |
| `apps/mobile/src/features/settings/keys/SettingsSecretProviderRouteScreen.tsx` | Added: adds, edits or removes a 1Password or Bitwarden Secrets Manager provider; a stored token is kept, never shown                                                                                                                                                                                     |
| `apps/mobile/src/features/settings/keys/agent-keys.test.ts`                    | Added: the tests of `agent-keys.ts`                                                                                                                                                                                                                                                                      |
| `apps/mobile/src/features/settings/keys/agent-keys.ts`                         | Added: an agent's variables and the settings write that saves one, as the web's provider settings do                                                                                                                                                                                                     |
| `apps/mobile/src/features/settings/keys/keys-hooks.ts`                         | Added: the server a keys screen works on, and its one settings write at a time                                                                                                                                                                                                                           |
| `apps/mobile/src/features/settings/keys/keys-parts.tsx`                        | Added: the keys screens' separators, messages and labeled fields                                                                                                                                                                                                                                         |
| `apps/mobile/src/features/settings/keys/routes.ts`                             | Added: the keys screens' routes, spread into the root stack's                                                                                                                                                                                                                                            |
| `apps/mobile/src/features/settings/keys/secret-providers.test.ts`              | Added: the tests of `secret-providers.ts`                                                                                                                                                                                                                                                                |
| `apps/mobile/src/features/settings/keys/secret-providers.ts`                   | Added: the 1Password and Bitwarden forms' checks and the settings entries they save, as the web's do                                                                                                                                                                                                     |
| `apps/server/package.json`                                                     | Depends on the Bitwarden secret provider                                                                                                                                                                                                                                                                 |
| `apps/server/src/auth/ReusableDevAuth.ts`                                      | Dev cookie `invapp_dev_session_*`                                                                                                                                                                                                                                                                        |
| `apps/server/src/auth/utils.ts`                                                | Session cookie `invapp_session*`                                                                                                                                                                                                                                                                         |
| `apps/server/src/cli/browser.ts`                                               | Home                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/cloud/bootService.ts`                                         | Background service names `invincible-app`, `sh.invincible.desk.service`                                                                                                                                                                                                                                  |
| `apps/server/src/config.ts`                                                    | Port 7480                                                                                                                                                                                                                                                                                                |
| `apps/server/src/device/SshDeviceHost.ts`                                      | Home on an SSH device host                                                                                                                                                                                                                                                                               |
| `apps/server/src/device/sshDeviceScript.ts`                                    | Home on an SSH device host                                                                                                                                                                                                                                                                               |
| `apps/server/src/environment/ServerEnvironment.ts`                             | No triage, release lookup, hosted approval or agent feedback offered to clients                                                                                                                                                                                                                          |
| `apps/server/src/os-jank.ts`                                                   | Home                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/project/AgentSessionScanner.ts`                               | Its own worktrees are left out of imports, as T3 Code's are                                                                                                                                                                                                                                              |
| `apps/server/src/secrets/secretProviderDefinitions.ts`                         | Runs the Bitwarden secret provider's driver after 1Password's                                                                                                                                                                                                                                            |
| `apps/server/src/secrets/secretProviderSecrets.test.ts`                        | Added: its test                                                                                                                                                                                                                                                                                          |
| `apps/server/src/secrets/secretProviderSecrets.ts`                             | Added: a credential in a secret provider's own config (Bitwarden's access token) is kept in the secret store, in a slot named for the server it is sent to, never in the file or a client's copy, and dropped when that server changes                                                                   |
| `apps/server/src/settingsSecrets.ts`                                           | Secret providers' config credentials join the settings secrets: two calls into `secrets/secretProviderSecrets.ts`                                                                                                                                                                                        |
| `apps/server/src/telemetry/AnalyticsService.ts`                                | Usage data only where asked for                                                                                                                                                                                                                                                                          |
| `apps/server/vite.config.ts`                                                   | The wording in its build                                                                                                                                                                                                                                                                                 |
| `apps/web/package.json`                                                        | Depends on the Bitwarden secret provider                                                                                                                                                                                                                                                                 |
| `apps/web/src/components/chat/useComposerSend.ts`                              | No prompt to star T3 Code's repository                                                                                                                                                                                                                                                                   |
| `apps/web/src/components/settings/BitwardenSecretProvider.logic.test.ts`       | Added: its test                                                                                                                                                                                                                                                                                          |
| `apps/web/src/components/settings/BitwardenSecretProvider.logic.ts`            | Added: the Bitwarden form's checks and the settings entry it saves                                                                                                                                                                                                                                       |
| `apps/web/src/components/settings/BitwardenSecretProviderDialog.tsx`           | Added: the form that adds or edits a Bitwarden provider (in English until its words are translated)                                                                                                                                                                                                      |
| `apps/web/src/components/settings/SecretSourceInput.tsx`                       | A setting's source can be a Bitwarden Secrets Manager provider too, with a key icon                                                                                                                                                                                                                      |
| `apps/web/src/components/settings/SecretsSettings.tsx`                         | Add provider offers 1Password or Bitwarden; a Bitwarden row shows its server and edits in its own form                                                                                                                                                                                                   |
| `apps/web/src/components/settings/SettingsPanels.tsx`                          | No store links to T3 Code's phone apps; About says the app is unofficial                                                                                                                                                                                                                                 |
| `apps/web/tsconfig.json`                                                       | Lists the fork files it imports (a composite project)                                                                                                                                                                                                                                                    |
| `apps/web/vite.config.ts`                                                      | The wording in its build                                                                                                                                                                                                                                                                                 |
| `packages/secret-provider-bitwarden/package.json`                              | Added: Bitwarden Secrets Manager as a secret provider (the `bws` CLI, a machine account's access token)                                                                                                                                                                                                  |
| `packages/secret-provider-bitwarden/src/server/driver.test.ts`                 | Added: its test, with a stand-in `bws`                                                                                                                                                                                                                                                                   |
| `packages/secret-provider-bitwarden/src/server/driver.ts`                      | Added: reads `bws://<secret id>` with `bws secret get`, the token only in its environment (beside only what `bws` needs of the server's), its server and state in a private config of its own                                                                                                            |
| `packages/secret-provider-bitwarden/src/shared/definition.test.ts`             | Added: its test                                                                                                                                                                                                                                                                                          |
| `packages/secret-provider-bitwarden/src/shared/definition.ts`                  | Added: its kind, config (token, optional server) and reference syntax                                                                                                                                                                                                                                    |
| `packages/secret-provider-bitwarden/tsconfig.json`                             | Added: its typecheck                                                                                                                                                                                                                                                                                     |
| `packages/secret-provider-definitions/package.json`                            | Depends on the Bitwarden secret provider                                                                                                                                                                                                                                                                 |
| `packages/secret-provider-definitions/src/registry.ts`                         | Registers the Bitwarden secret provider after 1Password                                                                                                                                                                                                                                                  |
| `packages/shared/src/desktopAppControl.ts`                                     | App control socket `invapp-<uid>`, pipe `invapp-desk-*`                                                                                                                                                                                                                                                  |
| `packages/shared/src/git.ts`                                                   | New worktree branches under `inv/`                                                                                                                                                                                                                                                                       |
| `packages/shared/src/managedPolicyFile.ts`                                     | Managed policy at `/etc/invincible-app` and the like                                                                                                                                                                                                                                                     |
| `pnpm-lock.yaml`                                                               | The Bitwarden secret provider's workspace package and its links, the phone's (with 1Password's) among them                                                                                                                                                                                               |
| `scripts/dev-runner.ts`                                                        | Dev ports 17480/5733; the dev runner's home and the live database it seeds from are the fork's                                                                                                                                                                                                           |
| `scripts/release-smoke.ts`                                                     | Copies the Bitwarden secret provider's package too, as it does 1Password's                                                                                                                                                                                                                               |
| `scripts/smoke-desktop-app.ts`                                                 | CI's launch check runs the fork's built app, which reads `INVAPP_*` for its home, usage data and updates                                                                                                                                                                                                 |
| `vite.config.ts`                                                               | The test names in the tests that run under it (packages, scripts, the server)                                                                                                                                                                                                                            |

## The fork's own files

| Path                                                                                                                                                                                                                                            | What                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `fork/ids.ts`, `fork/attribution.ts`                                                                                                                                                                                                            | Names and ids; the sentence About shows                                                                |
| `fork/rebrand.ts`, `fork/rebrand.test.ts`                                                                                                                                                                                                       | The wording of a build, and its test                                                                   |
| `fork/check-dist.mjs`                                                                                                                                                                                                                           | Fails a build that still names T3                                                                      |
| `fork/test-names.ts`, `fork/test-names.test.ts`                                                                                                                                                                                                 | The fork's names in upstream's tests, as they are loaded                                               |
| `fork/icons.mjs`, `fork/reword.mjs`, `fork/mac/app-icon.icon/`                                                                                                                                                                                  | A built copy's icons and packaging words                                                               |
| `fork/mac/after-pack.cjs`, `fork/mac/display-name.sh`                                                                                                                                                                                           | The name macOS shows the Mac app by, put in as it is packed                                            |
| `fork/upstream-merge.sh`                                                                                                                                                                                                                        | Taking upstream's changes                                                                              |
| `fork/sync-ultra.sh`, `fork/ultra/build.sh`, `fork/ultra/tests.sh`, `fork/ultra/failures.mjs`, `fork/ultra/verdict.mjs`, `fork/ultra/known-failing.txt`, `fork/ultra/left.sh`                                                                   | Building and testing on Ultra                                                                          |
| `fork/release-ultra.sh`, `fork/ultra/gate.sh`, `fork/ultra/gate.test.ts`, `fork/ultra/zone.sh`, `fork/ultra/release.sh`, `fork/ultra/setup.sh`, `fork/ultra/invz.service`, `fork/ultra/invz-egress.{nft,service}`, `fork/ultra/node-writes.mjs` | Releasing a gated commit to a zone                                                                     |
| `fork/ultra/runner/` (`setup.sh`, `egress.nft`, `job-started.sh`, `walls.sh`, `deploy.sh`), `fork/ultra/runner.test.ts`                                                                                                                         | Ultra's CI runner: gates main, deploys to a zone                                                       |
| `fork/ultra/nft-load.sh`, `fork/ultra/nft-load.test.ts`                                                                                                                                                                                         | nft rules load only if none can wall root                                                              |
| `fork/ultra/invz-loopback.nft`                                                                                                                                                                                                                  | A zone reaches only its own loopback listeners                                                         |
| `fork/ultra/agent-proof.sh`                                                                                                                                                                                                                     | Shows a real agent session works in a zone                                                             |
| `fork/ultra/agents-update.mjs`, `fork/ultra/agents-update.test.ts`, `fork/ultra/invz-agents.{service,timer}`                                                                                                                                    | Keeps a zone's agents on the newest builds its server can drive                                        |
| `fork/ultra/invz-unit.test.ts`                                                                                                                                                                                                                  | A zone's unit keeps its confinement                                                                    |
| `fork/ci-changes.test.ts`                                                                                                                                                                                                                       | Upstream's CI skips the fork's own files, but not those its apps import                                |
| `fork/mini-build.sh`, `fork/mac/` (`build.sh`, `release.sh`, the release runner's `runner-job-started.sh` and `runner-job-completed.sh`)                                                                                                        | The Mac app: built on a GitHub-hosted Mac (or the mini), signed on the release runner (or the MacBook) |
| `fork/mobile/`                                                                                                                                                                                                                                  | The phone app's identity, its brand's stand-ins, look-throughs of a build, and its release             |
| `fork/push/`                                                                                                                                                                                                                                    | A zone's Apple push sender                                                                             |
| `fork/optimus-runner.md`                                                                                                                                                                                                                        | Design only: a walled runner on optimus                                                                |

## Taking upstream's changes

`fork/upstream-merge.sh` fetches upstream and merges `upstream/main` into the branch it is on: `main`, the daily sync's
`upstream-sync/*` branch, or a local `inv2`. Run again after a merge, it checks that merge. A conflict is listed with what this file
says the fork changed there: take upstream's side and put the fork's line back. Then it checks the upstream files the
fork edits against the table above, runs the fork's own tests (the wording's rules against upstream's new source, the
source defaults, the test renames, the gate, signing, the phone config), and, with `INVAPP_BUILD_HOST`, builds on that
machine and looks through the build with `fork/check-dist.mjs`. Then `fork/sync-ultra.sh --gate`. On GitHub, `.github/workflows/upstream-sync.yml` does the merge once a day and opens it as
a pull request: a clean one whose required checks pass lands by itself; a conflict, or a merge whose fork checks failed,
waits for a person. A sync branch carries upstream's workflows, new ones included, and its checks run them before anyone
has read them: so the repository keeps no secret of its own (the sync App's key is a secret of the `upstream-sync`
environment, which takes main alone), workflow tokens are read-only by default, and the release runner refuses every job
that isn't a tag's release. To hold the syncs: disable the workflow (`gh workflow disable "Upstream sync"`), let a run already
under way finish or cancel it (`gh run list --workflow upstream-sync.yml`, `gh run cancel <id>`), and then turn off
auto-merge on an open sync pull request (`gh pr merge --disable-auto <n>`). A sync pull request closed unmerged is opened
again by the next run.

## Building, testing, releasing

All builds and tests run on Ultra as `invbuild` (`fork/sync-ultra.sh`), never on the MacBook: its disk is shared.

- `INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh <name> [--install | --tests]` copies the tree to
  `/home/invbuild/src/<name>` and builds there (server, web, the desktop bundle, then `fork/check-dist.mjs`); `--tests`
  first runs upstream's whole suite and typecheck as its CI does (`fork/ultra/tests.sh`), and the fork's own tests.
- The suites whose loopback ports the build user's egress rule refuses (the web's browser tests, the SSH launcher's and
  the server's) run in a network namespace of their own (`bwrap`, no privilege); the rest on the machine's network, as
  upstream's CI runs all. `--baseline` runs the same on upstream's own commit: what fails there on that machine may be
  listed in `fork/ultra/known-failing.txt`, with why; nothing else may.
- **The gate**: `fork/sync-ultra.sh --gate` runs it all for a clean commit, in a folder made new for it, and records
  `gate-out/<sha>/` there. `fork/release-ultra.sh` asks `fork/ultra/gate.sh` first and builds nothing for a commit without a
  whole gate (every suite on the list `tests.sh` wrote before it ran anything finished; none failed but for upstream's own
  listed failures; the typecheck and the fork's tests passed): a build that only compiled is never shipped.
  `node --test fork/ultra/gate.test.ts` holds the refusal. Putting an older commit back is this, by hand, from a checkout of
  that commit: it gates the commit with its own `tests.sh` and asks its own `gate.sh`, so whichever `gate.sh` root has for
  `invz-deploy` (which never moves a zone back) doesn't matter. A gate of that commit already there
  (`/home/invbuild/src/inv2-<sha12>`) is used as it is when `fork/release-ultra.sh` finds it whole; one that isn't is removed
  first, as `invbuild`, since `--gate` runs only in a new folder. Root's copy takes a new `gate.sh` only once a gate it writes
  for has deployed.
- A **zone** is one server of this fork on a machine, apart from every other: `INVAPP_ZONE` and `INVAPP_PORT` name it
  (`fork/ultra/zone.sh`), with its own Linux user `invz-<zone>`, folder `/opt/invz-<zone>`, unit, port and egress rule. The
  scripts refuse to touch the old fork's live server (user `invapp`, unit `invincible-app`, port 7480). A connection the
  zone's user opens to a loopback ephemeral port is marked, and lands only on a listener of the zone's own unit
  (`fork/ultra/invz-loopback.nft`, loaded by that unit, whose cgroup it names); every nft rule loads through
  `fork/ultra/nft-load.sh`, which refuses one that could match root, a system account, nothing or a whole slice. The zone's
  unit holds no capabilities and keeps the kernel, devices and all but systemd's service syscalls (and the mount family
  bubblewrap needs) out of reach (`systemd-analyze security` 2.4); `fork/ultra/agent-proof.sh` shows an agent still works there.

## Ultra's CI runner

`.github/workflows/ultra.yml` runs on a self-hosted runner on Ultra (`invincible-ultra`, in amiriteorg's runner group
`invincible`, which serves this repository alone): on every push to main it gates the commit in a folder of its own
(`/home/invci/gates/inv2-<sha12>`: install, `fork/ultra/tests.sh --release`, build, `fork/ultra/gate.sh`), so a release never
waits for a gate run by hand, and a commit that passed goes into zone inv2a (`sudo -n /usr/local/sbin/invz-deploy`, the
runner user's one root command: root's copy of `fork/ultra/runner/deploy.sh`, which asks main and the gate again, builds as
`invrelease` from the commit fetched anew, and installs with root's own copies of the zone's scripts). Never from a pull
request: the group serves `.github/workflows/ultra.yml` from main alone, every job says
`if: github.event_name != 'pull_request'`, and the runner's job-started hook
(`fork/ultra/runner/job-started.sh`, root's, `node --test fork/ultra/runner.test.ts`) refuses all but main's own commits.
Its user `invci` reaches the internet and DNS, and on loopback only listeners of its own unit (`fork/ultra/runner/egress.nft`:
a connection it opens is marked, and the listener's cgroup must be the runner's); not the tailnet, private ranges, Docker's
bridge, this machine's other ports or the old fork's live server, whichever port they hold. `fork/ultra/runner/walls.sh`
shows it from inside each gate job. `fork/ultra/runner/setup.sh` makes it all, as root, with a registration token on stdin.

## The Mac release

A `v*` tag runs `.github/workflows/release-mac.yml` in two jobs, so that the code that builds the app never runs where the
signing key is. "Build" runs on a GitHub-hosted Mac, which holds nothing to take: `fork/mac/build.sh` installs the
dependencies and builds the app unsigned, with the fork's icons and words, the compile cache's script reworded too, and no
update feed, and hands it on as an artifact. "Sign" runs on a self-hosted runner on the Mac mini (user `galahad`,
`~/actions-runner-invincible`, a LaunchAgent at nice 10, its one label `invincible-release`), where `fork/mac/release.sh`
runs Apple's tools and the fork's signing scripts alone. It signs the app with the Developer ID in
`~/Library/Keychains/invincible-signing.keychain-db`, unlocked only to sign and notarize, then locked again, and set to
lock itself after an idle hour. Neither the identity, the team nor the password is printed. It then notarizes the app
with that keychain's profile `invincible-notary`, staples it, and keeps the zip as the run's artifact. A pull request
that changes the release builds the app unsigned and signs nothing.

The runner's job-started hook (`fork/mac/runner-job-started.sh`, `node --test fork/mac/runner.test.ts`) locks the keychain,
then refuses every job but a `v*` tag of this repository running that workflow, of a commit on main, before its first
step. It checks main by reading main's history, without files, from GitHub. So no pull request, branch or commit that
didn't land reaches the keychain. Its job-completed hook (`fork/mac/runner-job-completed.sh`) locks the keychain again
however the job ended.

## The phone apps

`INVAPP_MINI=<user@host> fork/mobile/release.sh ios|android`, from a clean checkout of main's head on the owner's MacBook
(which holds the keys), releases the phone app built from that commit:

- **iPhone**: to TestFlight, as the existing "Invincible Bot" app (`sh.invincible.bot`; its Internal group gets every build).
- **Android**: as a pre-release of this repository, an arm64 APK signed with the existing Invincible app's release key, so
  it installs over that app. The script refuses an APK with any other certificate (`fork/mobile/apk-certs.sh` reads them
  as any build-tools print them), and publishes the release (a draft until then) only once the copy GitHub serves is the
  one signed and its tag (refused if it is there already) names the commit.

Neither is sent while what would ship still carries T3's name, marks or images (`fork/mobile/check-bundle.mjs`, on the
exported app and on the unpacked APK).

Both are built on the Mac mini (`fork/mobile/mini-build.sh`), in a copy of the commit, at nice 10 and in the gaps between
CI's iPhone jobs. The iPhone archive is signed there, because signing at archive time is what puts the app group, push and
the keychain group in the app: an archive built unsigned loses them in the export and still uploads. The mini makes the
project first, with no key (`ios-prepare`), then signs (`ios`), one signing step at a time (a lock every part of the step holds,
`fork/mobile/signing-lock.pl`, so it lasts while any part runs and goes with the last of them), with the Apple Development identity in its keychain `invincible-ios`, unlocked just before signing and
locked again after, or the step fails. Automatic signing gets its profiles with the App
Store Connect key, sent over ssh's stdin for the signing step alone and held in memory until just before signing,
then in a private folder. That step still runs the
project's build phases, and the mini user's other processes could read the key while it is there: a separate user on the
mini, or a key with a narrower role, would close that. The MacBook then signs the archive for the App Store, checks the
result against what was archived (`fork/mobile/entitlements.mjs`: every entitlement kept, push for production, no
debugger; and whatever the archive had, the app group, the keychain group, production push and both extensions), and uploads that IPA
(`xcrun altool`). A run that fails removes the copy it made on the mini, and keeps its logs; one stopped while
uploading or publishing says to check TestFlight or the GitHub release before running again. A build's number is the UTC minute; Android's version code is that minute counted from 2026
(`fork/mobile/config.ts`), as the existing app's was. `node --test fork/mobile/release.test.ts` holds the checks.

The mini is part of what is trusted for a release: it builds and signs the iPhone archive and builds the APK the MacBook
then signs, as it signs the Mac app. Building the Android app on a GitHub-hosted runner, as the Mac's is built, would take
it out of that.

The mini's one-time setup (4 Dec): CocoaPods and JDK 17 from Homebrew, the Android SDK, and the keychain `invincible-ios`,
whose password is in `~/.invincible-ios/keychain-pass` (0600). The keychain is in the user's search list and locks after an
idle hour. It holds an Apple Development certificate, made through App Store Connect's API from a key generated on the mini
(the key never left it), and Apple's WWDR G3 intermediate.

## Left out of inv2, for now

The old fork's walls between projects, its keys program, agents' approvals and guards, the phone's and iPad's rewrites, group
join, Git hosts, answers as they are written, chats, the server's own push (`apps/server/src/ownPush`: the push sender in
`fork/push/` has no server to send it anything yet), and the old fork's tests-off list. Each comes back, if it does, one at
a time and only where it earns its place.
