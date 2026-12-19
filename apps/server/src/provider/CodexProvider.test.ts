import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  applyPreferredCodexDefaultModel,
  checkCodexProviderStatus,
  codexCustomEndpoint,
  codexRoutesSpendNativeQuota,
  codexSupportedRuntimeModes,
  makeCodexAppServerHelper,
  makeCodexSkillsProbe,
  mapCodexModelCapabilities,
} from "./CodexProvider.ts";

const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});
const decodeProbeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String }),
  ),
);

it.effect.each(["native", "api", "api-empty", "api-error", "api-timeout"] as const)(
  "discovers %s models and reads quota only for the native account route",
  (catalogSource) =>
    Effect.gen(function* () {
      const custom = catalogSource !== "native";
      const failed = catalogSource === "api-error" || catalogSource === "api-timeout";
      const capabilities = {
        optionDescriptors: [{ id: "fastMode", label: "Fast mode", type: "boolean" as const }],
      };
      const output = yield* Effect.acquireRelease(Queue.unbounded<Uint8Array>(), Queue.shutdown);
      const usageRequest = yield* Deferred.make<number>();
      const apiRequest = yield* Deferred.make<void>();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const { id, method } = decodeProbeRequest(decoder.decode(chunk));
          if (id === undefined) return Effect.void;
          if (method === "account/rateLimits/read") {
            return Deferred.succeed(usageRequest, id);
          }
          const responses: Record<string, unknown> = {
            initialize: {
              userAgent: "codex/1.0.0",
              codexHome: "/codex-home",
              platformFamily: "unix",
              platformOs: "darwin",
            },
            "account/read": {
              account: { type: "chatgpt", email: "a@example.com", planType: "pro" },
              requiresOpenaiAuth: true,
            },
            "model/list": {
              data: ["native-only", "CaseSensitive"].map((slug) => ({
                id: slug,
                model: slug,
                displayName: slug,
                hidden: false,
                isDefault: slug === "native-only",
                description: "Native",
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
              })),
              nextCursor: null,
            },
            "config/read": {
              config: custom
                ? {
                    model_provider: "sub2api",
                    model_providers: {
                      sub2api: {
                        base_url: "https://sub2api.test/v1",
                        env_key: "SUB2API_API_KEY",
                        model_catalog_url: null,
                        http_headers: null,
                        env_http_headers: null,
                        experimental_bearer_token: null,
                      },
                    },
                  }
                : {},
              origins: {},
            },
            "skills/list": { data: [] },
          };
          const frame =
            method in responses
              ? { id, result: responses[method] }
              : { id, error: { code: -32601, message: "Unsupported request" } };
          return Queue.offer(output, encoder.encode(`${JSON.stringify(frame)}\n`));
        }),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
      const probe = yield* checkCodexProviderStatus(
        {
          ...defaultCodexSettings,
          customModels: custom ? [{ slug: "gpt-6.1-sol", name: "My Sol", capabilities }] : [],
        },
        undefined,
        { SUB2API_API_KEY: "instance-key" },
        undefined,
        [{ slug: "last-synced", name: "Last synced", isCustom: false, capabilities: null }],
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                catalogSource === "api-timeout"
                  ? Deferred.succeed(apiRequest, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.sync(() => {
                      assert.isTrue(custom);
                      assert.strictEqual(request.url, "https://sub2api.test/v1/models");
                      assert.strictEqual(request.headers.authorization, "Bearer instance-key");
                      return HttpClientResponse.fromWeb(
                        request,
                        catalogSource === "api-error"
                          ? new Response(null, { status: 401 })
                          : Response.json({
                              data:
                                catalogSource === "api-empty"
                                  ? []
                                  : [{ id: "gpt-6.1-sol" }, { id: "CaseSensitive" }],
                            }),
                      );
                    }),
              ),
            ),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.succeed(handle)),
            ),
          ),
        ),
        Effect.forkChild,
      );
      if (catalogSource === "api-timeout") {
        yield* Deferred.await(apiRequest);
        yield* TestClock.adjust("10 seconds");
      } else if (catalogSource === "native") {
        const id = yield* Deferred.await(usageRequest);
        yield* Queue.offer(
          output,
          encoder.encode(
            `${JSON.stringify({
              id,
              result: {
                rateLimits: {
                  primary: { usedPercent: 46, windowDurationMins: 10_080, resetsAt: null },
                  secondary: null,
                },
              },
            })}\n`,
          ),
        );
        yield* TestClock.adjust("5 seconds");
      }
      const status = yield* Fiber.join(probe);
      assert.strictEqual(status.status, failed ? "warning" : "ready");
      assert.deepStrictEqual(
        status.models.map((model) => model.slug),
        catalogSource === "native"
          ? ["native-only", "CaseSensitive"]
          : failed
            ? ["last-synced", "gpt-6.1-sol"]
            : catalogSource === "api-empty"
              ? ["gpt-6.1-sol"]
              : ["gpt-6.1-sol", "CaseSensitive"],
      );
      if (custom) {
        const manual = status.models.find((model) => model.slug === "gpt-6.1-sol");
        assert.strictEqual(manual?.name, "My Sol");
        assert.strictEqual(manual?.isCustom, true);
        assert.deepStrictEqual(manual?.capabilities, capabilities);
      }
      if (catalogSource === "api-error") assert.include(status.message, "HTTP 401");
      if (catalogSource === "api-timeout") assert.include(status.message, "Could not reach");
      if (catalogSource === "api") {
        assert.isTrue(
          status.models
            .find((model) => model.slug === "CaseSensitive")
            ?.capabilities?.optionDescriptors?.some(
              (descriptor) => descriptor.id === "reasoningEffort",
            ),
        );
      }
      assert.deepStrictEqual(
        status.usageLimits?.windows,
        custom
          ? []
          : [
              {
                id: "primary",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 46,
                windowDurationMins: 10_080,
              },
            ],
      );
      if (custom) assert.isFalse(yield* Deferred.isDone(usageRequest));
      assert.strictEqual(
        status.usageLimits?.unavailable?.reason,
        custom ? "unsupported" : undefined,
      );
    }).pipe(Effect.scoped),
);

