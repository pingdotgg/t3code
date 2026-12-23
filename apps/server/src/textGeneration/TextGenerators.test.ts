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

it.effect("keeps upstream model parameters for OpenAI-compatible and Anthropic catalogs", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/models" && String(url).includes("openai.test")) {
        return Response.json([
          {
            id: "duplicate",
            name: "First duplicate",
            context_length: 4096,
            pricing: { prompt: "0.1" },
          },
          {
            id: "duplicate",
            name: "Final duplicate",
            context_length: 8192,
            capabilities: { vision: true },
          },
          {
            id: "openai/model-a",
            name: "Model A",
            object: "model",
            created: 1_700_000_000,
            owned_by: "example",
          },
        ]);
      }
      return Response.json({
        data: [
          {
            id: "claude/model-a",
            display_name: "Claude Model A",
            created_at: "2026-01-01T00:00:00Z",
            input_modalities: ["text", "image"],
            capabilities: { extended_thinking: true },
          },
        ],
        has_more: false,
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );

    const openAIModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("openai-parameters"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://openai.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(openAIModels.models).toEqual([
      {
        id: "duplicate",
        name: "Final duplicate",
        parameters: { context_length: 8192, capabilities: { vision: true } },
      },
      {
        id: "openai/model-a",
        name: "Model A",
        parameters: { object: "model", created: 1_700_000_000, owned_by: "example" },
      },
    ]);

    const anthropicModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("anthropic-parameters"),
        config: {
          kind: "anthropic",
          baseUrl: "https://anthropic.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(anthropicModels.models).toEqual([
      {
        id: "claude/model-a",
        name: "Claude Model A",
        parameters: {
          created_at: "2026-01-01T00:00:00Z",
          input_modalities: ["text", "image"],
          capabilities: { extended_thinking: true },
        },
      },
    ]);
  }),
);

it.effect.each([
  {
    kind: "openaiCompatible",
    reply: { data: [{ name: "missing id" }] },
  },
  {
    kind: "anthropic",
    reply: { data: [{ display_name: "missing id" }], has_more: false },
  },
] as const)("rejects $kind catalogs without readable model IDs", ({ kind, reply }) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => Response.json(reply));
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const failure = yield* generators
      .listModels({
        id: ProviderInstanceId.make(`${kind}-invalid`),
        config: {
          kind,
          baseUrl: `https://${kind}.test/v1`,
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);

    expect(failure.detail).toContain("without usable string IDs");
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
