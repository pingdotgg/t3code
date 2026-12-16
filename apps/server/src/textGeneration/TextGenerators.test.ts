import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { TestClock } from "effect/testing";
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

it.effect("uses a configured model without discovery or an API key", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/v1/chat/completions");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(JSON.parse(String(init?.body)).model).toBe("deepseek-v4.1-flash");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
    });
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    const listed = yield* generators
      .listModels({ id: ID })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(listed.models).toEqual([{ id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" }]);
    expect(upstream).not.toHaveBeenCalled();
    const tested = yield* generators
      .listModels({ id: ID, test: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("deepseek-v4.1-flash");
    expect(upstream).toHaveBeenCalledTimes(1);

    const config = {
      kind: "openaiCompatible",
      baseUrl: "https://api.test/v1",
      apiKey: "",
      enabled: true,
    } as const;
    yield* settings.updateSettings({
      textGenerators: { [ID]: { ...config, model: "replacement-model" } },
    });
    const changed = yield* generators
      .listModels({ id: ID })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(changed.models).toEqual([{ id: "replacement-model", name: "replacement-model" }]);
    expect(upstream).toHaveBeenCalledTimes(1);

    yield* settings.updateSettings({ textGenerators: { [ID]: config } });
    upstream.mockImplementation(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/v1/models");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ data: [{ id: "discovered-model" }] });
    });
    const discovered = yield* generators
      .listModels({ id: ID })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(discovered.models).toEqual([{ id: "discovered-model", name: "discovered-model" }]);
    expect(upstream).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer({ model: "deepseek-v4.1-flash" }))),
);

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
    expect(upstream).toHaveBeenCalledTimes(2);

    upstream.mockResolvedValueOnce(
      Response.json(
        { error: { message: "Invalid messages", code: "invalid_value", param: "messages" } },
        { status: 400 },
      ),
    );
    const invalidInput = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(invalidInput.detail).toMatch(/HTTP 400: Invalid messages$/);
    expect(upstream).toHaveBeenCalledTimes(3);

    upstream.mockResolvedValueOnce(interruptedResponse("UND_ERR_SOCKET", 401));
    const interruptedAuth = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(interruptedAuth.detail).toMatch(/rejected the API key\.$/);
    expect(upstream).toHaveBeenCalledTimes(4);
  }),
);

