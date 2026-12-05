import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SecretProviderId, ServerSettingsPatch, type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

const decodePatch = Schema.decodeUnknownEffect(ServerSettingsPatch);

const layer = (
  baseDir: string | { readonly prefix: string } = { prefix: "secret-provider-secrets-test-" },
) =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
  );

// Obviously fake: the shape of a machine account access token, none of its values.
const TOKEN =
  "0.00000000-0000-4000-8000-000000000000.fakefakefakefakefakefakefake00:ZmFrZWZha2VmYWtlZmFrZQ==";
const OTHER_TOKEN =
  "0.00000000-0000-4000-8000-000000000002.otherotherotherotherotherother0:ZmFrZWZha2VmYWtlZmFrZQ==";
const team = SecretProviderId.make("team");

const bitwarden = (config: Record<string, unknown>) => ({
  secretProviders: {
    team: { kind: "bitwarden_secrets_manager", label: "Team", config },
  },
});
const configOf = (settings: ServerSettings) =>
  settings.secretProviders[team]?.config as Record<string, unknown> | undefined;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("secret provider configs", (it) => {
  it.effect(
    "keeps a Bitwarden access token in the secret store, never in the file or a client's copy",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const save = (patch: unknown) =>
          decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));

        const saved = yield* save(
          bitwarden({ accessToken: TOKEN, serverUrl: "https://vault.bitwarden.eu" }),
        );
        assert.deepEqual(configOf(saved), {
          accessToken: TOKEN,
          serverUrl: "https://vault.bitwarden.eu",
        });
        assert.equal(configOf(yield* service.getSettings)?.accessToken, TOKEN);
        assert.notInclude(yield* fs.readFileString(config.settingsPath), TOKEN);

        for (const secretReferences of [true, false]) {
          const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
            secretReferences,
          });
          assert.notInclude(JSON.stringify(client), TOKEN);
          assert.deepEqual(configOf(client), {
            accessToken: SECRET_REDACTED,
            serverUrl: "https://vault.bitwarden.eu",
          });
        }

        // A client sends back what it was shown: the stored token stays.
        const echoed = yield* save(
          bitwarden({ accessToken: SECRET_REDACTED, serverUrl: "https://vault.bitwarden.eu" }),
        );
        assert.equal(configOf(echoed)?.accessToken, TOKEN);

        const replaced = yield* save(
          bitwarden({ accessToken: OTHER_TOKEN, serverUrl: "https://vault.bitwarden.eu" }),
        );
        assert.equal(configOf(replaced)?.accessToken, OTHER_TOKEN);
        assert.notInclude(yield* fs.readFileString(config.settingsPath), OTHER_TOKEN);
      }).pipe(Effect.provide(layer())),
  );

  it.effect("drops a kept token when the server it is sent to changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (patch: unknown) =>
        decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));

      yield* save(bitwarden({ accessToken: TOKEN }));
      assert.equal(
        configOf(yield* save(bitwarden({ accessToken: SECRET_REDACTED })))?.accessToken,
        TOKEN,
      );
      const moved = yield* save(
        bitwarden({ accessToken: SECRET_REDACTED, serverUrl: "https://bitwarden.example.test" }),
      );
      assert.equal(configOf(moved)?.accessToken, "");
      assert.equal(configOf(moved)?.serverUrl, "https://bitwarden.example.test");

      // A token typed for the new server goes there.
      const typed = yield* save(
        bitwarden({ accessToken: OTHER_TOKEN, serverUrl: "https://bitwarden.example.test" }),
      );
      assert.equal(configOf(typed)?.accessToken, OTHER_TOKEN);
      // The same address spelled with a trailing slash is the same server.
      const same = yield* save(
        bitwarden({ accessToken: SECRET_REDACTED, serverUrl: "https://bitwarden.example.test/" }),
      );
      assert.equal(configOf(same)?.accessToken, OTHER_TOKEN);
    }).pipe(Effect.provide(layer())),
  );

  it.effect(
    "drops a kept token when the US cloud is spelled out: bws then uses other endpoints than an unset address's",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const save = (patch: unknown) =>
          decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));

        // Unset, bws gets api.bitwarden.com and identity.bitwarden.com; spelled out, the vault host's /api and /identity.
        yield* save(bitwarden({ accessToken: TOKEN }));
        const spelled = yield* save(
          bitwarden({ accessToken: SECRET_REDACTED, serverUrl: "https://vault.bitwarden.com/" }),
        );
        assert.deepEqual(configOf(spelled), {
          accessToken: "",
          serverUrl: "https://vault.bitwarden.com/",
        });
        // A token typed for it is its own: settings back on the unset address don't read it.
        yield* save(
          bitwarden({ accessToken: OTHER_TOKEN, serverUrl: "https://vault.bitwarden.com/" }),
        );
        assert.deepEqual(configOf(yield* save(bitwarden({ accessToken: SECRET_REDACTED }))), {
          accessToken: "",
        });
      }).pipe(Effect.provide(layer())),
  );

  it.effect("keeps a token for another server in a slot of its own, and removes the old one", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const save = (patch: unknown) =>
        decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));
      const slots = fs
        .readDirectory(config.secretsDir)
        .pipe(
          Effect.map((names) =>
            names
              .filter((name) => name.startsWith("secret-provider-") && name.endsWith(".bin"))
              .map((name) => name.slice(0, -".bin".length)),
          ),
        );
      const valueOf = (slot: string | undefined) =>
        store
          .get(slot ?? "")
          .pipe(
            Effect.map((value) =>
              value._tag === "Some" ? new TextDecoder().decode(value.value) : undefined,
            ),
          );

      yield* save(bitwarden({ accessToken: TOKEN }));
      const [usSlot, ...noMore] = yield* slots;
      assert.deepEqual(noMore, []);
      assert.equal(yield* valueOf(usSlot), TOKEN);

      yield* save(
        bitwarden({ accessToken: OTHER_TOKEN, serverUrl: "https://bitwarden.example.test" }),
      );
      const [selfHostedSlot, ...stillNoMore] = yield* slots;
      assert.deepEqual(stillNoMore, []);
      assert.notEqual(selfHostedSlot, usSlot);
      assert.equal(yield* valueOf(selfHostedSlot), OTHER_TOKEN);
      assert.isUndefined(yield* valueOf(usSlot));
    }).pipe(Effect.provide(layer())),
  );

  it.effect("a settings file still naming the old server never gets the new server's token", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "secret-provider-secrets-test-",
      });
      const settingsBefore = yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const save = (patch: unknown) =>
          decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));
        yield* save(bitwarden({ accessToken: TOKEN }));
        const before = {
          path: config.settingsPath,
          text: yield* fs.readFileString(config.settingsPath),
        };
        yield* save(
          bitwarden({ accessToken: OTHER_TOKEN, serverUrl: "https://bitwarden.example.test" }),
        );
        return before;
      }).pipe(Effect.provide(layer(baseDir)));
      // As if the server stopped after the secret store took the new token, before the file did.
      yield* fs.writeFileString(settingsBefore.path, settingsBefore.text);
      const restarted = yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        return configOf(yield* service.getSettings);
      }).pipe(Effect.provide(layer(baseDir)));
      assert.isUndefined(restarted?.serverUrl);
      assert.notEqual(restarted?.accessToken, OTHER_TOKEN);
      assert.equal(restarted?.accessToken, "");
    }),
  );

  it.effect("forgets the stored token when the provider is removed", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (patch: unknown) =>
        decodePatch(patch).pipe(Effect.flatMap(service.updateSettings));

      yield* save(bitwarden({ accessToken: TOKEN }));
      yield* service.updateSettings({ secretProviders: { [team]: null } });
      assert.isUndefined((yield* service.getSettings).secretProviders[team]);
      // Added again under the same name, it does not get the old token back.
      const again = yield* save(bitwarden({ accessToken: SECRET_REDACTED }));
      assert.equal(configOf(again)?.accessToken, "");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("leaves a 1Password provider's config as it was", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const saved = yield* decodePatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      assert.deepEqual(client.secretProviders[SecretProviderId.make("personal")]?.config, {
        account: "my",
      });
    }).pipe(Effect.provide(layer())),
  );
});