function makeFakeCodexAppServers() {
  const helpers: Array<{
    readonly codexHome: unknown;
    readonly crash: Effect.Effect<void>;
    readonly requests: Array<unknown>;
    closed: boolean;
  }> = [];
  // `busy` stands in for `pgrep -g`: whether Codex's process group still runs its startup work.
  const startupWork = {
    busy: false,
    pgrepCalls: 0,
    polled: Deferred.makeUnsafe<void>(),
    holdAccount: false,
    accountRequested: Deferred.makeUnsafe<void>(),
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand" && command.command === "pgrep") {
        startupWork.pgrepCalls += 1;
        yield* Deferred.succeed(startupWork.polled, undefined);
        const code = ChildProcessSpawner.ExitCode(startupWork.busy ? 0 : 1);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(code),
          exitStatus: Effect.succeed({ _tag: "Exited", code } as const),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: startupWork.busy ? Stream.make(new TextEncoder().encode("1\n")) : Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const helper = {
        codexHome: command._tag === "StandardCommand" ? command.options.env?.CODEX_HOME : undefined,
        crash,
        requests: [] as Array<unknown>,
        closed: false,
      };
      helpers.push(helper);
      yield* Effect.addFinalizer(() => Effect.sync(() => (helper.closed = true)));
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + helpers.length),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              if (frame.method === "account/read") {
                return startupWork.holdAccount
                  ? Deferred.succeed(startupWork.accountRequested, undefined)
                  : respond(frame.id, { account: null, requiresOpenaiAuth: true });
              }
              helper.requests.push(frame.params);
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner, startupWork };
}

