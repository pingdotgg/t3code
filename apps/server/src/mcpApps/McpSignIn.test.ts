import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  type ResolvedMcpServer,
  McpServerName,
} from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import { agentTools } from "../mcp/resolveAgentTools.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project-sign-in");
const threadId = ThreadId.make("thread-a");
const otherThreadId = ThreadId.make("thread-b");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: claude, model: "claude-sonnet-4-6" };
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };

const makeSessionAdapter = (options: {
  readonly mcpSignIn?: ProviderAdapter.ProviderAdapterMcpSignIn;
  readonly onRelease?: (providerSessionId: ProviderSessionId) => void;
}): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: claude,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (openInput) =>
    Effect.gen(function* () {
      if (options.onRelease !== undefined) {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => options.onRelease!(openInput.providerSessionId)),
        );
      }
      const unsupported = () => Effect.die("unused in McpSignIn.test");
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: claude,
        driver,
        providerSessionId: openInput.providerSessionId,
        providerSession: {
          id: openInput.providerSessionId,
          driver,
          providerInstanceId: claude,
          status: "ready",
          cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
          model: openInput.modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: unsupported,
        resumeThread: unsupported,
        startTurn: unsupported,
        steerTurn: unsupported,
        interruptTurn: unsupported,
        respondToRuntimeRequest: unsupported,
        readThreadSnapshot: unsupported,
        rollbackThread: unsupported,
        forkThread: unsupported,
        ...(options.mcpSignIn === undefined ? {} : { mcpSignIn: options.mcpSignIn }),
      };
      return runtime;
    }),
});

