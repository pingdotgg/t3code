import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import { CodexDriver } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import {
  CODEX_USAGE_URL,
  codexRateLimitsResponseToSubscriptionUsage,
  codexRateLimitSnapshotToSubscriptionUsage,
  queryCodexSubscriptionUsage,
} from "./codexSubscriptionUsage.ts";

const checkedAt = "2026-11-29T12:00:00.000Z";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

it.layer(NodeServices.layer)("codexSubscriptionUsage", (it) => {
  it("maps account/rateLimits/read primary, secondary, multi-bucket, and credits", () => {
    const usage = codexRateLimitsResponseToSubscriptionUsage({
      response: {
        rateLimits: {
          limitId: "codex",
          limitName: null,
          planType: "plus",
          primary: {
            usedPercent: 35,
            windowDurationMins: 300,
            resetsAt: 1_764_428_400,
          },
          secondary: {
            usedPercent: 60,
            windowDurationMins: 10_080,
            resetsAt: 1_764_700_000,
          },
          credits: {
            hasCredits: true,
            unlimited: false,
            balance: "$18.40",
          },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            limitName: null,
            planType: "plus",
            primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1_764_428_400 },
            secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_764_700_000 },
            credits: null,
          },
          codex_other: {
            limitId: "codex_other",
            limitName: "Spark",
            planType: "plus",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
            secondary: null,
            credits: null,
          },
        },
      },
      checkedAt,
    });

    assert.deepStrictEqual(usage, {
      checkedAt,
      source: "manual",
      plan: "plus",
      windows: [
        {
          id: "codex:primary",
          kind: "session",
          label: "Session (5h)",
          windowDurationMins: 300,
          usedPercent: 35,
          resetsAt: "2025-11-29T15:00:00.000Z",
        },
        {
          id: "codex:secondary",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: 10_080,
          usedPercent: 60,
          resetsAt: "2025-12-02T18:26:40.000Z",
        },
        {
          id: "codex_other:primary",
          kind: "session",
          label: "Spark · Session (5h)",
          windowDurationMins: 300,
          usedPercent: 10,
        },
      ],
      extra: {
        label: "Credits",
        detail: "$18.40",
      },
      externalUrl: CODEX_USAGE_URL,
    });
  });

  it("marks passive rate-limit notification snapshots with source session", () => {
    const usage = codexRateLimitSnapshotToSubscriptionUsage(
      {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: null },
      },
      checkedAt,
    );
    assert.isDefined(usage);
    assert.strictEqual(usage?.source, "session");
    assert.strictEqual(usage?.plan, "pro");
    assert.strictEqual(usage?.windows[0]?.usedPercent, 88);
  });

  it.effect("returns unsupported when Codex is disabled without spawning app-server", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const usage = yield* queryCodexSubscriptionUsage({
        codexSettings: decodeCodexSettings({ enabled: false }),
        cwd: process.cwd(),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => {
            spawns += 1;
            return Effect.die("spawner should not be called");
          }),
        ),
      );

      assert.strictEqual(spawns, 0);
      assert.strictEqual(usage.unavailable?.reason, "unsupported");
    }),
  );

  it.effect("does not expose querySubscriptionUsage or capability flag on managed Codex", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const layerDeps = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-codex-managed-usage-",
        }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provideMerge(IdAllocator.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(PortScanner.layerTest),
          Layer.provideMerge(
            Layer.mock(CodexAdapterV2.CodexAppServerClientFactory)({
              open: () => Effect.die("unexpected codex client open"),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(CodexInstallation.CodexInstallation)({
              managedDirectory: "unused-managed-installation",
            }),
          ),
          Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({ directory: "" })),
          Layer.provideMerge(
            Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
              endpoint: Effect.succeed("unused-private-pipe"),
              awaitIdle: Effect.void,
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(
                EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
              ),
            }),
          ),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ModelManifest.layerTest),
          Layer.provideMerge(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunScopeWork: () => Effect.succeed(false),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
              ),
            ),
          ),
        );
        const managedLayer = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));
        const services = yield* Layer.build(managedLayer);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex"),
          displayName: "Codex ChatGPT",
          environment: [],
          enabled: true,
          config: decodeCodexSettings({ enabled: true, setupMode: "managed" }),
        }).pipe(Effect.provide(services));

        const snapshot = yield* instance.snapshot.getSnapshot;
        assert.strictEqual(snapshot.supportsSubscriptionUsageQuery, undefined);
        assert.strictEqual(instance.querySubscriptionUsage, undefined);
        assert.strictEqual(instance.passiveSubscriptionUsage, undefined);
        assert.strictEqual(snapshot.driver, ProviderDriverKind.make("codex"));
      }),
    ),
  );

  const makeMockCodexSpawner = (configMode: "native" | "custom" | "fail") => {
    const methods: string[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) {
        return Effect.die("unexpected command");
      }
      if (command.command === "pgrep") {
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(2),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }

      return Effect.gen(function* () {
        const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const killed = yield* Deferred.make<void>();
        let buffer = "";

        const pushJson = (payload: unknown) =>
          Queue.offer(stdoutQueue, encoder.encode(`${JSON.stringify(payload)}\n`)).pipe(
            Effect.asVoid,
          );

        const handleLine = (line: string) =>
          Effect.gen(function* () {
            const msg = JSON.parse(line) as { readonly id?: number; readonly method?: string };
            if (!msg.method) return;
            methods.push(msg.method);
            if (msg.id === undefined) return;

            if (msg.method === "initialize") {
              yield* pushJson({
                id: msg.id,
                result: {
                  userAgent: "mock-codex",
                  codexHome: "/tmp/mock-codex",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              });
              return;
            }
            if (msg.method === "account/read") {
              yield* pushJson({
                id: msg.id,
                result: {
                  account: {
                    type: "chatgpt",
                    email: "codex-user@example.com",
                    planType: "plus",
                  },
                  requiresOpenaiAuth: false,
                },
              });
              return;
            }
            if (msg.method === "config/read") {
              if (configMode === "fail") {
                yield* pushJson({
                  id: msg.id,
                  error: { code: -32000, message: "config read failed" },
                });
                return;
              }
              yield* pushJson({
                id: msg.id,
                result: {
                  config:
                    configMode === "custom"
                      ? {
                          model_provider: "hub",
                          model_providers: { hub: { base_url: "https://hub.example.com/v1" } },
                        }
                      : {},
                  origins: {},
                },
              });
              return;
            }
            if (msg.method === "account/rateLimits/read") {
              yield* pushJson({
                id: msg.id,
                result: {
                  rateLimits: {
                    limitId: "codex",
                    limitName: null,
                    planType: "plus",
                    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_764_428_400 },
                    secondary: null,
                    credits: { hasCredits: true, unlimited: false, balance: "$12.00" },
                  },
                },
              });
            }
          });

        const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
          Effect.gen(function* () {
            buffer += decoder.decode(chunk, { stream: true });
            let idx = buffer.indexOf("\n");
            while (idx >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (line) yield* handleLine(line);
              idx = buffer.indexOf("\n");
            }
          }),
        );

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(9_999),
          exitCode: Deferred.await(killed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          exitStatus: Deferred.await(killed).pipe(
            Effect.as({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          ),
          isRunning: Effect.succeed(true),
          kill: () =>
            Deferred.succeed(killed, undefined).pipe(
              Effect.andThen(Queue.end(stdoutQueue)),
              Effect.asVoid,
            ),
          unref: Effect.succeed(Effect.void),
          stdin,
          stdout: Stream.fromQueue(stdoutQueue),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      });
    });

    return { spawner, methods };
  };

  it.effect(
    "fails closed with probeFailed when config/read errors instead of querying rate limits",
    () =>
      Effect.gen(function* () {
        const mock = makeMockCodexSpawner("fail");
        const usage = yield* queryCodexSubscriptionUsage({
          codexSettings: decodeCodexSettings({ enabled: true, binaryPath: "/fake/codex" }),
          cwd: process.cwd(),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mock.spawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );

        assert.strictEqual(usage.unavailable?.reason, "probeFailed");
        assert.isFalse(mock.methods.includes("account/rateLimits/read"));
      }),
  );

  it.effect(
    "returns unsupported for third-party base_url without querying account/rateLimits/read",
    () =>
      Effect.gen(function* () {
        const mock = makeMockCodexSpawner("custom");
        const usage = yield* queryCodexSubscriptionUsage({
          codexSettings: decodeCodexSettings({ enabled: true, binaryPath: "/fake/codex" }),
          cwd: process.cwd(),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mock.spawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );

        assert.strictEqual(usage.unavailable?.reason, "unsupported");
        assert.isFalse(mock.methods.includes("account/rateLimits/read"));
      }),
  );

  it.effect("queries account/rateLimits/read cleanly for ChatGPT on native OpenAI endpoint", () =>
    Effect.gen(function* () {
      const mock = makeMockCodexSpawner("native");
      const usage = yield* queryCodexSubscriptionUsage({
        codexSettings: decodeCodexSettings({ enabled: true, binaryPath: "/fake/codex" }),
        cwd: process.cwd(),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mock.spawner),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );

      assert.isUndefined(usage.unavailable);
      assert.strictEqual(usage.plan, "plus");
      assert.strictEqual(usage.windows[0]?.usedPercent, 42);
      assert.strictEqual(usage.extra?.detail, "$12.00");
      assert.isTrue(mock.methods.includes("account/rateLimits/read"));
      assert.isFalse(mock.methods.includes("turn/start"));
    }),
  );
});
