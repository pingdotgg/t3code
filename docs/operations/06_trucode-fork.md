# TruCode fork

TruCode is Truly Free's unofficial fork of the T3 Code source. It runs on the same machine as the official T3 Code without either install touching the other's state.

## What keeps the installs apart

Every name both builds would otherwise share comes from [`packages/shared/src/installIdentity.ts`](../../packages/shared/src/installIdentity.ts): the home folder (`~/.trucode`), the CLI (`trucode`), the desktop app's name, bundle id and Electron profile, the `trucode://` URL scheme, the background service label, the default port (4773), and the release repository. To change one of them, change it there.

The `T3CODE_*` environment variables keep their upstream names and still override those defaults. For example, `T3CODE_HOME` picks the home folder. Do not export `T3CODE_HOME` in a shell profile: both installs read it.

Telemetry stays off unless `T3CODE_TELEMETRY_KEY` is set. Upstream's key would send the fork's events to T3's analytics. `collectsUsageData` in the identity hides the usage-data notice on the welcome screen; set it to true if the fork ever ships a key.

These are shared on purpose: provider CLI logins and settings (`~/.claude`, `~/.codex` and so on, which T3 reads but never writes), and repo-local files such as `t3.json` and `.t3/`.

## The product name

Upstream's copy says "T3 Code". Don't edit it: every edited string conflicts with the daily sync and needs new translations. The name is swapped when the app is built or shown instead, by `brandText` in the identity module:

- The web app (and the desktop window, which runs it) is rewritten at build time by `apps/web/vite/installIdentityBranding.ts`. It runs after GT has hashed each message, so every language keeps its translations.
- The desktop's own menus and dialogs go through `m` in `apps/desktop/src/i18n/messages.ts`, which renames what it returns. Plain strings in the desktop main process that skip `m`, mostly error text, still say T3 Code.
- Server messages, the CLI and the mobile app's in-app copy are not renamed. The mobile app's store identity (name, bundle and package IDs, App Groups, Apple team, version) comes from the TruCode block in `apps/mobile/app.config.ts`.

## App icon

The production icons in `assets/prod/` (and the web copies in `apps/web/public/`) are the Truly Free mark on a blue tile, rendered from `apps/web/public/truly-free-mark.svg` and committed as files. The file names still say `t3-black` so the build scripts need no change. Don't run `vp run icons:export`: it rebuilds those files from upstream's Icon Composer project (`assets/prod/app-icon.icon`) and brings the T3 icon back. If the daily sync changes an icon file, keep ours.

## Bots by default

TruCode turns bots on (`botsEnabled` defaults to true) and gives new bots every trigger and capability, routines included. On boot, once a Claude instance exists, `apps/server/src/bots/ForkDefaultBots.ts` creates a Chief of Staff bot with a `create-bot` skill. It is created once: a row in `fork_seeded_default` keeps it deleted if the user deletes it.

## Kev in front of proactive bots

A bot's proactive check used to start a full model turn on every interval, and most of those turns replied `NO_ACTION`. With `botsProactiveGate` set to `kev`, the default, the sweep first sends [Kev](https://github.com/jaredpalmer/kev) a short summary of what changed for the bot since its last check. Kev is a small decision model served over HTTP. The summary covers new messages, finished routines, when the owner last wrote, and excerpts of the bot's `MEMORY.md` and `AGENTS.md`. The bot wakes only when Kev's engage probability reaches `kevEngageThreshold` (0.5 by default), and that turn starts with a one-line note of what Kev flagged. Every decision, wake or skip, is written to the bot's audit log as a `gate` row with the probabilities and a reason code. A skip still counts as that interval's check. "Run now" and check-ins are never gated.

The gate fails open. If no Kev is configured, or Kev is unreachable, slower than 10 seconds or returns something unreadable, the bot wakes exactly as it would without the gate, and the reason goes to the audit log.

Settings → Labs, under Bots, holds the switch and the endpoint:

- **Kev URL empty:** the server reaches the org's Kev through TruSphere at `<teamRelayTruSphereUrl>/api/v1/kev/systemone`. TruSphere has no record of this server's Nostr key, so the server first binds it.
  - When someone signs in to Messaging, the server sends the same Google ID token to `/api/v1/kev/bind`, signed with its relay key, along with the machine's hostname as a device label. People signed in before this change must sign in once more.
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

## Agents in Messaging

The user's own agent threads can reach teammates over Messaging through three T3 MCP tools (`apps/server/src/mcp/toolkits/messaging/`):

- `t3_messaging_contacts` finds people, DMs and channels by name. When several people match, it says `ambiguous` and the agent asks the user which one.
- `t3_messaging_send` sends as the signed-in person, to a person (opening a DM if needed) or to a DM or channel they belong to. Messages are capped at 4,000 characters.
- `t3_messaging_read` reads recent messages, optionally after a given message, and can wait up to 120 seconds for a reply.

A message an agent sends carries the tag `["t3_agent", environmentId, threadId]`. Clients show "Sent by agent", and the author's own web app links the label to the thread.

Bots never get these tools, whatever their policy allows. They are hidden from bot threads, hard-denied in `bots/toolPolicy.ts`, and refused by the handler for a bot's threads and helpers. A bot has its own Messaging identity and must not read its owner's conversations or speak as them. When Messaging isn't set up or signed in, each tool returns a `capability_denied` error saying so.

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

TruCode releases are built, signed and published from the private TruSphere repo, never from this fork, so the Apple signing keys never sit in a public repository. Upstream's `release.yml` only runs in pingdotgg/t3code, and this fork holds no signing secrets.

Run **T3 Code desktop release** (`.github/workflows/t3code-desktop-release.yml` in Truly-Free-Inc/trusphere) from its `main`:

```sh
gh workflow run t3code-desktop-release.yml -R Truly-Free-Inc/trusphere -f ref=<full SHA on this fork's main> -f version=<X.Y.Z>
```

- It builds only a commit already on this fork's `main`, for Apple silicon and Intel. Then it signs and notarizes with Truly Free's Developer ID, and merges the two `latest-mac.yml` manifests.
- It creates a **draft** release here through the Truly Free Releases GitHub App. Installed apps update only from published releases, so a person ships it by installing the draft's DMG and clicking **Publish**.
- The version must be higher than the last published release, or installed apps will not update.
- Signed builds set `T3CODE_MACOS_PASSKEYS=off`. Upstream's Clerk passkeys need their domains and an Associated Domains provisioning profile, which TruCode doesn't use.
- Signed builds also set `TRUCODE_TEAM_RELAY_URL` and `TRUCODE_TEAM_RELAY_TRUSPHERE_URL`, so Messaging (the Team Relay) is built in: always on, pointed at the org's relay and TruSphere sign-in, with no switch to turn it off. Builds without them, including dev, ask for the relay URL in Settings → Messaging.

## Daily upstream sync

The Upstream Sync workflow (`.github/workflows/fork-upstream-sync.yml`) merges `pingdotgg/t3code` `main` every morning and opens or updates a PR from `sync/upstream`, so CI checks each sync. You can also run it by hand from the Actions tab.

- It needs the `UPSTREAM_SYNC_TOKEN` repository secret: a fine-grained token for this repository with read and write access to Contents, Pull requests and Workflows. `GITHUB_TOKEN` cannot push upstream's workflow changes, and PRs it opens start no CI.
- Always merge sync PRs with a merge commit. A squash or rebase loses the record that upstream was merged, and the next sync then conflicts with itself.
- When the merge conflicts, the run fails, and its summary lists the files and the commands to resolve them locally.

Keep fork changes in new files where possible. Every line changed in an upstream file is a line a sync can conflict on.
