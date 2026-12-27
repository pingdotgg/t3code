import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import {
  awaitOpenCode2Plugins,
  loadOpenCode2Catalog,
  loadOpenCode2DirectoryCatalog,
} from "./openCode2Catalog.ts";
import { makeOpenCode2ModelLoader, readSettledOpenCode2Catalog } from "./status.ts";
import * as OpenCode2Client from "./v2/OpenCode2Client.ts";

const MODELS_BODY = `{"location":{"directory":"/project"},"data":[{"id":"step-5-preview-free","modelID":"step-5-preview-free","providerID":"opencode-go","name":"Step 5 Preview Free","compatibility":{"reasoningField":"reasoning_content"},"package":"@opencode/ai/providers/openai-compatible","settings":{"apiKey":"sk-demo-not-real","baseURL":"http://127.0.0.1:48990/v1","provider":"opencode-go"},"capabilities":{"tools":true,"input":["text","image","video"],"output":["text"]},"variants":[{"id":"low","settings":{"reasoningEffort":"low"}},{"id":"medium","settings":{"reasoningEffort":"medium"}},{"id":"high","settings":{"reasoningEffort":"high"}}],"time":{"released":1789516800000},"cost":[{"input":0,"output":0,"cache":{"read":0,"write":0}}],"status":"active","enabled":true,"limit":{"context":1000000,"input":1000000,"output":65536}},{"id":"step-5-preview-free","modelID":"step-5-preview-free","providerID":"opencode","name":"Step 5 Preview Free","compatibility":{"reasoningField":"reasoning_content"},"package":"@opencode/ai/providers/openai-compatible","settings":{"apiKey":"public","baseURL":"https://opencode.ai/zen/v1","provider":"opencode"},"capabilities":{"tools":true,"input":["text","image","video"],"output":["text"]},"variants":[{"id":"low","settings":{"reasoningEffort":"low"}},{"id":"medium","settings":{"reasoningEffort":"medium"}},{"id":"high","settings":{"reasoningEffort":"high"}}],"time":{"released":1789516800000},"cost":[{"input":0,"output":0,"cache":{"read":0,"write":0}}],"status":"active","enabled":true,"limit":{"context":1000000,"input":1000000,"output":65536}}]}`;

const PROVIDERS_BODY = `{"location":{"directory":"/project"},"data":[{"id":"opencode-go","integrationID":"opencode-go","name":"OpenCode Go","activation":"enabled","package":"@opencode/ai/providers/openai-compatible","settings":{"apiKey":"sk-demo-not-real","baseURL":"http://127.0.0.1:48990/v1","provider":"opencode-go"}},{"id":"opencode","integrationID":"opencode","name":"OpenCode Zen","activation":"enabled","package":"@opencode/ai/providers/openai-compatible","settings":{"apiKey":"public","baseURL":"https://opencode.ai/zen/v1"}}]}`;

const PLUGINS_ACTIVATING_BODY =
  '{"_tag":"ServiceUnavailableError","message":"Location plugins did not finish activating","service":"plugin"}';

const NO_PLUGINS_BODY = '{"location":{"directory":"/project"},"data":[]}';
// Recorded from OpenCode 2.6.7, cut to one built-in plugin.
const PLUGINS_BODY =
  '{"location":{"directory":"/project"},"data":[{"id":"opencode.tool.input.repair","source":{"type":"builtin"},"features":{"server":true},"state":{"status":"active"}}]}';

type Reply = string | { readonly status: number; readonly body: string };

const layerServerReplying = (
  bodies: Readonly<Record<string, Reply | Effect.Effect<Reply>>>,
  hanging: ReadonlyArray<string> = [],
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const path = new URL(request.url).pathname;
        if (hanging.includes(path)) {
          return yield* Effect.never;
        }
        const recorded = bodies[path];
        const reply = Effect.isEffect(recorded) ? yield* recorded : recorded;
        const { status, body } =
          reply === undefined
            ? { status: 404, body: '{"_tag":"NotFoundError","message":"not recorded"}' }
            : typeof reply === "string"
              ? { status: 200, body: reply }
              : reply;
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, { status, headers: { "content-type": "application/json" } }),
        );
      }),
    ),
  );

const readCatalog = (
  bodies: Readonly<Record<string, Reply | Effect.Effect<Reply>>>,
  hanging: ReadonlyArray<string> = [],
  load: typeof loadOpenCode2Catalog = loadOpenCode2Catalog,
) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode2Client.OpenCode2Client;
    const { client } = yield* opencode.connect({
      baseUrl: "http://127.0.0.1:4096",
      password: "secret",
    });
    return yield* load(client, "/project");
  }).pipe(
    Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(layerServerReplying(bodies, hanging)))),
  );

