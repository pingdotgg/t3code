import { it } from "@effect/vitest";
import {
  chatTranslationDestination,
  DEFAULT_SERVER_SETTINGS,
  MAX_TRANSLATION_LENGTH,
  TranslateChatTextInput,
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");
const decodeTextGeneratorConfig = Schema.decodeUnknownEffect(TextGeneratorConfig);

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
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
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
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

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "rotated",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })));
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

it.effect.each([
  {
    kind: "openaiCompatible",
    generatePath: "/v1/chat/completions",
    modelsSearch: "",
    reply: { choices: [{ message: { content: "OK" } }] },
  },
  {
    kind: "anthropic",
    generatePath: "/v1/messages",
    modelsSearch: "?limit=1000",
    reply: { content: [{ type: "text", text: "OK" }] },
  },
] as const)(
  "$kind keeps endpoints in the pathname when baseUrl ends with empty query or fragment",
  (api) =>
    Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
      for (const baseUrl of [
        "https://api.test/v1?",
        "https://api.test/v1#",
        "https://api.test/v1/?#",
      ]) {
        const seen: Array<{ pathname: string; search: string; hash: string }> = [];
        const upstream = vi.fn<typeof fetch>(async (url, init) => {
          const parsed = new URL(String(url));
          seen.push({ pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
          return (init?.method ?? "GET") === "GET"
            ? Response.json({ data: [{ id: "some/model" }] })
            : Response.json(api.reply);
        });
        const config = yield* decodeTextGeneratorConfig({
          kind: api.kind,
          baseUrl,
          apiKey: "secret",
          enabled: true,
        });
        yield* generators
          .listModels({ id: ID, config, test: true, model: "some/model" })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
        expect(seen).toEqual([
          { pathname: "/v1/models", search: api.modelsSearch, hash: "" },
          { pathname: api.generatePath, search: "", hash: "" },
        ]);
      }
    }),
);

it.effect("sends only the selected text to the configured translation destination", () =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    const selection = { instanceId: ID, model: "translator" };
    const input = {
      text: "  Keep `config.ts`.",
      targetLanguage: "简体中文",
      destination: chatTranslationDestination(
        { ...DEFAULT_SERVER_SETTINGS.chatTranslation, selection },
        (yield* settings.getSettings).textGenerators[ID],
      )!,
    };
    const sse = (chunks: ReadonlyArray<string>) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        model: "translator",
        ...(body.stream ? { stream: true } : {}),
        messages: [
          { role: "system", content: "Translate to 简体中文." },
          { role: "user", content: input.text },
        ],
      });
      return body.stream
        ? sse([
            'data: {"choices":[{"delta":{"content":"保留 "}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"`config.ts`。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ])
        : Response.json({ choices: [{ message: { content: "保留 `config.ts`。" } }] });
    });
    const translate = (destination = input.destination) =>
      generators
        .translate({ ...input, destination })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const translateStream = (destination = input.destination) =>
      generators
        .translateStream({ ...input, destination })
        .pipe(Stream.provideService(FetchHttpClient.Fetch, upstream), Stream.runCollect);
    expect((yield* Effect.flip(translate())).detail).toContain("Choose an enabled");
    yield* settings.updateSettings({
      chatTranslation: { selection, prompt: "Translate to {targetLanguage}." },
    });
    expect((yield* Effect.flip(translate("previous endpoint"))).detail).toContain("model changed");
    expect((yield* Effect.flip(translateStream("previous endpoint"))).detail).toContain(
      "model changed",
    );
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* translate()).toBe("保留 `config.ts`。");
    expect(yield* translateStream()).toEqual(["保留 ", "`config.ts`。"]);
    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: input.text } }, { status: 500 }),
    );
    expect((yield* Effect.flip(translate())).detail).not.toContain(input.text);
    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: input.text } }, { status: 500 }),
    );
    expect((yield* Effect.flip(translateStream())).detail).not.toContain(input.text);
    upstream.mockResolvedValueOnce(
      sse([
        `data: {"choices":[{"delta":{"content":"${"a".repeat(MAX_TRANSLATION_LENGTH)}"}}]}\n\n`,
        'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ]),
    );
    expect((yield* Effect.flip(translateStream())).detail).toContain("too long");
    yield* settings.updateSettings({ textGenerators: { [ID]: null } });
    expect((yield* settings.getSettings).chatTranslation.selection).toBeNull();
    expect((yield* Effect.flip(translate())).detail).toContain("Choose an enabled");
    expect(upstream).toHaveBeenCalledTimes(5);
  }).pipe(Effect.provide(layer({}))),
);

