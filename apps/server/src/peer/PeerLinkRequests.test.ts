import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  type ExecutionEnvironmentDescriptor,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type RuntimeMode,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";

// The laptop's agent asks the user to link the box. The laptop is its real
// orchestrator and toolkit; the box is its real descriptor and MCP OAuth on a
// socket. The user's answer goes through PeerLinkRequests, as the card's does.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:laptop");
const runId = RunId.make("run:laptop");
const rootNode = NodeId.make("node:laptop:root");

/** The box needs no tools of its own: linking only signs in to its /mcp. */
const NoTools = Toolkit.make(
  Tool.make("noop", { success: Schema.Struct({}), failure: OrchestratorMcpFailure }),
);
const serveBox = servePeer(
  box,
  McpHttpServer.toolkitRegistration(
    NoTools,
    McpToolAccess.toLayer(NoTools, { noop: McpToolAccess.reads(() => Effect.succeed({})) }),
  ),
);

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-link-requests", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-link-requests", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop",
  thread: {
    threadId,
    providerSessionId: "provider-session:laptop",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** A real orchestrator and links. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  // The orchestrator's own database, apart from the one links are kept in.
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const layerDatabase = Layer.succeedContext(database);
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "peer-link-requests" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    ),
  );
  const layerThreads = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
  const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(PeerLinkRequests.layer),
    Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(layerThreads),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-requests-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    requests: Context.get(here, PeerLinkRequests.PeerLinkRequests),
    threads: Context.get(here, ThreadManagement.ThreadManagementService),
    orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
    sink: Context.get(here, EventSink.EventSinkV2),
    projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
    sql: Context.get(database, SqlClient.SqlClient),
    call: (args: Record<string, unknown>, callScope = scope) =>
      server
        .callTool({ name: "t3_environment_link", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        ),
  };
});
type Laptop = Effect.Success<typeof makeLaptop>;

/** The laptop's thread, mid-turn when its agent asks, in `runtimeMode`. */
const seedThread = (
  a: Laptop,
  runtimeMode: RuntimeMode = "full-access",
  linkOrigin?: { readonly sessionId: string; readonly label: string },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop");
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(linkOrigin === undefined ? {} : { linkOrigin }),
    });
    yield* a.sink.write({
      commandId: CommandId.make("command:seed:laptop"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNode,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: rootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user"),
            rootNodeId: rootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const cardOf = (a: Laptop) =>
  a.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) => projection.turnItems.find((item) => item.type === "link_request")),
    );

/** The open card the agent's call left, as the user's client sees it. */
const pendingCard = (a: Laptop) =>
  Effect.gen(function* () {
    const card = yield* cardOf(a);
    expect(card).toMatchObject({ status: "waiting", linkStatus: "pending" });
    return card as Extract<NonNullable<typeof card>, { readonly type: "link_request" }>;
  });

/** The outcome notifications the thread received: what the agent reads and the user sees. */
const outcomeMessages = (a: Laptop) =>
  a.orchestrator.getThreadProjection(threadId).pipe(
    Effect.map((projection) => ({
      messages: projection.messages.filter((message) => message.notification !== undefined),
      items: projection.turnItems.filter((item) => item.type === "notification"),
    })),
  );

/** The agent's turn ends; the card outlives it. */
const endRun = (a: Laptop, targetRunId = runId) =>
  Effect.gen(function* () {
    const projection = yield* a.orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id === targetRunId)!;
    const now = yield* DateTime.now;
    yield* a.sink.write({
      commandId: CommandId.make(`command:end:${targetRunId}`),
      events: [
        {
          id: EventId.make(`event:end:${targetRunId}`),
          type: "run.updated",
          threadId,
          runId: targetRunId,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: run.startedAt ?? now,
            completedAt: now,
          },
        },
      ],
    });
  });

