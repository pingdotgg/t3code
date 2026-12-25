import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";

import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t2code/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ServerProvider } from "@t2code/contracts/server";
import type { AgentFeedbackMode } from "@t2code/contracts/settings";
import type * as ProviderAdapter from "@t2code/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as Projects from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as Analytics from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { listFeedbackReports } from "./FeedbackList.ts";
import { FEEDBACK_AWAITING_APPROVAL_NOTE, FeedbackInput } from "./FeedbackReport.ts";
import * as Feedback from "./FeedbackService.ts";
import * as Store from "./FeedbackStore.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import { type Project } from "@t2code/contracts/project";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { FeedbackStorageError } from "./FeedbackReport.ts";
import { buildFeedbackTrace } from "./FeedbackTrace.ts";

const threadId = ThreadId.make("thread:feedback");
const forkThreadId = ThreadId.make("thread:fork");
const projectId = ProjectId.make("project:feedback");
const instanceId = ProviderInstanceId.make("work-codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.5" };
const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const at = (ms: number) => DateTime.makeUnsafe(ms);

const makeRun = (
  ordinal: number,
  started: boolean,
  status: OrchestrationV2Run["status"],
): OrchestrationV2Run => ({
  id: RunId.make(`run:${ordinal}`),
  threadId,
  ordinal,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:run:${ordinal}`),
  rootNodeId: NodeId.make(`node:${ordinal}`),
  activeAttemptId: null,
  status,
  requestedAt: at(ordinal * 60_000),
  startedAt: started ? at(ordinal * 60_000) : null,
  completedAt: status === "completed" ? at(ordinal * 60_000) : null,
  checkpointId: null,
  contextHandoffId: null,
});

// Four queued runs after the six started ones: the trace still covers five started turns.
const baseRuns: ReadonlyArray<OrchestrationV2Run> = [1, 2, 3, 4, 5, 6]
  .map((ordinal) => makeRun(ordinal, true, ordinal === 1 ? "running" : "completed"))
  .concat([7, 8, 9, 10].map((ordinal) => makeRun(ordinal, false, "queued")));

const makeBaseTurnItems = (): ReadonlyArray<OrchestrationV2TurnItem> => {
  let ordinal = 0;
  const baseFields = (
    runOrdinal: number,
    overrides?: {
      readonly parentItemId?: TurnItemId | null;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly startedAt?: DateTime.Utc | null;
      readonly completedAt?: DateTime.Utc | null;
      readonly toolSource?: OrchestrationV2TurnItem["toolSource"];
    },
  ) => {
    const next = ordinal++;
    return {
      id: TurnItemId.make(`turn-item:trace:${next}`),
      threadId,
      runId: RunId.make(`run:${runOrdinal}`),
      nodeId: NodeId.make(`node:${runOrdinal}`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: overrides?.parentItemId ?? null,
      ordinal: next,
      status: overrides?.status ?? ("completed" as const),
      title: null,
      startedAt: overrides?.startedAt ?? null,
      completedAt: overrides?.completedAt ?? null,
      updatedAt: EPOCH,
      ...(overrides?.toolSource === undefined ? {} : { toolSource: overrides.toolSource }),
    };
  };
  const userMessage = (runOrdinal: number, text: string): OrchestrationV2TurnItem => {
    const base = baseFields(runOrdinal);
    return {
      ...base,
      type: "user_message",
      messageId: MessageId.make(`user-msg:${base.ordinal}`),
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      text,
      attachments: [],
    };
  };
  const assistantMessage = (runOrdinal: number, text: string): OrchestrationV2TurnItem => {
    const base = baseFields(runOrdinal);
    return {
      ...base,
      type: "assistant_message",
      messageId: MessageId.make(`assistant-msg:${base.ordinal}`),
      text,
      streaming: false,
    };
  };
  const commandExecution = (runOrdinal: number, exitCode: number): OrchestrationV2TurnItem => ({
    ...baseFields(runOrdinal),
    type: "command_execution",
    input: "echo ok",
    exitCode,
  });
  const dynamicTool = (
    runOrdinal: number,
    toolName: string,
    overrides?: {
      readonly parentItemId?: TurnItemId | null;
      readonly status?: OrchestrationV2TurnItem["status"];
      readonly startedAt?: DateTime.Utc | null;
      readonly completedAt?: DateTime.Utc | null;
      readonly toolSource?: OrchestrationV2TurnItem["toolSource"];
    },
  ): OrchestrationV2TurnItem => ({
    ...baseFields(runOrdinal, overrides),
    type: "dynamic_tool",
    toolName,
    input: {},
  });

  return [
    userMessage(1, "Outside the window."),
    ...[2, 3, 4, 5].map((turn) => userMessage(turn, `Ask ${turn}.`)),
    ...Array.from({ length: 100 }, () => commandExecution(3, 0)),
    assistantMessage(5, "Done in /srv/checkouts/acme-app-7."),
    dynamicTool(6, "mcp__t2-code__t2_thread_read", {
      status: "failed",
      startedAt: at(0),
      completedAt: at(1_500),
    }),
    dynamicTool(6, "mcp__linear__get_issue", {
      toolSource: { key: "linear", name: "Linear", kind: "integration" },
    }),
    dynamicTool(6, "Read", { parentItemId: TurnItemId.make("parent") }),
    dynamicTool(6, "Read"),
    commandExecution(6, 1),
    userMessage(
      6,
      `Look at /srv/acme-app/src/a.ts\nwith sk-proj-abcdefghij1234567890 ${"y".repeat(1_500)}`,
    ),
    ...[2, 6].flatMap((turn) =>
      Array.from({ length: 6 }, () => assistantMessage(turn, "z".repeat(2_000))),
    ),
    dynamicTool(6, "t2-code.t2_thread_read", { status: "running" }),
    dynamicTool(5, "mcp__t2-code__t2_feedback", { status: "running" }),
    dynamicTool(6, "mcp__t2-code__t2_feedback", { status: "failed" }),
    // The call making the card in the active run, as Claude names it and as OpenCode 2 does.
    dynamicTool(6, "mcp__t2-code__t2_feedback", { status: "running" }),
    dynamicTool(6, "t2-code-thread_1_t2_feedback", { status: "running" }),
  ];
};

const turnItems = makeBaseTurnItems();

const codexProvider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const stubAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("FeedbackService.test does not open provider sessions"),
};

type CardRecord = Extract<
  Parameters<Threads.ThreadManagementService["Service"]["dispatch"]>[0],
  { readonly type: "feedback_request.record" }
>;

type AnalyticsEvent = readonly [string, Readonly<Record<string, unknown>> | undefined];

const withHarness = <A, E>(
  body: (ctx: {
    readonly setMode: (mode: AgentFeedbackMode) => Effect.Effect<void>;
    readonly setActiveRun: (targetRunId: RunId) => Effect.Effect<void>;
    readonly setTraceItems: (items: ReadonlyArray<OrchestrationV2TurnItem>) => Effect.Effect<void>;
    readonly telemetry: Ref.Ref<boolean>;
    readonly events: Ref.Ref<ReadonlyArray<AnalyticsEvent>>;
    readonly cards: Queue.Queue<CardRecord>;
    readonly shownCards: Effect.Effect<
      ReadonlyArray<Extract<OrchestrationV2TurnItem, { readonly type: "feedback_request" }>>
    >;
  }) => Effect.Effect<
    A,
    E,
    | Feedback.FeedbackService
    | Store.FeedbackStore
    | SqlClient.SqlClient
    | Settings.ServerSettingsService
    | Threads.ThreadManagementService
    | Analytics.AnalyticsService
    | Providers.ProviderRegistry
    | ProjectionStore.ProjectionStoreV2
  >,
) =>
  Effect.gen(function* () {
    const telemetry = yield* Ref.make(true);
    const events = yield* Ref.make<ReadonlyArray<AnalyticsEvent>>([]);
    // Every feedback card the service records, in order.
    const cards = yield* Queue.unbounded<CardRecord>();

    const layerDb = SqlitePersistence.layerMemory;
    const layerSettings = Settings.layerTest({
      providerInstances: { [instanceId]: { driver, enabled: true } },
      agentFeedback: { mode: "auto" },
    });
    const layerCore = ProviderReplayHarness.layerWithRegistry(
      { name: "feedback-service" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
      {
        databaseLayer: layerDb,
        runEffectWorker: false,
        settings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
      },
    );
    const layerThreads = Layer.effect(
      Threads.ThreadManagementService,
      Effect.map(Threads.ThreadManagementService, (real) =>
        Threads.ThreadManagementService.of({
          ...real,
          dispatch: (command) =>
            real
              .dispatch(command)
              .pipe(
                Effect.tap(() =>
                  command.type === "feedback_request.record"
                    ? Queue.offer(cards, command)
                    : Effect.void,
                ),
              ),
        }),
      ),
    ).pipe(Layer.provide(layerCore));
    const layerProjects = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(
        Layer.succeed(WorkspacePaths.WorkspacePaths, {
          normalizeWorkspaceRoot: (workspaceRoot) =>
            Effect.succeed(workspaceRoot.replace(/\/$/, "")),
          resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
            Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
        }),
      ),
      Layer.provideMerge(
        Layer.merge(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: (workspaceRoot) =>
              Effect.succeed({
                canonicalKey: "github.com/acme/payments",
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/payments.git",
                },
                rootPath: workspaceRoot,
              }),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provideMerge(layerDb),
      Layer.provideMerge(layerSettings),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "feedback-service-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerProviders = Layer.effect(
      Providers.ProviderRegistry,
      Effect.map(Providers.ProviderRegistry, (empty) =>
        Providers.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed([codexProvider]),
        }),
      ),
    ).pipe(Layer.provide(Providers.layerEmpty));
    const layerAnalytics = Layer.succeed(
      Analytics.AnalyticsService,
      makeTestAnalytics((event, properties) =>
        Ref.get(telemetry).pipe(
          Effect.tap((on) =>
            on
              ? Ref.update(events, (rows) => [...rows, [event, properties] as const])
              : Effect.void,
          ),
        ),
      ),
    );
    const layerBase = Layer.mergeAll(
      layerCore,
      layerDb,
      layerSettings,
      layerThreads,
      layerProjects,
      layerProviders,
      layerAnalytics,
      NodeCrypto.layerSecureRandom,
      ToolFailures.layer,
    );
    const layerStore = Layer.fresh(Store.layer).pipe(Layer.provideMerge(layerBase));
    const layerFeedback = Feedback.layer(() => ["t2_thread_read", "t2_feedback"]).pipe(
      Layer.provideMerge(layerStore),
    );

    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projects = yield* Projects.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const settings = yield* Settings.ServerSettingsService;

      yield* projects.create({
        commandId: CommandId.make("seed:project"),
        projectId,
        title: "Acme Payments",
        workspaceRoot: "/srv/acme-app",
      });
      yield* enrichment.readRepositoryIdentity("/srv/acme-app");

      yield* projections.apply({
        id: EventId.make("seed:thread"),
        type: "thread.created",
        threadId,
        occurredAt: EPOCH,
        payload: {
          id: threadId,
          projectId,
          title: "Feedback thread",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "acme/secret-launch",
          worktreePath: "/srv/checkouts/acme-app-7",
          createdBy: "user",
          creationSource: "web",
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: EPOCH,
          updatedAt: EPOCH,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:thread:fork"),
        type: "thread.created",
        threadId: forkThreadId,
        occurredAt: EPOCH,
        payload: {
          id: forkThreadId,
          projectId,
          title: "Forked feedback thread",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          activeProviderThreadId: null,
          lineage: {
            rootThreadId: threadId,
            parentThreadId: threadId,
            relationshipToParent: "fork",
          },
          forkedFrom: null,
          createdAt: EPOCH,
          updatedAt: EPOCH,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      for (const candidate of baseRuns) {
        yield* projections.apply({
          id: EventId.make(`seed:run:${candidate.id}`),
          type: "run.created",
          threadId,
          runId: candidate.id,
          occurredAt: EPOCH,
          payload: candidate,
        });
      }

      let itemSeq = 0;
      const setTraceItems = (nextItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND type <> 'feedback_request'`;
          for (const turnItem of nextItems) {
            yield* projections.apply({
              id: EventId.make(`seed:item:${itemSeq++}`),
              type: "turn-item.updated",
              threadId,
              ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
              ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
              occurredAt: EPOCH,
              payload: turnItem,
            });
          }
        }).pipe(Effect.orDie);

      yield* setTraceItems(turnItems);

      let runUpdateSeq = 0;
      const setActiveRun = (targetRunId: RunId) =>
        Effect.forEach(
          baseRuns,
          (candidate) => {
            if (candidate.startedAt === null) return Effect.void;
            const status = candidate.id === targetRunId ? "running" : "completed";
            return projections.apply({
              id: EventId.make(`seed:run-active:${runUpdateSeq++}`),
              type: "run.updated",
              threadId,
              runId: candidate.id,
              occurredAt: EPOCH,
              payload: {
                ...candidate,
                status,
                completedAt: status === "completed" ? candidate.startedAt : null,
              },
            });
          },
          { discard: true },
        ).pipe(Effect.orDie);

      const setMode = (nextMode: AgentFeedbackMode) =>
        settings
          .updateSettings({ agentFeedback: { mode: nextMode } })
          .pipe(Effect.asVoid, Effect.orDie);

      const shownCards = projections
        .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["feedback_request"] })
        .pipe(
          Effect.map((records) =>
            records.turnItems.filter(
              (
                candidate,
              ): candidate is Extract<
                OrchestrationV2TurnItem,
                { readonly type: "feedback_request" }
              > => candidate.type === "feedback_request",
            ),
          ),
          Effect.orDie,
        );

      return yield* body({
        setMode,
        setActiveRun,
        setTraceItems,
        telemetry,
        events,
        cards,
        shownCards,
      });
    }).pipe(Effect.provide(layerFeedback));
  });