const seedThread = Effect.fn("seedSignInThread")(function* (options: {
  readonly id: ThreadId;
  readonly providerThreadId?: ProviderThreadId;
  readonly providerSessionId?: ProviderSessionId;
  readonly activeRun?: "starting" | "running";
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make(`seed:thread:${options.id}`),
    type: "thread.created",
    threadId: options.id,
    occurredAt: now,
    payload: {
      id: options.id,
      projectId,
      title: options.id,
      providerInstanceId: claude,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      activeProviderThreadId: options.providerThreadId ?? null,
      lineage: { rootThreadId: options.id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  if (options.providerThreadId !== undefined) {
    yield* projections.apply({
      id: EventId.make(`seed:provider-thread:${options.id}`),
      type: "provider-thread.updated",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: options.providerThreadId,
        driver,
        providerInstanceId: claude,
        providerSessionId: options.providerSessionId ?? null,
        appThreadId: options.id,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: `native:${options.id}`, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  if (options.activeRun !== undefined) {
    const runId = RunId.make(`run:${options.id}`);
    const rootNodeId = NodeId.make(`node:${options.id}`);
    const attemptId = RunAttemptId.make(`attempt:${options.id}`);
    const turnId = ProviderTurnId.make(`turn:${options.id}`);
    yield* projections.apply({
      id: EventId.make(`seed:run:${options.id}`),
      type: "run.created",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: runId,
        threadId: options.id,
        ordinal: 1,
        providerInstanceId: claude,
        modelSelection,
        providerThreadId: options.providerThreadId ?? null,
        userMessageId: MessageId.make(`msg:${options.id}`),
        rootNodeId,
        activeAttemptId: attemptId,
        status: options.activeRun,
        requestedAt: now,
        startedAt: options.activeRun === "running" ? now : null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`seed:node:${options.id}`),
      type: "node.updated",
      threadId: options.id,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId: options.id,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId: options.providerThreadId ?? null,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
  }
});

/** A finished subagent of `threadId` whose provider thread can't be decoded. */
const seedUnreadableSubagent = Effect.fn("seedUnreadableSubagent")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const childThreadId = ThreadId.make("thread-subagent");
  const childProviderThreadId = ProviderThreadId.make("provider-thread-subagent");
  yield* seedThread({ id: childThreadId, providerThreadId: childProviderThreadId });
  yield* projections.apply({
    id: EventId.make("seed:subagent"),
    type: "subagent.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: NodeId.make("node:subagent"),
      threadId,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: claude,
      providerThreadId: childProviderThreadId,
      childThreadId,
      nativeTaskRef: null,
      prompt: "Child work",
      title: null,
      model: null,
      status: "completed",
      result: "Done",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  });
  yield* sql`UPDATE orchestration_v2_projection_provider_threads
    SET payload_json = '{"pendingBackgroundTasks":[{}]}' WHERE provider_thread_id = ${childProviderThreadId}`;
  // The thread does see it: reading all of its provider threads fails.
  yield* Effect.flip(projections.getThreadRecords(threadId, ["providerThreads"]));
});

const gatewayOffPolicy = {
  organization: "Acme",
  lockedSettings: [],
  limits: { mcpGateway: false },
};

const withHarness = <A, E>(
  options: {
    readonly enabled: boolean;
    /** T3's discovery finds no OAuth sign-in for the server. */
    readonly t3CantSignIn?: boolean;
    /** T3 refused where the server sends its sign-in. */
    readonly untrusted?: boolean;
    /** Fails the second T3 start attempt as untrusted to exercise retry overlap. */
    readonly untrustedAfterFirst?: boolean;
    /** Settings no longer have the server the route was recorded for. */
    readonly removed?: boolean;
    /** The thread's session already reaches the server through the gateway. */
    readonly routed?: boolean;
    /** The server was added after the session was prepared, so it has no route yet. */
    readonly unrouted?: boolean;
    /** The provider can't connect a server again in its live session. */
    readonly noReconnect?: boolean;
    /** Another thread still works on the shared provider session. */
    readonly othersWorking?: boolean;
    /** Other threads, each with an idle session of its own offered `logs` at one address. */
    readonly otherSessionsAt?: ReadonlyArray<string>;
    /** The other thread whose agent left a dev server running. */
    readonly listening?: ThreadId;
    /** How a live session connects the server again, for the signing thread or the other one. */
    readonly reconnect?: (own: boolean) => Effect.Effect<void, ProviderMcpSignInError>;
    /** The thread has a finished subagent whose provider thread can't be decoded. */
    readonly unreadableSubagent?: boolean;
    /** The thread's own next turn is starting and has not marked the session busy yet. */
    readonly turnStarting?: boolean;
  },
  body: (input: {
    readonly service: McpSignIn.McpSignIn["Service"];
    readonly calls: {
      readonly t3Completed: Array<string>;
      readonly native: Array<string>;
      readonly released: () => number;
      /** Provider threads whose live session connected the server again. */
      readonly reconnected: Array<string>;
      readonly releasedSessions: Array<ProviderSessionId>;
      /** The last of the other sessions was released. They are handled in order. */
      readonly lastReleased: Deferred.Deferred<void>;
      readonly bothReconnected: Deferred.Deferred<void>;
    };
  }) => Effect.Effect<A, E>,
) => {
  let startCount = 0;
  let holdsToken = options.routed === true;
  const otherSessions = (options.otherSessionsAt ?? []).map((url, index) => ({
    url,
    threadId: index === 0 ? otherThreadId : ThreadId.make(`${otherThreadId}-${index}`),
    providerThreadId: ProviderThreadId.make(`provider-thread-b-${index}`),
    providerSessionId: ProviderSessionId.make(`provider-session-b-${index}`),
  }));
  const calls = {
    t3Completed: [] as Array<string>,
    native: [] as Array<string>,
    released: () => calls.releasedSessions.length,
    reconnected: [] as Array<string>,
    releasedSessions: [] as Array<ProviderSessionId>,
    lastReleased: Deferred.makeUnsafe<void>(),
    bothReconnected: Deferred.makeUnsafe<void>(),
  };
  const mcpSignIn: ProviderAdapter.ProviderAdapterMcpSignIn = {
    start: () =>
      Effect.sync(() => {
        calls.native.push("start");
        return { authorizationUrl: "https://agent.example/authorize" };
      }),
    complete: () => Effect.sync(() => void calls.native.push("complete")),
    ...(options.noReconnect
      ? {}
      : {
          reconnect: ({ providerThread }) =>
            Effect.suspend(() => {
              calls.reconnected.push(providerThread.id);
              if (calls.reconnected.length === 2) {
                Deferred.doneUnsafe(calls.bothReconnected, Effect.void);
              }
              return options.reconnect?.(providerThread.id === providerThreadId) ?? Effect.void;
            }),
        }),
  };
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.ServerSettingsService.layerTest(
    {
      providerInstances: { [claude]: { driver, enabled: true } },
      mcpServers: options.removed
        ? {}
        : {
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          },
    },
    options.enabled ? undefined : gatewayOffPolicy,
  );
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-sign-in" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeSessionAdapter({
        mcpSignIn,
        onRelease: (id) => {
          calls.releasedSessions.push(id);
          if (id === otherSessions.at(-1)?.providerSessionId) {
            Deferred.doneUnsafe(calls.lastReleased, Effect.void);
          }
        },
      }),
    ]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      settings: { providerInstances: { [claude]: { driver, enabled: true } } },
    },
  ).pipe(
    Layer.provide(
      PortScanner.layerTestWith({
        hasAgentServerForThreads: (threads) =>
          Effect.succeed(options.listening !== undefined && threads.has(options.listening)),
      }),
    ),
  );
  const layerOAuth = Layer.succeed(
    McpClientOAuth.McpClientOAuth,
    McpClientOAuth.McpClientOAuth.of({
      start: (server) => {
        startCount += 1;
        const untrusted = options.untrusted || (options.untrustedAfterFirst && startCount > 1);
        return options.t3CantSignIn || untrusted
          ? Effect.fail(
              new McpClientOAuth.McpClientOAuthError({
                server: server.name,
                detail: untrusted
                  ? "logs sends its sign-in to a server it doesn't trust."
                  : "logs doesn't offer an OAuth sign-in.",
                ...(untrusted ? { untrusted: true } : {}),
              }),
            )
          : Effect.succeed({ authorizationUrl: "https://logs.example/authorize" });
      },
      complete: (_server, callbackUrl) =>
        Effect.sync(() => {
          holdsToken = true;
          calls.t3Completed.push(callbackUrl);
        }),
      status: () => Effect.succeed("signedOut"),
      accessToken: () => Effect.undefined,
      holdsToken: (server) =>
        Effect.sync(() => {
          if (server.transport.type !== "http") return false;
          // A server at any other address has a sign-in of its own.
          return holdsToken || server.transport.url !== "https://logs.example/mcp";
        }),
      signOut: () => Effect.void,
    }),
  );
  const layerGateway = McpGateway.layer.pipe(Layer.provide(layerOAuth));
  const layerNotices = Layer.fresh(McpSignInNotices.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerSettings,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ),
    ),
  );
  const layerSignIn = Layer.fresh(McpSignIn.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        McpProviderSessions.layer,
        layerNotices,
        layerGateway,
        layerOAuth,
        layerSettings,
        layerCore,
      ),
    ),
  );
  const layerAll = Layer.mergeAll(layerDb, layerCore, layerGateway, layerSignIn);
  return Effect.gen(function* () {
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const gateway = yield* McpGateway.McpGateway;
    yield* seedThread({
      id: threadId,
      providerThreadId,
      providerSessionId,
      ...(options.turnStarting ? { activeRun: "starting" as const } : {}),
    });
    yield* providerSessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    if (options.othersWorking) {
      yield* seedThread({ id: otherThreadId, activeRun: "running" });
      yield* providerSessions.open({
        threadId: otherThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
    }
    if (options.unrouted !== true) {
      yield* gateway.route({
        enabled: true,
        providerInstanceId: claude,
        threadId,
        credentialId: "cred-a",
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer test",
        tools: agentTools(
          [
            {
              name: McpServerName.make("logs"),
              transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
            },
          ],
          [],
          [],
        ),
      });
    }
    for (const other of otherSessions) {
      yield* seedThread({
        id: other.threadId,
        providerThreadId: other.providerThreadId,
        providerSessionId: other.providerSessionId,
      });
      yield* providerSessions.open({
        threadId: other.threadId,
        providerSessionId: other.providerSessionId,
        modelSelection,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
      yield* gateway.route({
        enabled: true,
        providerInstanceId: claude,
        threadId: other.threadId,
        credentialId: `cred-${other.threadId}`,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer test",
        tools: agentTools(
          [
            {
              name: McpServerName.make("logs"),
              transport: { type: "http", url: other.url, headers: [] },
            },
          ],
          [],
          [],
        ),
      });
    }
    if (options.unreadableSubagent) yield* seedUnreadableSubagent();
    const service = yield* McpSignIn.McpSignIn;
    return yield* body({ service, calls });
  }).pipe(Effect.provide(layerAll));
};

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

const logsAt = (url: string) => ({
  name: McpServerName.make("logs"),
  transport: { type: "http" as const, url, headers: [] },
});

/** The thread's session was offered `server`, from its own project if given, and couldn't use it. */
const reportSignInNeeded = Effect.fn("reportSignInNeeded")(function* (
  mcpSessions: McpProviderSessions.McpProviderSessions["Service"],
  id: ThreadId,
  server: ResolvedMcpServer,
  ownProject?: ProjectId,
) {
  yield* mcpSessions.set({
    environmentId: EnvironmentId.make("env-test"),
    threadId: id,
    providerSessionId: `session-${id}`,
    providerInstanceId: claude,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
    tools: { servers: [server], disabledSkills: [], fingerprint: `fp-${id}` },
    ...(ownProject === undefined
      ? {}
      : { mcpProject: { id: ownProject, servers: new Set([server.name]) } }),
  });
  yield* mcpSessions.reportStartup(id, claude, server.name, {
    canDisable: false,
    signIn: {
      threadId: id,
      providerThreadId:
        id === threadId ? providerThreadId : ProviderThreadId.make(`provider-${id}`),
    },
  });
});

it.effect("signs a gateway server in through T3, then reopens the idle agent through it", () =>
  Effect.gen(function* () {
    // Routed when the session started, or added after it and so not routed yet.
    for (const unrouted of [false, true]) {
      yield* withHarness({ enabled: true, unrouted }, ({ service, calls }) =>
        Effect.gen(function* () {
          const started = yield* service.start(input);
          assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
          yield* service.complete({ ...input, callbackUrl });
          assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
          assert.deepStrictEqual(calls.native, []);
          assert.strictEqual(calls.released(), 1);
        }),
      );
    }
  }),
);

it.effect("reopens other threads' idle sessions the T3 sign-in also serves", () =>
  withHarness(
    {
      enabled: true,
      noReconnect: true,
      // The first has the same name at another address, signed in on its own. The second's agent
      // left a dev server running, which closing its session would stop.
      otherSessionsAt: [
        "https://project.example/mcp",
        "https://logs.example/mcp",
        "https://logs.example/mcp",
      ],
      listening: ThreadId.make(`${otherThreadId}-1`),
    },
    ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* service.complete({ ...input, callbackUrl });
        // The others connect in the background, in order.
        yield* Deferred.await(calls.lastReleased);
        assert.deepStrictEqual(calls.releasedSessions, [providerSessionId, "provider-session-b-2"]);
      }),
  ),
);

it.effect("another thread's session never holds up or loses a T3 sign-in", () =>
  Effect.gen(function* () {
    const options = { enabled: true, routed: true, otherSessionsAt: ["https://logs.example/mcp"] };
    // The other session never answers.
    yield* withHarness(
      { ...options, reconnect: (own) => (own ? Effect.void : Effect.never) },
      ({ service, calls }) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* service.complete({ ...input, callbackUrl });
          assert.strictEqual(calls.reconnected[0], providerThreadId);
        }),
    );
    // This thread's session can't reconnect; the other still does.
    yield* withHarness(
      {
        ...options,
        reconnect: (own) =>
          own
            ? Effect.fail(new ProviderMcpSignInError({ server: "logs", detail: "No reconnect." }))
            : Effect.void,
      },
      ({ service, calls }) =>
        Effect.gen(function* () {
          yield* service.start(input);
          const error = yield* Effect.flip(service.complete({ ...input, callbackUrl }));
          assert.strictEqual(error.detail, "No reconnect.");
          yield* Deferred.await(calls.bothReconnected);
          assert.deepStrictEqual(calls.reconnected, [providerThreadId, "provider-thread-b-0"]);
        }),
    );
  }),
);