/** A steer restarts the agent's turn: its run gets a new root node. */
const restartRun = (a: Laptop) =>
  Effect.gen(function* () {
    const projection = yield* a.orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id === runId)!;
    const node = projection.nodes.find((candidate) => candidate.id === rootNode)!;
    const restarted = NodeId.make("node:laptop:root:2");
    const now = yield* DateTime.now;
    yield* a.sink.write({
      commandId: CommandId.make("command:restart-run:laptop"),
      events: [
        {
          id: EventId.make("event:restart-node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: restarted,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...node, id: restarted, rootNodeId: restarted, startedAt: now },
        },
        {
          id: EventId.make("event:restart-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: restarted,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, rootNodeId: restarted },
        },
      ],
    });
  });

/**
 * Every row of every table in the laptop's database, as text, to scan for
 * anything leaked: events, projections, receipts and outbox alike.
 */
const storedText = (a: Laptop) =>
  Effect.gen(function* () {
    const tables = yield* a.sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    `;
    const rows = yield* Effect.forEach(tables, ({ name }) =>
      a.sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${name}"`),
    );
    const text = rows
      .flat()
      .map((row) => JSON.stringify(row))
      .join("\n");
    // The scan saw the card itself, so it read what the thread recorded.
    expect(text).toContain("link_request");
    return text;
  });

const errorOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

/** Runs `effect` a year from now without advancing TestClock through Scheduler's 5s tick loop. */
const afterLinksExpire = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const ahead = Duration.days(365);
    const later = () => clock.currentTimeMillisUnsafe() + Duration.toMillis(ahead);
    const laterNanos = () => clock.currentTimeNanosUnsafe() + Duration.toNanosUnsafe(ahead);
    return yield* effect.pipe(
      Effect.provideService(Clock.Clock, {
        currentTimeMillisUnsafe: later,
        currentTimeMillis: Effect.sync(later),
        currentTimeNanosUnsafe: laterNanos,
        currentTimeNanos: Effect.sync(laterNanos),
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      }),
    );
  });

const withBoth = <A, E, R>(body: (a: Laptop, b: ServedPeer) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      return yield* body(a, b);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

it.effect("a link answer holds only the follow-up that requested it", () =>
  Effect.gen(function* () {
    const a = yield* makeLaptop;
    yield* seedThread(a);
    yield* endRun(a);
    const messageId = MessageId.make("message:request-link");
    yield* a.orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:request-link"),
      threadId,
      messageId,
      text: "Ask me to link a machine.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
    const beforeRequest = yield* a.orchestrator.getThreadProjection(threadId);
    const askingRun = beforeRequest.runs.find((run) => run.userMessageId === messageId)!;
    expect((yield* a.call({})).structuredContent).toMatchObject({ status: "pending" });
    const card = yield* pendingCard(a);
    expect(card.runId).toBe(askingRun.id);
    yield* endRun(a, askingRun.id);
    yield* a.requests.answer({ threadId, turnItemId: card.id, answer: { type: "decline" } });

    const projection = yield* a.orchestrator.getThreadProjection(threadId);
    const wake = ThreadManagement.latestActiveRun(projection)!;
    expect(wake.ordinal).toBeGreaterThan(askingRun.ordinal);
    expect(projection.messages.filter((message) => message.runId === wake.id)).toMatchObject([
      { notification: { outcome: "cancelled" } },
    ]);

    const wait = (targetRunId: RunId) =>
      a.threads.waitForThread({
        projectId: projection.thread.projectId,
        threadId,
        runId: targetRunId,
        untilDelegatedWorkSettled: true,
        timeoutMs: 1_000,
      });
    const earlier = yield* wait(runId).pipe(Effect.forkChild);
    const owner = yield* wait(askingRun.id).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(earlier)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId },
    });
    expect(yield* Fiber.join(owner)).toMatchObject({ timedOut: true });

    yield* endRun(a, wake.id);
    expect(yield* wait(askingRun.id)).toMatchObject({
      timedOut: false,
      resultRun: { id: wake.id },
    });
  }),
);

