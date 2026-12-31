# The Hub fork

The Hub is Truly Free's unofficial fork of the T3 Code source. It runs on the same machine as the official T3 Code without either install touching the other's state.

## What keeps the installs apart

Every name both builds would otherwise share comes from [`packages/shared/src/installIdentity.ts`](../../packages/shared/src/installIdentity.ts): the home folder (`~/.thehub`), the CLI (`thehub`), the desktop app's name, bundle id and Electron profile, the `thehub://` URL scheme, the background service label, the default port (4773), and the release repository. To change one of them, change it there.

The `T3CODE_*` environment variables keep their upstream names and still override those defaults. For example, `T3CODE_HOME` picks the home folder. Do not export `T3CODE_HOME` in a shell profile: both installs read it.

Telemetry stays off unless `T3CODE_TELEMETRY_KEY` is set. Upstream's key would send the fork's events to T3's analytics. `collectsUsageData` in the identity hides the usage-data notice on the welcome screen; set it to true if the fork ever ships a key.

### Renamed from TruHub in 2026-12

The product was TruCode, then TruHub; both used the `trucode` install ids (`LEGACY_INSTALL_IDENTITY`). The Hub renamed the home folder, CLI, bundle id (`com.trulyfree.thehub`), URL scheme, Electron profile, launchd label and release file names (`artifactBaseName`, `TheHub-…`, no spaces). These stayed, and why:

- `serviceName` stays `trucode`. The macOS keychain item (`trucode Safe Storage`), the Linux secret-store entry and the Windows service folders are named after it, so saved connections stay readable.
- The desktop page still loads from `trucode://app` (`getDesktopScheme`). The origin keys the page's Local Storage and IndexedDB; a new one would start them empty. The OS hands the app both `thehub://` and `trucode://` links, and copied links use `thehub://`. Pairing links stay `trucode://pair`, the only scheme the phone app registers.
- Wire ids stay: `/api/trucode/*` routes, `trucode.*` flags, `TRUCODE_*` variables, bot bundles, Nostr tags and localStorage keys. The phone app keeps the ids it shipped with as TruHub (`MOBILE_IDENTITY`): bundle ids and Android `applicationId`, widget, share-extension and App Group ids, URL schemes, `assets/truhub/` and the `TRUCODE_APP_VERSION` and `TRUCODE_BUILD_NUMBER` variables. TruSphere's mobile release workflow fails a build whose archived bundle id is not `com.trulyfree.truhub` or `.preview`.
- The `trucode` command keeps working for one release cycle: the server package and install scripts install it beside `thehub`, and the desktop app rewrites the old app's own `trucode` launcher to run itself.