it.effect(
  "keeps the agent's own sign-in when the gateway is off or T3 can't sign the server in",
  () =>
    Effect.gen(function* () {
      for (const options of [{ enabled: false }, { enabled: true, t3CantSignIn: true }]) {
        yield* withHarness(options, ({ service, calls }) =>
          Effect.gen(function* () {
            const started = yield* service.start(input);
            assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
            yield* service.complete({ ...input, callbackUrl });
            assert.deepStrictEqual(calls.native, ["start", "complete"]);
            assert.deepStrictEqual(calls.t3Completed, []);
            assert.strictEqual(calls.released(), 0);
          }),
        );
      }
    }),
);

it.effect("finishes a sign-in only with the owner that started it", () =>
  // Without an active start, a pasted address goes to neither T3's OAuth nor the agent.
  withHarness({ enabled: true }, ({ service, calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.complete({ ...input, callbackUrl }));
      assert.strictEqual(error.detail, "Start the sign-in to logs again.");
      assert.deepStrictEqual(calls.t3Completed, []);
      assert.deepStrictEqual(calls.native, []);
    }),
  ),
);

it.effect("keeps the active T3 sign-in owner when a second start fails", () =>
  withHarness({ enabled: true, untrustedAfterFirst: true }, ({ service, calls }) =>
    Effect.gen(function* () {
      yield* service.start(input);
      const retryError = yield* Effect.flip(service.start(input));
      assert.include(retryError.detail, "doesn't trust");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
      assert.deepStrictEqual(calls.native, []);
    }),
  ),
);