it.effect("the agent asks without waiting, and the user links the box after its turn ended", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const asked = yield* a.call({
        url: b.url,
        reason: "Run the suite on the box.",
        requestedAccess: "approval-required",
        clientRequestId: "link-box",
      });
      const card = yield* pendingCard(a);
      // The call returns at once: no tool call outlives a provider's timeout.
      expect(asked.isError).toBe(false);
      expect(asked.structuredContent).toEqual({ status: "pending", turnItemId: card.id });
      expect(card).toMatchObject({
        url: b.url,
        reason: "Run the suite on the box.",
        requestedAccess: "approval-required",
      });
      // Anything can answer at an address as the box, so the card names no machine.
      expect(card.environmentId).toBeUndefined();
      expect(card.label).toBeUndefined();
      // The agent waits on the user, so the thread asks for input.
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toMatchObject(
        { kind: "user_input" },
      );

      for (const secretStatus of ["pending", "saved"] as const) {
        yield* a.orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("command:secret-" + secretStatus),
          threadId,
          runId,
          nodeId: rootNode,
          turnItemId: TurnItemId.make("turn-item:snoozed-secret"),
          label: "Credential",
          reason: "Connect",
          secretStatus,
        });
        if (secretStatus === "pending") {
          yield* a.orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("command:snooze-secret"),
            threadId,
            snoozedUntil: "2099-01-01T00:00:00.000Z",
          });
          expect((yield* a.projections.getThread(threadId)).snoozedUntil).not.toBeNull();
        } else {
          expect((yield* a.projections.getThread(threadId)).snoozedUntil).toBeNull();
        }
      }

      // The agent ends its turn; the card stays answerable, and the thread still asks.
      yield* endRun(a);
      expect(yield* cardOf(a)).toMatchObject({ status: "waiting", linkStatus: "pending" });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toMatchObject(
        { kind: "user_input" },
      );
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toMatchObject({ kind: "user_input" });
      expect(
        (yield* a.projections.getAgentAwarenessSnapshot(threadId)).threads[0]
          ?.pendingRuntimeRequest,
      ).toMatchObject({ kind: "user_input" });
      expect(yield* a.projections.getSettlementCandidates(threadId)).toEqual([]);

      // Once the user writes in the thread again, the card stops asking but stays answerable.
      const wroteAt = DateTime.add(card.startedAt!, { seconds: 1 });
      yield* a.sink.write({
        commandId: CommandId.make("command:user-writes:laptop"),
        events: [
          {
            id: EventId.make("event:user-writes"),
            type: "message.updated",
            threadId,
            occurredAt: wroteAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: MessageId.make("message:user-writes"),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Something else",
              attachments: [],
              streaming: false,
              createdAt: wroteAt,
              updatedAt: wroteAt,
            },
          },
        ],
      });
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toBeNull();
      expect(
        (yield* a.projections.getAgentAwarenessSnapshot(threadId)).threads[0]
          ?.pendingRuntimeRequest,
      ).toBeNull();
      expect(
        (yield* a.projections.getSettlementCandidates(threadId)).map((thread) => thread.id),
      ).toEqual([threadId]);
      expect(yield* cardOf(a)).toMatchObject({ status: "waiting", linkStatus: "pending" });

      yield* a.orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("command:snooze-link"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      expect((yield* a.projections.getThread(threadId)).snoozedUntil).not.toBeNull();

      // The user's client mints a code on the box and picks more than the agent suggested.
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer({
        threadId,
        turnItemId: card.id,
        answer: { type: "link", urls: [b.url], access: "auto", pairingCode: pairing.credential },
      });

      expect((yield* a.projections.getThread(threadId)).snoozedUntil).toBeNull();

      const link = yield* a.links.get(box.environmentId);
      expect(Option.getOrUndefined(link)?.access).toBe("auto");
      expect(yield* cardOf(a)).toMatchObject({
        status: "completed",
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
        linkedLabel: "Box",
        linkedAccess: "auto",
      });
      expect((yield* b.linkedSessions).length).toBe(1);

      // The agent hears it as a notification in its thread, not a user message.
      const { messages, items } = yield* outcomeMessages(a);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: "user",
        createdBy: "agent",
        creationSource: "server",
        notification: { outcome: "completed", summary: "Linked Box" },
      });
      expect(messages[0]!.text).toContain(box.environmentId);
      expect(messages[0]!.text).toContain("auto");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ type: "notification", summary: "Linked Box" });

      // The code appears in nothing the thread recorded or the agent received.
      expect(yield* storedText(a)).not.toContain(pairing.credential);

      // A card is answered once.
      const again = yield* a.requests
        .answer({ threadId, turnItemId: card.id, answer: { type: "decline" } })
        .pipe(Effect.flip);
      expect(again.reason).toBe("already_answered");

      // A retry that lost the first result gets the card's outcome, and records nothing.
      const before = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.length;
      const retried = yield* a.call({ url: b.url, clientRequestId: "link-box" });
      expect(retried.structuredContent).toEqual({
        status: "linked",
        environmentId: box.environmentId,
        label: "Box",
        access: "auto",
      });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).turnItems).toHaveLength(before);
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
    }),
  ),
);

