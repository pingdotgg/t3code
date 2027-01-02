import type { AgentOptions, SDKModel } from "@cursor/sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
} from "@t3tools/provider-core/server/handoffBudget";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { CursorDriver } from "./driver.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { loadCursorSdk } from "./sdk.ts";

const { Cursor } = loadCursorSdk();

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(CursorSdk.layer.pipe(Layer.provide(NodeServices.layer))),
  Layer.provideMerge(
    Layer.mock(CursorAgentSdk.CursorAgentSdkRunner)({
      open: () => Effect.die("Maintenance resolution must not open a Cursor session"),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Cursor must not make an HTTP request")),
    ),
  ),
  Layer.provideMerge(NodeCrypto.layer),
);

it.layer(layerTest)("CursorDriver", (it) => {
  it.effect(
    "persists browser credentials, uses them for chat, and closes the SDK session on logout",
    () =>
      Effect.gen(function* () {
        const login = vi.spyOn(Cursor.auth, "login").mockImplementation(async (options) => {
          options?.onLoginUrl?.("https://cursor.com/loginDeepControl?challenge=test-only");
          await options?.store?.save({
            version: 1,
            backendUrl: "https://api2.cursor.sh",
            apiKey: "instance-browser-key",
            createdAtMs: 0,
            apiKeyExpiresAtMs: 4_000_000_000_000,
            email: "cursor@example.com",
          });
          return { apiKey: "instance-browser-key", apiKeyExpiresAtMs: 4_000_000_000_000 };
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const cache = path.join(home, ".cursor", "plugins", "cache", "cursor-public");
        for (const name of ["demo", "disabled"]) {
          const root = path.join(cache, name, "revision");
          yield* fs.makeDirectory(root, { recursive: true });
          yield* fs.writeFileString(path.join(root, ".cache-complete"), "");
          yield* fs.writeFileString(path.join(root, "SKILL.md"), "Demo");
        }
        const requests: Array<{ url: string; authorization: string | undefined }> = [];
        const client = HttpClient.make((request) => {
          requests.push({ url: request.url, authorization: request.headers.authorization });
          if (request.url.endsWith("/auth/exchange_user_api_key")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ accessToken: "test-token" })),
            );
          }
          if (request.url.endsWith("/GetEffectiveUserPlugins")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  plugins: [
                    { isEnabled: true, plugin: { name: "demo", marketplaceId: "7" } },
                    { isEnabled: false, plugin: { name: "disabled", marketplaceId: "7" } },
                  ],
                  marketplaces: [{ id: "7", name: "cursor-public" }],
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                request.url.endsWith("/v1/me")
                  ? {
                      apiKeyName: "T3 Code",
                      createdAt: "2026-01-01T00:00:00.000Z",
                      userEmail: "cursor@example.com",
                    }
                  : { items: [{ id: "auto", displayName: "Auto" }] },
              ),
            ),
          );
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            login.mockRestore();
          }),
        );
        const input = {
          instanceId: ProviderInstanceId.make("cursor-browser-persisted"),
          displayName: "Personal Cursor",
          enabled: true,
          environment: [
            { name: "CURSOR_API_KEY", value: "", sensitive: true },
            { name: "HOME", value: home, sensitive: false },
          ],
          config: CursorDriver.defaultConfig(),
        };
        const openedKeys: Array<string | undefined> = [];
        let closed = 0;
        const instance = yield* CursorDriver.create(input).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: (request) =>
              Effect.sync(() => {
                openedKeys.push(request.options.apiKey);
                return {
                  agentId: "browser-auth-agent",
                  listMessages: Effect.succeed([]),
                  send: () => Effect.die("This test only opens a session"),
                  close: Effect.sync(() => {
                    closed += 1;
                  }),
                };
              }),
          }),
        );
        expect((yield* instance.snapshot.refresh).auth.status).toBe("unauthenticated");
        const skills = instance.snapshotForCwd!(home).pipe(
          Effect.map((snapshot) => snapshot.skills?.map((skill) => skill.name)),
        );
        expect(yield* skills).toEqual([]);
        yield* instance.auth!.start("client");
        yield* instance.auth!.subscribe("client").pipe(
          Stream.filter((state) => state.phase === "succeeded"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(requests).toContainEqual({
          url: "https://api.cursor.com/v1/me",
          authorization: "Bearer instance-browser-key",
        });
        expect(yield* instance.snapshot.getSnapshot).toMatchObject({
          status: "ready",
          auth: {
            status: "authenticated",
            type: "browser",
            canLogout: true,
            email: "cursor@example.com",
          },
          setup: { canAuthenticate: true, canInstall: false },
        });
        expect(yield* skills).toEqual(["demo"]);
        const threadId = ThreadId.make("cursor-browser-thread");
        const modelSelection = { instanceId: input.instanceId, model: "auto" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-browser-session"),
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
        expect(openedKeys).toEqual(["instance-browser-key"]);
        expect(closed).toBe(0);
        const recreated = yield* CursorDriver.create(input).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect((yield* recreated.snapshot.refresh).auth.status).toBe("authenticated");
        yield* instance.auth!.logout(Effect.void);
        expect(closed).toBe(1);
        expect(yield* skills).toEqual([]);
        expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
        expect((yield* recreated.snapshot.refresh).auth.status).toBe("unauthenticated");
        expect(
          (yield* Effect.exit(runtime.ensureThread({ threadId, modelSelection, runtimePolicy })))
            ._tag,
        ).toBe("Failure");
        expect(openedKeys).toEqual(["instance-browser-key"]);
        expect(closed).toBe(1);
      }),
  );

  it.effect("keeps usage limits while the Cursor API is failing or hanging", () =>
    Effect.gen(function* () {
      let api: "ok" | "unavailable" | "hanging" = "ok";
      const hungReads = yield* Queue.unbounded<void>();
      const client = HttpClient.make((request) => {
        const respond = (body: unknown, status = 200) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
        if (request.url.endsWith("/auth/exchange_user_api_key"))
          return respond({ accessToken: "usage-token" });
        if (request.url.endsWith("/GetCurrentPeriodUsage"))
          return respond({ planUsage: { totalPercentUsed: 40 } });
        if (api === "unavailable") return respond({ error: { message: "Unavailable" } }, 503);
        if (!request.url.endsWith("/v1/me"))
          return respond({ items: [{ id: "auto", displayName: "Auto" }] });
        return api === "hanging"
          ? Queue.offer(hungReads, undefined).pipe(Effect.andThen(Effect.never))
          : respond({
              apiKeyName: "T3 Code",
              createdAt: "2026-01-01T00:00:00.000Z",
              userEmail: "cursor@example.com",
            });
      });
      const instance = yield* CursorDriver.create({
        instanceId: ProviderInstanceId.make("cursor-kept-limits"),
        displayName: "Grok Build",
        enabled: true,
        environment: [{ name: "CURSOR_API_KEY", value: "kept-limits-key", sensitive: true }],
        config: CursorDriver.defaultConfig(),
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      // The startup check queues behind the first refresh; a forked one queues behind both.
      yield* instance.snapshot.refresh;
      const ready = yield* Fiber.join(yield* Effect.forkChild(instance.snapshot.refresh));
      expect(ready.status).toBe("ready");
      expect(ready.usageLimits?.windows).toHaveLength(1);
      const kept = {
        status: "error",
        auth: { status: "unknown", email: "cursor@example.com" },
        usageLimits: ready.usageLimits,
      };

      api = "unavailable";
      expect(yield* instance.snapshot.refresh).toMatchObject(kept);

      api = "hanging";
      const timedOut = yield* Effect.forkChild(instance.snapshot.refresh);
      for (let read = 0; read < 2; read++) {
        yield* Queue.take(hungReads);
        yield* TestClock.adjust("15 seconds");
      }
      expect(yield* Fiber.join(timedOut)).toMatchObject(kept);
    }),
  );

  it.effect("keeps the SDK session open after a turn start's own scope ends", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("cursor-turn-start-scope");
      let closed = 0;
      let openedWith: Record<string, string> = {};
      const instance = yield* CursorDriver.create({
        instanceId,
        displayName: "Grok Build",
        enabled: true,
        environment: [
          { name: "CURSOR_API_KEY", value: "turn-start-scope-key", sensitive: true },
          { name: "T3_ENV_PROBE", value: "hello", sensitive: false },
        ],
        config: CursorDriver.defaultConfig(),
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (request) => {
            openedWith = ProviderAdapter.runtimePolicyEnvironment({
              environment: request.env ?? {},
            });
            return Effect.succeed({
              agentId: "turn-start-scope-agent",
              listMessages: Effect.succeed([]),
              send: () => Effect.die("This test only opens a session"),
              close: Effect.sync(() => {
                closed += 1;
              }),
            });
          },
        }),
      );
      const threadId = ThreadId.make("cursor-turn-start-scope-thread");
      const modelSelection = { instanceId, model: "auto" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* instance.orchestrationAdapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-turn-start-scope-session"),
        modelSelection,
        runtimePolicy,
      });
      // ProviderTurnStartService.start opens the thread inside a scope that ends once the turn starts.
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy }).pipe(Effect.scoped);
      expect(closed).toBe(0);
      // Only the instance's own variables go to the worker, which adds the host's.
      expect(openedWith).toEqual({ CURSOR_API_KEY: "turn-start-scope-key", T3_ENV_PROBE: "hello" });
    }),
  );

  it.effect("budgets handoffs for the SDK model across catalog refreshes and option changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-window-" });
      const catalog = yield* Deferred.make<Array<SDKModel>>();
      const catalogRequested = yield* Deferred.make<void>();
      let failUser = false;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/v1/me"))
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                failUser
                  ? { error: { message: "Cursor is unreachable" } }
                  : { apiKeyName: "T3 Code", createdAt: "2026-01-01T00:00:00.000Z" },
                { status: failUser ? 503 : 200 },
              ),
            );
          yield* Deferred.succeed(catalogRequested, undefined);
          const models = yield* Deferred.await(catalog);
          return HttpClientResponse.fromWeb(request, Response.json({ items: models }));
        }),
      );
      const instanceId = ProviderInstanceId.make("cursor-catalog-window");
      const openedModels: Array<AgentOptions["model"]> = [];
      const sentModels: Array<AgentOptions["model"]> = [];
      const instance = yield* CursorDriver.create({
        instanceId,
        displayName: "Grok Build",
        enabled: true,
        environment: [{ name: "CURSOR_API_KEY", value: "catalog-window-key", sensitive: true }],
        config: CursorDriver.defaultConfig(),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (request) =>
            Effect.sync(() => {
              openedModels.push(request.options.model);
              return {
                agentId: "native-cursor-window",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) =>
                  Effect.sync(() => {
                    sentModels.push(input.options?.model);
                    const runId = `native-cursor-window-run-${sentModels.length}`;
                    return {
                      agentId: "native-cursor-window",
                      runId,
                      cancel: Effect.void,
                      wait: Effect.succeed({
                        id: runId,
                        requestId: runId,
                        status: "finished" as const,
                        model: { id: "claude-opus-5-5" },
                        durationMs: 1,
                      }),
                    };
                  }),
              };
            }),
        }),
      );
      const selection = (contextWindow?: string) => ({
        instanceId,
        model: "claude-opus-5-5",
        ...(contextWindow === undefined
          ? {}
          : { options: [{ id: "contextWindow", value: contextWindow }] }),
      });
      const threadId = ThreadId.make("cursor-catalog-window-thread");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const runtime = yield* instance.orchestrationAdapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-catalog-window-session"),
        modelSelection: selection("1m"),
        runtimePolicy,
      });
      const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkScoped);
      yield* Deferred.await(catalogRequested);
      expect(runtime.getModelContextWindow?.(selection())).toBeUndefined();
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selection("1m"),
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const startTurn = Effect.fnUntraced(function* (contextWindow?: string) {
        const modelSelection = selection(contextWindow);
        const ordinal = sentModels.length + 1;
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make(`cursor-window-run-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`cursor-window-attempt-${ordinal}`),
          rootNodeId: NodeId.make(`cursor-window-root-${ordinal}`),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-window-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor context window",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make(`cursor-window-message-${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: "Continue.",
            attachments: [],
          },
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        const window = runtime.getModelContextWindow?.(modelSelection);
        return {
          model: sentModels.at(-1),
          window,
          allowance: handoffBudget({
            tokenCap: DEFAULT_HANDOFF_TOKEN_CAP,
            userText: "Continue.",
            attachments: [],
            providerThread,
            nativeContextEstimate: 400_000,
            modelContextWindow: window,
          }),
        };
      });
      const beforeCatalog = yield* startTurn("1m");
      yield* Deferred.succeed(catalog, [
        {
          id: "claude-opus-5-5",
          displayName: "Claude Opus 5.5",
          parameters: [
            {
              id: "context",
              displayName: "Context",
              values: [{ value: "300k" }, { value: "1m" }],
            },
          ],
          variants: [
            {
              displayName: "Claude Opus 5.5",
              isDefault: true,
              params: [{ id: "context", value: "1m" }],
            },
          ],
        },
      ]);
      expect((yield* Fiber.join(refresh)).status).toBe("ready");
      const catalogDefault = yield* startTurn();
      const explicitWindow = yield* startTurn("500k");
      const unknownWindow = yield* startTurn("max");
      failUser = true;
      expect((yield* instance.snapshot.refresh).status).toBe("error");
      const retainedDefault = yield* startTurn();

      expect(openedModels).toEqual([
        {
          id: "claude-opus-5-5",
          params: [{ id: "context", value: "1m" }],
        },
      ]);
      expect({
        beforeCatalog,
        catalogDefault,
        explicitWindow,
        unknownWindow,
        retainedDefault,
      }).toEqual({
        beforeCatalog: {
          model: { id: "claude-opus-5-5", params: [{ id: "context", value: "1m" }] },
          window: 1_000_000,
          allowance: 64_000,
        },
        catalogDefault: {
          model: { id: "claude-opus-5-5", params: [{ id: "context", value: "1m" }] },
          window: 1_000_000,
          allowance: 64_000,
        },
        explicitWindow: {
          model: { id: "claude-opus-5-5", params: [{ id: "context", value: "500k" }] },
          window: 500_000,
          allowance: 0,
        },
        unknownWindow: {
          model: { id: "claude-opus-5-5", params: [{ id: "context", value: "max" }] },
          window: undefined,
          allowance: 0,
        },
        retainedDefault: catalogDefault,
      });
    }),
  );
});