it.effect("never falls back to the agent when T3 refused to trust the sign-in server", () =>
  withHarness({ enabled: true, untrusted: true }, ({ service, calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.start(input));
      assert.include(error.detail, "doesn't trust");
      assert.deepStrictEqual(calls.native, []);
    }),
  ),
);

it.effect("checks the server against current settings, and spares a session already routed", () =>
  Effect.gen(function* () {
    // Removed since the route was recorded: T3 no longer signs it in; the agent's own card does.
    yield* withHarness({ enabled: true, removed: true }, ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start(input);
        assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
      }),
    );

    // A lost grant on a routed server: the same live session connects it again.
    yield* withHarness({ enabled: true, routed: true }, ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* service.complete({ ...input, callbackUrl });
        assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
        assert.deepStrictEqual(calls.reconnected, [providerThreadId]);
        assert.strictEqual(calls.released(), 0);
      }),
    );

    // A provider that can't reconnect in place reopens the session instead.
    yield* withHarness({ enabled: true, routed: true, noReconnect: true }, ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* service.complete({ ...input, callbackUrl });
        assert.strictEqual(calls.released(), 1);
      }),
    );
  }),
);

it.effect.each([{ othersWorking: true }, { turnStarting: true }])(
  "keeps a provider session a turn still needs (%o)",
  (options) =>
    withHarness({ enabled: true, ...options }, ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* service.complete({ ...input, callbackUrl });
        assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
        assert.strictEqual(calls.released(), 0);
      }),
    ),
);

it.effect("signs in reading only the card's provider thread, not those of other subagents", () => {
  const logs: Array<unknown> = [];
  const logger = Logger.make(({ message }) => void logs.push(message));
  return Effect.gen(function* () {
    for (const options of [{ enabled: false }, { enabled: true, t3CantSignIn: true }]) {
      yield* withHarness({ ...options, unreadableSubagent: true }, ({ service, calls }) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* service.complete({ ...input, callbackUrl });
          assert.deepStrictEqual(calls.native, ["start", "complete"]);
        }),
      );
    }

    const routed = { enabled: true, routed: true, unreadableSubagent: true };
    yield* withHarness(routed, ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.start(input);
        yield* service.complete({ ...input, callbackUrl });
        assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
        assert.deepStrictEqual(calls.reconnected, [providerThreadId]);
      }),
    );

    // A failed reopen doesn't fail the sign-in, so it only shows in the log.
    for (const options of [{ noReconnect: true }, { unrouted: true }]) {
      yield* withHarness({ ...routed, ...options }, ({ service, calls }) =>
        Effect.gen(function* () {
          yield* service.start(input);
          yield* service.complete({ ...input, callbackUrl });
          assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
        }),
      );
    }
    assert.notInclude(logs.flat(), "mcp-sign-in.reopen-failed");
  }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});

