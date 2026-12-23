import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderHost from "./ProviderHost.ts";
import type { ManagedServerProvider } from "./snapshot.ts";
import { describe, expect, it } from "@effect/vitest";
import type { ModelCatalogSettings } from "@t3tools/contracts/modelCatalog";
import * as Effect from "effect/Effect";
import {
  fetchConfiguredModels,
  makeModelCatalogResolver,
  withModelCatalog,
} from "./configuredModelCatalog.ts";

const testHost = (activeScope: string | null | undefined) =>
  Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: "/test",
        baseDir: "/test",
        stateDir: "/test/state",
        providerStatusCacheDir: "/test/cache",
        attachmentsDir: "/test/attachments",
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: (scope) =>
        Effect.succeed(scope.type === "provider-status" && scope.instanceId === activeScope),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );

const settings: ModelCatalogSettings = {
  modelCatalogUrl: "http://localhost:12345/v1/models",
  modelCatalogApiKeyEnv: "",
  modelCatalogAliases: { "harness/stable": "stable" },
};
const authenticated = {
  modelCatalogUrl: "https://gateway.example/v1/models",
  modelCatalogApiKeyEnv: "CATALOG_TOKEN",
};
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "harness/stable",
    name: "Old name",
    shortName: "Old",
    isCustom: true,
    capabilities: null,
  },
];
const response = (data: unknown) =>
  new Response(JSON.stringify({ data }), { headers: { "Content-Type": "application/json" } });

describe("configured model catalog", () => {
  it.effect(
    "preserves model identifiers and distinguishes unknown capabilities from explicit exclusions",
    () =>
      Effect.gen(function* () {
        const rows = yield* fetchConfiguredModels(settings, {}, async () =>
          response([
            {
              id: "org/models/v1",
              context_length: 32768,
              supports_chat: true,
              supports_tools: false,
            },
            { id: "fallback", context_length: 0, context_window: 8192 },
            {
              id: "unknown",
              context_length: -1,
              context_window: 0.5,
              supports_chat: "false",
              supports_tools: 1,
            },
            { id: "invalid\n" },
          ]),
        );
        expect(rows).toStrictEqual([
          {
            id: "org/models/v1",
            name: "org/models/v1",
            aliases: [],
            contextLength: 32768,
            supportsChat: true,
            supportsTools: false,
          },
          { id: "fallback", name: "fallback", aliases: [], contextLength: 8192 },
          { id: "unknown", name: "unknown", aliases: [] },
        ]);
      }),
  );

  it.effect("keeps failed discovery distinct from a successful empty catalog", () =>
    Effect.gen(function* () {
      expect(yield* fetchConfiguredModels(settings, {}, async () => response([]))).toEqual([]);
      const failure = yield* Effect.flip(
        fetchConfiguredModels(settings, {}, async () => response({ unexpected: true })),
      );
      expect(failure._tag).toBe("ModelCatalogError");
    }),
  );

  it.effect(
    "refreshes names across releases without changing selectable models or capabilities",
    () =>
      Effect.gen(function* () {
        let version = "release-a";
        const calls: RequestInit[] = [];
        const resolve = makeModelCatalogResolver(settings, {}, async (_url, init) => {
          calls.push(init!);
          return response([
            { id: version, name: version, aliases: ["stable"] },
            { id: "unapproved", name: "Do not add" },
          ]);
        });
        const first = yield* resolve(models);
        expect(first).toEqual([{ ...models[0], shortName: undefined, name: "release-a" }]);
        version = "release-b";
        expect((yield* resolve(models))[0]!.name).toBe("release-a");
        expect((yield* resolve(models, true))[0]!.name).toBe("release-b");
        expect(calls).toHaveLength(2);
        expect(calls[0]!.method).toBe("GET");
        expect(calls[0]!.body).toBeUndefined();
        expect(calls[0]!.redirect).toBe("error");
        expect(calls[0]!.credentials).toBe("omit");
      }),
  );

  it.effect("supports catalog IDs without vendor extensions and optional display names", () =>
    Effect.gen(function* () {
      const resolve = makeModelCatalogResolver(
        { ...settings, modelCatalogAliases: { "harness/stable": "org/current" } },
        {},
        async () => response([{ id: "org/current" }]),
      );
      expect((yield* resolve(models))[0]!.name).toBe("org/current");
    }),
  );

  it.effect("supports optional llama-swap aliases without requiring them", () =>
    Effect.gen(function* () {
      const resolve = makeModelCatalogResolver(settings, {}, async () =>
        response([
          {
            id: "current",
            name: "Current local model",
            meta: { llamaswap: { aliases: ["stable"] } },
          },
        ]),
      );
      expect((yield* resolve(models))[0]!.name).toBe("Current local model");
    }),
  );

  it.effect("does not use an ambiguous alias or malformed names", () =>
    Effect.gen(function* () {
      for (const data of [
        [
          { id: "one", aliases: ["stable"] },
          { id: "two", aliases: ["stable"] },
        ],
        [{ id: "bad\nname", aliases: ["stable"] }],
      ]) {
        const resolve = makeModelCatalogResolver(settings, {}, async () => response(data));
        expect(yield* resolve(models)).toEqual(models);
      }
    }),
  );

  it.effect("uses only the explicitly configured bearer variable", () =>
    Effect.gen(function* () {
      let header: HeadersInit | undefined;
      const resolve = makeModelCatalogResolver(
        authenticated,
        { CATALOG_TOKEN: "synthetic", UNRELATED_TOKEN: "must-not-send" },
        async (_url, init) => {
          header = init?.headers;
          return response([{ id: "stable", name: "Current" }]);
        },
      );
      yield* resolve(models);
      expect(header).toEqual({ Accept: "application/json", Authorization: "Bearer synthetic" });
    }),
  );

  it.effect("rejects insecure or unavailable catalog authentication before fetching", () =>
    Effect.gen(function* () {
      let requests = 0;
      const request: typeof fetch = async () => {
        requests++;
        return response([]);
      };
      for (const [url, token] of [
        ["http://gateway.example/v1/models", "synthetic"],
        ["http://localhost/v1/models", "synthetic"],
        [authenticated.modelCatalogUrl, undefined],
        [authenticated.modelCatalogUrl, "invalid\nheader"],
      ] as const) {
        const error = yield* Effect.flip(
          fetchConfiguredModels(
            { ...authenticated, modelCatalogUrl: url },
            { CATALOG_TOKEN: token },
            request,
          ),
        );
        expect(error.authorizationFailed).toBe(true);
      }
      expect(requests).toBe(0);
    }),
  );

  it.effect("distinguishes denied catalog access from temporary failures", () =>
    Effect.gen(function* () {
      for (const status of [401, 403, 429, 503]) {
        const error = yield* Effect.flip(
          fetchConfiguredModels(
            authenticated,
            { CATALOG_TOKEN: "synthetic" },
            async () => new Response(null, { status }),
          ),
        );
        expect(error.authorizationFailed === true).toBe(status === 401 || status === 403);
      }
    }),
  );

  it.effect("makes no requests when disabled or configured credentials are absent", () =>
    Effect.gen(function* () {
      let requests = 0;
      const request: typeof fetch = async () => {
        requests++;
        return response([]);
      };
      const disabled = makeModelCatalogResolver({ ...settings, modelCatalogUrl: "" }, {}, request);
      const missing = makeModelCatalogResolver(
        { ...authenticated, modelCatalogApiKeyEnv: "MISSING" },
        {},
        request,
      );
      expect(yield* disabled(models)).toEqual(models);
      expect(yield* missing(models)).toEqual(models);
      expect(requests).toBe(0);
    }),
  );

  it.effect("keeps configured models on errors, oversized responses, and invalid origins", () =>
    Effect.gen(function* () {
      const failed = makeModelCatalogResolver(settings, {}, async () => {
        throw new Error("synthetic failure");
      });
      expect(yield* failed(models)).toEqual(models);
      const oversized = makeModelCatalogResolver(
        settings,
        {},
        async () => new Response("x".repeat(262145)),
      );
      expect(yield* oversized(models)).toEqual(models);
      for (const modelCatalogUrl of [
        "file:///tmp/models",
        "http://user:password@localhost/models",
        "http://localhost/models?token=secret",
      ]) {
        let requests = 0;
        const invalid = makeModelCatalogResolver({ ...settings, modelCatalogUrl }, {}, async () => {
          requests++;
          return response([]);
        });
        expect(yield* invalid(models)).toEqual(models);
        expect(requests).toBe(0);
      }
    }),
  );
});

