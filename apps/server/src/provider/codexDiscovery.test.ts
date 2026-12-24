import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts/settings";
import { codexDiscoveryRoute } from "./CodexProvider.ts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  makeCodexDiscovery,
  makeCodexCatalogProbe,
  resolveDiscoveryTarget,
  discoveredCodexModels,
  probeDiscoveredCatalog,
  explicitCatalog,
} from "./codexDiscovery.ts";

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

const automatic = Schema.decodeSync(CodexSettings)({});
const customRoute = codexDiscoveryRoute({
  model_provider: "custom",
  model_providers: {
    other: { base_url: "https://other.example/v1", env_key: "OTHER" },
    custom: { base_url: "https://gateway.example/service/v1/", env_key: "LAB" },
  },
});

it("uses only the selected custom endpoint and keeps inherited auth on that URL", () => {
  assert.deepStrictEqual(resolveDiscoveryTarget(automatic, customRoute), {
    url: "https://gateway.example/service/v1/models",
    key: "LAB",
    pinnedPath: "",
  });
  const override = { ...automatic, modelCatalogUrl: "https://other.example/v1/models" };
  assert.strictEqual(resolveDiscoveryTarget(override, customRoute)?.key, "");
  assert.strictEqual(
    resolveDiscoveryTarget({ ...override, modelCatalogApiKeyEnv: "OTHER" }, customRoute)?.key,
    "OTHER",
  );
  assert.isUndefined(
    resolveDiscoveryTarget({ ...override, autoDiscoverModels: false }, customRoute),
  );
  assert.isUndefined(resolveDiscoveryTarget({ ...override, setupMode: "managed" }, customRoute));
  assert.isUndefined(
    codexDiscoveryRoute({ model_provider: "openai", openai_base_url: "https://api.openai.com/v1" }),
  );
  assert.isUndefined(
    codexDiscoveryRoute({
      model_provider: "test",
      model_providers: { test: { base_url: "https://gateway.example/v1?tenant=1" } },
    }),
  );
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("Codex model discovery", (it) => {
  it.effect("keeps native and unsupported automatic routes ready without extra Codex probes", () =>
    Effect.gen(function* () {
      const healthy = { status: "ready", models: [{ slug: "pinned" }] };
      let probes = 0;
      const requests: Array<{ url: string; authenticated: boolean }> = [];
      const settings = { ...automatic };
      const environment: NodeJS.ProcessEnv = {};
      const discovery = makeCodexCatalogProbe({
        ...options,
        environment,
        config: settings,
        credentials: { LAB: "fixture" },
        request: async (url, init) => {
          requests.push({
            url: String(url),
            authenticated: new Headers(init?.headers).has("Authorization"),
          });
          return new Response(null, { status: 404 });
        },
      });
      for (const route of [undefined, customRoute, undefined]) {
        const result = yield* discovery.check((original, onRoute) => {
          probes++;
          assert.strictEqual(original, settings);
          onRoute?.(route);
          return Effect.succeed(healthy);
        });
        assert.strictEqual(result.draft, healthy);
        assert.strictEqual(discovery.enabled(), route !== undefined);
      }
      assert.strictEqual(probes, 3);
      assert.deepStrictEqual(requests, [
        { url: "https://gateway.example/service/v1/models", authenticated: true },
      ]);
      for (const override of [
        { autoDiscoverModels: false },
        { setupMode: "managed" as const },
        { enabled: false },
        undefined,
      ]) {
        yield* discovery.check((_, onRoute) => {
          onRoute?.(customRoute);
          return Effect.succeed(healthy);
        });
        assert.isTrue(discovery.enabled());
        const timeout = yield* discovery.check(() =>
          Effect.succeed({ status: "error", models: [] }),
        );
        assert.strictEqual(timeout.draft.status, "error");
        assert.isTrue(discovery.enabled());
        if (override) Object.assign(settings, override);
        else environment.T3CODE_CODEX_LAUNCH_ARGS = "--profile work";
        assert.isFalse(discovery.enabled());
        const result = yield* discovery.check((_, onRoute) => {
          assert.isUndefined(onRoute);
          return Effect.succeed(healthy);
        });
        assert.isFalse(result.active);
        assert.strictEqual(result.draft, healthy);
        settings.enabled = true;
        delete settings.autoDiscoverModels;
        delete settings.setupMode;
        delete environment.T3CODE_CODEX_LAUNCH_ARGS;
        assert.isFalse(discovery.enabled());
      }
    }).pipe(Effect.scoped),
  );
  it.effect("keeps pinned models ready and asks for a recheck only after a transient failure", () =>
    Effect.gen(function* () {
      const healthy = { status: "ready", models: [{ slug: "pinned" }] };
      let respond = async (): Promise<Response> => new Response(null, { status: 404 });
      const discovery = makeCodexCatalogProbe({
        ...options,
        config: automatic,
        credentials: { LAB: "fixture" },
        request: () => respond(),
      });
      const check = discovery.check((_, onRoute) => {
        onRoute?.(customRoute);
        return Effect.succeed(healthy);
      });
      for (const [next, expected] of [
        [async () => Promise.reject(new DOMException("slow", "TimeoutError")), true],
        [async () => new Response(null, { status: 404 }), undefined],
        [async () => new Response(null, { status: 503 }), true],
        [async () => new Response(null, { status: 403 }), undefined],
        [async () => new Response("<html>"), undefined],
      ] as const) {
        respond = next;
        const { draft } = yield* check;
        assert.include(draft, healthy);
        assert.strictEqual("modelsIncomplete" in draft || undefined, expected);
        assert.strictEqual("message" in draft || undefined, expected);
      }
    }).pipe(Effect.scoped),
  );
  it.effect(
    "preserves healthy probes when discovery cannot run and warns on configured failures",
    () =>
      Effect.gen(function* () {
        const healthy = { status: "ready", models: [{ slug: "configured" }] };
        let requests = 0;
        for (const [modelCatalogUrl, launchOverride, expected] of [
          ["", "", "ready"],
          [config.modelCatalogUrl, "--profile work", "ready"],
          [config.modelCatalogUrl, "", "warning"],
        ] as const) {
          const settings = { ...config, modelCatalogUrl: modelCatalogUrl ?? "" };
          const discovery = yield* makeCodexDiscovery({
            ...options,
            config: settings,
            environment: { T3CODE_CODEX_LAUNCH_ARGS: launchOverride },
            request: async () => {
              requests++;
              return new Response(null, { status: 503 });
            },
          });
          const result = yield* probeDiscoveredCatalog(discovery, () => Effect.succeed(healthy));
          assert.strictEqual(result.settings, settings);
          assert.strictEqual(result.draft.status, expected);
          if (expected === "ready") assert.strictEqual(result.draft, healthy);
        }
        assert.strictEqual(requests, 1);
      }).pipe(Effect.scoped),
  );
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
        assert.strictEqual((yield* discovery.refresh).settings, settings);
      }
      assert.strictEqual(requests, 0);
    }).pipe(Effect.scoped),
  );
  it.effect(
    "refreshes atomically, preserves the source and recovers across instance restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex discovery " });
        const pinned = cacheDir + "/seed.json";
        const seed =
          '{"models":[{"slug":"pinned","base_instructions":"Instructions"},{"slug":"internal","visibility":"hidden"}]}';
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
        const ready = (slug: string) =>
          Effect.succeed({ status: "ready", models: [{ slug: "pinned" }, { slug }] });
        const first = yield* probeDiscoveredCatalog(discovery, () => ready("first"));
        const file = yield* decodePath(
          tokenizeCliArgs(first.settings.launchArgs).at(-1)!.slice("model_catalog_json=".length),
        );
        assert.notStrictEqual(file, pinned);
        data = [{ id: "second" }];
        for (const status of ["error", "warning", "ready"]) {
          const rejected = yield* probeDiscoveredCatalog(discovery, (next) =>
            next === first.settings ? ready("first") : Effect.succeed({ status, models: [] }),
          );
          assert.strictEqual(rejected.settings, first.settings);
          assert.include(yield* fs.readFileString(file), '"first"');
        }
        const second = yield* probeDiscoveredCatalog(discovery, () => ready("second"));
        assert.notStrictEqual(second.settings.launchArgs, first.settings.launchArgs);
        assert.include(yield* fs.readFileString(file), '"first"');
        assert.strictEqual(yield* fs.readFileString(pinned), seed);
        data = [];
        const restart = yield* makeCodexDiscovery(input);
        const recovered = yield* restart.refresh;
        assert.include(recovered.warning, "last saved");
        const saved = yield* fs.readFileString(explicitCatalog(recovered.settings.launchArgs)!);
        assert.include(saved, '"second"');
        assert.include(saved, '"pinned"');
        assert.notInclude(saved, '"first"');
        const other = yield* makeCodexDiscovery({ ...input, instanceId: "other" });
        assert.strictEqual((yield* other.refresh).settings, settings);

        const protectedConfig = { ...settings, modelCatalogApiKeyEnv: "LAB" };
        let status = 200;
        const secured = {
          ...input,
          config: protectedConfig,
          credentials: { LAB: "fixture" },
          request: async () => Response.json({ data: [{ id: "private" }] }, { status }),
        };
        const checks = makeCodexCatalogProbe(secured);
        let probes = 0;
        const check = checks.check((next, onRoute) => {
          probes++;
          const pinnedPath = explicitCatalog(next.launchArgs)!;
          onRoute?.({ url: config.modelCatalogUrl!, key: "LAB", pinnedPath });
          return pinnedPath === pinned ? ready("seed") : ready("private");
        });
        const initial = yield* check;
        assert.notStrictEqual(initial.settings.launchArgs, settings.launchArgs);
        probes = 0;
        const refreshed = yield* check;
        assert.strictEqual(refreshed.settings.launchArgs, initial.settings.launchArgs);
        assert.strictEqual(probes, 1);
        status = 403;
        const denied = yield* check;
        assert.strictEqual(denied.settings.launchArgs, settings.launchArgs);
        assert.deepStrictEqual(denied.draft.models, [{ slug: "pinned" }, { slug: "seed" }]);
        status = 200;
        const session = yield* makeCodexDiscovery(secured);
        const accepted = yield* probeDiscoveredCatalog(session, () => ready("private"));
        assert.notStrictEqual(accepted.settings, protectedConfig);
        status = 503;
        assert.strictEqual((yield* session.refresh).settings, accepted.settings);
        const rotated = yield* makeCodexDiscovery({ ...secured, credentials: { LAB: "rotated" } });
        assert.strictEqual((yield* rotated.refresh).settings, protectedConfig);
        status = 403;
        assert.strictEqual((yield* session.refresh).settings, protectedConfig);
        status = 503;
        assert.strictEqual((yield* session.refresh).settings, protectedConfig);
      }).pipe(Effect.scoped),
  );
});

it("respects TOML literal and basic paths after CLI tokenization", () => {
  const unc = String.raw`\\server\share\models.json`;
  const literal = "model_catalog_json='" + unc + "'";
  assert.strictEqual(explicitCatalog("-c " + JSON.stringify(literal)), unc);
  assert.strictEqual(explicitCatalog("-c 'model_catalog_json=" + JSON.stringify(unc) + "'"), unc);
});