/** Settings → Tools: the environment's servers, with an OAuth double that remembers sign-ins. */
const withToolsHarness = <A, E, R = never>(
  enabled: boolean,
  options: {
    readonly signOutFails?: boolean;
    readonly extraServers?: Readonly<Record<string, McpServerConfig>>;
    readonly projectSettingsOverrides?: NonNullable<
      Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0]
    >["projectSettingsOverrides"];
  },
  body: (input: {
    readonly service: McpSignIn.McpSignIn["Service"];
    readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
    readonly calls: {
      readonly serverChanged: Array<string>;
      readonly signedOut: Array<ResolvedMcpServer>;
    };
    readonly readNotices: Effect.Effect<ReadonlyArray<string>>;
  }) => Effect.Effect<A, E, R>,
) => {
  // `old` is switched off in settings but still holds T3's sign-in.
  // Grants by server name and configured client, as the real store matches them.
  const grantOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : ""}`;
  const signedIn = new Set<string>(["old\n"]);
  const calls = {
    serverChanged: [] as Array<string>,
    signedOut: [] as Array<ResolvedMcpServer>,
  };
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.ServerSettingsService.layerTest(
    {
      providerInstances: { [claude]: { driver, enabled: true } },
      ...(options.projectSettingsOverrides === undefined
        ? {}
        : { projectSettingsOverrides: options.projectSettingsOverrides }),
      mcpServers: {
        logs: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://logs.example/mcp",
            headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
            oauth: {
              clientId: "client",
              clientSecret: { value: "client-secret", sensitive: true },
            },
          },
        },
        docs: {
          enabled: true,
          transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
        },
        old: {
          enabled: false,
          transport: { type: "http", url: "https://old.example/mcp", headers: [] },
        },
        plain: {
          enabled: true,
          transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
        },
        ...options.extraServers,
        files: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "files-mcp",
            args: [],
            env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
          },
        },
      },
    },
    enabled ? undefined : gatewayOffPolicy,
  );
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-sign-in-tools" },
    ProviderAdapterRegistry.layerFromAdapters([makeSessionAdapter({})]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      settings: { providerInstances: { [claude]: { driver, enabled: true } } },
    },
  );
  const layerOAuth = Layer.succeed(
    McpClientOAuth.McpClientOAuth,
    McpClientOAuth.McpClientOAuth.of({
      // `old`'s token endpoint is down: its status can't be read, but the grant is kept.
      status: (server) =>
        Effect.succeed(
          server.name === "docs" || server.name === "old"
            ? undefined
            : signedIn.has(grantOf(server))
              ? ("signedIn" as const)
              : ("signedOut" as const),
        ),
      accessToken: () => Effect.undefined,
      holdsToken: (server) => Effect.succeed(signedIn.has(grantOf(server))),
      start: () => Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
      complete: (server) => Effect.sync(() => void signedIn.add(grantOf(server))),
      signOut: (server) =>
        options.signOutFails
          ? Effect.fail(
              new McpClientOAuth.McpClientOAuthError({
                server: server.name,
                detail: `Couldn't sign out of ${server.name}.`,
              }),
            )
          : Effect.sync(() => {
              calls.signedOut.push(server);
              signedIn.delete(grantOf(server));
            }),
    }),
  );
  const layerRealGateway = McpGateway.layer.pipe(Layer.provide(layerOAuth));
  const layerGateway = Layer.effect(
    McpGateway.McpGateway,
    Effect.map(McpGateway.McpGateway, (real) =>
      McpGateway.McpGateway.of({
        ...real,
        serverChanged: (name) =>
          Effect.sync(() => void calls.serverChanged.push(name)).pipe(
            Effect.andThen(real.serverChanged(name)),
          ),
      }),
    ),
  ).pipe(Layer.provide(layerRealGateway));
  const layerNotices = Layer.fresh(McpSignInNotices.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCore,
        layerSettings,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ),
    ),
  );
  const layerSessions = McpProviderSessions.layer;
  const layerSignIn = Layer.fresh(McpSignIn.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSessions,
        layerNotices,
        layerGateway,
        layerOAuth,
        layerSettings,
        layerCore,
      ),
    ),
  );
  const layerAll = Layer.mergeAll(layerCore, layerSessions, layerSignIn);
  return Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* seedThread({ id: threadId, providerThreadId, activeRun: "running" });
    const service = yield* McpSignIn.McpSignIn;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const readNotices = projections
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["system_notice"] })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.mcpSignIn !== undefined
              ? [`${item.mcpSignIn.server}${item.mcpSignIn.requested ? " (requested)" : ""}`]
              : [],
          ),
        ),
        Effect.orDie,
      );
    return yield* body({ service, mcpSessions, calls, readNotices });
  }).pipe(Effect.provide(layerAll));
};