it.effect(
  "refreshes connected clients for global or instance demand and stays idle without demand",
  () =>
    Effect.gen(function* () {
      for (const activeScope of [undefined, "local-test", null]) {
        yield* Effect.gen(function* () {
          let requests = 0;
          let version = "release-a";
          const provider: ServerProvider = {
            instanceId: ProviderInstanceId.make("local-test"),
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models,
            slashCommands: [],
            skills: [],
          };
          const source: ManagedServerProvider = {
            getSnapshot: Effect.succeed(provider),
            refresh: Effect.succeed(provider),
            streamChanges: Stream.never,
            resolveMaintenance: () => Effect.die("unused"),
            applyUsageLimits: () => Effect.void,
          };
          const wrapped = yield* withModelCatalog(source, settings, {}, async () => {
            requests++;
            return response([{ id: version, aliases: ["stable"] }]);
          });
          expect((yield* wrapped.getSnapshot).models[0]!.name).toBe("release-a");
          const next = yield* wrapped.streamChanges.pipe(Stream.runHead, Effect.forkScoped);
          yield* Effect.yieldNow;
          version = "release-b";
          yield* TestClock.adjust("30 seconds");
          if (activeScope === null) {
            expect(requests).toBe(1);
            return;
          }
          const updated = yield* Fiber.join(next);
          expect(Option.getOrThrow(updated).models[0]!.name).toBe("release-b");
          expect(Option.getOrThrow(updated).models.map((model) => model.slug)).toEqual([
            "harness/stable",
          ]);
        }).pipe(Effect.provide(testHost(activeScope)), Effect.scoped);
      }
    }),
);