const awaiting = { status: "awaiting_approval", note: FEEDBACK_AWAITING_APPROVAL_NOTE };

/** Shows a requested report's card, which the call returns from at once. */
const show = (cards: Queue.Queue<CardRecord>, report: FeedbackInput) =>
  Effect.gen(function* () {
    const feedback = yield* Feedback.FeedbackService;
    expect(yield* feedback.submit(report, fromThread)).toEqual(awaiting);
    const card = yield* Queue.take(cards);
    expect(card.feedbackStatus).toBe("pending");
    return card;
  });

const answer = (card: CardRecord, reply: "send" | "decline", includeConversation = false) =>
  Effect.gen(function* () {
    const store = yield* Store.FeedbackStore;
    yield* store.answer({
      threadId,
      turnItemId: card.turnItemId,
      answer: reply,
      includeConversation,
    });
  });

/** Shows a requested report, sends it, and returns the card as shown and the stored report. */
const approved = (
  cards: Queue.Queue<CardRecord>,
  report: FeedbackInput,
  includeConversation = false,
) =>
  Effect.gen(function* () {
    const card = yield* show(cards, report);
    yield* answer(card, "send", includeConversation);
    const closed = yield* Queue.take(cards);
    const [stored] = yield* listFeedbackReports;
    return { card, closed, stored: stored! };
  });