it.effect("lists the environment's servers for the gateway without a secret", () =>
  withToolsHarness(true, {}, ({ service }) =>
    Effect.gen(function* () {
      const listed = yield* service.gatewayServers({});
      assert.deepStrictEqual(listed, {
        enabled: true,
        servers: [
          { name: "docs", summary: "https://docs.example/mcp", signIn: "no-sign-in" },
          {
            name: "files",
            summary: "files-mcp",
            unavailable: "runs-locally",
            signIn: "no-sign-in",
          },
          { name: "logs", summary: "https://logs.example/mcp", signIn: "signed-out" },
          {
            name: "old",
            summary: "https://old.example/mcp",
            unavailable: "turned-off",
            signIn: "signed-in",
          },
          {
            name: "plain",
            summary: "http://plain.example/mcp",
            unavailable: "insecure-address",
            signIn: "no-sign-in",
          },
        ],
      });
      for (const secret of ["header-secret", "client-secret", "env-secret", "X-Api-Key"]) {
        assert.notInclude(JSON.stringify(listed), secret);
      }
    }),
  ),
);

it.effect("signs a server in and out from Settings, and only while T3 can serve it", () =>
  Effect.gen(function* () {
    const logs = { server: McpServerName.make("logs") };
    yield* withToolsHarness(true, {}, ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.gatewaySignInStart(logs);
        yield* service.gatewaySignInComplete({ ...logs, callbackUrl });
        const signedIn = (yield* service.gatewayServers({})).servers.find((s) => s.name === "logs");
        assert.strictEqual(signedIn?.signIn, "signed-in");

        // Signing out ends open relays, so routed agents ask for a sign-in again.
        yield* service.gatewaySignOut(logs);
        const signedOut = (yield* service.gatewayServers({})).servers.find(
          (s) => s.name === "logs",
        );
        assert.strictEqual(signedOut?.signIn, "signed-out");
        // Only that server's relays end.
        assert.deepStrictEqual(calls.serverChanged, ["logs"]);

        // Nothing to sign in for a command server, plain HTTP off this machine, or with the gateway off.
        for (const name of ["files", "plain"]) {
          const error = yield* Effect.flip(
            service.gatewaySignInStart({ server: McpServerName.make(name) }),
          );
          assert.include(error.detail, "can't sign");
        }
      }),
    );
    yield* withToolsHarness(false, {}, ({ service: off }) =>
      Effect.gen(function* () {
        assert.include((yield* Effect.flip(off.gatewaySignInStart(logs))).detail, "Acme's policy");
        assert.strictEqual(
          (yield* off.gatewayServers({})).servers.find((s) => s.name === "logs")?.unavailable,
          "labs-off",
        );
      }),
    );
  }),
);

it.effect("signs a switched-off server out, and says when signing out fails", () =>
  Effect.gen(function* () {
    const old = { server: McpServerName.make("old") };
    yield* withToolsHarness(true, {}, ({ service }) =>
      Effect.gen(function* () {
        assert.include((yield* Effect.flip(service.gatewaySignInStart(old))).detail, "can't sign");
        yield* service.gatewaySignOut(old);
        const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "old");
        assert.notStrictEqual(listed?.signIn, "signed-in");
      }),
    );
    yield* withToolsHarness(true, { signOutFails: true }, ({ service: failing }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(failing.gatewaySignOut(old));
        assert.include(error.detail, "Couldn't sign out");
      }),
    );
  }),
);

it.effect("asks an agent's thread to sign in to a server it adds, and forgets one it removes", () =>
  withToolsHarness(true, {}, ({ service, calls, readNotices }) =>
    Effect.gen(function* () {
      const name = McpServerName.make("added");
      const added = {
        enabled: true,
        transport: { type: "http" as const, url: "https://added.example/mcp", headers: [] },
      };
      yield* service.saveServer({ threadId, name, config: added });
      // `docs` takes no sign-in, so saving it again asks its thread nothing.
      yield* service.saveServer({
        threadId,
        name: McpServerName.make("docs"),
        config: {
          enabled: true,
          transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
        },
      });
      assert.deepStrictEqual(yield* readNotices, ["added (requested)"]);

      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({ threadId, name, config: null });
      assert.deepStrictEqual(calls.serverChanged, ["added"]);
      // Added back, it starts signed out: no grant outlives its server.
      yield* service.saveServer({ threadId: undefined, name, config: added });
      const readded = (yield* service.gatewayServers({})).servers.find((s) => s.name === "added");
      assert.strictEqual(readded?.signIn, "signed-out");
    }),
  ),
);

