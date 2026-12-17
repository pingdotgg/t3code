# Federated provider plugins

Leave `T3CODE_PROVIDER_PLUGINS` unset to use the built-in providers. Staging a plugin alone does not enable it. The default production build omits both staged browser artifacts.

- **Grok Build** (`cursor`) is the real provider in [packages/provider-cursor](../../packages/provider-cursor). It can replace its built-in implementation and keep the same accounts.
- **Federation fixture** is an opt-in example in [examples/provider-fixture](../../examples/provider-fixture). It exercises provider registration and saved settings without a model service or chat sessions.
- [packages/plugin-api](../../packages/plugin-api) defines the shared release contract and the Node and browser interfaces.

Run the example from an isolated checkout using the [pinned development toolchain](./00_development.md).

A plugin contributes through the public `@t3tools/plugin-api/server` and `/client` types. The host retains provider instances, scopes, settings, RPC, and the Effect runtime. API version `1` currently requires the exact host Effect version; build the host and both artifacts from the same revision. The release descriptor establishes a coordinated selection, not a promise of compatibility across arbitrary T3 releases.

## Run Grok Build with the example provider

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

They bind loopback ports `3101` and `3102`. Both accept a positional port override and serve only their built Node artifact directory. The browser subtrees are copied under `apps/web/public/federation/grok` and `/fixture`, then delivered by the application origin. Preserve the entire generated subtree; manifests and chunk names are relative to it. Staged artifacts are ignored by Git.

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
| `t3/builtin` / `grok-build-v1`         | Existing `grok`, exposed as `./plugin`           | `http://127.0.0.1:3101/mf-manifest.json` | `/federation/grok/mf-manifest.json`    |
| `t3/reference-provider` / `fixture-v1` | New `federationFixture`, exposed as `./provider` | `http://127.0.0.1:3102/mf-manifest.json` | `/federation/fixture/mf-manifest.json` |

Each release declares its plugin ID, release ID, host API version, exact Effect version, ordered local provider declarations, and both target artifacts. The exported `providerPlugin` envelope repeats the identity, declares `target: "node"` or `"web"`, and supplies the driver or client definition for each declared local provider. The generic loader validates these declarations before publishing the contribution. A plugin cannot claim a built-in driver slot unless it uses the reserved built-in owner, and a different plugin cannot take an already owned provider ID.

In Settings → Providers → Add provider, expand the provider list and choose **Federation fixture**. It has an Endpoint, Model, and Account note form supplied by the remote client schema. Save an account with a recognizable name and configuration. The fixture publishes its configured model and resolves the host's `ProviderHost` service; it is a conformance provider without chat sessions or text generation. Grok Build still requires its usual sign-in for an actual conversation. Historical Grok ACP threads remain readable; this release does not reactivate the retired driver.

## Route one account through an external plugin

Use a format 2 release that declares provider preparations. Format 1 driver releases still work. The plugin runs as trusted code on the server.

1. Serve the complete Node artifact directory over HTTPS or loopback HTTP. If the archive uses a relative `artifacts.node.entry`, set that entry in the selection to the absolute manifest URL. Keep the archive unchanged.
2. Stage the matching browser subtree at `artifacts.web.entry` on the application origin. For a packaged release with a `public/federation/installed` directory, copy its contents to `apps/web/public/federation/installed` before building. Keep only the releases you plan to serve there.
3. Set `T3CODE_PROVIDER_PLUGINS` to the same JSON selection for the server and web build. Keep credentials out of the selection. Configure profiles on the server as directed by the plugin, then restart the server and rebuild or restart the web client.
4. Open **Settings → Providers** and choose a profile under **Provider preparation** on one account. For CPA, use an unmanaged Codex or Claude Code account without manual routing overrides. Check the endpoint number, model count and provider status. The catalog uses the endpoint's exact IDs. A successful catalog read does not verify generation.

Accounts that used the retired CLI proxy stay unavailable until you choose a profile or **Direct**. T3 does not send old credentials to the plugin. **Direct** restores the account's saved launch settings, including any manual overrides. Picker preferences follow the account across profiles for matching model IDs. Missing profiles never fall back to Direct. Restart after changing profile names. Disable and re-enable an account to refresh its startup catalog.

## Availability, saved accounts, and release changes

The server reports selected plugin identities and availability in the initial server configuration. The client compares that announcement with its loaded browser release for each connected environment, including subsequent provider updates. A mismatch parks the provider and reports **“The client and device need the same provider plugin release.”** A selected server artifact that is missing or invalid reports **“This provider's plugin is unavailable on this device.”** Other providers and existing threads remain available.