it.effect.each([
  { scenario: "a small gateway default", truncatedReplies: 0, succeeds: true },
  { scenario: "reasoning exhausting the first budget", truncatedReplies: 1, succeeds: true },
  { scenario: "both output budgets exhausted", truncatedReplies: 2, succeeds: false },
])("generates PR content with $scenario", ({ truncatedReplies, succeeds }) =>
  Effect.gen(function* () {
    const budgets: number[] = [];
    const expected = { title: "Fix update settings", body: "## Summary\nWrap long update errors." };
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      budgets.push(body.max_tokens);
      const truncated = !body.max_tokens || budgets.length <= truncatedReplies;
      return Response.json({
        choices: [
          {
            finish_reason: truncated ? "length" : "stop",
            message: { content: truncated ? null : JSON.stringify(expected) },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 8192 },
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const run = yield* generators.runner(ID);
    const result = yield* run!({
      ...request,
      operation: "generatePrContent",
      outputSchema: Schema.Struct({ title: Schema.String, body: Schema.String }),
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.result);
    if (succeeds) {
      expect(result).toEqual(Result.succeed(expected));
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.detail).toContain("output limit");
    }
    expect(budgets).toEqual(truncatedReplies === 0 ? [8192] : [8192, 16384]);
  }),
);

const fetchFailure = (code: string) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

const interruptedResponse = (code: string, status = 200) =>
  new Response(
    new ReadableStream({ start: (controller) => controller.error(fetchFailure(code)) }),
    { status },
  );

const GENERATE_TIMEOUT_MS = 120_000;

const makeBackoffClock = Effect.fnUntraced(function* (timeoutMs = GENERATE_TIMEOUT_MS) {
  const testClock = yield* TestClock.testClockWith(Effect.succeed);
  const sleeps = yield* Queue.unbounded<Duration.Duration>();
  const backoffs: number[] = [];
  const clock: TestClock.TestClock = {
    ...testClock,
    sleep: (duration) => {
      const millis = Duration.toMillis(duration);
      if (millis === timeoutMs) return testClock.sleep(duration);
      return Effect.sync(() => {
        backoffs.push(millis);
        Queue.offerUnsafe(sleeps, duration);
      }).pipe(Effect.andThen(testClock.sleep(duration)));
    },
  };
  return { clock, sleeps, backoffs };
});

it.effect.each([
  {
    code: "ECONNRESET",
    phase: "headers",
    failures: 1,
    attempts: 2,
    backoffs: [200],
    succeeds: true,
  },
  {
    code: "UND_ERR_SOCKET",
    phase: "headers",
    failures: 1,
    attempts: 2,
    backoffs: [200],
    succeeds: true,
  },
  {
    code: "UND_ERR_SOCKET",
    phase: "body",
    failures: 1,
    attempts: 2,
    backoffs: [200],
    succeeds: true,
  },
  {
    code: "UND_ERR_SOCKET",
    phase: "headers",
    failures: 2,
    attempts: 3,
    backoffs: [200, 400],
    succeeds: true,
  },
  {
    code: "ECONNRESET",
    phase: "headers",
    failures: 3,
    attempts: 3,
    backoffs: [200, 400],
    succeeds: false,
  },
  {
    code: "ENOTFOUND",
    phase: "headers",
    failures: 1,
    attempts: 1,
    backoffs: [],
    succeeds: false,
  },
])("generates commit messages with $failures $code failures at $phase", (fixture) =>
  Effect.gen(function* () {
    const expected = { subject: "Fix settings", body: "Handle connection resets." };
    const upstream = vi.fn<typeof fetch>(async () => {
      if (upstream.mock.calls.length <= fixture.failures) {
        if (fixture.phase === "headers") throw fetchFailure(fixture.code);
        return interruptedResponse(fixture.code);
      }
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(expected) } }],
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const run = yield* generators.runner(ID);
    const { clock, sleeps, backoffs } = yield* makeBackoffClock();
    const generation = yield* run!({
      ...request,
      operation: "generateCommitMessage",
      outputSchema: Schema.Struct({ subject: Schema.String, body: Schema.String }),
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.provideService(Clock.Clock, clock),
      Effect.result,
      Effect.forkChild,
    );
    for (const _ of fixture.backoffs) {
      const next = yield* Effect.raceFirst(
        Queue.take(sleeps).pipe(Effect.map((delay) => ({ _tag: "sleep" as const, delay }))),
        Fiber.await(generation).pipe(Effect.as({ _tag: "done" as const })),
      );
      if (next._tag === "done") break;
      yield* TestClock.adjust(next.delay);
    }
    const result = yield* Fiber.join(generation);
    if (fixture.succeeds) {
      expect(result).toEqual(Result.succeed(expected));
      const [first, retry] = upstream.mock.calls;
      expect(String(retry?.[0])).toBe(String(first?.[0]));
      expect(retry?.[1]?.body).toEqual(first?.[1]?.body);
    } else {
      expect(Result.isFailure(result)).toBe(true);
      if (fixture.code === "ECONNRESET" && Result.isFailure(result)) {
        expect(result.failure.detail).toContain("connection to api.test closed unexpectedly");
      }
    }
    expect(upstream).toHaveBeenCalledTimes(fixture.attempts);
    expect(backoffs).toEqual(fixture.backoffs);
  }),
);

it.effect.each([
  "length",
  "rejected-budget",
  "connection-reset",
  "connection-reset-during-backoff",
])("keeps retries within the original generation deadline: %s", (trigger) =>
  Effect.gen(function* () {
    const firstStarted = yield* Deferred.make<void>();
    const secondStarted = yield* Deferred.make<void>();
    const firstReply = Promise.withResolvers<Response>();
    const secondReply = Promise.withResolvers<Response>();
    const upstream = vi.fn<typeof fetch>(() => {
      if (upstream.mock.calls.length === 1) {
        Deferred.doneUnsafe(firstStarted, Effect.void);
        return firstReply.promise;
      }
      Deferred.doneUnsafe(secondStarted, Effect.void);
      return secondReply.promise;
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const run = yield* generators.runner(ID);
    const { clock, sleeps, backoffs } = yield* makeBackoffClock();
    const generation = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.provideService(Clock.Clock, clock),
      Effect.result,
      Effect.forkChild,
    );
    yield* Deferred.await(firstStarted);
    if (trigger === "connection-reset-during-backoff") {
      yield* TestClock.adjust("119 seconds");
      yield* TestClock.adjust("900 millis");
      firstReply.reject(fetchFailure("ECONNRESET"));
      yield* Queue.take(sleeps);
      yield* TestClock.adjust("100 millis");
      const result = yield* Fiber.join(generation);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.detail).toContain("took too long");
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(backoffs).toEqual([200]);
      return;
    }
    yield* TestClock.adjust("1 minute");
    if (trigger === "connection-reset") {
      firstReply.reject(fetchFailure("ECONNRESET"));
      const delay = yield* Queue.take(sleeps);
      yield* TestClock.adjust(delay);
    } else {
      firstReply.resolve(
        trigger === "length"
          ? Response.json({ choices: [{ finish_reason: "length", message: { content: null } }] })
          : Response.json(
              {
                error: {
                  message: "max_tokens exceeds the output limit",
                  code: "invalid_value",
                  param: "max_tokens",
                },
              },
              { status: 400 },
            ),
      );
    }
    yield* Effect.raceFirst(Deferred.await(secondStarted), Fiber.await(generation));
    expect(upstream).toHaveBeenCalledTimes(2);
    yield* TestClock.adjust("1 minute");
    const result = yield* Fiber.join(generation);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.detail).toContain("took too long");
    expect(backoffs).toEqual(trigger === "connection-reset" ? [200] : []);
    secondReply.resolve(Response.json({}));
  }),
);

it.effect.each([
  {
    scenario: "a 4096-token model",
    parameter: "max_tokens",
    limit: 4096,
    truncated: false,
    defaultFinish: "stop",
    budgets: [8192, null],
  },
  {
    scenario: "a reasoning API with a 4096-token limit",
    parameter: "max_completion_tokens",
    limit: 4096,
    truncated: false,
    defaultFinish: "stop",
    budgets: [8192, 8192, null],
  },
  {
    scenario: "a model rejecting the increased budget",
    parameter: "max_tokens",
    limit: 8192,
    truncated: true,
    defaultFinish: "stop",
    budgets: [8192, 16384, null],
  },
  {
    scenario: "a truncated provider default",
    parameter: "max_tokens",
    limit: 4096,
    truncated: false,
    defaultFinish: "length",
    budgets: [8192, null],
  },
] as const)("respects output limits for $scenario", (fixture) =>
  Effect.gen(function* () {
    const budgets: Array<number | null> = [];
    const expected = { title: "Fix settings" };
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      budgets.push(body.max_tokens ?? body.max_completion_tokens ?? null);
      const wrongParameter =
        fixture.parameter === "max_completion_tokens" && body.max_tokens !== undefined;
      const budget = body[fixture.parameter];
      if (wrongParameter || budget > fixture.limit) {
        return Response.json(
          {
            error: {
              message: "Token parameter rejected",
              code: wrongParameter ? "unsupported_parameter" : "invalid_value",
              param: wrongParameter ? "max_tokens" : fixture.parameter,
            },
          },
          { status: 400 },
        );
      }
      const finishReason =
        budget === undefined ? fixture.defaultFinish : fixture.truncated ? "length" : "stop";
      return Response.json({
        choices: [{ finish_reason: finishReason, message: { content: JSON.stringify(expected) } }],
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.result,
    );
    if (fixture.defaultFinish === "stop") {
      expect(result).toEqual(Result.succeed(expected));
    } else {
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.detail).toContain("output limit");
    }
    expect(budgets).toEqual(fixture.budgets);
  }),
);

it.effect("uses the supported output budget parameter for reasoning APIs", () =>
  Effect.gen(function* () {
    const budgets: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      budgets.push({
        ...(body.max_tokens === undefined ? {} : { max_tokens: body.max_tokens }),
        ...(body.max_completion_tokens === undefined
          ? {}
          : { max_completion_tokens: body.max_completion_tokens }),
      });
      if (body.max_tokens !== undefined) {
        return Response.json(
          {
            error: {
              message: "Use max_completion_tokens instead.",
              code: "unsupported_parameter",
              param: "max_tokens",
            },
          },
          { status: 400 },
        );
      }
      return Response.json({
        choices: [
          {
            finish_reason: budgets.length < 3 ? "length" : "stop",
            message: { content: '{"title":"Fix update settings"}' },
          },
        ],
      });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix update settings" });
    expect(budgets).toEqual([
      { max_tokens: 8192 },
      { max_completion_tokens: 8192 },
      { max_completion_tokens: 16384 },
    ]);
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

it.effect(
  "accepts lenient JSON and drops malformed structured predicted messages without failing",
  () =>
    Effect.gen(function* () {
      const replies = [
        Response.json({
          choices: [{ finish_reason: "stop", message: { content: '{"text": "Run tests",}' } }],
        }),
        Response.json({
          choices: [{ finish_reason: "stop", message: { content: "{}" } }],
        }),
        Response.json({
          choices: [{ finish_reason: "stop", message: { content: "No suggestion available." } }],
        }),
        Response.json({ error: { message: "Gateway error" } }, { status: 500 }),
      ];
      const upstream = vi.fn<typeof fetch>(async () => replies.shift()!);
      const generators = yield* TextGenerators.TextGenerators.pipe(
        Effect.provide(layer({ apiKey: "secret" })),
      );
      const run = yield* generators.runner(ID);
      const operations = TextGenerationOperations.fromRunner("TextGenerator", run!);
      const input = {
        cwd: "/unused",
        messages: [{ role: "user", text: "Fix the bug" }] as const,
        modelSelection: { instanceId: ID, model: "some/model" },
      };

      expect(
        yield* operations
          .generatePredictedMessage(input)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ text: "Run tests" });
      expect(
        yield* operations
          .generatePredictedMessage(input)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ text: null });
      expect(
        yield* operations
          .generatePredictedMessage(input)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ text: null });
      const failure = yield* Effect.flip(
        operations
          .generatePredictedMessage(input)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      );
      expect(failure.detail).toContain("HTTP 500");
    }),
);
