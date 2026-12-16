import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise the real Unix socket transport.
import * as NodeHttp from "node:http";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";
import { evaluateThreadPurpose } from "./ThreadPurpose.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  TextGenerators.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const denied = yield* Effect.flip(
      managed.classifyPurpose(
        { socketPath: "unused" },
        {
          focus: "Compare pianos",
          paused: null,
          history: [],
          latest: "Draft credits",
        },
      ),
    );
    expect(denied.detail).toBe("Text generators disabled.");
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

it.effect("thread purpose only sends requests to an enabled loopback generator", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: "qwen",
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: "instructions" },
          { role: "user", content: "input" },
        ],
      });
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    });
    const generate = (config: Partial<TextGeneratorConfig>) =>
      TextGenerators.TextGenerators.pipe(
        Effect.flatMap((service) => service.localQwen(ID, "qwen", "instructions", "input")),
        Effect.provide(layer(config)),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
    const baseUrl = "http://127.0.0.1:17549/v1";
    yield* Effect.flip(generate({ baseUrl: "https://127.0.0.1.example.com/v1" }));
    yield* Effect.flip(generate({ baseUrl, enabled: false }));
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* generate({ baseUrl })).toBe("ok");
    expect(upstream).toHaveBeenCalledTimes(1);
  }),
);

it.effect("Jev selects the transition, and only local Qwen writes the card", () =>
  Effect.gen(function* () {
    const jev = ProviderInstanceId.make("jev");
    const target = { id: ID, model: "local" };
    const config = TextGenerators.layer.pipe(
      Layer.provide(
        ServerSettings.layerTest({
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "http://127.0.0.1:17549/v1" },
            [jev]: {
              kind: "openaiCompatible",
              baseUrl: "https://api.typesafe.ai/v1",
              apiKey: "test-only",
            },
          },
        }),
      ),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    );
    const card = {
      summary: { text: "Organize a walk", scope: [] },
      focus: { text: "Choose a route", messageId: null },
      paused: null,
      pinned: { text: "Pin stays local", scope: [] },
    };
    const requests = ["Plan the menu"];
    const upstream = vi.fn<typeof fetch>();
    for (const existing of [card, { ...card, paused: card.focus }]) {
      const withoutJev = yield* evaluateThreadPurpose(target, existing, requests).pipe(
        Effect.provide(config),
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
      expect(withoutJev).toBeNull();
    }
    expect(upstream).not.toHaveBeenCalled();
    const run = evaluateThreadPurpose(target, card, requests, jev).pipe(
      Effect.provide(config),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    const reply = (choice: string, confidence: number) =>
      Response.json({ answers: { transition: { type: "choice", choice, confidence } } });
    upstream.mockResolvedValueOnce(reply("pause", 0.9)).mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: card.summary,
                focus: "Plan the menu",
                previous: "clear",
              }),
            },
          },
        ],
      }),
    );
    expect((yield* run)?.previous).toBe("pause");
    const [url, init] = upstream.mock.calls[0]!;
    const [writer] = upstream.mock.calls[1]!;
    expect(String(url)).toBe("https://api.typesafe.ai/v1/systemone");
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body)).state).toEqual({
      focus: card.focus.text,
      paused: null,
      history: [],
      latest: requests[0],
    });
    expect(String(writer)).toBe("http://127.0.0.1:17549/v1/chat/completions");
    upstream
      .mockResolvedValueOnce(reply("unsure", 0.9))
      .mockResolvedValueOnce(reply("pause", 0.2))
      .mockResolvedValueOnce(reply("unchanged", 0.9))
      .mockResolvedValueOnce(reply("resume", 0.99))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* run).toBeNull();
    expect(yield* run).toBeNull();
    expect(yield* run).toBeNull();
    yield* Effect.flip(run);
    yield* Effect.flip(run);
    expect(upstream).toHaveBeenCalledTimes(7);
    const resumed = evaluateThreadPurpose(
      target,
      { ...card, focus: { text: "Plan the menu", messageId: null }, paused: card.focus },
      ["The bridge is open, which route now?"],
      jev,
    ).pipe(Effect.provide(config), Effect.provideService(FetchHttpClient.Fetch, upstream));
    upstream.mockResolvedValueOnce(reply("resume", 0.91)).mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: { text: "Changed", scope: [] },
                focus: "Pick a route across the bridge",
              }),
            },
          },
        ],
      }),
    );
    expect(yield* resumed).toEqual({
      previous: "clear",
      summary: card.summary,
      focus: "Pick a route across the bridge",
    });
    const writerRequest = JSON.parse(String(upstream.mock.calls[8]![1]?.body));
    expect(JSON.parse(writerRequest.messages[1].content)).toEqual({
      subject: card.focus.text,
      latest: "The bridge is open, which route now?",
    });
    upstream.mockClear();
    upstream
      .mockResolvedValueOnce(reply("resume", 0.2))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* resumed).toBeNull();
    yield* Effect.flip(resumed);
    expect(upstream).toHaveBeenCalledTimes(2);
  }),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses the Jev socket without a T3 key and reports an offline socket",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const socketPath = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "j");
      const service = yield* TextGenerators.TextGenerators;
      const classify = service.classifyPurpose(
        { socketPath },
        { focus: "Compare piano rentals", paused: null, history: [], latest: "Draft the playbill" },
      );
      const calls: unknown[] = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const route = HttpRouter.add(
            "POST",
            "/v1/systemone",
            Effect.gen(function* () {
              const req = yield* HttpServerRequest.HttpServerRequest;
              calls.push([req.method, req.url, req.headers.authorization]);
              return HttpServerResponse.jsonUnsafe({
                answers: { transition: { type: "choice", choice: "pause", confidence: 0.9 } },
              });
            }),
          );
          yield* Layer.build(
            HttpRouter.serve(route, { disableListenLog: true }).pipe(
              Layer.provide(NodeHttpServer.layer(NodeHttp.createServer, { path: socketPath })),
            ),
          );
          expect((yield* classify).choice).toBe("pause");
        }),
      );
      expect(calls).toEqual([["POST", "/v1/systemone", undefined]]);
      expect((yield* Effect.flip(classify)).detail).toContain("Couldn't reach Jev");
    }).pipe(Effect.provide(Layer.merge(layer({}), NodeServices.layer))),
);