[Moving installs to The Hub](#moving-installs-to-the-hub) covers how a TruHub install gets The Hub; the installer launches it with `--legacy-pid=<old app's pid>` and `--remove-legacy-app=<old app's path>`. On every packaged launch without `T3CODE_HOME`, The Hub runs [`LegacyInstallMigration.ts`](../../apps/desktop/src/app/LegacyInstallMigration.ts) in the main process before anything reads the home or profile. It waits up to 60 seconds for that process to exit, then:

1. Stops and removes the old launchd service (macOS), before moving the folder it writes to, and leaves a `restore-background-service` marker in the home. Once the home has moved, the desktop runs `thehub service install` through its own launcher and removes the marker; a failed install retries next launch.
2. Checks the pids the old install recorded (`userdata/server-runtime.json` and the old profile's `SingletonLock`). If one is alive, it asks the old app to quit (`osascript`, macOS) and waits up to 30 seconds. If it still runs, steps 3 to 5 wait for a later launch, and this run uses `~/.trucode` and a placeholder profile.
3. Renames `~/.trucode` to `~/.thehub` when only the old one exists, and links `~/.trucode` to it. If the rename fails, this run uses `~/.trucode` as its home.
4. Renames the Electron profile (`trucode` to `thehub` under Application Support or `~/.config`) when only the old one exists, or replaces the placeholder.
5. Removes the old app: the path the bridge passed, if it is named `TruHub…` or `TruCode…` `.app`/`.AppImage`; otherwise, on macOS, `/Applications/TruHub (Beta).app` and `/Applications/TruCode (Beta).app` when their bundle id is `com.trulyfree.trucode`.

Each step checks its end state first, so a later launch repeats only what is left. A run that changed or failed anything appends one JSON line per step to `~/.thehub/logs/migration.ndjson` (or `~/.trucode/logs/` after a failed rename). Linux's systemd unit and Windows' task are named after `serviceName`, so they don't change. Windows had no installs before the rename, so it never migrates.

SSH hosts and `install.sh` never move a legacy home: when only `~/.trucode` exists, they link `~/.thehub` to it, and the desktop migration then leaves that link alone.

These are shared on purpose: provider CLI logins and settings (`~/.claude`, `~/.codex` and so on, which T3 reads but never writes), and repo-local files such as `t3.json` and `.t3/`.

## Branding

[TRADEMARK.md](../../TRADEMARK.md) asks a public fork to use its own names and marks, say plainly that it is unofficial, and name T3 Code only as factual attribution. The fork does that without editing upstream's copy, because every edited string conflicts with the daily sync:

- **Names and links.** `brandText` in the identity module renames T3 Code to The Hub and T3 Connect to The Hub Connect, and points links to upstream's site (download, install scripts, docs, terms) at this repository. A build transform (`scripts/lib/install-identity-branding.ts`) runs it over every first-party module (not tests) of the web app, the server and the desktop app with an exact source map, after GT has hashed each message so translations still match. The desktop's own menus and dialogs also go through it at runtime, in `m` (`apps/desktop/src/i18n/messages.ts`).
- **Mobile downloads.** Settings → About and the welcome page use The Hub Beta’s public invitation. To replace it in a desktop or web build, set `VITE_HUB_TESTFLIGHT_CODE` to the last segment of The Hub's verified public TestFlight join link. Set `VITE_HUB_GOOGLE_PLAY=true` once the production listing opens for regular users. An empty TestFlight code shows invitation instructions. Without the Play flag, the Android QR code opens the internal opt-in link, which requires an invited Google account. The privacy policy link stays hidden. The Hub has no hosted web app, so pairing links point at the server itself and prompt links open the desktop app (`forkHostedAppUrl`), unless a build sets `VITE_HOSTED_APP_URL`.
- **The attribution line**, `FORK_ATTRIBUTION`, shows in Settings → App and is the only place the app names T3 Code.
- **Marks.** The fork has no wordmark: the sidebar and standalone pages spell The Hub in the interface font, and `T3Wordmark` (web and mobile) draws the Truly Free mark. The DMG backgrounds use the same mark.
- **The phone app** is The Hub: the home-screen and store name (`MOBILE_IDENTITY.productName`, plus Preview and Dev on those variants), the share extension, permission prompts and widget text, which go through `brandText` in `apps/mobile/app.config.ts`. In-app copy is renamed by `plugins/babelBrandCopy.cjs`, a Babel plugin that runs `brandText` on `Program` exit, after GT has hashed each message, and by `initializeI18n.ts` on each translation catalog it loads. Strings inside the native modules (Kotlin and Swift: clipboard label, photo-permission error, Android's `Pictures/T3 Code` save folder) are not renamed. Expo derives the Xcode workspace and scheme names from the app name, so they are now `TheHub`; the release workflow reads them from the generated project.

`vp run brand:check` fails when T3 Code, T3 Connect, a link to upstream's site, or a former name, TruCode or TruHub (lower-case install ids, identifiers such as `configureTruHub`, and the bridge's "TruHub is now The Hub" prompts excepted), reaches the built web app, server or desktop app; CI runs it after the desktop build. When it fails after a sync, route the copy through `brandText`, hide the link, or, for a functional endpoint, allow it in `findUpstreamBrandLeaks` with a reason. The check allows upstream's hosted app (`app.t3.codes`): copied thread links, outside MCP clients' thread links and T3 Connect sign-in still use it until The Hub hosts its own web app and builds set `VITE_HOSTED_APP_URL` and `T3CODE_HOSTED_APP_URL`.

Files this fork replaces outright (README, the wordmark components, DMG backgrounds, icons) are marked `merge=ours` in `.gitattributes`; the sync workflow turns that driver on, so upstream's changes to them never conflict. Add a file there only when the fork owns all of it.

## App icon

The production icons in `assets/prod/` (and the web copies in `apps/web/public/`) are the Truly Free mark on a blue tile, rendered from `apps/web/public/truly-free-mark.svg` and committed as files. The file names still say `t3-black` so the build scripts need no change. Don't run `vp run icons:export`: it rebuilds those files from upstream's Icon Composer project (`assets/prod/app-icon.icon`) and brings the T3 icon back. The daily sync keeps ours (see Branding).

## Bots by default

The Hub turns bots on (`botsEnabled` defaults to true) and gives new bots every trigger and capability, routines included. On boot, once a Claude instance exists, `apps/server/src/bots/ForkDefaultBots.ts` creates a Chief of Staff bot with a `create-bot` skill. It is created once: a row in `fork_seeded_default` keeps it deleted if the user deletes it.

## Kev in front of proactive bots

A bot's proactive check used to start a full model turn on every interval, and most of those turns replied `NO_ACTION`. With `botsProactiveGate` set to `kev`, the default, the sweep first sends [Kev](https://github.com/jaredpalmer/kev) a short summary of what changed for the bot since its last check. Kev is a small decision model served over HTTP. The summary covers new messages, finished routines, when the owner last wrote, and excerpts of the bot's `MEMORY.md` and `AGENTS.md`. The bot wakes only when Kev's engage probability reaches `kevEngageThreshold` (0.5 by default), and that turn starts with a one-line note of what Kev flagged. Every decision, wake or skip, is written to the bot's audit log as a `gate` row with the probabilities and a reason code. A skip still counts as that interval's check. "Run now" and check-ins are never gated.

The gate fails open. If no Kev is configured, or Kev is unreachable, slower than 10 seconds or returns something unreadable, the bot wakes exactly as it would without the gate, and the reason goes to the audit log.

Settings → Labs, under Bots, holds the switch and the endpoint:

- **Decision engine URL empty:** the server reaches TruSphere's decision engine at `<teamRelayTruSphereUrl>/api/v1/decision-engine/decide` (TruSphere still answers the old `/api/v1/kev/systemone`). TruSphere has no record of this server's Nostr key, so the server first binds it.
  - When someone signs in to Ping, the server sends the same Google ID token to `/api/v1/kev/bind`, signed with its relay key, along with the machine's hostname as a device label. People signed in before this change must sign in once more.
  - The binding token TruSphere returns lasts 30 days. It is kept in the secret store and renewed in its last three days.
  - Every Kev call carries a fresh NIP-98 signature over the exact body, the binding token, and the bot as `X-Kev-Bot`.
  - Refusals fail open with the code in the audit, such as `kev-disabled` or `kev-auth-invalid:stale`.
  - `KEV_NOT_BOUND` and `KEV_BINDING_REVOKED` delete the binding, and calls stop until the next sign-in.
  - `KEV_RATE_LIMITED` stops that one bot asking Kev until `Retry-After` has passed (at most an hour). Its wakes go on as usual meanwhile.
- **Kev URL set:** the server calls `<kevUrl>/v1/systemone` directly. The optional Kev API key is kept in the secret store, sent as a bearer token, and cleared if the URL changes. To run one locally:

  ```sh
  git clone https://github.com/jaredpalmer/kev.git && cd kev
  uv sync --extra serve
  uv run --extra serve python -m kev.serve --run jaredpalmer/kev-4b --port 8009
  ```

  Then set the Kev URL to `http://127.0.0.1:8009`. The model name defaults to `kev-latest`.

The user's own agent threads, Tandem's included, can ask the decision engine too, through the T3 MCP tool `decision_engine_decide` (`apps/server/src/bots/DecisionEngine.ts`). It always goes through TruSphere, signed with the same binding and labeled `X-Kev-Bot: hub-agent`, so it ignores the Kev URL and the gate switch. Bot threads can't use it. It returns the answers with `requestMs`, the round trip to TruSphere. TruSphere passes OpenRouter's reply on unchanged, and that reply carries no model time.

## Slack through TruSphere's inbox

TruSphere can adopt a team bot's Slack app and receive its events over HTTP (TruSphere `apps/api/src/services/bots/slack/FEATURE.md`). With `botsSlackTruSphereInbox` on (off by default; no Settings switch yet, so set it in `settings.json` or with a settings patch) and a `trusphereBotId` in the bot's Slack config (set with `trucode bot-connect slack`, because The Hub has no other way to learn the hosted bot's id), `apps/server/src/slack/SlackBots.ts` checks `GET /api/v1/bots/:id/slack/receiver` at every 2-minute sync and drains `POST /api/v1/bots/:id/slack/inbox/drain` every 5 seconds while the receiver is `trusphere_http`. Drained events take the Socket Mode path, deduped by `event_id`.

- Drain during the cutover too: TruSphere completes a cutover only after a drain that followed its delivery test.
- Socket Mode closes only when the cutover is `completed`, and reopens when TruSphere answers anything else or the setting or id goes. A check TruSphere doesn't answer (404 while its flags are off, 503, signed out) keeps the last answer, so an outage never undoes a finished cutover.
- TruSphere has no route to post as the bot, so replies still use the local `xoxb-` token.

## Agents in Ping

The user's own agent threads can reach teammates over Ping through three T3 MCP tools (`apps/server/src/mcp/toolkits/messaging/`):

- `t3_messaging_contacts` finds people, DMs and channels by name. When several people match, it says `ambiguous` and the agent asks the user which one.
- `t3_messaging_send` sends as the signed-in person, to a person (opening a DM if needed) or to a DM or channel they belong to. Messages are capped at 4,000 characters.
- `t3_messaging_read` reads recent messages, optionally after a given message, and can wait up to 120 seconds for a reply.

A message an agent sends carries the tag `["t3_agent", environmentId, threadId]`. Clients show "Sent by agent", and the author's own web app links the label to the thread.

Bots never get these tools, whatever their policy allows. They are hidden from bot threads, hard-denied in `bots/toolPolicy.ts`, and refused by the handler for a bot's threads and helpers. A bot has its own Ping identity and must not read its owner's conversations or speak as them. When Ping isn't set up or signed in, each tool returns a `capability_denied` error saying so.

## Build-time extension

A build can include one extension from outside this repository by setting `TRUCODE_EXTENSION_DIR`
for the whole build (server, web and desktop). See [18_extension-slot.md](../internals/18_extension-slot.md)
for what it may touch and what stays stable.

## Database migrations

Upstream numbers its migrations one after another, and the migrator skips every id up to the highest one it has recorded. A fork migration that takes an upstream number silently drops upstream's migration with that number.

Fork migrations go in `apps/server/src/persistence/Migrations/fork/`, numbered from 1, and are listed in `ForkMigrations.ts`. They record to their own `fork_sql_migrations` table and run after upstream's. Never add a fork migration to `Migrations.ts`.

## Mock-based tests

Upstream bans `Layer.mock`, `vi.mock` and `vi.doMock` in tests. The fork's bot suites were written before that rule and are listed in `oxlint-plugin-t3code/fork-mock-soup-allowlist.json`. New fork tests follow upstream's rule. When a listed suite moves to real layers, take it off the list; never add one.

## Releases

The Hub releases are built, signed and published from the private TruSphere repo, never from this fork, so the Apple signing keys never sit in a public repository. Upstream's `release.yml` only runs in pingdotgg/t3code, and this fork holds no signing secrets.

Run **T3 Code desktop release** (`.github/workflows/t3code-desktop-release.yml` in Truly-Free-Inc/trusphere) from its `main`:

```sh
gh workflow run t3code-desktop-release.yml -R Truly-Free-Inc/trusphere -f ref=<full SHA on this fork's main> -f version=<X.Y.Z>
```

- It builds only a commit already on this fork's `main`, for Apple silicon and Intel. Then it signs and notarizes with Truly Free's Developer ID, and merges the two `latest-mac.yml` manifests.
- It creates a **draft** release here through the Truly Free Releases GitHub App. Installed apps update only from published releases, so a person ships it by installing the draft's DMG and clicking **Publish**.
- The version must be higher than the last published release, or installed apps will not update.
- Signed builds set `T3CODE_MACOS_PASSKEYS=off`. Upstream's Clerk passkeys need their domains and an Associated Domains provisioning profile, which The Hub doesn't use.
- Signed builds also set `TRUCODE_TEAM_RELAY_URL` and `TRUCODE_TEAM_RELAY_TRUSPHERE_URL`, so Ping (the Team Relay) is built in: always on, pointed at the org's relay and TruSphere sign-in, with no switch to turn it off. Builds without them, including dev, ask for the relay URL in Settings → Ping.

## Work updates

A Work build (built with the private Work package through `TRUCODE_EXTENSION_DIR`) must never update from the public GitHub feed: the next public release would replace it with a build without Work. So any build with an extension is a Work build for updates, decided when the app is built, not at run time:

- The packager writes `app-update.yml` with a generic feed on a host that never resolves (`WORK_BUILD_FEED_PLACEHOLDER` in `scripts/build-desktop-artifact.ts`), whatever `T3CODE_DESKTOP_UPDATE_REPOSITORY` says. The desktop bundle gets `__TRUCODE_WORK_UPDATES__` from the same variable (`apps/desktop/vite.config.ts`).
- Before every check, the desktop asks its own server (`POST /api/trucode/work-updates/token`) for a feed token. The server gets it from TruSphere (`POST /api/v1/trucode/updates/token`) through the TruSphere binding, then the desktop sets the feed and an `Authorization` header. A download starting within two minutes of the token's expiry gets a new one. Administrator mirrors (`feedUrl` in the managed policy) are ignored, and the Nightly track is closed: both serve public builds.
- With no TruSphere connection, with the `trucode.work.updates` flag off (TruSphere re-checks it on every request, so a 403 can also come from the feed), or when the channel fails, the check fails and Settings → Updates says why. A channel with nothing published yet (404 on the manifest) reads as up to date with a note. Nothing falls back to another feed.
- TruSphere answers file requests with a 302 to a signed GCS URL. electron-updater's own executor drops `Authorization` on a cross-origin redirect, but its differential downloader follows the redirect with the header still attached, so Work builds always download the whole update, even though TruSphere serves the running version's blockmap. Turn differential downloads on only after checking on stage that the token never reaches the storage host. `apps/desktop/src/updates/workFeedRedirect.test.ts` pins the executor's behavior; recheck it when electron-updater changes.

Installs from before this change (0.3.2 and earlier Work builds) still have the GitHub feed baked in. Install the first Work build that has this change by hand, from the TruSphere release run's artifacts; after that, updates come from the Work channel.

## Moving installs to The Hub

The Hub (`com.trulyfree.thehub`) replaced TruHub on new install ids. macOS's updater refuses an update whose bundle id differs from the running app, so a TruHub install can't update to The Hub in place. Instead it installs The Hub beside itself and launches it with `--legacy-pid=<old pid>` and `--remove-legacy-app=<old .app or AppImage>`. The Hub moves the data on first launch and deletes the old app; nothing else moves data.

[`scripts/the-hub/install-the-hub.sh`](../../scripts/the-hub/install-the-hub.sh) does the install on macOS and Linux (AppImage). It picks the newest published release with `TheHub-*` assets (or `--version`), checks the download's sha512 against `latest-mac.yml` or `latest-linux.yml`, and on macOS checks the signature, that it is signed as `com.trulyfree.thehub`, and that its Team ID matches the old app's. It installs to `/Applications/The Hub (Beta).app` (`~/Applications` if that isn't writable), replacing an older The Hub, and does nothing but launch when that version is already there.

- **RMM (TruSphere):** push the script and run it as root or as the user, with `--version X.Y.Z` for a fleet push (without it, each run asks GitHub's API, which allows 60 unsigned requests an hour per IP). As root it installs to `/Applications`, quits a running TruHub through the logged-in user, and launches The Hub as them; with nobody logged in it only installs. It finds the old app in `/Applications` or the user's `~/Applications`; when there is none, set `THEHUB_EXPECTED_TEAM_ID`. `--no-launch` only installs. Run it as the user on Linux, with `--legacy-app <path to the TruHub AppImage>`; it needs `curl` and `openssl`.
- **The bridge (TruHub 0.3.20 and later):** the desktop app ships the script in its resources. Once a The Hub release exists, it stops checking for TruHub updates, asks "Install The Hub now?" (again 24 hours after Later, or at the next launch), and Settings → Updates and the app menu's Check for Updates offer the same install. When the script has launched The Hub, the app quits. The bridge stays off in development builds, Work builds (they never take a public build), `.deb` installs, with `T3CODE_HOME` set, or when updates are turned off, and it never runs in The Hub itself (`LEGACY_APP_ID` in `apps/desktop/src/updates/theHubRelease.ts`). Publish the bridge before The Hub: an install that has not updated to it by then can move only with the script, because its updater would download The Hub and fail to install it.

## Daily upstream sync

The Upstream Sync workflow (`.github/workflows/fork-upstream-sync.yml`) merges `pingdotgg/t3code` `main` every morning and opens or updates a PR from `sync/upstream`, so CI checks each sync. You can also run it by hand from the Actions tab.

- It needs the `UPSTREAM_SYNC_TOKEN` repository secret: a fine-grained token for this repository with read and write access to Contents, Pull requests and Workflows. `GITHUB_TOKEN` cannot push upstream's workflow changes, and PRs it opens start no CI.
- Always merge sync PRs with a merge commit. A squash or rebase loses the record that upstream was merged, and the next sync then conflicts with itself.
- When the merge conflicts, the run fails, and its summary lists the files and the commands to resolve them locally.

Keep fork changes in new files where possible. Every line changed in an upstream file is a line a sync can conflict on.
