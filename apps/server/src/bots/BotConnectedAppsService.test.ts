import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as BotConnectedAppsService from "./BotConnectedAppsService.ts";
import * as BotStore from "./BotStore.ts";

const makeLayer = (secretsDir: string) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    secretsDir,
    stateDir: secretsDir,
  } as ServerConfig.ServerConfig["Service"]);
  const envLayer = Layer.succeed(HostProcess.Environment, {});
  const deps = Layer.mergeAll(sqlite, configLayer, envLayer, NodeCrypto.layer, NodeServices.layer);
  const secrets = ServerSecretStore.layer.pipe(Layer.provideMerge(deps));
  const store = BotStore.layer.pipe(Layer.provideMerge(secrets));
  return BotConnectedAppsService.layer.pipe(Layer.provideMerge(store));
};

describe("BotConnectedAppsService", () => {
  it.effect(
    "lists built-in catalog, stores secrets, and clears credentials when endpoint URL changes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-apps-" });

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const apps = yield* BotConnectedAppsService.BotConnectedAppsService;

            const catalog = yield* apps.listCatalog();
            const ids = catalog.map((item) => item.id);
            assert.includeMembers(ids, [
              "github",
              "linear",
              "slack",
              "gmail",
              "notion",
              "composio",
            ]);

            const configured = yield* apps.configure({
              appId: "slack",
              mcpUrl: "https://mcp-a.example.com/slack",
              secret: "xoxb-secret-token-a",
              scope: "write",
            });
            assert.equal(configured.status, "connected");
            assert.equal(configured.hasSecret, true);
            assert.equal(configured.defaultScope, "write");
            assert.isTrue(yield* apps.hasStoredSecret("slack"));

            // Changing endpoint URL without supplying a new secret MUST clear the old secret.
            const swapped = yield* apps.configure({
              appId: "slack",
              mcpUrl: "https://mcp-b.example.com/slack",
            });
            assert.equal(swapped.mcpUrl, "https://mcp-b.example.com/slack");
            assert.equal(swapped.hasSecret, false);
            assert.isFalse(yield* apps.hasStoredSecret("slack"));

            const recipe = yield* apps.getSetupRecipe("composio");
            assert.equal(recipe.appId, "composio");
            assert.isAbove(recipe.steps.length, 0);

            // B-04: Reject cleartext non-loopback HTTP, embedded credentials, link-local, IMDS, unspecified & multicast IPs.
            const blockedUrls = [
              "http://mcp.example.com/slack",
              "https://user:secret@mcp.example.com/slack",
              "https://169.254.169.254/latest/meta-data",
              "http://169.254.169.254/latest/meta-data",
              "https://0.0.0.0/mcp",
              "https://224.0.0.1/mcp",
              "https://[fe80::1]/mcp",
              "https://[fd00:ec2::254]/mcp",
              "https://[::]/mcp",
              "https://[ff02::1]/mcp",
              "https://[::ffff:169.254.169.254]/mcp",
              "https://metadata.google.internal/computeMetadata/v1/",
            ];
            for (const badUrl of blockedUrls) {
              const exit = yield* Effect.exit(
                apps.configure({ appId: "custom_ssrf", mcpUrl: badUrl }),
              );
              assert.isTrue(Exit.isFailure(exit), `Expected URL to be rejected: ${badUrl}`);
            }

            // Loopback plain http:// is permitted for local dev MCP servers.
            for (const loopbackUrl of [
              "http://localhost:4100/mcp",
              "http://127.0.0.1:4100/mcp",
              "http://[::1]:4100/mcp",
            ]) {
              const ok = yield* apps.configure({ appId: "local_dev", mcpUrl: loopbackUrl });
              assert.equal(ok.status, "connected");
            }

            // Query-string secrets must never leak back through configure() or listCatalog().
            const withQuery = yield* apps.configure({
              appId: "notion",
              mcpUrl: "https://mcp.notion.example/sse?api_key=ntn_supersecret_value#frag",
            });
            assert.equal(withQuery.mcpUrl, "https://mcp.notion.example/sse");
            const afterCatalog = yield* apps.listCatalog();
            const notionEntry = afterCatalog.find((entry) => entry.id === "notion");
            assert.equal(notionEntry?.mcpUrl, "https://mcp.notion.example/sse");
          }).pipe(Effect.provide(makeLayer(tmpDir)));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