it.effect("a declined request links nothing and tells the agent", () =>
  Effect.gen(function* () {
    const a = yield* makeLaptop;
    const url = "https://box.example";
    yield* seedThread(a);
    yield* a.call({ url });
    const card = yield* pendingCard(a);
    yield* a.requests.answer({ threadId, turnItemId: card.id, answer: { type: "decline" } });
    expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
    expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "declined" });
    const { messages } = yield* outcomeMessages(a);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      notification: { outcome: "cancelled", summary: `Declined to link ${url}` },
    });
    expect(messages[0]!.text).toContain("declined");
  }),
);

it.effect("stopping the thread closes its open card, which then takes no answer", () =>
  Effect.gen(function* () {
    const a = yield* makeLaptop;
    const url = "https://box.example";
    yield* seedThread(a);
    yield* a.call({ url });
    const card = yield* pendingCard(a);
    yield* a.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:stop:laptop"),
      threadId,
    });
    expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
    const late = yield* a.requests
      .answer({
        threadId,
        turnItemId: card.id,
        answer: { type: "link", urls: [url], access: "auto", pairingCode: "late-code" },
      })
      .pipe(Effect.flip);
    expect(late.reason).toBe("already_answered");
    expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
    // An answer already linking when Stop landed keeps the card closed and wakes nobody.
    yield* a.orchestrator.dispatch({
      type: "link_request.record",
      commandId: CommandId.make("command:late-answer:laptop"),
      threadId,
      runId,
      nodeId: rootNode,
      turnItemId: card.id,
      url: card.url,
      reason: card.reason,
      linkStatus: "declined",
      wake: {
        messageId: MessageId.make("message:late-answer"),
        text: "The user declined.",
        notification: {
          source: { kind: "background_task" },
          outcome: "cancelled",
          summary: "Declined",
        },
      },
    });
    expect(yield* cardOf(a)).toMatchObject({ status: "cancelled", linkStatus: "cancelled" });
    // The user stopped the thread: nothing wakes the agent.
    expect((yield* outcomeMessages(a)).messages).toHaveLength(0);
  }),
);

it.effect("a steer that restarts the turn leaves its open card answerable", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);
      yield* restartRun(a);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer({
        threadId,
        turnItemId: card.id,
        answer: { type: "link", urls: [b.url], access: "auto", pairingCode: pairing.credential },
      });
      // The card keeps the node it was asked from, and the agent hears the answer.
      expect(yield* cardOf(a)).toMatchObject({
        linkStatus: "linked",
        nodeId: rootNode,
        linkedEnvironmentId: box.environmentId,
      });
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
    }),
  ),
);

it.effect("a rejected pairing code keeps the card pending so the user can retry", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* a.call({ url: b.url });
      const card = yield* pendingCard(a);

      const insufficientScope = yield* b.auth.issuePairingCredential({
        access: "read-only",
        purpose: "peer-link",
      });
      const appApproval = yield* b.auth.issuePairingCredential({ access: "auto" });
      const rejectedCodes = [
        "not-a-real-code",
        insufficientScope.credential,
        appApproval.credential,
      ];

      for (const pairingCode of rejectedCodes) {
        const error = yield* a.requests
          .answer({
            threadId,
            turnItemId: card.id,
            answer: {
              type: "link",
              urls: [b.url],
              access: "auto",
              pairingCode,
            },
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PeerLinkRequestError");
        expect(error.reason).toBe("pairing_code_rejected");
        expect(error.message.length).toBeGreaterThan(0);
        expect(error.message).not.toContain(pairingCode);
        expect(yield* cardOf(a)).toMatchObject({ status: "waiting", linkStatus: "pending" });
        expect((yield* outcomeMessages(a)).messages).toHaveLength(0);
        expect(Option.isNone(yield* a.links.get(box.environmentId))).toBe(true);
      }

      const validPairing = yield* b.auth.issuePairingCredential();
      yield* a.requests.answer({
        threadId,
        turnItemId: card.id,
        answer: {
          type: "link",
          urls: [b.url],
          access: "auto",
          pairingCode: validPairing.credential,
        },
      });
      expect(yield* cardOf(a)).toMatchObject({
        status: "completed",
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
        linkedAccess: "auto",
      });
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
      expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.access).toBe("auto");

      const persisted = yield* storedText(a);
      for (const code of [...rejectedCodes, validPairing.credential]) {
        expect(persisted).not.toContain(code);
      }
    }),
  ),
);

