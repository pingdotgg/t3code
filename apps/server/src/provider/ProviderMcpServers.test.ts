import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { McpServerConfig, McpServerTransport } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderMcpServers from "./ProviderMcpServers.ts";

const layerServerSettings = () =>
  ServerSettings.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-provider-mcp-test-" })),
    ),
  );

const NAME = "context-agent";
const ENDPOINT = "http://127.0.0.1:5173/mcp";
const FIRST_TOKEN = "1".repeat(64);
const SECOND_TOKEN = "2".repeat(64);

const engineTransport = (token: string, url = ENDPOINT): McpServerTransport => ({
  type: "http",
  url,
  headers: [{ name: "Authorization", value: `Bearer ${token}`, sensitive: true }],
});

/** The entry settings hold now, secrets filled in, as the server hands it to sessions. */
const currentEntry = Effect.gen(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  return Object.hasOwn(settings.mcpServers, NAME) ? settings.mcpServers[NAME] : undefined;
});

const headersOf = (entry: McpServerConfig | undefined) =>
  entry?.transport.type === "http"
    ? entry.transport.headers.map(({ name, value, sensitive }) => ({ name, value, sensitive }))
    : [];

/** The URL and headers an entry sends, without the marks of a stored secret. */
const sentBy = (entry: McpServerConfig | undefined) => ({
  url: entry?.transport.type === "http" ? entry.transport.url : undefined,
  headers: headersOf(entry),
});

/** A user's save from a client: the entry as they see it, with their change. */
const userSaves = (entry: McpServerConfig | null) =>
  Effect.gen(function* () {
    const service = yield* ServerSettings.ServerSettingsService;
    yield* service.updateSettings({ mcpServers: { [NAME]: entry } });
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("provider MCP servers", (it) => {
  it.effect(
    "adds the server with its token kept as a secret, and updates it as the token changes",
    () =>
      Effect.gen(function* () {
        const server = (yield* ProviderMcpServers.make)(NAME);
        const settingsPath = (yield* ServerConfig.ServerConfig).settingsPath;
        const fileSystem = yield* FileSystem.FileSystem;

        assert.equal(yield* server.keep(engineTransport(FIRST_TOKEN)), "added");
        const added = yield* currentEntry;
        assert.isTrue(added?.enabled);
        assert.deepEqual(headersOf(added), [
          { name: "Authorization", value: `Bearer ${FIRST_TOKEN}`, sensitive: true },
        ]);
        // The token went to the secret store, not settings.json.
        assert.notInclude(yield* fileSystem.readFileString(settingsPath), FIRST_TOKEN);

        assert.equal(yield* server.keep(engineTransport(FIRST_TOKEN)), "unchanged");

        assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "updated");
        assert.deepEqual(headersOf(yield* currentEntry), [
          { name: "Authorization", value: `Bearer ${SECOND_TOKEN}`, sensitive: true },
        ]);
        const saved = yield* fileSystem.readFileString(settingsPath);
        assert.notInclude(saved, FIRST_TOKEN);
        assert.notInclude(saved, SECOND_TOKEN);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps the user's on/off switch when it updates the server", () =>
    Effect.gen(function* () {
      const server = (yield* ProviderMcpServers.make)(NAME);
      yield* server.keep(engineTransport(FIRST_TOKEN));
      yield* userSaves({ enabled: false, transport: engineTransport(FIRST_TOKEN) });

      assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "updated");
      const updated = yield* currentEntry;
      assert.isFalse(updated?.enabled);
      assert.deepEqual(headersOf(updated), [
        { name: "Authorization", value: `Bearer ${SECOND_TOKEN}`, sensitive: true },
      ]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("leaves an entry the user changed as it is, and keeps it when released", () =>
    Effect.gen(function* () {
      const server = (yield* ProviderMcpServers.make)(NAME);
      yield* server.keep(engineTransport(FIRST_TOKEN));
      const userEntry = {
        enabled: true,
        transport: engineTransport(FIRST_TOKEN, "http://localhost:6000/mcp"),
      };
      yield* userSaves(userEntry);

      assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "userChanged");
      assert.deepEqual(sentBy(yield* currentEntry), sentBy(userEntry));

      assert.equal(yield* server.release, "userChanged");
      assert.deepEqual(sentBy(yield* currentEntry), sentBy(userEntry));
      // Released, the user's entry stays theirs.
      assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "userChanged");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("leaves an entry the user already had alone", () =>
    Effect.gen(function* () {
      const server = (yield* ProviderMcpServers.make)(NAME);
      const userEntry = {
        enabled: true,
        transport: engineTransport(FIRST_TOKEN, "http://localhost:6000/mcp"),
      };
      yield* userSaves(userEntry);

      assert.equal(yield* server.keep(engineTransport(FIRST_TOKEN)), "userChanged");
      assert.equal(yield* server.release, "userChanged");
      assert.deepEqual(sentBy(yield* currentEntry), sentBy(userEntry));
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("does not bring back a server the user removed until it is released", () =>
    Effect.gen(function* () {
      const server = (yield* ProviderMcpServers.make)(NAME);
      yield* server.keep(engineTransport(FIRST_TOKEN));
      yield* userSaves(null);

      assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "userRemoved");
      assert.isUndefined(yield* currentEntry);

      // Turning the provider off and on again is the way back.
      assert.equal(yield* server.release, "unchanged");
      assert.equal(yield* server.keep(engineTransport(SECOND_TOKEN)), "added");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("removes its own server when released", () =>
    Effect.gen(function* () {
      const server = (yield* ProviderMcpServers.make)(NAME);
      yield* server.keep(engineTransport(FIRST_TOKEN));

      assert.equal(yield* server.release, "removed");
      assert.isUndefined(yield* currentEntry);
      assert.equal(yield* server.release, "unchanged");
    }).pipe(Effect.provide(layerServerSettings())),
  );
});
