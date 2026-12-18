# Federated provider plugins

## Add a remote to the stock app

Register a remote only if you trust the publisher and its artifact hosts. The plugin runs with the privileges of the T3 server and browser. The publisher can change the code at the same URLs after registration.

In **Settings → Providers**, select the environment and click **Plugins** next to **Add provider**. Paste the publisher’s `provider.json` URL and click **Add plugin**. Restart T3 Code on that machine, then reload any connected browsers. Use **Add provider** to create an account. For a plugin that prepares existing accounts, open the account and choose a profile under **Provider preparation**.

The Plugins dialog lists the saved releases. **Disable all** and **Roll back** act on the entire selection. Each change takes effect after restart. The dialog requires permission to operate terminals, manage providers, and maintain the selected environment. Managing another environment changes its saved plugins. To load the corresponding client on your desktop, add the same release to its local environment.

To try the [fixture](../../examples/provider-fixture), run these commands from the repository root with the [development toolchain](./00_development.md) and dependencies installed. Leave the fixture server running.

```sh
vp run --filter @t3tools/provider-fixture build:federation
vp run --filter @t3tools/provider-fixture serve:federation
```

Paste the printed URL into **Plugins** or run the printed `add` command in another terminal, then check the selection. For your own plugin, substitute its release URL.

```sh
t3 plugins add http://127.0.0.1:3102/provider.json
t3 plugins status
```

Expect `Reference Provider (t3/reference-provider) fixture-v1 enabled`. Quit and reopen T3 Code Desktop, or restart the server and reload its web app. In **Settings → Providers → Add provider**, expand the list and choose **Federation fixture**. Save an account and reopen it to check the saved fields. The fixture needs no model service and does not support chat.

`add` registers or updates one remote by `pluginId`. It keeps other remotes and the local distribution. If the local distribution already contains that ID, `add` fails. To **replace the entire selection** with one remote, use `install` instead.

```sh
t3 plugins install http://127.0.0.1:3102/provider.json
```

Run the CLI on the machine that runs T3 Code. Use `--base-dir <home>` on each command to select a specific T3 home. Register the same release on each desktop that needs its controls. The browser loads the selection from the origin that serves the app. A paired server cannot choose executable code for the client. The hosted web app at `app.t3.codes` and mobile clients do not load these plugins.

## Publish a remote

Build a Node driver and a browser client with the public `@t3tools/plugin-api/server` and `@t3tools/plugin-api/client` interfaces. The host manages provider instances, scopes, settings, RPC, and the Effect runtime. API version `1` requires the host's exact Effect version. Build both targets against the T3 revision you plan to support.

The example’s `build:federation` writes `dist/federation/provider.json` next to `node/` and `web/`. Upload that directory together. The two `mf-manifest.json` files come from Module Federation. T3 uses the top-level file to identify the plugin and locate both targets.

For your own build, publish one [`ProviderPluginRelease`](../../packages/plugin-api/src/release.ts) as JSON. The [fixture release](../../examples/provider-fixture/src/release.ts) shows how to generate the descriptor with the installed Effect version. Settings shows the optional `title` and `description` alongside the plugin ID. The CLI shows the title and ID.

```json
{
  "format": 1,
  "pluginId": "t3/reference-provider",
  "releaseId": "fixture-v1",
  "hostApiVersion": "1",
  "effectVersion": "4.2.0",
  "title": "Reference Provider",
  "description": "Example federated provider used to verify T3 Code plugin loading end to end.",
  "providers": [{ "localId": "fixture", "driverKind": "federationFixture", "driverOrder": 100 }],
  "artifacts": {
    "node": { "entry": "./node/mf-manifest.json", "expose": "./provider" },
    "web": { "entry": "./web/mf-manifest.json", "expose": "./provider" }
  }
}
```