it.effect("an agent below full access may not ask, and no card is shown", () =>
  Effect.gen(function* () {
    const a = yield* makeLaptop;
    yield* seedThread(a, "auto");
    const refused = yield* a.call({ url: "https://box.example" });
    expect(errorOf(refused)).toMatchObject({ code: "capability_denied" });
    expect(yield* cardOf(a)).toBeUndefined();
  }),
);

it.effect("work another environment's link started may not ask, and no card is shown", () =>
  Effect.gen(function* () {
    const a = yield* makeLaptop;
    yield* seedThread(a, "full-access", { sessionId: "session:desk", label: "T3 Code · Desk" });
    const refused = yield* a.call({ url: "https://box.example" });
    expect(errorOf(refused)).toMatchObject({ code: "capability_denied" });
    expect(errorOf(refused).message).toContain("T3 Code · Desk");
    expect(yield* cardOf(a)).toBeUndefined();
  }),
);

it.live(
  "an agent that names no machine leaves the pick to the user, who links one by its addresses",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        const asked = yield* a.call({ reason: "Delegate the build to the vps.", hint: "vps" });
        expect(asked.structuredContent).toMatchObject({ status: "pending" });
        const card = yield* pendingCard(a);
        expect(card).toMatchObject({ reason: "Delegate the build to the vps.", hint: "vps" });
        expect(card.url).toBeUndefined();
        expect(card.environmentId).toBeUndefined();

        // The user picks the box; their client knows a stale address for it first.
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.requests.answer({
          threadId,
          turnItemId: card.id,
          answer: {
            type: "link",
            environmentId: box.environmentId,
            label: "Box",
            urls: ["http://127.0.0.1:9", b.url],
            access: "auto",
            pairingCode: pairing.credential,
          },
        });
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))).toMatchObject({
          urls: [b.url],
          access: "auto",
        });
        expect(yield* cardOf(a)).toMatchObject({
          linkStatus: "linked",
          linkedEnvironmentId: box.environmentId,
        });
        expect((yield* outcomeMessages(a)).messages[0]!.text).toContain("linked Box");
      }),
    ),
);

it.effect("naming a machine that is already linked returns the link at once, with no card", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      const asked = yield* a.call({ environmentId: box.environmentId });
      expect(asked.structuredContent).toEqual({
        status: "linked",
        environmentId: box.environmentId,
        label: "Box",
        access: "auto",
      });
      expect(yield* cardOf(a)).toBeUndefined();

      // Not both: the address could name another machine than the id.
      const both = yield* a.call({ environmentId: box.environmentId, url: b.url });
      expect(errorOf(both)).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("a link that expired goes through the card, so the user can link it again", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      yield* linkTo(a.links, b, "read-only");
      const asked = yield* a.call({ environmentId: box.environmentId }).pipe(afterLinksExpire);
      expect(asked.structuredContent).toMatchObject({ status: "pending" });
      const card = yield* pendingCard(a);

      // Keeping the expired link is no answer: the card fails and says why.
      yield* a.requests
        .answer({
          threadId,
          turnItemId: card.id,
          answer: { type: "use-existing", environmentId: box.environmentId },
        })
        .pipe(afterLinksExpire);
      expect(yield* cardOf(a)).toMatchObject({ linkStatus: "failed" });
      expect((yield* outcomeMessages(a)).messages[0]!.text).toContain("expired");
    }),
  ),
);

