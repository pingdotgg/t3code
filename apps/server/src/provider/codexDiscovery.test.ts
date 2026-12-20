import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { makeCodexDiscovery, discoveredCodexModels } from "./codexDiscovery.ts";

const encodePath = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const decodePath = Schema.decodeEffect(Schema.fromJsonString(Schema.String));
const config = Schema.decodeSync(CodexSettings)({
  autoDiscoverModels: true,
  modelCatalogUrl: "https://example.test/v1/models",
});
const options = { instanceId: "lab", config, environment: {}, credentials: {}, cacheDir: "unused" };

it("keeps pinned models first, filters incompatible models and preserves exact IDs", () => {
  const pinned = { slug: "alias", display_name: "Custom" };
  const row = { id: "accounts/vendor/models/chat", name: "Chat", aliases: [] };
  const models = discoveredCodexModels(
    [
      { ...row, id: "alias" },
      { ...row, id: "embed", supportsChat: false },
      { ...row, id: "no-tools", supportsTools: false },
      { ...row, contextLength: 8192 },
      row,
      { ...row, id: "unknown" },
    ],
    [pinned],
    "Instructions",
  );
  assert.lengthOf(models, 3);
  assert.deepStrictEqual(models[0], pinned);
  assert.include(models[1], { slug: row.id, context_window: 8192, max_context_window: 8192 });
  assert.notProperty(models[2], "context_window");
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("Codex model discovery", (it) => {
  it.effect("makes no requests when disabled, managed, or missing its configured credential", () =>
    Effect.gen(function* () {
      let requests = 0;
      for (const override of [
        { autoDiscoverModels: false },
        { enabled: false },
        { setupMode: "managed" as const },
        { modelCatalogApiKeyEnv: "MISSING" },
      ]) {
        const settings = { ...config, ...override };
        const discovery = yield* makeCodexDiscovery({
          ...options,
          config: settings,
          request: async () => {
            requests++;
            return Response.json({ data: [] });
          },
        });
        yield* discovery.refresh;
        assert.strictEqual(discovery.settings(), settings);
      }
      assert.strictEqual(requests, 0);
    }),
  );
  it.effect(
    "refreshes atomically, preserves the source and recovers across instance restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex discovery " });
        const pinned = cacheDir + "/seed.json";
        const seed = '{"models":[{"slug":"pinned","base_instructions":"Instructions"}]}';
        yield* fs.writeFileString(pinned, seed);
        const settings = {
          ...config,
          launchArgs: "-c 'model_catalog_json=" + (yield* encodePath(pinned)) + "'",
        };
        let data = [{ id: "first" }];
        const input = {
          ...options,
          cacheDir,
          config: settings,
          request: async () => Response.json({ data }),
        };
        const discovery = yield* makeCodexDiscovery(input);
        assert.isUndefined(yield* discovery.refresh);
        const args = discovery.settings().launchArgs;
        const file = yield* decodePath(
          tokenizeCliArgs(args).at(-1)!.slice("model_catalog_json=".length),
        );
        assert.notStrictEqual(file, pinned);
        assert.include(yield* fs.readFileString(file), '"first"');
        data = [{ id: "second" }];
        assert.isUndefined(yield* discovery.refresh);
        const last = yield* fs.readFileString(file);
        assert.notInclude(last, '"first"');
        assert.include(last, '"second"');
        assert.include(last, '"pinned"');
        assert.strictEqual(yield* fs.readFileString(pinned), seed);
        data = [];
        const restart = yield* makeCodexDiscovery(input);
        assert.include(yield* restart.refresh, "last saved");
        assert.strictEqual(restart.settings().launchArgs, args);
        assert.strictEqual(yield* fs.readFileString(file), last);
        const other = yield* makeCodexDiscovery({ ...input, instanceId: "other" });
        assert.strictEqual(other.settings(), settings);
      }).pipe(Effect.scoped),
  );
});