it.effect("reuses one Codex skills helper per launch until it idles out", () =>
  Effect.gen(function* () {
    const { helpers, spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );
    const read = (cwd: string, homePath = "/home-a") =>
      probe({ binaryPath: "codex", homePath, cwd, environment: {} }).pipe(
        Effect.map((skills) => skills.map((skill) => skill.name)),
      );

    assert.deepStrictEqual(yield* read("/alpha"), ["skill-in-/alpha"]);
    assert.deepStrictEqual(yield* read("/beta"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 1);
    assert.deepStrictEqual(helpers[0]!.requests, [
      { cwds: ["/alpha"], forceReload: true },
      { cwds: ["/beta"], forceReload: true },
    ]);

    // Another home is another launch identity; the previous helper retires at once.
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 2);
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(helpers[1]!.codexHome, "/home-b");

    // A helper that exits is replaced within the same read.
    yield* helpers[1]!.crash;
    assert.deepStrictEqual(yield* read("/beta", "/home-b"), ["skill-in-/beta"]);
    assert.strictEqual(helpers.length, 3);

    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(helpers[2]!.closed, false);
    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[2]!.closed, true);
    assert.deepStrictEqual(yield* read("/alpha", "/home-b"), ["skill-in-/alpha"]);
    assert.strictEqual(helpers.length, 4);

    yield* Scope.close(providerScope, Exit.void);
    assert.strictEqual(helpers[3]!.closed, true);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect(
  "reuses one Codex app-server helper across calls with equal plain environment objects",
  () =>
    Effect.gen(function* () {
      const { helpers, spawner } = makeFakeCodexAppServers();
      const providerScope = yield* Scope.make();
      const helper = yield* makeCodexAppServerHelper().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Scope.provide(providerScope),
      );

      yield* helper.withClient(
        {
          binaryPath: "codex",
          homePath: "/home-a",
          environment: { OPENAI_API_KEY: "test-key", PATH: "/usr/bin" },
        },
        (client) => client.request("skills/list", { cwds: ["/alpha"] }),
      );
      yield* helper.withClient(
        {
          binaryPath: "codex",
          homePath: "/home-a",
          launchArgs: undefined,
          environment: { PATH: "/usr/bin", OPENAI_API_KEY: "test-key", UNUSED_EMPTY: undefined },
        },
        (client) => client.request("skills/list", { cwds: ["/beta"] }),
      );

      assert.strictEqual(helpers.length, 1);
      assert.strictEqual(helpers[0]!.requests.length, 2);

      // Different env value or launch option invalidates the previous helper and spawns a new one.
      yield* helper.withClient(
        {
          binaryPath: "codex",
          homePath: "/home-a",
          environment: { OPENAI_API_KEY: "rotated-key", PATH: "/usr/bin" },
        },
        (client) => client.request("skills/list", { cwds: ["/gamma"] }),
      );

      assert.strictEqual(helpers.length, 2);
      assert.strictEqual(helpers[0]!.closed, true);
      yield* Scope.close(providerScope, Exit.void);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("handles concurrent invalidateAll and withClient calls without missing-key defects", () =>
  Effect.gen(function* () {
    const { spawner } = makeFakeCodexAppServers();
    const providerScope = yield* Scope.make();
    const helper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Scope.provide(providerScope),
    );

    const input = {
      binaryPath: "codex",
      homePath: "/home-concurrent",
      environment: { OPENAI_API_KEY: "secret-key", PATH: "/usr/bin" },
    };

    const results = yield* Effect.all(
      [
        helper.withClient(input, (client) => client.request("skills/list", { cwds: ["/a"] })),
        helper.invalidateAll,
        helper.withClient(input, (client) => client.request("skills/list", { cwds: ["/b"] })),
        helper.invalidateAll,
        helper.withClient(input, (client) => client.request("skills/list", { cwds: ["/c"] })),
      ],
      { concurrency: "unbounded" },
    );

    assert.strictEqual(results.length, 5);
    yield* Scope.close(providerScope, Exit.void);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect("closing the provider stops a probed Codex during or after the probe", () =>
  Effect.gen(function* () {
    const { helpers, spawner, startupWork } = makeFakeCodexAppServers();
    const check = (providerScope: Scope.Scope) =>
      checkCodexProviderStatus(defaultCodexSettings, undefined, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Scope.Scope, providerScope),
      );
    startupWork.busy = true;

    // The snapshot does not wait for Codex's startup work, but shutdown does not either.
    const afterProbe = yield* Scope.make();
    assert.strictEqual((yield* check(afterProbe)).status, "error");
    yield* Deferred.await(startupWork.polled);
    assert.strictEqual(helpers[0]!.closed, false);
    yield* Scope.close(afterProbe, Exit.void);
    assert.strictEqual(helpers[0]!.closed, true);

    // Shutdown can also interrupt a probe in flight, after the provider scope started closing.
    startupWork.holdAccount = true;
    const duringProbe = yield* Scope.make();
    yield* Effect.forkIn(check(duringProbe), duringProbe);
    yield* Deferred.await(startupWork.accountRequested);
    yield* Scope.close(duringProbe, Exit.void);
    assert.strictEqual(helpers[1]!.closed, true);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected http request")),
    ),
  ),
);

it.effect("backs off startup-work polling until the grace period expires", () =>
  Effect.gen(function* () {
    const { helpers, spawner, startupWork } = makeFakeCodexAppServers();
    startupWork.busy = true;
    const providerScope = yield* Scope.make();

    const status = yield* checkCodexProviderStatus(defaultCodexSettings, undefined, {}).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Scope.Scope, providerScope),
    );
    assert.strictEqual(status.status, "error");
    yield* Deferred.await(startupWork.polled);
    assert.strictEqual(startupWork.pgrepCalls, 1);
    assert.strictEqual(helpers[0]!.closed, false);

    yield* TestClock.adjust("59 seconds");
    assert.strictEqual(helpers[0]!.closed, false);
    assert.strictEqual(startupWork.pgrepCalls, 15);

    yield* TestClock.adjust("1 second");
    assert.strictEqual(helpers[0]!.closed, true);
    assert.strictEqual(startupWork.pgrepCalls, 15);
    yield* Scope.close(providerScope, Exit.void);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected http request")),
    ),
  ),
);

it("maps current Codex model capability fields", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: [],
    defaultReasoningEffort: "super-high",
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
    defaultServiceTier: "flex",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "Lower latency responses.",
      },
      {
        id: "flex",
        name: "Flex",
        description: "Lower-cost asynchronous routing.",
      },
    ],
    supportedReasoningEfforts: [
      {
        description: "Maximum reasoning",
        reasoningEffort: "super-high",
      },
    ],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [{ id: "super-high", label: "super-high", isDefault: true }],
      currentValue: "super-high",
    },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard" },
        {
          id: "priority",
          label: "Fast",
          description: "Lower latency responses.",
        },
        {
          id: "flex",
          label: "Flex",
          description: "Lower-cost asynchronous routing.",
          isDefault: true,
        },
      ],
      currentValue: "flex",
    },
    {
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      options: [
        { id: "standard", label: "Standard", isDefault: true },
        { id: "daybreakBlue", label: "Daybreak Blue" },
      ],
      currentValue: "standard",
    },
  ]);
});