it.effect(
  "a card for a machine named by id keeps it, and the user may keep a link it already has",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        yield* a.call({ environmentId: box.environmentId });
        const card = yield* pendingCard(a);
        expect(card.environmentId).toBe(box.environmentId);
        // Linked from Settings meanwhile; the card answers with that link.
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "read-only" });
        yield* a.requests.answer({
          threadId,
          turnItemId: card.id,
          answer: { type: "use-existing", environmentId: box.environmentId },
        });
        expect(yield* cardOf(a)).toMatchObject({
          linkStatus: "linked",
          linkedAccess: "read-only",
        });
        expect((yield* b.linkedSessions).length).toBe(1);
      }),
    ),
);

const linkCards = (a: Laptop) =>
  a.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) =>
        projection.turnItems.flatMap((item) => (item.type === "link_request" ? [item] : [])),
      ),
    );

const ask = (a: Laptop, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const asked = yield* a.call(args);
    const { turnItemId } = asked.structuredContent as { readonly turnItemId: TurnItemId };
    return (yield* linkCards(a)).find((card) => card.id === turnItemId)!;
  });

const linkBox = (a: Laptop, b: ServedPeer, cardId: TurnItemId) =>
  Effect.gen(function* () {
    const pairing = yield* b.auth.issuePairingCredential();
    yield* a.requests.answer({
      threadId,
      turnItemId: cardId,
      answer: {
        type: "link",
        urls: [b.url],
        access: "full-access",
        pairingCode: pairing.credential,
      },
    });
    return pairing.credential;
  });

const recordCard = (
  a: Laptop,
  key: string,
  fields: {
    readonly url?: string;
    readonly environmentId?: typeof box.environmentId;
    readonly hint?: string;
    readonly requestedAccess?: "read-only" | "full-access";
  },
) =>
  Effect.gen(function* () {
    const id = TurnItemId.make(`turn-item:link-request:${key}`);
    yield* a.orchestrator.dispatch({
      type: "link_request.record",
      commandId: CommandId.make(`command:pending:${key}`),
      threadId,
      runId,
      nodeId: rootNode,
      turnItemId: id,
      reason: "",
      linkStatus: "pending",
      ...fields,
    });
    return id;
  });

it.effect("a link ends older cards that asked for the same machine by hint, id or address", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);
      // The agent first asks by the user's word, then again by the box's address.
      const older = yield* ask(a, {
        reason: "Delegate to the box.",
        hint: "Box",
        requestedAccess: "full-access",
        clientRequestId: "by-hint",
      });
      const byId = yield* ask(a, {
        environmentId: box.environmentId,
        requestedAccess: "full-access",
        clientRequestId: "by-id",
      });
      const byAddress = yield* recordCard(a, "by-address", {
        url: b.url,
        requestedAccess: "full-access",
      });
      const newer = yield* ask(a, {
        url: b.url,
        reason: "Delegate to the box.",
        hint: "Box",
        requestedAccess: "full-access",
        clientRequestId: "by-url",
      });
      const credential = yield* linkBox(a, b, newer.id);

      const cards = yield* linkCards(a);
      expect(cards.find((card) => card.id === newer.id)).toMatchObject({
        status: "completed",
        linkStatus: "linked",
        linkedEnvironmentId: box.environmentId,
      });
      // The older card keeps what it asked and ends; it no longer asks the user.
      expect(cards.find((card) => card.id === older.id)).toMatchObject({
        status: "cancelled",
        linkStatus: "cancelled",
        hint: "Box",
        reason: "Delegate to the box.",
        requestedAccess: "full-access",
      });
      for (const id of [byId.id, byAddress]) {
        expect(cards.find((card) => card.id === id)).toMatchObject({ linkStatus: "cancelled" });
      }
      expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      expect(
        ProjectionStore.threadShellFromProjection(
          yield* a.orchestrator.getThreadProjection(threadId),
        ).pendingRuntimeRequest,
      ).toBeNull();
      // The agent hears of the one link it made, and nothing about the card that link ended.
      expect((yield* outcomeMessages(a)).messages).toHaveLength(1);
      expect(yield* storedText(a)).not.toContain(credential);
    }),
  ),
);