1. Use your own plugin and release IDs. Each exposed module must export `providerPlugin` with the matching identity, target (`node` or `web`), and provider declarations. Supply the driver on Node and the client definition on the web. Use format `2` for [provider preparations](#route-one-account-through-an-external-plugin).
2. Upload both complete build directories, including each manifest, `remoteEntry.js`, and its chunks. The example uses `node/` and `web/` beside `provider.json`. T3 resolves relative entries against the descriptor URL. Each target can also use an absolute URL on a separate CDN. Keep browser scripts on the web entry's origin. Packaged desktop allows remote scripts from the exact origins of enabled web entries.
3. Enable CORS for the browser manifest and scripts. The [fixture server](../../examples/provider-fixture/scripts/artifacts.ts) sends `Access-Control-Allow-Origin: *` for its public files. Serve JSON as `application/json` and JavaScript as `text/javascript`.
4. Serve `provider.json` directly, without a redirect. Use public HTTPS URLs for the descriptor and artifacts. HTTP works on loopback for development. Omit credentials, secrets, fragments, and wildcard hosts. Give operators the URL of `provider.json` for `t3 plugins add`.

## Update, disable, or roll back

T3 saves the resolved descriptor at registration. At startup, the server and browser use that saved descriptor to fetch the remote manifests, entries, and chunks. T3 does not copy those files into the local store. Remote URLs have no distribution lock, so the CLI rejects `--lock-sha256` for them.

Publish each release at versioned artifact URLs and keep previous files available for rollback. Run `t3 plugins add <url>` again to pick up descriptor changes, including a new release ID, URLs, or permissions. Restart desktop or restart the server and reload the web app after each change. A failed registration leaves the previous selection in place.

These commands work without contacting the publisher.

- `t3 plugins status` checks the saved selection and local files. It cannot confirm remote availability or tell you what a running process has loaded.
- `t3 plugins disable` disables the whole selection and preserves provider ownership and account settings.
- `t3 plugins rollback` swaps the current selection with the previous one, if available. It can undo a disable. It cannot restore remote files that a publisher replaced or removed.

Before downgrading to a T3 version that only understands local installs, use `install` to replace any remote selection with a local distribution. Disabling remote plugins keeps their descriptors.

An explicit `T3CODE_PROVIDER_PLUGINS` overrides installed releases, even when empty. Unset it to return to the installed selection. A browser build made with a nonempty pilot selection keeps using that selection. Use the stock build for installation checks.

## Install a local distribution

`install` replaces the whole selection, including remotes. To combine a local distribution with remotes, install the directory first, then add each remote. This example assumes `./store` does not include the fixture.

```sh
t3 plugins install ./store
t3 plugins add http://127.0.0.1:3102/provider.json
```

The directory contains `selection.json`, `lock.json`, and `installed/<inventory-sha256>/` with an inventory and both Node and web files. Keep credentials out of the distribution. Anyone who can load the app can read the browser selection and web files. Local plugins need no artifact server.

T3 verifies the local files against the distribution lock. To pin the lock too, obtain the expected SHA-256 of `lock.json` separately from a trusted publisher. A matching digest does not authenticate the publisher. A mismatch leaves the previous selection in place.

```sh
t3 plugins install ./store --lock-sha256 "$TRUSTED_LOCK_SHA256"
```

Reinstall a trusted distribution to upgrade or repair damaged files or an unreadable selection.

## Run the environment-based pilot with Grok Build

[Grok Build](../../packages/provider-cursor) (`cursor`) replaces the built-in implementation and keeps the same accounts. This development pilot pairs it with the fixture. Use an isolated checkout and the [pinned development toolchain](./00_development.md).

Install dependencies with `vp install`, then build the Node and browser containers and stage both complete browser subtrees:

```sh
vp run --concurrency-limit 1 --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture build:federation
vp run --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture stage:federation
```

In separate terminals, keep the independent Node artifact servers running before starting T3:

```sh
vp run --filter @t3tools/provider-cursor serve:federation
```

```sh
vp run --filter @t3tools/provider-fixture serve:federation
```

They bind loopback ports `3101` and `3102`. Both accept a positional port override. The pilot uses the Node manifest at the root of each server. The fixture also serves its release descriptor and both targets for URL registration.

`stage:federation` copies the browser builds into `grok/` and `fixture/` under `apps/web/public/federation/`. The app serves both directories from its own origin. Preserve each directory's layout so the relative paths to manifests and chunks still work. Git ignores the staged files.

Generate the same selection used by the packaged checks and start with an isolated development home:

```sh
export T3CODE_PROVIDER_PLUGINS="$(node scripts/provider-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-provider-plugin-pilot
```

Use a new directory name if that home already contains data. The selection is read by the server at startup and captured by the Rsbuild configuration at build or development-server startup. The browser uses the derived `VITE_T3CODE_PROVIDER_PLUGINS` value; operators configure the common `T3CODE_PROVIDER_PLUGINS` input.

To update an earlier Grok Build-only pilot checkout, rebuild and stage its Node and browser artifacts with the updated host, remove the previous Grok-specific environment settings, and keep just the `t3/builtin` entry in the selection. The provider instance ID and saved settings stay the same.

The generated selection contains two entries:

| Plugin and release                     | Contribution                                     | Node entry                               | Browser entry                          |
| -------------------------------------- | ------------------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `t3/builtin` / `grok-build-v1`         | Grok Build (`cursor`), exposed as `./plugin`     | `http://127.0.0.1:3101/mf-manifest.json` | `/federation/grok/mf-manifest.json`    |
| `t3/reference-provider` / `fixture-v1` | New `federationFixture`, exposed as `./provider` | `http://127.0.0.1:3102/mf-manifest.json` | `/federation/fixture/mf-manifest.json` |

The loader validates each contribution against its release descriptor. A plugin cannot claim a built-in driver slot unless it uses the reserved built-in owner, and a different plugin cannot take an already owned provider ID.

In Settings → Providers → Add provider, expand the provider list and choose **Federation fixture**. It has an Endpoint, Model, and Account note form supplied by the remote client schema. Save an account with a recognizable name and configuration. The fixture publishes its configured model and resolves the host's `ProviderHost` service; it is a conformance provider without chat sessions or text generation. Grok Build still requires its usual sign-in for an actual conversation. Historical Grok ACP threads remain readable; this release does not reactivate the retired driver.

## Route one account through an external plugin

Install a format 2 release that declares provider preparations and configure its profiles on the server as directed by the plugin. Format 1 driver releases still work.

Open **Settings → Providers** and choose a profile under **Provider preparation** on one account. For CPA, use an unmanaged Codex or Claude Code account without manual routing overrides. Check the endpoint number, model count and provider status. The catalog uses the endpoint's exact IDs. A successful catalog read does not verify generation.

Accounts that used the retired CLI proxy stay unavailable until you choose a profile or **Direct**. T3 does not send old credentials to the plugin. **Direct** restores the account's saved launch settings, including any manual overrides. Picker preferences follow the account across profiles for matching model IDs. Missing profiles never fall back to Direct. Restart after changing profile names. Disable and re-enable an account to refresh its startup catalog.

## Availability, saved accounts, and release changes

The server reports selected plugin identities and availability in the initial server configuration. The client compares that announcement with its loaded browser release for each connected environment, including subsequent provider updates. A mismatch parks the provider and reports **“The client and device need the same provider plugin release.”** A selected server artifact that is missing or invalid reports **“This provider's plugin is unavailable on this device.”** Other providers and existing threads remain available.

An incompatible account stays visible with its existing instance ID, display name, and configuration. Its remote settings schema is hidden, its controls are disabled, and the Add provider dialog excludes that provider until the releases agree. Existing account configuration is not rewritten to match a missing or incompatible schema. Provider ownership survives removal from the selection so another plugin cannot silently reinterpret a saved provider ID after a restart.

To test an outage in the environment-based pilot, stop the fixture server and restart T3. You can also set the fixture selection's `enabled` field to `false` or point its Node entry to a missing manifest. Save an unrelated setting while the provider is unavailable. Restore the descriptor and artifact, then restart T3. The saved account and model should become usable again with their original values.

To test the handshake, leave the browser build on `fixture-v1` and select server `releaseId: "fixture-v2"` with Node `expose: "./provider-v2"`. The second Node release must load successfully while the browser retains the account and prevents editing it.

For the environment-based pilot, restart the server and rebuild the browser or restart its development server after changing the selection. Each load has a deadline, and an artifact that misses that deadline cannot later publish a contribution. Module evaluation itself is not rolled back; plugins are trusted code and must acquire resources through the provider instance scope.

## Automated verification

[The workflow](../../.github/workflows/federated-provider-pilot.yml) runs on relevant PRs targeting `main`, `original-base` and `codex/federated-provider-pilot`, including changes to the public API, fixture, registries, handshake, and packaged checks.

The first job typechecks affected packages, builds and stages the provider and UI artifacts, and runs focused compatibility, ownership, server registry, usage, client registry, and bootstrap tests. Its real Chromium checks load manifests, entries, and chunks through the normal browser loader. The fixture check proves the provider is absent before loading, registers its new ID, and gives the host a schema it can decode. The Grok check continues to cover replacing an existing contribution.

The standalone fixture checker serves the actual Node build on an owned ephemeral port and calls the production generic loader:

```sh
node apps/server/scripts/check-provider-federation.ts
```

It creates an account through the real persisted settings service, then starts fresh settings and registry scopes against the same on-disk home in five states: selected, disabled, missing, valid Node release v2, and restored v1. Each phase verifies the saved instance ID and complete configuration, including an environment value, while unrelated settings are written. Available phases construct the independently loaded driver, read the configured model, and verify that its maintenance path came from the supplied host `ProviderHost` service. The v2 phase also proves that the second Node expose is valid before the packaged browser mismatch check uses it. The checker also launches fresh processes against an installed fixture. It verifies pin rejection, upgrade, repeat installation, rollback, disable, and recovery after damage to a browser file or the activation record. It needs no provider account or model API.

The existing Grok Build artifact checker remains available while the Grok artifact server is running:

```sh
vp run --filter t3 check:federation:grok \
  --entry http://127.0.0.1:3101/mf-manifest.json
```

It loads the selected release through the Node host and verifies host service identity, the remote schema, and maintenance resolution through Node built-ins. It does not sign in or make a provider request.

For the actual browser artifact checks, install Chromium once and run the explicit test configuration:

```sh
node apps/web/node_modules/playwright/cli.js install --with-deps --only-shell chromium
cd apps/web
vp test run --config test/federation.vite.config.ts
```

Ordinary web tests do not require a federation build. The explicit configuration checks both real producers after staging their artifacts.

### Packaged desktop evidence

The packaged workflow builds both the pilot and stock Linux app. The pilot selects both provider releases and the composer UI fixtures at build time. It uses the actual application archive and native dependencies, and runs four isolated launches:

1. Grok available on both sides.
2. Grok's Node manifest missing while the fixture remains available.
3. The new fixture available on both sides.
4. Valid fixture Node release `fixture-v2` against browser release `fixture-v1`, while Grok remains available.

Every launch opens a copied historical thread database, confirms the seeded thread renders, requests the selected browser manifest/entry/chunks through `t3code://app`, and checks the desktop script policy retains `self` without `unsafe-eval`. It opens the existing saved account in Settings and checks the supplied fields and saved values, or checks the unavailable reason, disabled controls, and omitted schema. The Add provider dialog must offer matching contributions and exclude unavailable ones. Structured server spans prove that available releases construct their driver and a missing artifact does not. The mismatch launch requires successful loading and driver construction for server v2, proving the client guard handles two valid but different releases. The other selected provider must construct successfully in every launch.

Screenshots of the saved account and the available Add flow, plus JSON asset, settings, and server-trace evidence, are uploaded as `federated-provider-packaged-linux`. The smoke modes are `--federated-grok`, `--federated-grok --grok-server-unavailable`, `--federated-provider-fixture`, and `--federated-provider-fixture --provider-release-mismatch`. The smoke helper owns the fixture artifact server on port `3102`; keep the Grok server on port `3101` running separately.

Build the fixture before running these checks against a stock package. The packaged CLI installs fixture v2 locally in the first check and adds a publisher URL in the second. Each launch uses a new temporary home. The remote check verifies live web requests, desktop script policy and the Plugins dialog. CI uploads the evidence as `federated-provider-stock-linux`.

```sh
node scripts/smoke-desktop-app.ts --executable "$APP_EXECUTABLE" --installed-provider-fixture
node scripts/smoke-desktop-app.ts --executable "$APP_EXECUTABLE" --remote-provider-fixture
```

## Composer UI composition

Web and desktop builds can load two optional composer fixtures independently of provider selection. They use the public `@t3tools/plugin-api/ui` interface and require only browser artifacts. Build and stage them from the same revision as the host.

```sh
vp run --concurrency-limit 1 --filter @t3tools/plugin-composer-layout --filter @t3tools/plugin-draft-action build:federation
node scripts/stage-composer-federation.ts
export T3CODE_UI_PLUGINS="$(node scripts/composer-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-composer-plugin-pilot
```

Use a fresh temporary home. The selection enables the layout's `frame` decorator and `compact` replacement, plus a toolbar action and a validator from a second plugin. Choose **Insert fixture draft** in an editable composer. Add `[fixture-block]` to reject a send, then remove it to allow the message. Add `[fixture-crash]` to trigger a render failure in the decorator. The editor, attachments, send controls, toolbar action and validator stay available.

Only trusted plugins should run here. The browser checks the declared UI API and React versions before loading a remote. Each remote consumes the host’s React, JSX runtime and composer controller. Replacements must declare both auxiliary controls and toolbar slots. If a view is missing or incompatible, the composer uses the remaining contributions and falls back to its built-in footer. The host retains the editor, Send, Stop, and authorization checks.

The synchronous `composer.intent.validate` hook checks new drafts before dispatch, including drafts submitted to the queue and dictation that finishes after navigation. A missing required validator, an exception, or an asynchronous result blocks the send and keeps the draft. Pending answers, Resume with an empty draft, and dispatch of previously queued work stay under host control.

To return to the stock composer, unset `T3CODE_UI_PLUGINS` and rebuild the browser or restart the development server. The provider installer and installed release selection are independent of this build setting. Native mobile clients do not load browser UI plugins.

After staging, run the browser check separately from ordinary tests.

```sh
cd apps/web
vp test run --config test/composer-ui.vite.config.ts
```

The Chromium check uses the real browser loader and verifies that a corrected draft dispatches once. The packaged Linux job adds `--composer-plugins` to its available Grok launch to check the independent JavaScript and CSS requests, desktop script policy, keyboard and button validation, and draft and attachment retention after a view fails.

## Scoped feature queries

The optional thread-context example pairs a composer action with a read-only server operation. It can run alongside installed providers and UI plugins. It does not register a provider.

Build the two containers and stage the browser files from the repository root.

```sh
vp run --filter @t3tools/plugin-thread-context build:federation
node scripts/stage-feature-federation.ts
```

Serve the Node artifact in a separate terminal.

```sh
vp run --filter @t3tools/plugin-thread-context serve:federation
```

Select the paired release before launching the web app and server with a fresh home directory.

```sh
export T3CODE_FEATURE_PLUGINS="$(node scripts/feature-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-feature-plugin-pilot
```

Open a saved thread and choose **Insert thread context**. The action adds the project and thread titles to the draft using labels saved on the connected environment. It needs no model or provider credentials. Unset `T3CODE_FEATURE_PLUGINS` and restart both processes to disable it. Production web selections take effect at build time.

Each call requires `orchestration:read` on the connected environment. The server checks that the environment matches, the project and thread still exist, and the thread belongs to that project. The client checks the release, operation version and activation generation advertised by that session. Editing the draft, navigating away, losing permission or replacing the session cancels outstanding work.

To check the unavailable state, change the server selection's Node entry to `http://127.0.0.1:3103/missing.json` and restart only the server. To check a release mismatch, select `thread-context-v2` with expose `./feature-v2` on the server while the browser still uses `thread-context-state-v2`. In both cases the action stays disabled and the draft remains intact.

Both artifacts run as trusted code. Acquire resources inside activation or invocation scopes so the host can finalize them on failure, deadline or shutdown.

The Node check loads the feature and provider fixture together. It reopens a temporary database after each upgrade and rollback and checks that retrying a failed import preserves unknown fields. The browser checks use the staged feature and both staged composer examples.

```sh
vp run --concurrency-limit 1 --filter @t3tools/provider-fixture --filter @t3tools/plugin-composer-layout --filter @t3tools/plugin-draft-action build:federation
node scripts/stage-composer-federation.ts
node apps/server/scripts/check-feature-federation.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-ui.browser.test.tsx
vp test run --config test/feature-ui.vite.config.ts test/feature-layout.browser.test.tsx
```

The packaged Linux checks use `--feature-plugins` for a matching release, `--feature-server-unavailable` for a missing artifact and `--feature-release-mismatch` for a different release. The checks capture the loaded browser assets, composer screenshots and server spans.

### Feature state and recovery

Use release format 2 for a stateful feature and format 1 for a stateless feature. The selection itself stays at format 1. Each enabled stateful feature reserves a namespace for its plugin ID on the connected environment. The host stores one JSON document of up to 256 KiB per namespace. The thread-context example saves its project label in version 1 and adds a thread label in version 2.

The host commits the document and its migration records in one SQLite transaction before activation. A failed or interrupted migration rolls back both. If activation then fails, the upgraded document remains. For rollback, choose a release whose schema version meets the stored minimum reader version. The host checks this before loading the artifact. A compatible reader can use its known fields without removing newer ones. Changing the minimum reader version requires a new migration.

Disabling a feature, removing it or losing its artifact preserves the document and namespace. An import requires an explicit mapping to a versioned snapshot. Stop the feature before using the host's cleanup service because each activation holds an immutable snapshot. Cleanup clears the document and migration records but retains ownership and the import receipt to prevent takeover or accidental reimport.

## Remaining limits

The installer covers providers. Composer and feature plugins still require explicit selections. Feature operations support individual thread reads. Mutations, streams, native UI composition, signatures and code isolation are outside this pilot.