it("uses standard routing when the catalog has no default service tier", () => {
  const capabilities = mapCodexModelCapabilities({
    additionalSpeedTiers: ["fast"],
    defaultReasoningEffort: "medium",
    defaultServiceTier: null,
    description: "Test model",
    displayName: "GPT Test",
    hidden: false,
    id: "gpt-test",
    isDefault: true,
    model: "gpt-test",
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "1.5x speed, increased usage",
      },
      {
        id: "ultrafast",
        name: "Ultrafast",
        description: "The fastest available responses for latency-sensitive work.",
      },
    ],
    supportedReasoningEfforts: [],
  });

  assert.deepStrictEqual(capabilities.optionDescriptors, [
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        {
          id: "priority",
          label: "Fast",
          description: "1.5x speed, increased usage",
        },
        {
          id: "ultrafast",
          label: "Ultrafast",
          description: "Even faster, more expensive",
        },
      ],
      currentValue: "default",
    },
  ]);
});

it("marks the most preferred available model as default", () => {
  const models = applyPreferredCodexDefaultModel([
    { slug: "gpt-5.6-terra", name: "GPT-5.6-Terra", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
  ]);

  assert.deepStrictEqual(
    models.map((model) => ({ slug: model.slug, isDefault: model.isDefault })),
    [
      { slug: "gpt-5.6-terra", isDefault: true },
      { slug: "gpt-5.4", isDefault: undefined },
    ],
  );
});

it("reports native quota only for an OpenAI login on a native route", () => {
  const chatgpt = { type: "chatgpt", email: "a@example.com", planType: "pro" } as const;
  const hub = {
    model_provider: "hub",
    model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
  };
  const cases = [
    ["default route", chatgpt, true, {}, true],
    ["openai base url", chatgpt, true, { openai_base_url: "https://chatgpt.com/x" }, true],
    ["openai proxy url", chatgpt, true, { openai_base_url: "https://proxy.example.com" }, false],
    ["custom provider", chatgpt, true, hub, false],
    ["unknown provider id", chatgpt, true, { model_provider: "missing" }, false],
    ["unreadable config", chatgpt, true, null, false],
    ["login not required", chatgpt, false, {}, false],
    ["api key", { type: "apiKey" }, true, {}, false],
    ["unauthenticated", null, true, {}, false],
  ] as const;
  for (const [name, account, requiresOpenaiAuth, config, expected] of cases) {
    assert.strictEqual(
      codexRoutesSpendNativeQuota({ account, requiresOpenaiAuth }, config),
      expected,
      name,
    );
  }
  // The custom endpoint is what a usage-limit hub is matched against.
  assert.strictEqual(codexCustomEndpoint(hub), "https://hub.example.com");
  assert.strictEqual(
    codexCustomEndpoint({ openai_base_url: "http://127.0.0.1:8317/v1" }),
    "http://127.0.0.1:8317",
  );
  assert.strictEqual(codexCustomEndpoint({ openai_base_url: "https://chatgpt.com/x" }), undefined);
  assert.strictEqual(codexCustomEndpoint({}), undefined);
});

it("offers only the modes whose sandbox Codex's managed requirements allow", () => {
  assert.deepStrictEqual(
    codexSupportedRuntimeModes({
      requirements: { allowedSandboxModes: ["read-only", "workspace-write"] },
    }),
    ["approval-required", "auto-accept-edits", "auto"],
  );
  assert.deepStrictEqual(
    codexSupportedRuntimeModes({ requirements: { allowedSandboxModes: ["workspace-write"] } }),
    ["auto-accept-edits", "auto"],
  );
  assert.strictEqual(codexSupportedRuntimeModes({ requirements: null }), undefined);
  assert.strictEqual(codexSupportedRuntimeModes({ requirements: {} }), undefined);
  assert.strictEqual(codexSupportedRuntimeModes(undefined), undefined);
});