const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(
        descriptor,
        McpHttpServer.toolkitRegistration(
          NoTools,
          McpToolAccess.toLayer(NoTools, { noop: McpToolAccess.reads(() => Effect.succeed({})) }),
        ),
      ).pipe(Effect.provideContext(server)),
    ),
  );

const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

const forwardTo = (
  target: ServedPeer,
  request: HttpServerRequest.HttpServerRequest,
  rewriteBody: (body: string) => string = (body) => body,
) =>
  Effect.gen(function* () {
    const contentType = request.headers["content-type"] ?? "application/json";
    const outgoing =
      request.method === "POST"
        ? HttpClientRequest.post(`${target.url}${request.url}`).pipe(
            HttpClientRequest.setBody(HttpBody.text(rewriteBody(yield* request.text), contentType)),
          )
        : HttpClientRequest.get(`${target.url}${request.url}`);
    const response = yield* HttpClient.execute(outgoing).pipe(
      Effect.provide(FetchHttpClient.layer),
    );
    return HttpServerResponse.text(yield* response.text, {
      status: response.status,
      contentType: response.headers["content-type"] ?? "application/json",
    });
  }).pipe(Effect.orDie);

const gateFirstDecision = (target: ServedPeer) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const gated = yield* Ref.make(false);
    const originRef = yield* Ref.make("");
    const url = yield* serveRaw((request) =>
      Effect.gen(function* () {
        if (request.url.startsWith("/oauth/mcp/decision")) {
          if (yield* Ref.modify(gated, (seen) => [!seen, true])) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
        }
        const proxyOrigin = yield* Ref.get(originRef);
        return yield* forwardTo(target, request, (body) =>
          body
            .replaceAll(proxyOrigin, target.url)
            .replaceAll(encodeURIComponent(proxyOrigin), encodeURIComponent(target.url)),
        );
      }),
    );
    yield* Ref.set(originRef, url);
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    return { url, entered, release };
  });

it.effect("non-code link failures still close the card as failed and tell the agent", () =>
  withBoth((a, b) =>
    Effect.gen(function* () {
      yield* seedThread(a);

      // Registration refused by the peer (reason: pairing_rejected without codeRejected).
      const refusingRegistration = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? forwardTo(b, request)
          : Effect.succeed(
              HttpServerResponse.text(
                JSON.stringify({
                  error: "invalid_client_metadata",
                  error_description: "Linked environments are disabled.",
                }),
                { status: 400, contentType: "application/json" },
              ),
            ),
      );
      const regCard = yield* ask(a, { url: refusingRegistration, clientRequestId: "reg-refused" });
      yield* a.requests.answer({
        threadId,
        turnItemId: regCard.id,
        answer: {
          type: "link",
          urls: [refusingRegistration],
          access: "auto",
          pairingCode: "unused-code-1",
        },
      });
      const failedReg = (yield* linkCards(a)).find((card) => card.id === regCard.id);
      expect(failedReg).toMatchObject({ status: "failed", linkStatus: "failed" });
      expect(failedReg?.failure).toContain("Linked environments are disabled.");

      // Non-code OAuth redirect error (invalid_target via mismatched proxy origin) with a valid code.
      const mismatchedOrigin = yield* serveRaw((request) => forwardTo(b, request));
      const validForProxy = yield* b.auth.issuePairingCredential();
      const targetCard = yield* ask(a, {
        url: mismatchedOrigin,
        clientRequestId: "invalid-target",
      });
      yield* a.requests.answer({
        threadId,
        turnItemId: targetCard.id,
        answer: {
          type: "link",
          urls: [mismatchedOrigin],
          access: "auto",
          pairingCode: validForProxy.credential,
        },
      });
      const failedTarget = (yield* linkCards(a)).find((card) => card.id === targetCard.id);
      expect(failedTarget).toMatchObject({ status: "failed", linkStatus: "failed" });
      expect(failedTarget?.failure).toContain("This server only issues tokens for");

      // Unreachable / disallowed plain-http address.
      const lanUrl = "http://192.168.1.20:3773";
      const lanCard = yield* ask(a, { url: lanUrl, clientRequestId: "lan-http" });
      yield* a.requests.answer({
        threadId,
        turnItemId: lanCard.id,
        answer: { type: "link", urls: [lanUrl], access: "auto", pairingCode: "unused-code-2" },
      });
      const failedLan = (yield* linkCards(a)).find((card) => card.id === lanCard.id);
      expect(failedLan).toMatchObject({ status: "failed", linkStatus: "failed" });
      expect(failedLan?.failure).toContain("plain http");

      // Already linked at another address (reason: pairing_rejected without codeRejected).
      yield* linkTo(a.links, b, "auto");
      const moved = yield* serveApart(box);
      const movedCard = yield* ask(a, { url: moved.url, clientRequestId: "moved-box" });
      yield* a.requests.answer({
        threadId,
        turnItemId: movedCard.id,
        answer: {
          type: "link",
          urls: [moved.url],
          access: "auto",
          pairingCode: "unused-code-3",
        },
      });
      const failedMoved = (yield* linkCards(a)).find((card) => card.id === movedCard.id);
      expect(failedMoved).toMatchObject({ status: "failed", linkStatus: "failed" });
      expect(failedMoved?.failure).toContain("already linked at another address");

      const { messages } = yield* outcomeMessages(a);
      expect(messages).toHaveLength(4);
      for (const message of messages) {
        expect(message).toMatchObject({ notification: { outcome: "failed" } });
      }
    }),
  ),
);