const input = {
  kind: "bug" as const,
  subject: "t2_thread_read",
  expected: "Items for a completed thread.",
  actual: "No items.",
  workaround: "",
  userRequested: false,
  turns: 1,
};
const requested = { ...input, userRequested: true };
const decodeFeedbackInput = Schema.decodeUnknownSync(FeedbackInput);
const fromThread = { source: "mcp" as const, threadId };

it.effect("stores nothing and fails when agent feedback is off", () =>
  withHarness(({ setMode, events }) =>
    Effect.gen(function* () {
      yield* setMode("off");
      const feedback = yield* Feedback.FeedbackService;
      const error = yield* Effect.flip(feedback.submit(input, fromThread));
      expect(error._tag).toBe("FeedbackOffError");
      expect(error.message).toContain("Settings > Maintenance");
      expect((yield* Effect.flip(listFeedbackReports))._tag).toBe("FeedbackOffError");
      expect(yield* Ref.get(events)).toEqual([]);
    }),
  ),
);

it.effect("scrubs the caller's private values and sends only the event contract", () =>
  withHarness(({ telemetry, events, cards }) =>
    Effect.gen(function* () {
      const feedback = yield* Feedback.FeedbackService;
      yield* Ref.set(telemetry, false);
      const {
        stored: local,
        card,
        closed,
      } = yield* approved(
        cards,
        {
          kind: "other",
          subject: "mcp__t2-code__t2_thread_read",
          expected: `Reading /srv/checkouts/acme-app-7 on acme/secret-launch as ${NodeOS.userInfo().username}`,
          actual:
            "git@github.com:acme/payments.git in Acme Payments with sk-proj-abcdefghij1234567890",
          workaround: "x".repeat(400),
          userRequested: true,
          turns: 1,
        },
        true,
      );
      expect(local).toMatchObject({
        kind: "other",
        subject: "t2_thread_read",
        expected: "Reading [redacted] on [redacted] as [redacted]",
        actual: "[redacted] in [redacted] with [redacted]",
        workaround: "x".repeat(300),
        userRequested: true,
        threadId,
        source: "mcp",
        sent: false,
      });
      expect(yield* Ref.get(events)).toEqual([]);
      // Stored with telemetry off, but not sent: the card says so, and keeps only the outline.
      expect(local.trace).toEqual(card.conversationTrace);
      expect(closed).toMatchObject({ feedbackStatus: "cancelled", preview: card.preview });
      expect(closed.conversationTrace).toBeUndefined();

      yield* Ref.set(telemetry, true);
      const sent = yield* feedback.submit({ ...input, subject: "t2 thread show" }, fromThread);
      expect("sent" in sent && sent.sent).toBe(true);
      expect(yield* Ref.get(events)).toEqual([
        [
          "agent.feedback",
          {
            kind: "bug",
            subject: "t2 thread show",
            userRequested: false,
            trace: null,
            source: "mcp",
            provider: "codex",
            model: "gpt-5.5",
          },
        ],
      ]);
      // Not a T2 tool or command, so filed under general: the agent's word for it is not sent.
      yield* feedback.submit({ ...input, subject: "agent-device" }, { source: "cli" });
      expect((yield* Ref.get(events))[1]).toEqual([
        "agent.feedback",
        {
          kind: "bug",
          subject: "general",
          userRequested: false,
          trace: null,
          source: "cli",
        },
      ]);
      yield* feedback.submit({ ...input, subject: "mcp__t2_code__t2_thread_read" }, fromThread);
      // Codex's second server, for T2 tools kept out of Code Mode, in both of its forms.
      for (const subject of [
        "t2-code-direct.t2_thread_read",
        "mcp__t2-code-direct__t2_thread_read",
      ])
        yield* feedback.submit({ ...input, subject }, { source: "cli" });
      expect(
        (yield* listFeedbackReports).map(({ subject, userRequested, sent, threadId }) => ({
          subject,
          userRequested,
          sent,
          threadId,
        })),
      ).toEqual([
        // The same problem again within a day stays on this machine.
        { subject: "t2_thread_read", userRequested: false, sent: false, threadId: null },
        { subject: "t2_thread_read", userRequested: false, sent: false, threadId: null },
        { subject: "t2_thread_read", userRequested: false, sent: true, threadId },
        { subject: "general", userRequested: false, sent: true, threadId: null },
        { subject: "t2 thread show", userRequested: false, sent: true, threadId },
        { subject: "t2_thread_read", userRequested: true, sent: false, threadId },
      ]);
    }),
  ),
);