it.effect("lists a server's saved address, never one its variables expanded", () =>
  withToolsHarness(
    true,
    {
      extraServers: {
        keyed: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}",
            headers: [],
          },
        },
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const listed = yield* service
          .gatewayServers({})
          .pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_MCP_KEY: "key-secret" }));
        const keyed = listed.servers.find((server) => server.name === "keyed");
        assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}");
        assert.notInclude(JSON.stringify(listed), "key-secret");
      }),
  ),
);

it.effect("lists a project's own servers and signs one in and out from Settings", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-a");
    yield* withToolsHarness(
      true,
      {
        projectSettingsOverrides: {
          [projectId]: {
            mcpServers: {
              // Its own server under a name the environment also uses, and a switch on another.
              logs: {
                enabled: true,
                transport: { type: "http", url: "https://project.example/mcp", headers: [] },
              },
              docs: { enabled: false },
            },
          },
        },
      },
      ({ service }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* service.gatewayServers({ projectId }), {
            enabled: true,
            servers: [
              { name: "logs", summary: "https://project.example/mcp", signIn: "signed-out" },
            ],
            projectId,
          });

          const own = { server: McpServerName.make("logs"), projectId };
          const signIn = (scope: { readonly projectId?: ProjectId }) =>
            service
              .gatewayServers(scope)
              .pipe(Effect.map(({ servers }) => servers.find((s) => s.name === "logs")?.signIn));
          yield* service.gatewaySignInStart(own);
          yield* service.gatewaySignInComplete({ ...own, callbackUrl });
          assert.strictEqual(yield* signIn({ projectId }), "signed-in");
          // The environment's server of that name is another server, with its own sign-in.
          assert.strictEqual(yield* signIn({}), "signed-out");
          yield* service.gatewaySignOut(own);
          assert.strictEqual(yield* signIn({ projectId }), "signed-out");

          // A switch on the environment's server is not a server of the project's to sign in.
          const inherited = { server: McpServerName.make("docs"), projectId };
          assert.include(
            (yield* Effect.flip(service.gatewaySignInStart(inherited))).detail,
            "this project's servers",
          );
        }),
    );
  }),
);

it.effect("removing a project server signs out only its unshared address", () => {
  const project = ProjectId.make("project-a");
  const shared = {
    enabled: true,
    transport: { type: "http" as const, url: "https://old.example/mcp", headers: [] },
  };
  return withToolsHarness(
    true,
    {
      projectSettingsOverrides: {
        [project]: { mcpServers: { old: shared, private: shared } },
      },
    },
    ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.gatewaySignOut({ server: "old", removingFrom: project });
        yield* service.gatewaySignOut({ server: "old", removingFrom: null });
        assert.strictEqual(
          (yield* service.gatewayServers({})).servers.find((s) => s.name === "old")?.signIn,
          "signed-in",
        );
        yield* service.gatewaySignOut({ server: "private", removingFrom: project });
        assert.deepStrictEqual(calls.signedOut, [{ name: "private", transport: shared.transport }]);
      }),
  );
});

it.effect("keeps a sign-in a project's own server at the same address still uses", () => {
  const url = "https://shared.example/mcp";
  const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
  return withToolsHarness(
    true,
    {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: { mcpServers: { shared } },
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const name = McpServerName.make("shared");
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        // Added back, the environment's server finds the project's grant still there.
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-in");
      }),
  );
});

it.effect(
  "keeps a sign-in a project's server shares through a variable naming the same address",
  () => {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    return withToolsHarness(
      true,
      {
        extraServers: { shared },
        projectSettingsOverrides: {
          [ProjectId.make("project-a")]: {
            mcpServers: {
              shared: {
                enabled: true,
                transport: { type: "http", url: "${T3_TEST_SHARED_URL}", headers: [] },
              },
            },
          },
        },
      },
      ({ service }) =>
        Effect.gen(function* () {
          const name = McpServerName.make("shared");
          yield* service.gatewaySignInStart({ server: name });
          yield* service.gatewaySignInComplete({ server: name, callbackUrl });
          yield* service.saveServer({ threadId: undefined, name, config: null });
          yield* service.saveServer({ threadId: undefined, name, config: shared });
          const listed = (yield* service.gatewayServers({})).servers.find(
            (s) => s.name === "shared",
          );
          assert.strictEqual(listed?.signIn, "signed-in");
        }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_SHARED_URL: url })),
    );
  },
);

it.effect("keeps the sign-in when a server's address is saved as the variable naming it", () => {
  const url = "https://named.example/mcp";
  const literal = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
  return withToolsHarness(true, { extraServers: { named: literal } }, ({ service }) =>
    Effect.gen(function* () {
      const name = McpServerName.make("named");
      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({
        threadId: undefined,
        name,
        config: {
          enabled: true,
          transport: { type: "http", url: "${T3_TEST_NAMED_URL}", headers: [] },
        },
      });
      const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "named");
      assert.strictEqual(listed?.signIn, "signed-in");
    }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_NAMED_URL: url })),
  );
});

it.effect("signs out a grant a project's server at the same address can't use", () => {
  const url = "https://shared.example/mcp";
  const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
  return withToolsHarness(
    true,
    {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          mcpServers: {
            // Its own registered client: the environment's automatic grant isn't its to use.
            shared: {
              enabled: true,
              transport: { ...shared.transport, oauth: { clientId: "project-client" } },
            },
          },
        },
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const name = McpServerName.make("shared");
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-out");
      }),
  );
});