it.effect(
  "a rejected pairing code cancels its card silently if a newer matching card linked meanwhile",
  () =>
    withBoth((a, b) =>
      Effect.gen(function* () {
        yield* seedThread(a);
        const gated = yield* gateFirstDecision(b);
        const other = yield* serveApart(descriptorOf("environment-other", "Other"));
        const older = yield* ask(a, {
          url: gated.url,
          requestedAccess: "full-access",
          clientRequestId: "race-older",
        });
        const unrelated = yield* ask(a, {
          url: other.url,
          requestedAccess: "full-access",
          clientRequestId: "race-unrelated",
        });
        const newer = yield* ask(a, {
          url: gated.url,
          requestedAccess: "full-access",
          clientRequestId: "race-newer",
        });

        const olderAttempt = yield* a.requests
          .answer({
            threadId,
            turnItemId: older.id,
            answer: {
              type: "link",
              urls: [gated.url],
              access: "full-access",
              pairingCode: "bad-in-flight-code",
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(gated.entered);

        // Card 2 links while card 1 holds answerLocks, so Orchestrator skips cancelling card 1.
        const valid = yield* b.auth.issuePairingCredential();
        yield* a.requests.answer({
          threadId,
          turnItemId: newer.id,
          answer: {
            type: "link",
            urls: [gated.url],
            access: "full-access",
            pairingCode: valid.credential,
          },
        });
        const midFlight = yield* linkCards(a);
        expect(midFlight.find((card) => card.id === newer.id)).toMatchObject({
          linkStatus: "linked",
        });
        expect(midFlight.find((card) => card.id === older.id)).toMatchObject({
          linkStatus: "pending",
        });

        yield* Deferred.succeed(gated.release, undefined);
        yield* Fiber.join(olderAttempt);

        const settled = yield* linkCards(a);
        expect(settled.find((card) => card.id === older.id)).toMatchObject({
          status: "cancelled",
          linkStatus: "cancelled",
        });
        expect((yield* outcomeMessages(a)).messages).toHaveLength(1);

        // An older card for another machine is not superseded by `newer` and stays retryable.
        const unrelatedError = yield* a.requests
          .answer({
            threadId,
            turnItemId: unrelated.id,
            answer: {
              type: "link",
              urls: [other.url],
              access: "full-access",
              pairingCode: "bad-code-unrelated",
            },
          })
          .pipe(Effect.flip);
        expect(unrelatedError.reason).toBe("pairing_code_rejected");
        expect((yield* linkCards(a)).find((card) => card.id === unrelated.id)).toMatchObject({
          status: "waiting",
          linkStatus: "pending",
        });

        yield* a.requests.answer({
          threadId,
          turnItemId: unrelated.id,
          answer: { type: "decline" },
        });
        expect((yield* a.orchestrator.getThreadShell(threadId))?.pendingRuntimeRequest).toBeNull();
      }),
    ),
);