it.effect("names the failed call a report follows, and sends each problem once a day", () =>
  withHarness(({ setActiveRun, events, cards }) =>
    Effect.gen(function* () {
      const feedback = yield* Feedback.FeedbackService;
      const failures = yield* ToolFailures.ToolFailures;
      const sentCodes = Ref.get(events).pipe(
        Effect.map((rows) => rows.map(([, properties]) => properties?.errorCode)),
      );
      const report = feedback
        .submit(input, fromThread)
        .pipe(Effect.map((stored) => "sent" in stored && stored.sent));

      failures.note(threadId, "t2_thread_read", "thread_not_found", 0);
      expect(yield* report).toBe(true);
      // The agent's kind does not make a new problem, and neither does a new turn.
      expect(yield* feedback.submit({ ...input, kind: "confusing" }, fromThread)).toMatchObject({
        sent: false,
      });
      yield* setActiveRun(RunId.make("run:2"));
      expect(yield* report).toBe(false);
      expect(yield* sentCodes).toEqual(["thread_not_found"]);

      // Another failure of the same tool is another problem.
      failures.note(threadId, "t2_thread_read", "invalid_request", 0);
      expect(yield* report).toBe(true);
      // A failure too long ago is not what the report is about, and no failure is a problem too.
      yield* TestClock.adjust(ToolFailures.TOOL_FAILURE_REPORT_WINDOW_MS + 1);
      expect(yield* report).toBe(true);
      expect(yield* sentCodes).toEqual(["thread_not_found", "invalid_request", undefined]);
      yield* setActiveRun(RunId.make("run:3"));
      expect(yield* report).toBe(false);

      // A report the user approves is always sent, and carries no code.
      yield* approved(cards, requested);
      expect((yield* Ref.get(events)).at(-1)?.[1]).not.toHaveProperty("errorCode");

      // A day on, each problem is sent again, so a fix shows as reports that stop.
      yield* TestClock.adjust("24 hours");
      yield* setActiveRun(RunId.make("run:4"));
      expect(yield* report).toBe(true);
      expect(yield* listFeedbackReports).toHaveLength(8);
    }),
  ),
);

it.effect(
  "allows 3 unprompted reports and 3 cards per turn, and 10 reports an hour outside a turn",
  () =>
    withHarness(({ setMode, setActiveRun, events, cards }) =>
      Effect.gen(function* () {
        const feedback = yield* Feedback.FeedbackService;
        const limited = Effect.flip(feedback.submit(input, fromThread)).pipe(
          Effect.map((error) => error._tag),
        );
        const refused = (report: Partial<typeof input>, caller: Feedback.FeedbackCaller) =>
          Effect.flip(feedback.submit({ ...input, ...report }, caller)).pipe(
            Effect.map((error) => error.message),
          );
        // Only a thread can show the user a requested report to approve.
        expect(yield* refused({ userRequested: true }, { source: "cli" })).toBe(
          "A report the user asks for is shown to them for approval in their thread, and this call has no active thread turn, so nothing was sent.",
        );
        yield* setMode("on-request");
        expect(yield* refused({}, fromThread)).toBe(
          "Agent feedback is set to When I ask: send a report only when the user asks for one.",
        );
        expect(yield* refused({}, { source: "cli" })).toBe(
          "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent.",
        );
        yield* setMode("auto");
        expect(yield* Ref.get(events)).toEqual([]);
        yield* Effect.replicateEffect(feedback.submit(input, fromThread), 3, { discard: true });
        expect(yield* limited).toBe("FeedbackLimitError");
        // Cards count when shown, answered or not, and apart from unprompted reports.
        const [first] = yield* Effect.replicateEffect(show(cards, requested), 3);
        yield* answer(first!, "decline");
        expect(yield* refused({ userRequested: true }, fromThread)).toBe(
          "This turn already showed the user 3 agent feedback reports to approve; nothing was shown.",
        );
        // No cap per thread: each new turn has room again.
        for (const run of ["run:2", "run:3", "run:4", "run:5"]) {
          yield* setActiveRun(RunId.make(run));
          yield* Effect.replicateEffect(feedback.submit(input, fromThread), 3, { discard: true });
        }
        expect((yield* Effect.flip(feedback.submit(input, fromThread))).message).toBe(
          "This turn already sent 3 agent feedback reports; nothing was sent.",
        );
        // Outside a turn, such as `t2 feedback`, 10 an hour.
        const fromCli = { source: "cli" as const };
        yield* Effect.replicateEffect(feedback.submit(input, fromCli), 10, { discard: true });
        expect((yield* Effect.flip(feedback.submit(input, fromCli))).message).toBe(
          "This machine already sent 10 agent feedback reports outside a turn in the last hour; nothing was sent.",
        );
        yield* TestClock.adjust("1 hour");
        yield* feedback.submit(input, fromCli);
        expect(yield* listFeedbackReports).toHaveLength(26);
      }),
    ),
);