An incompatible account stays visible with its existing instance ID, display name, and configuration. Its remote settings schema is hidden, its controls are disabled, and the Add provider dialog excludes that provider until the releases agree. Existing account configuration is not rewritten to match a missing or incompatible schema. Provider ownership survives removal from the selection so another plugin cannot silently reinterpret a saved provider ID after a restart.

To exercise the unavailable interval, set the fixture selection's `enabled` field to `false`, stop its artifact server, or change its Node manifest entry to a nonexistent path, then restart. Save an unrelated setting while it is unavailable. Restore the descriptor and artifact, rebuild or restart the browser as appropriate, and restart the server. The saved account and model should become usable again with their original values. To exercise the handshake, leave the browser build on `fixture-v1` and select server `releaseId: "fixture-v2"` with Node `expose: "./provider-v2"`. The separately exposed second Node release must load successfully, while the browser retains the account and prevents editing it.

There is no hot replacement. A new selection requires a server restart and a corresponding browser build or development-server restart. Each load has a deadline, and an artifact that misses that deadline cannot later publish a contribution. Module evaluation itself is not rolled back; plugins are trusted code and must acquire resources through the provider instance scope.

## Automated verification

[The workflow](../../.github/workflows/federated-provider-pilot.yml) runs on relevant PRs targeting `main`, `original-base` and `codex/federated-provider-pilot`, including changes to the public API, fixture, registries, handshake, and packaged checks.

The first job typechecks affected packages, builds and stages both producers, and runs focused compatibility, ownership, server registry, usage, client registry, and bootstrap tests. Its real Chromium checks load manifests, entries, and chunks through the normal browser loader. The fixture check proves the provider is absent before loading, registers its new ID, and gives the host a schema it can decode. The Grok check continues to cover replacing an existing contribution.

The standalone fixture checker serves the actual Node build on an owned ephemeral port and calls the production generic loader:

```sh
node apps/server/scripts/check-provider-federation.ts
```

It creates an account through the real persisted settings service, then starts fresh settings and registry scopes against the same on-disk home in five states: selected, disabled, missing, valid Node release v2, and restored v1. Each phase verifies the saved instance ID and complete configuration, including an environment value, while unrelated settings are written. Available phases construct the independently loaded driver, read the configured model, and verify that its maintenance path came from the supplied host `ProviderHost` service. The v2 phase also proves that the second Node expose is valid before the packaged browser mismatch check uses it. The checker needs no provider account, CLI, or model API.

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

The second workflow job uses the normal Linux release packager to build one unsigned application directory with both browser plugin releases selected. It uses the actual application archive and native dependencies, and runs four isolated launches:

1. Grok available on both sides.
2. Grok's Node manifest missing while the fixture remains available.
3. The new fixture available on both sides.
4. Valid fixture Node release `fixture-v2` against browser release `fixture-v1`, while Grok remains available.

Every launch opens a copied historical thread database, confirms the seeded thread renders, requests the selected browser manifest/entry/chunks through `t3code://app`, and checks the desktop script policy retains `self` without `unsafe-eval`. It opens the existing saved account in Settings and checks the supplied fields and saved values, or checks the unavailable reason, disabled controls, and omitted schema. The Add provider dialog must offer matching contributions and exclude unavailable ones. Structured server spans prove that available releases construct their driver and a missing artifact does not. The mismatch launch requires successful loading and driver construction for server v2, proving the client guard handles two valid but different releases. The other selected provider must construct successfully in every launch.

Screenshots of the saved account and the available Add flow, plus JSON asset, settings, and server-trace evidence, are uploaded as `federated-provider-packaged-linux`. The smoke modes are `--federated-grok`, `--federated-grok --grok-server-unavailable`, `--federated-provider-fixture`, and `--federated-provider-fixture --provider-release-mismatch`. The smoke helper owns the fixture artifact server on port `3102`; keep the Grok server on port `3101` running separately.

## Remaining limits

These proofs cover Node, HTTP Chromium, and packaged Linux Electron. Standalone SEA, macOS, Windows, and native/Expo targets still need their own runtime evidence. The browser contribution supplies provider metadata and settings schemas; remote React views, component composition, and typed application hooks remain separate work. This pilot does not add plugin installation or updates, signatures, offline artifact management, code isolation, or a marketplace.