it.effect("signing into an environment server from Settings clears its startup failure", () => {
  const logsServer = {
    name: McpServerName.make("logs"),
    transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
  };
  return withToolsHarness(true, {}, ({ service, mcpSessions }) =>
    Effect.gen(function* () {
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-test"),
        threadId,
        providerSessionId: "session-env",
        providerInstanceId: claude,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: false,
        tools: { servers: [logsServer], disabledSkills: [], fingerprint: "fp-env" },
      });
      yield* mcpSessions.reportStartup(threadId, claude, "logs", { canDisable: false });
      assert.strictEqual((yield* mcpSessions.startupFailures).length, 1);

      yield* service.gatewaySignInStart({ server: McpServerName.make("logs") });
      yield* service.gatewaySignInComplete({ server: McpServerName.make("logs"), callbackUrl });

      assert.deepStrictEqual(yield* mcpSessions.startupFailures, []);
    }),
  );
});

it.effect(
  "signing into a project's own server from Settings clears its startup failure and keeps an environment server's failure",
  () => {
    const project = ProjectId.make("project-a");
    const envLogs = {
      name: McpServerName.make("logs"),
      transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
    };
    const projectLogs = {
      name: McpServerName.make("logs"),
      transport: { type: "http" as const, url: "https://project.example/mcp", headers: [] },
    };
    return withToolsHarness(
      true,
      {
        projectSettingsOverrides: {
          [project]: {
            mcpServers: {
              logs: { enabled: true, transport: projectLogs.transport },
            },
          },
        },
      },
      ({ service, mcpSessions }) =>
        Effect.gen(function* () {
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-test"),
            threadId,
            providerSessionId: "session-project",
            providerInstanceId: claude,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: false,
            tools: { servers: [projectLogs], disabledSkills: [], fingerprint: "fp-project" },
            mcpProject: { id: project, servers: new Set(["logs"]) },
          });
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-test"),
            threadId: otherThreadId,
            providerSessionId: "session-env",
            providerInstanceId: claude,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: "Bearer test",
            browserToolsAvailable: false,
            tools: { servers: [envLogs], disabledSkills: [], fingerprint: "fp-env" },
          });
          yield* mcpSessions.reportStartup(threadId, claude, "logs", { canDisable: false });
          yield* mcpSessions.reportStartup(otherThreadId, claude, "logs", { canDisable: false });

          yield* service.gatewaySignInStart({
            server: McpServerName.make("logs"),
            projectId: project,
          });
          yield* service.gatewaySignInComplete({
            server: McpServerName.make("logs"),
            projectId: project,
            callbackUrl,
          });

          assert.deepStrictEqual(
            (yield* mcpSessions.startupFailures).map((failure) => ({
              definedBy: failure.definedBy,
              projectId: failure.projectId,
            })),
            [{ definedBy: "settings", projectId: null }],
          );
        }),
    );
  },
);

it.effect("signing in from one thread clears the failure of every thread the sign-in serves", () =>
  Effect.gen(function* () {
    const elsewhere = ProjectId.make("project-elsewhere");
    const environmentLogs = logsAt("https://logs.example/mcp");
    const projectLogs = logsAt("https://project.example/mcp");
    // The signing thread's project uses the environment's server, then defines its own.
    for (const ownsLogs of [false, true]) {
      const owner = ownsLogs ? projectId : elsewhere;
      yield* withToolsHarness(
        true,
        {
          projectSettingsOverrides: {
            [owner]: { mcpServers: { logs: { enabled: true, transport: projectLogs.transport } } },
          },
        },
        ({ service, mcpSessions }) =>
          Effect.gen(function* () {
            const served = ownsLogs ? projectLogs : environmentLogs;
            const servedOwner = ownsLogs ? owner : undefined;
            yield* reportSignInNeeded(mcpSessions, threadId, served, servedOwner);
            yield* reportSignInNeeded(mcpSessions, otherThreadId, served, servedOwner);
            // It failed for another reason, which no sign-in fixes.
            const failed = ThreadId.make("thread-failed");
            yield* reportSignInNeeded(mcpSessions, failed, served, servedOwner);
            yield* mcpSessions.reportStartup(failed, claude, served.name, { canDisable: false });
            const unserved = ThreadId.make("thread-unserved");
            yield* reportSignInNeeded(
              mcpSessions,
              unserved,
              ownsLogs ? environmentLogs : projectLogs,
              ownsLogs ? undefined : owner,
            );

            yield* service.start(input);
            yield* service.complete({ ...input, callbackUrl });

            // The other failure stays, and the other server of that name still needs its sign-in.
            assert.deepStrictEqual(
              (yield* mcpSessions.startupFailures).map((failure) => [
                failure.projectId,
                failure.signIn?.threadId,
              ]),
              [
                [servedOwner ?? null, undefined],
                [ownsLogs ? null : owner, unserved],
              ],
            );
          }),
      );
    }
  }),
);