describe("loadOpenCode2Catalog", () => {
  it.effect("names the provider each listed model came from", () =>
    Effect.gen(function* () {
      const models = yield* readCatalog({
        "/api/model": MODELS_BODY,
        "/api/provider": PROVIDERS_BODY,
      });

      assert.deepStrictEqual(
        models.map((model) => [`${model.providerID}/${model.id}`, model.providerName]),
        [
          ["opencode-go/step-5-preview-free", "OpenCode Go"],
          ["opencode/step-5-preview-free", "OpenCode Zen"],
        ],
      );
    }),
  );

  it.effect("marks the model OpenCode itself defaults to", () =>
    Effect.gen(function* () {
      const defaultModel = JSON.parse(MODELS_BODY).data[1];
      const models = yield* readCatalog({
        "/api/model": MODELS_BODY,
        "/api/model/default": JSON.stringify({
          location: { directory: "/project" },
          data: defaultModel,
        }),
        "/api/provider": PROVIDERS_BODY,
      });

      assert.deepStrictEqual(
        models.map((model) => model.isDefault),
        [undefined, true],
      );
    }),
  );

  // regression: #30251 a busy cold OpenCode 2 holds each model read past 5 seconds, then 503s
  it.effect("lists models once OpenCode 2 finishes activating its plugins", () =>
    Effect.gen(function* () {
      const activatedAt = (yield* Clock.currentTimeMillis) + 60_000;
      // Timings measured from OpenCode 2.2.7 on a CPU-throttled cold start.
      const listModels = Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) >= activatedAt) {
          return yield* Effect.as(Effect.sleep("9 seconds"), MODELS_BODY);
        }
        yield* Effect.sleep("14 seconds");
        return { status: 503, body: PLUGINS_ACTIVATING_BODY };
      });
      const load = yield* makeOpenCode2ModelLoader(
        readCatalog({ "/api/model": listModels, "/api/provider": PROVIDERS_BODY }),
      );
      const fiber = yield* Effect.forkChild(load);
      yield* TestClock.adjust("2 minutes");

      assert.strictEqual((yield* Fiber.join(fiber)).length, 2);
    }),
  );
});

const settleProjectCatalog = (
  bodies: Readonly<Record<string, Reply | Effect.Effect<Reply>>>,
  hanging: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode2Client.OpenCode2Client;
    const { client } = yield* opencode.connect({
      baseUrl: "http://127.0.0.1:4096",
      password: "secret",
    });
    return yield* readSettledOpenCode2Catalog(
      loadOpenCode2DirectoryCatalog(client, "/project"),
      undefined,
      awaitOpenCode2Plugins(client, "/project"),
    );
  }).pipe(
    Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(layerServerReplying(bodies, hanging)))),
  );

describe("readSettledOpenCode2Catalog", () => {
  // regression: #66526 a cold location repeats its unfiltered startup catalog for about 2 seconds
  it.effect("waits out the startup catalog a cold location lists before its plugins activate", () =>
    Effect.gen(function* () {
      const activatedAt = (yield* Clock.currentTimeMillis) + 2_000;
      const once = (cold: string, active: string) =>
        Effect.map(Clock.currentTimeMillis, (now) => (now < activatedAt ? cold : active));
      const activeModels = JSON.stringify({
        location: { directory: "/project" },
        data: [JSON.parse(MODELS_BODY).data[1]],
      });
      const fiber = yield* Effect.forkChild(
        settleProjectCatalog({
          "/api/model": once(MODELS_BODY, activeModels),
          "/api/provider": PROVIDERS_BODY,
          "/api/plugin": once(NO_PLUGINS_BODY, PLUGINS_BODY),
        }),
      );
      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual(
        Option.getOrThrow(yield* Fiber.join(fiber)).map((model) => model.providerID),
        ["opencode"],
      );
    }),
  );

  it.effect("settles inside its budget when the plugin list and each read are slow", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        settleProjectCatalog(
          {
            "/api/model": MODELS_BODY,
            "/api/provider": PROVIDERS_BODY,
            "/api/plugin": Effect.as(Effect.sleep("2900 millis"), PLUGINS_BODY),
          },
          // Each read then lasts the default model's 1 second timeout.
          ["/api/model/default"],
        ),
      );
      yield* TestClock.adjust("10 seconds");

      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(fiber)).length, 2);
    }),
  );

  it.effect("settles when slow reads leave no room to wait for a slow plugin list", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        settleProjectCatalog({
          "/api/model": Effect.as(Effect.sleep("2200 millis"), MODELS_BODY),
          "/api/provider": PROVIDERS_BODY,
          "/api/plugin": Effect.as(Effect.sleep("2900 millis"), PLUGINS_BODY),
        }),
      );
      yield* TestClock.adjust("10 seconds");

      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(fiber)).length, 2);
    }),
  );

  it.effect("settles a project catalog while OpenCode never answers its plugin list", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        settleProjectCatalog({ "/api/model": MODELS_BODY, "/api/provider": PROVIDERS_BODY }, [
          "/api/plugin",
        ]),
      );
      yield* TestClock.adjust("10 seconds");

      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(fiber)).length, 2);
    }),
  );
});

describe("loadOpenCode2DirectoryCatalog", () => {
  it.effect("settles a project catalog while OpenCode never answers its default model", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const opencode = yield* OpenCode2Client.OpenCode2Client;
          const { client } = yield* opencode.connect({
            baseUrl: "http://127.0.0.1:4096",
            password: "secret",
          });
          return yield* readSettledOpenCode2Catalog(
            loadOpenCode2DirectoryCatalog(client, "/project"),
          );
        }).pipe(
          Effect.provide(
            OpenCode2Client.layer.pipe(
              Layer.provide(
                layerServerReplying(
                  { "/api/model": MODELS_BODY, "/api/provider": PROVIDERS_BODY },
                  ["/api/model/default"],
                ),
              ),
            ),
          ),
        ),
      );
      yield* TestClock.adjust("10 seconds");

      const settled = yield* Fiber.join(fiber);
      assert.strictEqual(Option.getOrThrow(settled).length, 2);
    }),
  );

  // regression: #60119 a cold Windows location boots in about 3.5 seconds before naming providers
  it.effect("names providers once a cold OpenCode 2 location finishes booting", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        readCatalog(
          {
            "/api/model": MODELS_BODY,
            "/api/provider": Effect.as(Effect.sleep("3500 millis"), PROVIDERS_BODY),
          },
          [],
          loadOpenCode2DirectoryCatalog,
        ),
      );
      yield* TestClock.adjust("10 seconds");

      const models = yield* Fiber.join(fiber);
      assert.deepStrictEqual(
        models.map((model) => model.providerName),
        ["OpenCode Go", "OpenCode Zen"],
      );
    }),
  );
});