it("bounds translation inputs before a provider is called", () => {
  const valid = {
    text: "hello",
    targetLanguage: DEFAULT_SERVER_SETTINGS.chatTranslation.targetLanguage,
    destination: "configured",
  };
  const accepts = Schema.is(TranslateChatTextInput);
  expect(accepts(valid)).toBe(true);
  expect(accepts({ ...valid, text: "  " })).toBe(false);
  expect(accepts({ ...valid, text: "a".repeat(MAX_TRANSLATION_LENGTH + 1) })).toBe(false);
  expect(accepts({ ...valid, targetLanguage: "" })).toBe(false);
});

it.effect(
  "switches Google translation on explicitly, preserves Markdown and rejects stale destinations",
  () =>
    Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const input = {
        text: "# Hello\n\nSee [docs](https://private.test) and `name`.\n\n```js\nrun()\n```",
        targetLanguage: "简体中文",
        destination: "google-cloud-translation-v2",
      };
      const upstream = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toBe("https://translation.googleapis.com/language/translate/v2");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("google-test");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          q: ["Hello", "See", "docs", "and", "."],
          target: "zh-CN",
          format: "text",
        });
        return Response.json({
          data: {
            translations: ["你好", "见", "文档", "和", "。"].map((translatedText) => ({
              translatedText,
            })),
          },
        });
      });
      const translate = (destination = input.destination) =>
        generators
          .translate({ ...input, destination })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      yield* settings.updateSettings({ chatTranslation: { useGoogleCloud: true } });
      expect((yield* Effect.flip(translate())).detail).toContain("API key");
      yield* settings.updateSettings({ chatTranslation: { googleApiKey: "google-test" } });
      expect((yield* Effect.flip(translate("old-model"))).detail).toContain("model changed");
      expect(upstream).not.toHaveBeenCalled();
      expect(yield* translate()).toBe(
        "# 你好\n\n见 [文档](https://private.test) 和 `name`。\n\n```js\nrun()\n```",
      );
      upstream.mockResolvedValueOnce(
        Response.json({ error: { message: "google-test" } }, { status: 403 }),
      );
      const failure = yield* Effect.flip(translate());
      expect(failure.detail).toContain("403");
      expect(failure.detail).not.toContain("google-test");
      expect(yield* translate()).toContain("你好");
      yield* settings.updateSettings({ chatTranslation: { useGoogleCloud: false } });
      expect((yield* Effect.flip(translate())).detail).toContain("Choose an enabled");
      expect(upstream).toHaveBeenCalledTimes(3);
    }).pipe(Effect.provide(layer({}))),
);

it.effect("accepts null optional model names and content text", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/messages") {
        return Response.json({
          stop_reason: "end_turn",
          content: [
            { type: "thinking", text: null },
            { type: "text", text: '{"title":"Fix login"}' },
          ],
        });
      }
      return String(url).includes("anthropic.test")
        ? Response.json({ data: [{ id: "claude-sonnet", display_name: null }], has_more: false })
        : Response.json({ data: [{ id: "gpt-4o", name: null }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })),
    );
    const openAIModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("openai-draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://openai.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(openAIModels.models).toEqual([{ id: "gpt-4o", name: "gpt-4o" }]);

    const anthropicModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("anthropic-draft"),
        config: {
          kind: "anthropic",
          baseUrl: "https://anthropic.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(anthropicModels.models).toEqual([{ id: "claude-sonnet", name: "claude-sonnet" }]);

    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
  }),
);

it.effect.each([
  {
    name: "skips gemini and minimax substrings",
    models: ["gemini-2.5-pro", "minimax-m2.5", "gpt-4o-mini"],
    expected: "gpt-4o-mini",
  },
  {
    name: "skips words that only contain a small token",
    models: ["minicpm-v2", "nanobots", "flashlight", "haikus", "gemini-2.5-flash"],
    expected: "gemini-2.5-flash",
  },
  {
    name: "falls back to the first model",
    models: ["gemini-2.5-pro", "minimax-m2.5"],
    expected: "gemini-2.5-pro",
  },
])("picks the right automatic test model: $name", ({ models, expected }) =>
  Effect.gen(function* () {
    let sentModel: string | undefined;
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/chat/completions")) {
        sentModel = JSON.parse(String(init?.body)).model;
        return Response.json({
          model: sentModel,
          choices: [{ finish_reason: "stop", message: { content: "OK" } }],
        });
      }
      return Response.json({ data: models.map((id) => ({ id })) });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const tested = yield* generators
      .listModels({ id: ID, test: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe(expected);
    expect(sentModel).toBe(expected);
  }),
);