it.effect("a card holds the outline and the conversation, and sends the one the user picks", () =>
  withHarness(({ events, setTraceItems, setActiveRun, cards, shownCards }) =>
    Effect.gen(function* () {
      const feedback = yield* Feedback.FeedbackService;
      const unprompted = yield* feedback.submit(input, fromThread);
      expect("trace" in unprompted && unprompted.trace).toBeNull();

      yield* setActiveRun(RunId.make("run:6"));
      const fiveTurns = { ...requested, turns: 5 };
      const card = yield* show(cards, fiveTurns);
      const outline = card.preview.trace!;
      expect(outline).toMatchObject({ turns: 5, textTurns: 0, truncated: true });
      expect(outline.entries).toHaveLength(80);
      expect(JSON.stringify(outline)).not.toMatch(/Ask|Done|acme|linear|zzz/u);
      // Old tool calls give way first, so every turn keeps its user message.
      expect(outline.entries.filter((entry) => entry.type === "user").map((e) => e.turn)).toEqual([
        1, 2, 3, 4, 5,
      ]);
      expect(outline.entries.filter((entry) => entry.turn === 5 && entry.type === "tool")).toEqual([
        { turn: 5, type: "tool", tool: "t2_thread_read", outcome: "error", durationMs: 1_500 },
        { turn: 5, type: "tool", tool: "mcp", outcome: "ok" },
        { turn: 5, type: "tool", tool: "Read", outcome: "ok" },
        { turn: 5, type: "tool", tool: "shell", outcome: "error" },
        { turn: 5, type: "tool", tool: "t2_thread_read", outcome: "unfinished" },
        { turn: 5, type: "tool", tool: "t2_feedback", outcome: "error" },
      ]);
      expect(outline.entries.filter((entry) => entry.tool === "t2_feedback")).toEqual([
        { turn: 4, type: "tool", tool: "t2_feedback", outcome: "unfinished" },
        { turn: 5, type: "tool", tool: "t2_feedback", outcome: "error" },
      ]);

      // The conversation is the same outline with the scrubbed text of its turns, newest kept
      // first under 16 KB.
      const conversation = card.conversationTrace!;
      expect(Buffer.byteLength(JSON.stringify(conversation))).toBeLessThanOrEqual(16_000);
      expect(conversation.truncated).toBe(true);
      expect(
        conversation.entries.map(({ text: _text, ...entry }) => entry),
        "the same entries",
      ).toEqual(outline.entries);
      const texts = conversation.entries.flatMap((entry) =>
        entry.text === undefined ? [] : [[entry.turn, entry.text] as const],
      );
      expect(conversation.entries.find((entry) => entry.turn === 1)).toEqual({
        turn: 1,
        type: "user",
        length: 6,
      });
      expect(texts.filter(([turn]) => turn === 4).map(([, text]) => text)).toEqual([
        "Ask 5.",
        "Done in [redacted].",
      ]);
      expect(texts.filter(([turn]) => turn === 5)[0]?.[1]).toMatch(
        /^Look at \[redacted\]\nwith \[redacted\] y+$/u,
      );
      expect(texts.every(([, text]) => Array.from(text).length <= 1_000)).toBe(true);
      expect(conversation.textTurns).toBe(new Set(texts.map(([turn]) => turn)).size);

      // Off: the outline alone is stored and sent, and the card keeps only that.
      yield* answer(card, "send");
      const withoutText = yield* Queue.take(cards);
      expect(withoutText.preview).toEqual(card.preview);
      expect(withoutText.conversationTrace).toBeUndefined();
      // On: the conversation is.
      const included = yield* approved(cards, fiveTurns, true);
      expect(included.stored.trace).toEqual(included.card.conversationTrace);
      expect(included.closed.preview.trace).toEqual(included.card.conversationTrace);
      expect(included.closed.conversationTrace).toBeUndefined();
      expect((yield* shownCards).map((shown) => shown.feedbackStatus)).toEqual(["sent", "sent"]);
      const sent = (yield* Ref.get(events)).slice(1).map(([, properties]) => properties);
      const stored = (yield* listFeedbackReports).slice(0, 2).toReversed();
      expect(stored.map((report) => report.trace)).toEqual([outline, conversation]);
      expect(sent.map((properties) => properties?.trace)).toEqual([outline, conversation]);

      // Under the entry and byte caps, a message cut to 1,000 characters alone marks the text.
      const withoutCommands = turnItems.filter((item) => item.type !== "command_execution");
      yield* setTraceItems(withoutCommands);
      yield* setActiveRun(RunId.make("run:2"));
      const short = yield* show(cards, requested);
      expect(short.preview.trace?.truncated).toBe(false);
      expect(short.conversationTrace?.truncated).toBe(true);
      // Redaction lengthens 990 characters of addresses past the cap: that cut marks it too.
      const lengthenedItems: ReadonlyArray<OrchestrationV2TurnItem> = [
        ...withoutCommands.filter(
          (item) =>
            !(item.type === "user_message" || item.type === "assistant_message") ||
            Array.from(item.text).length <= 1_000,
        ),
        {
          id: TurnItemId.make("turn-item:trace:lengthened"),
          threadId,
          runId: RunId.make("run:6"),
          nodeId: NodeId.make("node:6"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 999,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: EPOCH,
          type: "user_message",
          messageId: MessageId.make("message:lengthened"),
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: "ops@a.io ".repeat(110),
          attachments: [],
        },
      ];
      yield* setTraceItems(lengthenedItems);
      const lengthened = yield* show(cards, requested);
      expect(lengthened.preview.trace?.truncated).toBe(false);
      expect(lengthened.conversationTrace?.truncated).toBe(true);
      // Turns with no message text give the card no conversation to include.
      yield* setTraceItems(lengthenedItems.filter((item) => item.type === "dynamic_tool"));
      expect((yield* show(cards, requested)).conversationTrace).toBeUndefined();

      // The outline covers at least 5 started turns, more when the agent says the problem spans
      // more, up to the thread's; the conversation covers the turns the agent gave, oldest text
      // dropped first to fit.
      yield* setTraceItems(turnItems);
      const { turns: _omitted, ...omitted } = requested;
      // The thread has 6 started turns; the byte cap leaves no room for the oldest one's text.
      const rows = [
        { run: "run:3", report: decodeFeedbackInput(omitted), turns: 5, text: [5] },
        { run: "run:3", report: { ...requested, turns: 3 }, turns: 5, text: [3, 4, 5] },
        { run: "run:4", report: { ...requested, turns: 6 }, turns: 6, text: [2, 3, 4, 5, 6] },
        { run: "run:4", report: { ...requested, turns: 20 }, turns: 6, text: [2, 3, 4, 5, 6] },
      ];
      for (const row of rows) {
        yield* setActiveRun(RunId.make(row.run));
        const shownCard = yield* show(cards, row.report);
        const conversation = shownCard.conversationTrace!;
        expect(shownCard.preview.trace!.turns).toBe(row.turns);
        expect(conversation).toMatchObject({ turns: row.turns, textTurns: row.text.length });
        expect([
          ...new Set(conversation.entries.flatMap((e) => (e.text === undefined ? [] : [e.turn]))),
        ]).toEqual(row.text);
      }
      expect(rows.map(({ report }) => report.turns)).toEqual([1, 3, 6, 20]);
    }),
  ),
);

it.effect("returns as the card is shown, and stores and sends it only on Send, once", () =>
  withHarness(({ events, setActiveRun, cards, shownCards }) =>
    Effect.gen(function* () {
      const nothingKept = Effect.gen(function* () {
        expect(yield* listFeedbackReports).toEqual([]);
        expect(yield* Ref.get(events)).toEqual([]);
      });

      // Decline: nothing is stored or sent, and the card drops the conversation it held.
      const declined = yield* show(cards, requested);
      expect(declined).toMatchObject({ runId: "run:1", nodeId: "node:1" });
      expect(declined.conversationTrace).toBeDefined();
      yield* nothingKept;
      yield* answer(declined, "decline");
      const closed = yield* Queue.take(cards);
      expect(closed).toMatchObject({ feedbackStatus: "declined", preview: declined.preview });
      expect(closed.conversationTrace).toBeUndefined();
      yield* nothingKept;
      // A decided card takes no second answer.
      expect((yield* Effect.flip(answer(declined, "send", true))).reason).toBe("already_answered");
      yield* nothingKept;

      // Only the thread that asked answers, and only its feedback cards.
      const store = yield* Store.FeedbackStore;
      for (const [thread, turnItemId] of [
        [forkThreadId, declined.turnItemId],
        [threadId, TurnItemId.make("turn-item:assistant-message:1")],
      ] as const) {
        expect(
          (yield* Effect.flip(store.answer({ threadId: thread, turnItemId, answer: "send" })))
            .reason,
        ).toBe("not_found");
      }

      // Send: exactly the shown preview is stored and sent, marked as requested.
      const { card, closed: sentCard, stored } = yield* approved(cards, requested);
      expect(sentCard.feedbackStatus).toBe("sent");
      const [firstEvent] = yield* Ref.get(events);
      const properties = firstEvent?.[1];
      for (const kept of [properties, stored]) {
        expect({
          kind: kept?.kind,
          subject: kept?.subject,
          expected: kept?.expected,
          actual: kept?.actual,
          workaround: kept?.workaround,
          trace: kept?.trace,
        }).toEqual(card.preview);
      }
      expect(properties).toMatchObject({ userRequested: true, provider: "codex" });

      // Two answers at once, from two clients or a double tap: exactly one takes effect.
      for (const [turn, replies] of [
        ["run:2", ["send", "send"]],
        ["run:3", ["send", "decline"]],
        ["run:4", ["decline", "send"]],
      ] as const) {
        yield* setActiveRun(RunId.make(turn));
        const raced = yield* show(cards, requested);
        const before = (yield* listFeedbackReports).length;
        const results = yield* Effect.all(
          replies.map((reply) => Effect.result(answer(raced, reply))),
          { concurrency: "unbounded" },
        );
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect(results.find((result) => result._tag === "Failure")).toMatchObject({
          failure: { reason: "already_answered" },
        });
        const status = (yield* shownCards).find((c) => c.id === raced.turnItemId)?.feedbackStatus;
        expect((yield* listFeedbackReports).length - before).toBe(status === "sent" ? 1 : 0);
        yield* Queue.take(cards);
        expect(yield* Queue.size(cards)).toBe(0);
      }
    }),
  ),
);

it.effect("Send works after the turn stopped, while a later turn runs, and after a restart", () =>
  withHarness(({ setActiveRun, events, cards }) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const card = yield* show(cards, requested);
      // The user stopped the turn, and a later one is running.
      yield* setActiveRun(RunId.make("run:2"));
      yield* projections.apply({
        id: EventId.make("seed:run:1:interrupted"),
        type: "run.updated",
        threadId,
        runId: card.runId,
        occurredAt: EPOCH,
        payload: makeRun(1, true, "interrupted"),
      });
      yield* projections.apply({
        id: EventId.make("seed:interrupt-request"),
        type: "turn-item.updated",
        threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        occurredAt: EPOCH,
        payload: {
          id: TurnItemId.make("interrupt-request"),
          threadId,
          runId: card.runId,
          nodeId: card.nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000,
          status: "completed",
          title: null,
          startedAt: EPOCH,
          completedAt: EPOCH,
          updatedAt: EPOCH,
          type: "run_interrupt_request",
          message: "Stopped by user.",
        },
      });
      // A store started after the card was shown, as after a restart, answers from the card.
      yield* answer(card, "send", true).pipe(Effect.provide(Layer.fresh(Store.layer)));
      expect((yield* Queue.take(cards)).feedbackStatus).toBe("sent");
      const [stored] = yield* listFeedbackReports;
      expect(stored).toMatchObject({ trace: card.conversationTrace, sent: true });
      expect(yield* Ref.get(events)).toHaveLength(1);
    }),
  ),
);

it.effect("Send refuses while Off and closes the card; When I ask and Automatic allow it", () =>
  withHarness(({ setMode, events, cards }) =>
    Effect.gen(function* () {
      const off = yield* show(cards, requested);
      yield* setMode("off");
      expect((yield* Effect.flip(answer(off, "send", true))).reason).toBe("feedback_off");
      const closed = yield* Queue.take(cards);
      expect(closed.feedbackStatus).toBe("cancelled");
      expect(closed.conversationTrace).toBeUndefined();
      yield* setMode("auto");
      expect(yield* listFeedbackReports).toEqual([]);
      expect(yield* Ref.get(events)).toEqual([]);

      const onRequest = yield* show(cards, requested);
      yield* setMode("on-request");
      yield* answer(onRequest, "send");
      expect((yield* Queue.take(cards)).feedbackStatus).toBe("sent");
      expect(yield* Ref.get(events)).toHaveLength(1);
    }),
  ),
);

const run = (ordinal: number, started = true) =>
  ({
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.5" },
    rootNodeId: `node:${ordinal}`,
    startedAt: started ? at(ordinal * 60_000) : null,
  }) as unknown as OrchestrationV2Run;

let ordinal = 0;

const item = (runOrdinal: number, fields: Record<string, unknown>) =>
  ({
    runId: RunId.make(`run:${runOrdinal}`),
    parentItemId: null,
    ordinal: ordinal++,
    status: "completed",
    startedAt: null,
    completedAt: null,
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

// Four queued runs after the six started ones: the trace still covers five started turns.
const runs = [1, 2, 3, 4, 5, 6]
  .map((ordinal) => run(ordinal))
  .concat([7, 8, 9, 10].map((ordinal) => run(ordinal, false)));

const harness = Effect.gen(function* () {
  const mode = yield* Ref.make<AgentFeedbackMode>("auto");
  // As in the service: updates and snapshots share one lock, and a read outside the lock can
  // capture the settings and finish later. Arming `reading` makes the next read signal `begun`;
  // an unlocked read signals after capturing and returns what it captured only on `release`.
  const settingsLock = yield* Semaphore.make(1);
  const reading = yield* Ref.make<
    | { readonly begun: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
    | undefined
  >(undefined);
  const readSettings = Ref.get(mode).pipe(
    Effect.map((mode) => ({ ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode } })),
  );
  const unlockedRead = Effect.gen(function* () {
    const captured = yield* readSettings;
    const armed = yield* Ref.getAndSet(reading, undefined);
    if (armed !== undefined) {
      yield* Deferred.succeed(armed.begun, undefined);
      yield* Deferred.await(armed.release);
    }
    return captured;
  });
  const snapshotBegins = Ref.getAndSet(reading, undefined).pipe(
    Effect.flatMap((armed) =>
      armed === undefined ? Effect.void : Deferred.succeed(armed.begun, undefined),
    ),
  );
  const items = yield* Ref.make(turnItems);
  const telemetry = yield* Ref.make(true);
  const runId = yield* Ref.make(RunId.make("run:1"));
  const events = yield* Ref.make<ReadonlyArray<readonly [string, unknown]>>([]);
  // Every feedback card the service records, in order.
  const cards = yield* Queue.unbounded<CardRecord>();
  // The cards as the thread stores them, each its latest record.
  const shown = yield* Ref.make(new Map<string, CardRecord>());
  // Faults and gates for card records, and a signal when an answer reads its card.
  const failRecords = yield* Ref.make(false);
  // Each gate holds the first record of its status until released.
  const recordGates = yield* Ref.make<
    ReadonlyArray<{
      readonly status: CardRecord["feedbackStatus"];
      readonly entered: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    }>
  >([]);
  // The projection rows the store reads share the database, as in the server.
  const threads = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const run of runs) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
          run_id: run.id,
          thread_id: threadId,
          ordinal: run.ordinal,
          provider: "codex",
          status: "running",
          requested_at: "2026-01-01T00:00:00.000Z",
          payload_json: "{}",
        })}`;
      }
      const project = (card: CardRecord) => sql`
        INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
          turn_item_id: card.turnItemId,
          thread_id: threadId,
          run_id: card.runId,
          ordinal: 0,
          type: "feedback_request",
          status:
            card.feedbackStatus === "pending"
              ? "waiting"
              : card.feedbackStatus === "sent"
                ? "completed"
                : "cancelled",
          updated_at: "2026-01-01T00:00:00.000Z",
          payload_json: "{}",
        })}
        ON CONFLICT (turn_item_id) DO UPDATE SET status = excluded.status
        WHERE orchestration_v2_projection_turn_items.status = 'waiting'`;
      return Layer.mock(Threads.ThreadManagementService)({
        dispatch: (command) =>
          Effect.gen(function* () {
            const card = command as CardRecord;
            if (card.feedbackStatus !== "pending" && (yield* Ref.get(failRecords))) {
              return yield* new FeedbackStorageError({ cause: "The card record failed." });
            }
            const gate = (yield* Ref.get(recordGates)).find(
              (candidate) => candidate.status === card.feedbackStatus,
            );
            if (gate !== undefined) {
              yield* Ref.update(recordGates, (gates) => gates.filter((other) => other !== gate));
              yield* Deferred.succeed(gate.entered, undefined);
              yield* Deferred.await(gate.release);
            }
            yield* Ref.update(shown, (cards) => {
              const existing = cards.get(card.turnItemId);
              // A decided card stays decided, as the orchestrator keeps it.
              return existing === undefined || existing.feedbackStatus === "pending"
                ? new Map(cards).set(card.turnItemId, card)
                : cards;
            });
            yield* project(card).pipe(Effect.orDie);
            yield* Queue.offer(cards, card);
            return {};
          }) as never,
        getThreadRecords: (_threadId, fields, filter) =>
          Effect.gen(function* () {
            const stored = yield* Ref.get(items);
            const wanted = fields as ReadonlyArray<string>;
            const selected =
              filter?.runIds === undefined
                ? filter?.latestRunLimit === undefined
                  ? runs
                  : runs.slice(-filter.latestRunLimit)
                : runs.filter((run) => filter.runIds?.includes(run.id));
            return {
              ...(wanted.includes("runs") ? { runs: selected } : {}),
              ...(wanted.includes("turnItems")
                ? {
                    turnItems: filter?.turnItemTypes?.includes("feedback_request")
                      ? [...(yield* Ref.get(shown)).values()].map(
                          ({ type: _record, commandId: _id, turnItemId, ...card }) => ({
                            ...card,
                            type: "feedback_request",
                            id: turnItemId,
                          }),
                        )
                      : stored.filter(
                          (item) =>
                            filter?.turnItemRunIds?.includes(item.runId) === true &&
                            filter.turnItemTypes?.includes(item.type) === true,
                        ),
                  }
                : {}),
            };
          }) as never,
        getThreadShell: () =>
          Ref.get(runId).pipe(
            Effect.map((activeRunId) => ({
              ...liveThreadShell(threadId, { activeRunId }),
              modelSelection: { instanceId, model: "gpt-5.5" },
              branch: "acme/secret-launch",
              worktreePath: "/srv/checkouts/acme-app-7",
            })),
          ),
      });
    }),
  );
  const layer = Feedback.layer(() => ["t2_thread_read", "t2_feedback"]).pipe(
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        threads,
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: unlockedRead,
          withSettingsSnapshot: (use) =>
            snapshotBegins.pipe(
              Effect.andThen(settingsLock.withPermits(1)(readSettings.pipe(Effect.flatMap(use)))),
            ),
        }),
        Layer.mock(Analytics.AnalyticsService)({
          record: (event, properties) =>
            Ref.get(telemetry).pipe(
              Effect.tap((on) =>
                on
                  ? Ref.update(events, (rows) => [...rows, [event, properties] as const])
                  : Effect.void,
              ),
            ),
        }),
        Layer.mock(Projects.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              title: "Acme Payments",
              workspaceRoot: "/srv/acme-app",
              repositoryIdentity: {
                canonicalKey: "github.com/acme/payments",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "git@github.com:acme/payments.git",
                },
              },
            } as unknown as Project),
        }),
        Layer.mock(Providers.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId,
              driver: "codex",
              auth: { status: "authenticated" },
              models: [{ slug: "gpt-5.5", isCustom: false }],
            } as unknown as ServerProvider,
          ]),
        }),
        NodeCrypto.layerSecureRandom,
        ToolFailures.layer,
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return {
    mode,
    settingsLock,
    reading,
    items,
    telemetry,
    runId,
    events,
    cards,
    shown,
    failRecords,
    recordGates,
    layer,
  };
});

it("says so when the report asks for more turns than a trace can hold", () => {
  const many = Array.from({ length: 81 }, (_, index) => run(index + 1));
  const trace = (turns: number) =>
    buildFeedbackTrace({
      runs: many,
      items: many.map((_, index) => item(index + 1, { type: "user_message", text: "Hi" })),
      turns,
      withText: true,
      sensitive: [],
      t2Tools: [],
      driverOf: () => undefined,
      submittingRunId: many.at(-1)!.id,
    });
  expect(trace(100)).toMatchObject({ turns: 80, textTurns: 80, truncated: true });
  expect(trace(80)).toMatchObject({ turns: 80, textTurns: 80, truncated: false });
});

it.effect("a report stored before its card was settled settles the card on the next answer", () =>
  Effect.gen(function* () {
    const { telemetry, events, cards, shown, failRecords, runId, layer } = yield* harness;
    yield* Effect.gen(function* () {
      const status = (card: CardRecord) =>
        Ref.get(shown).pipe(Effect.map((all) => all.get(card.turnItemId)?.feedbackStatus));
      // The report is stored and sent, then recording the card fails, as a crash would leave it.
      const sentCard = yield* show(cards, requested);
      yield* Ref.set(failRecords, true);
      expect(yield* Effect.result(answer(sentCard, "send", true))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "record_failed" },
      });
      expect(yield* listFeedbackReports).toMatchObject([
        { trace: sentCard.conversationTrace, sent: true },
      ]);
      expect(yield* status(sentCard)).toBe("pending");
      yield* Ref.set(failRecords, false);
      // Either answer, from a store started after the fault, settles it from the stored report.
      yield* answer(sentCard, "decline").pipe(Effect.provide(Store.layer));
      const settled = yield* Queue.take(cards);
      expect(settled).toMatchObject({
        feedbackStatus: "sent",
        preview: { ...sentCard.preview, trace: sentCard.conversationTrace },
      });
      expect(settled.conversationTrace).toBeUndefined();
      expect((yield* Effect.flip(answer(sentCard, "send"))).reason).toBe("already_answered");
      expect(yield* Ref.get(events)).toHaveLength(1);
      expect(yield* listFeedbackReports).toHaveLength(1);

      // Stored but not sent: the card closes unsent, with the outline only.
      yield* Ref.set(runId, RunId.make("run:2"));
      yield* Ref.set(telemetry, false);
      const keptCard = yield* show(cards, requested);
      yield* Ref.set(failRecords, true);
      expect(yield* Effect.result(answer(keptCard, "send", true))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "record_failed" },
      });
      yield* Ref.set(failRecords, false);
      yield* answer(keptCard, "send");
      const closed = yield* Queue.take(cards);
      expect(closed).toMatchObject({ feedbackStatus: "cancelled", preview: keptCard.preview });
      expect(closed.conversationTrace).toBeUndefined();
      expect(yield* listFeedbackReports).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a report handed to telemetry heals as sent even if the sent write fails", () =>
  Effect.gen(function* () {
    const { events, cards, failRecords, layer } = yield* harness;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const card = yield* show(cards, requested);
      // Every write of `sent` fails, and so does the card record after the hand-off.
      yield* sql`CREATE TRIGGER fail_sent_write BEFORE UPDATE OF sent ON agent_feedback
        BEGIN SELECT RAISE(ABORT, 'The sent write failed.'); END`;
      yield* Ref.set(failRecords, true);
      expect(yield* Effect.result(answer(card, "send"))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "record_failed" },
      });
      expect(yield* Ref.get(events)).toHaveLength(1);
      yield* sql`DROP TRIGGER fail_sent_write`;
      yield* Ref.set(failRecords, false);
      // The report left the machine, so the next answer settles the card as sent.
      yield* answer(card, "decline");
      expect((yield* Queue.take(cards)).feedbackStatus).toBe("sent");
      expect(yield* listFeedbackReports).toMatchObject([{ sent: true }]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a card is shown while an answer waits for the settings lock", () =>
  Effect.gen(function* () {
    const { settingsLock, reading, events, cards, layer } = yield* harness;
    yield* Effect.gen(function* () {
      const card = yield* show(cards, requested);
      // Something else holds the settings lock for a long time, as an agent uninstall can.
      const holding = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const holder = yield* settingsLock
        .withPermits(1)(
          Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(done))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(holding);
      const begun = yield* Deferred.make<void>();
      yield* Ref.set(reading, { begun, release: yield* Deferred.make<void>() });
      const parked = yield* Effect.forkChild(answer(card, "send"));
      yield* Deferred.await(begun);
      // An agent's request for another card does not wait behind the parked answer.
      yield* show(cards, requested);
      yield* Deferred.succeed(done, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(parked);
      expect((yield* Queue.take(cards)).feedbackStatus).toBe("sent");
      expect(yield* Ref.get(events)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a Send refused while Off settles the card before a later Send can store it", () =>
  Effect.gen(function* () {
    const { mode, events, cards, shown, recordGates, layer } = yield* harness;
    yield* Effect.gen(function* () {
      const gate = (status: CardRecord["feedbackStatus"]) =>
        Effect.gen(function* () {
          const held = {
            status,
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          yield* Ref.update(recordGates, (gates) => [...gates, held]);
          return held;
        });
      const card = yield* show(cards, requested);
      // The first Send is refused while Off and is held as it closes the card.
      yield* Ref.set(mode, "off");
      const closing = yield* gate("cancelled");
      const refused = yield* Effect.forkChild(Effect.result(answer(card, "send", true)));
      yield* Deferred.await(closing.entered);
      // Agent feedback is turned back on, and a second Send would be held as it marks the card
      // sent, after storing and sending its report.
      yield* Ref.set(mode, "auto");
      const marking = yield* gate("sent");
      const second = yield* Effect.forkChild(Effect.result(answer(card, "send", true)));
      const reachedSent = yield* Effect.forkChild(
        Deferred.await(marking.entered).pipe(Effect.timeoutOption("1 second")),
      );
      yield* TestClock.adjust("1 second");
      // The second Send waits for the first to finish, so it never stores a report.
      expect((yield* Fiber.join(reachedSent))._tag).toBe("None");
      yield* Deferred.succeed(closing.release, undefined);
      yield* Deferred.succeed(marking.release, undefined);
      expect(yield* Fiber.join(refused)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "feedback_off" },
      });
      expect(yield* Fiber.join(second)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "already_answered" },
      });
      expect((yield* Ref.get(shown)).get(card.turnItemId)?.feedbackStatus).toBe("cancelled");
      expect(yield* listFeedbackReports).toEqual([]);
      expect(yield* Ref.get(events)).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a mode switch under way when a report is stored wins", () =>
  Effect.gen(function* () {
    const { mode, settingsLock, reading, events, cards, layer } = yield* harness;
    yield* Effect.gen(function* () {
      const feedback = yield* Feedback.FeedbackService;
      const nothingKept = Effect.gen(function* () {
        yield* Ref.set(mode, "auto");
        expect(yield* listFeedbackReports).toEqual([]);
        expect(yield* Ref.get(events)).toEqual([]);
      });
      /**
       * Holds a switch to `to` mid-write under the settings lock, runs `start` until storing reads
       * the settings, then lets the switch finish. A read outside the lock has captured the old
       * mode by then, and returns it only after the switch.
       */
      const switchDuring = <A, E, R>(to: AgentFeedbackMode, start: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const updating = yield* Deferred.make<void>();
          const update = yield* settingsLock
            .withPermits(1)(
              Deferred.succeed(updating, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.andThen(Ref.set(mode, to)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(updating);
          const begun = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Ref.set(reading, { begun, release });
          const call = yield* Effect.forkChild(start);
          yield* Deferred.await(begun);
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(update);
          yield* Deferred.succeed(release, undefined);
          return yield* Effect.result(Fiber.join(call));
        });

      // Automatic to Off while Send stores the card's report: nothing kept, the card closes.
      const card = yield* show(cards, requested);
      expect(yield* switchDuring("off", answer(card, "send"))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AgentFeedbackRequestError", reason: "feedback_off" },
      });
      expect((yield* Queue.take(cards)).feedbackStatus).toBe("cancelled");
      yield* nothingKept;

      // Automatic to When I ask while an unprompted report is on its way: refused as itself.
      expect(yield* switchDuring("on-request", feedback.submit(input, fromThread))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "FeedbackNotRequestedError" },
      });
      yield* nothingKept;
    }).pipe(Effect.provide(layer));
  }),
);
