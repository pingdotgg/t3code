import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  MessageId,
  NodeId,
  PlanId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./index.ts";
import {
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2RpcSchemas,
<<<<<<< HEAD
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellJson,
  OrchestrationV2SubagentJson,
||||||| 163c174803
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShellJson,
  OrchestrationV2SubagentJson,
=======
  OrchestrationV2ShellStreamItem,
  OrchestrationV2SubscribeThreadInput,
>>>>>>> 48308f146c
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  withMessageSenderNote,
} from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");

const decodeOrchestrationV2TurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const encodeOrchestrationV2TurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeOrchestrationV2ProviderThreadJson = Schema.decodeUnknownSync(
  OrchestrationV2ProviderThreadJson,
);
const encodeOrchestrationV2ProviderThreadJson = Schema.encodeSync(
  OrchestrationV2ProviderThreadJson,
);
const decodeOrchestrationV2ProviderThread = Schema.decodeUnknownSync(OrchestrationV2ProviderThread);
const decodeOrchestrationV2ProviderCapabilities = Schema.decodeUnknownSync(
  OrchestrationV2ProviderCapabilities,
);

describe("orchestration V2 contracts", () => {
<<<<<<< HEAD
  it.each([
    "pluginCards.subscribeThread",
    "pluginCards.subscribeLive",
    "pluginCards.subscribeInitiative",
    "pluginCards.answerDecision",
    "pluginCards.runAction",
    "pluginCards.readAsset",
    "pluginCards.sendRunMessage",
    "pluginCards.cancelRunMessage",
    "pluginCards.retryRunMessage",
    "pluginCards.dropInitiative",
    "pluginCards.closePair",
    "pluginCards.refreshDispatchReadiness",
    "pluginCards.listRunSessions",
    "iter8.subscribeReview",
    "iter8.createNote",
    "iter8.updateNote",
    "iter8.deleteNote",
    "iter8.sendRound",
    "cliSessions.takeOver",
    "cliSessions.continueInTerminal",
    "slack.subscribe",
    "slack.refreshStatus",
    "slack.listConversations",
    "slack.search",
    "slack.readConversation",
    "slack.markSeen",
    "slack.markUnseen",
    "slack.dismiss",
    "slack.undismiss",
    "agentFeedback.answerRequest",
    "peerLinks.list",
    "peerLinks.names",
    "peerLinks.link",
    "peerLinks.unlink",
    "peerLinks.answerRequest",
    "peerLinks.subscribeThread",
    "peerLinks.threadHistoryPage",
    "peerLinks.threadItem",
    "peerLinks.pairClient",
    "peerLinks.pairLink",
    "threadHandoff.options",
    "threadHandoff.start",
    "threadHandoff.cancel",
    "threadHandoff.adopt",
  ])("registers %s in the WebSocket RPC group", (method) => {
    expect(Object.values(WS_METHODS)).toContain(method);
    expect(WsRpcGroup.requests.has(method)).toBe(true);
  });

  it("preserves trailing spaces in file search result paths on the wire", () => {
    const codec = Schema.toCodecJson(OrchestrationV2FileSearchResult);
    const result = { fileName: "docs/Release notes.md ", line: 3 };
    const encoded = Schema.encodeSync(codec)(result);
    expect(encoded).toEqual(result);
    expect(Schema.decodeSync(codec)(result)).toEqual(result);
  });

||||||| 163c174803
  it("preserves trailing spaces in file search result paths on the wire", () => {
    const codec = Schema.toCodecJson(OrchestrationV2FileSearchResult);
    const result = { fileName: "docs/Release notes.md ", line: 3 };
    const encoded = Schema.encodeSync(codec)(result);
    expect(encoded).toEqual(result);
    expect(Schema.decodeSync(codec)(result)).toEqual(result);
  });

=======
>>>>>>> 48308f146c
  it("decodes thread event types from a newer server as skippable items", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const detached = (id: string, sequence: number) => ({
      kind: "event",
      sequence,
      event: {
        id,
        type: "provider-session.detached",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload: { providerSessionId: "provider-session-1", detachedAt: DateTime.formatIso(now) },
      },
    });

    const items = decodeWireItems([
      detached("event-1", 1),
      {
        kind: "event",
        sequence: 2,
        event: {
          id: "event-2",
          type: "run.from-a-future-server",
          threadId: "thread-1",
          occurredAt: DateTime.formatIso(now),
          payload: { runId: "run-1" },
        },
      },
      detached("event-3", 3),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["event", "unknown-event", "event"]);
    expect(items[1]).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "run.from-a-future-server",
    });
    expect(() =>
      decodeWireItems([
        { ...detached("event-4", 4), event: { ...detached("event-4", 4).event, payload: {} } },
      ]),
    ).toThrow();
  });

  it("skips turn item types from a newer server in snapshots and turn-item events", () => {
    const decodeWireItems = Schema.decodeUnknownSync(
      Schema.toCodecJson(Schema.Array(OrchestrationV2RpcSchemas.subscribeThread.output)),
    );
    const decodeHistoryPage = Schema.decodeUnknownSync(
      Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
    );
    const item = (id: string, type: string, extra: Record<string, unknown>) => ({
      id,
      type,
      threadId: "thread-1",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.formatIso(now),
      ...extra,
    });
    const known = item("item-known", "system_notice", { message: "Hello" });
    const future = item("item-future", "hologram", { beam: "ref-1" });
    const projected = (position: number, turnItem: { readonly id: string }) => ({
      position,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: turnItem.id,
      item: turnItem,
    });
    const projection = {
      thread: {
        createdBy: "user",
        creationSource: "web",
        id: "thread-1",
        projectId: "project-1",
        title: "Thread",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
        forkedFrom: null,
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
        archivedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [future, known],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [projected(0, future), projected(1, known)],
      updatedAt: DateTime.formatIso(now),
    };
    const turnItemEvent = (sequence: number, payload: unknown) => ({
      kind: "event",
      sequence,
      event: {
        id: `event-${sequence}`,
        type: "turn-item.updated",
        threadId: "thread-1",
        occurredAt: DateTime.formatIso(now),
        payload,
      },
    });

    const [snapshot, futureEvent, knownEvent] = decodeWireItems([
      { kind: "snapshot", snapshotSequence: 1, projection },
      turnItemEvent(2, future),
      turnItemEvent(3, known),
    ]);

    expect(snapshot).toMatchObject({ kind: "snapshot" });
    if (snapshot?.kind !== "snapshot") throw new Error("expected a snapshot");
    expect(snapshot.projection.turnItems.map((turnItem) => turnItem.id)).toEqual(["item-known"]);
    expect(snapshot.projection.visibleTurnItems.map((row) => row.item.id)).toEqual(["item-known"]);
    // The same snapshot with an ID table: refs resolve before unknown items are skipped.
    const tabled = (turnItem: { readonly id: string }, ref: number) => ({ ...turnItem, id: ref });
    const [tabledSnapshot] = decodeWireItems([
      {
        kind: "snapshot",
        snapshotSequence: 1,
        projection: {
          ...projection,
          turnItems: [tabled(future, 0), tabled(known, 1)],
          visibleTurnItems: [
            { ...projected(0, future), sourceItemId: 0, item: tabled(future, 0) },
            { ...projected(1, known), sourceItemId: 1, item: tabled(known, 1) },
          ],
        },
        ids: ["item-future", "item-known"],
      },
    ]);
    expect(tabledSnapshot).toEqual(snapshot);
    expect(futureEvent).toEqual({
      kind: "unknown-event",
      sequence: 2,
      eventType: "turn-item.updated",
    });
    expect(knownEvent).toMatchObject({
      kind: "event",
      event: { type: "turn-item.updated", payload: { id: "item-known", type: "system_notice" } },
    });
    expect(
      decodeHistoryPage({
        snapshotSequence: 1,
        items: [projected(0, future), projected(1, known)],
        nextCursor: null,
        hasMoreHistory: false,
      }).items.map((row) => row.item.id),
    ).toEqual(["item-known"]);

    const broken = item("item-broken", "system_notice", {});
    expect(() => decodeWireItems([turnItemEvent(4, broken)])).toThrow();
    expect(() =>
      decodeWireItems([
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: { ...projection, turnItems: [broken] },
        },
      ]),
    ).toThrow();
  });

  it("keeps shell synchronized completion markers wire-compatible across old and new peers", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const encode = Schema.encodeSync(codec);
    const decode = Schema.decodeUnknownSync(codec);
    const decodeLegacy = Schema.decodeUnknownSync(
      Schema.toCodecJson(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("synchronized") }),
          Schema.Struct({ kind: Schema.Literal("snapshot-required") }),
        ]),
      ),
    );

    // New server -> new client & old client.
    const withSequence = encode({ kind: "synchronized", throughSequence: 10_900 });
    expect(withSequence).toEqual({ kind: "synchronized", throughSequence: 10_900 });
    expect(decode(withSequence)).toEqual({ kind: "synchronized", throughSequence: 10_900 });
    expect(decodeLegacy(withSequence)).toEqual({ kind: "synchronized" });

    // Old server -> new client & old client.
    const bare = encode({ kind: "synchronized" });
    expect(bare).toEqual({ kind: "synchronized" });
    expect(decode(bare)).toEqual({ kind: "synchronized" });
    expect(decodeLegacy(bare)).toEqual({ kind: "synchronized" });

    expect(() => decode({ kind: "synchronized", throughSequence: -1 })).toThrow();
  });

  it("decodes persisted capability snapshots that predate runtimePolicy", () => {
    const legacyCapabilities = {
      sessions: {
        supportsMultipleProviderThreadsPerSession: false,
        supportsModelSwitchInSession: false,
        supportsProviderSwitchingViaHandoff: true,
        supportsRuntimeModeSwitchInSession: false,
        pendingRequestsSurviveRestart: false,
      },
      threads: {
        canCreateEmptyThread: true,
        canReadThreadSnapshot: false,
        canRollbackThread: true,
        canForkThread: false,
        canForkFromTurn: false,
        canForkFromSubagentThread: false,
        exposesNativeThreadId: true,
      },
      turns: {
        exposesNativeTurnId: false,
        emitsTurnStarted: true,
        emitsTurnCompleted: true,
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
        terminalStatusQuality: "strong",
      },
      streaming: {
        streamsAssistantText: true,
        streamsReasoning: true,
        streamsToolOutput: true,
        streamsPlanText: false,
        emitsMessageCompleted: true,
      },
      tools: {
        exposesToolItemIds: true,
        emitsToolStarted: true,
        emitsToolCompleted: true,
        emitsToolOutput: true,
        supportsMcpTools: false,
        supportsDynamicToolCallbacks: false,
      },
      approvals: {
        supportsCommandApproval: true,
        supportsFileReadApproval: true,
        supportsFileChangeApproval: true,
        supportsApplyPatchApproval: false,
        approvalsHaveNativeRequestIds: false,
        approvalCallbacksAreLiveOnly: true,
        approvalsCanOriginateFromSubagents: false,
      },
      planning: {
        emitsPlanUpdated: true,
        emitsTodoList: true,
        emitsProposedPlan: false,
        supportsStructuredQuestions: true,
        planDeltasHaveItemIds: false,
      },
      subagents: {
        supportsSubagents: false,
        exposesSubagentThreadIds: false,
        emitsSubagentLifecycle: false,
        canWaitForSubagents: false,
        canCloseSubagents: false,
        canForkSubagentThread: false,
      },
      context: {
        acceptsSystemContext: false,
        acceptsDeveloperContext: false,
        acceptsSyntheticUserContext: true,
        canGenerateSummaries: true,
        canConsumeHandoffSummaries: true,
        supportsDeltaHandoff: true,
        supportsFullThreadHandoff: true,
        maxRecommendedHandoffChars: null,
      },
      checkpointing: {
        appCanCheckpointFilesystem: true,
        supportsNestedCheckpointScopes: true,
        providerCanRollbackConversation: true,
        providerRollbackReturnsSnapshot: true,
        providerCanReadConversationSnapshot: false,
      },
      identity: {
        nativeThreadIds: "strong",
        nativeTurnIds: "weak",
        nativeItemIds: "weak",
        nativeRequestIds: "weak",
      },
    };

    const decoded = decodeOrchestrationV2ProviderCapabilities(legacyCapabilities);
    expect(decoded.runtimePolicy).toEqual({ enforcement: "client-boundary" });

    const explicit = decodeOrchestrationV2ProviderCapabilities({
      ...legacyCapabilities,
      runtimePolicy: { enforcement: "native" },
    });
    expect(explicit.runtimePolicy).toEqual({ enforcement: "native" });
  });

  it("decodes historical provider-thread JSON without pendingBackgroundTasks as empty roster", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: "provider-session-1",
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: {
        driver: "claude",
        nativeId: "native-session-1",
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
    });

    expect(providerThread.pendingBackgroundTasks).toEqual([]);
    expect(providerThread.contextUsage).toBeNull();
    expect(providerThread.nativeMetadata).toBeNull();

    const runtimeThread = decodeOrchestrationV2ProviderThread({
      id: "provider-thread-2",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-2",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(runtimeThread.pendingBackgroundTasks).toEqual([]);
    expect(runtimeThread.contextUsage).toBeNull();
    expect(runtimeThread.nativeMetadata).toBeNull();
  });
});

<<<<<<< HEAD
describe("thread shells", () => {
  const shell = {
    id: "thread-test",
    projectId: "project-test",
    title: "Thread",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: "thread-test", parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };

  it("reads a thread whose open stats this build cannot read, without them", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const opens = { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] };
    expect(decode({ ...shell, opens }).opens).toEqual(opens);
    expect(decode({ ...shell, opens: { openedAt: "2026-10-01", score: 1 } }).opens).toBeNull();
  });

  describe.each([
    {
      name: "runtime",
      schema: OrchestrationV2ThreadShell,
      input: { ...shell, createdAt: now, updatedAt: now },
    },
    { name: "JSON", schema: OrchestrationV2ThreadShellJson, input: shell },
  ])("$name shell handoff links", ({ schema, input }) => {
    const decode = Schema.decodeUnknownSync(schema);
    const encode = Schema.encodeSync(schema);
    const handedOffFrom = {
      environmentId: "environment-source",
      threadId: "thread-source",
      title: "Source thread",
      file: "/tmp/source-handoff.md",
    };
    const handedOffTo = {
      environmentId: "environment-target",
      threadId: "thread-target",
      title: "Fresh thread",
    };

    it.each([
      { name: "both links", links: { handedOffFrom, handedOffTo } },
      { name: "only the source link", links: { handedOffFrom } },
      { name: "only the destination link", links: { handedOffTo } },
    ])("round-trips $name unchanged", ({ links }) => {
      const encoded = encode(decode({ ...input, ...links }));
      const decoded = decode(encoded);
      for (const field of ["handedOffFrom", "handedOffTo"] as const) {
        if (field in links) {
          expect(encoded).toHaveProperty(field, links[field]);
          expect(decoded).toHaveProperty(field, links[field]);
        } else {
          expect(encoded).not.toHaveProperty(field);
          expect(decoded).not.toHaveProperty(field);
        }
      }
    });

    it("decodes an older shell with both handoff fields absent", () => {
      const decoded = decode(input);
      expect(decoded).not.toHaveProperty("handedOffFrom");
      expect(decoded).not.toHaveProperty("handedOffTo");
    });
  });
});

describe("command presentation item JSON", () => {
  const updatedAt = "2026-04-20T00:00:00.000Z";
  const base = {
    id: TurnItemId.make("item-1"),
    threadId: ThreadId.make("thread-1"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  } as const;
  const command = { ...base, type: "command_execution", input: "glab mr view -F json" } as const;
  const userMessage = {
    ...base,
    type: "user_message",
    messageId: MessageId.make("message-1"),
    createdBy: "user",
    creationSource: "server",
    inputIntent: "turn_start",
    text: "Example",
    attachments: [],
  } as const;
  const chip = { fact: "status", value: " open ", tone: "info" } as const;
  const summary = { view: "glab.mr.view", chips: [chip] } as const;
  const codecs = [
    { name: "item wire codec", codec: Schema.toCodecJson(OrchestrationV2TurnItem) },
    { name: "item JSON twin", codec: OrchestrationV2TurnItemJson },
  ];

  describe.each(codecs)("$name", ({ codec }) => {
    const encode = Schema.encodeSync(codec);
    const decode = Schema.decodeUnknownSync(codec);

    it.each([
      { name: "an absent summary", item: command },
      { name: "zero chips", item: { ...command, summary: { ...summary, chips: [] } } },
      { name: "one chip with verbatim text", item: { ...command, summary } },
      {
        name: "empty strings and integer counts",
        item: {
          ...command,
          summary: {
            ...summary,
            subject: "",
            service: "",
            chips: [
              { fact: "jobs", count: 0, total: -1, value: "" },
              { fact: "results", count: -1, total: 0 },
            ],
          },
        },
      },
      {
        name: "three ordered chips, duplicates and maximum string lengths",
        item: {
          ...command,
          summary: {
            ...summary,
            subject: "s".repeat(80),
            service: "g".repeat(24),
            chips: [chip, { fact: "results", value: "v".repeat(40) }, chip],
          },
        },
      },
      { name: "an absent command record", item: userMessage },
      {
        name: "a command record",
        item: { ...userMessage, text: "/model opus", commandRecord: "command" },
      },
      {
        name: "an output record",
        item: { ...userMessage, text: "Set model to Opus", commandRecord: "output" },
      },
    ] as const)("round-trips $name", ({ item }) => {
      const json: unknown = JSON.parse(JSON.stringify(encode(item)));
      expect(json).toEqual({ ...item, updatedAt });
      expect(decode(json)).toEqual(item);
    });

    it.each([
      [
        "glab.mr.view",
        [
          { fact: "status", tone: "info" },
          { fact: "approvals", tone: "success" },
          { fact: "unresolvedThreads" },
        ],
      ],
      [
        "glab.ci.get",
        [{ fact: "jobs" }, { fact: "failedJobs", tone: "error" }, { fact: "stages" }],
      ],
      ["glab.ci.status", [{ fact: "status" }, { fact: "error" }]],
      ["recall.turns", [{ fact: "sessions" }, { fact: "messages" }, { fact: "channels" }]],
      ["recall.find", [{ fact: "results" }, { fact: "passages" }]],
      ["mcp-gateway.call", [{ fact: "issueType" }, { fact: "priority" }]],
      [
        "dp.pair.digest",
        [{ fact: "flags" }, { fact: "flag", tone: "warning" }, { fact: "spendUsd" }],
      ],
      ["dp.initiative.show", [{ fact: "parts" }, { fact: "mergedParts" }, { fact: "wave" }]],
    ] as const)("round-trips the %s view and its fact and tone literals", (view, chips) => {
      const item = { ...command, summary: { view, chips } };
      const json: unknown = JSON.parse(JSON.stringify(encode(item)));
      expect(json).toEqual({ ...item, updatedAt });
      expect(decode(json)).toEqual(item);
    });

    it.each([
      ["four chips", { ...summary, chips: [chip, chip, chip, chip] }],
      ["a missing view", { chips: [] }],
      ["an unknown view", { ...summary, view: "glab.issue.view" }],
      ["a missing chip array", { view: "glab.mr.view" }],
      ["a non-array chip list", { ...summary, chips: chip }],
      ["a missing fact", { ...summary, chips: [{ value: "open" }] }],
      ["an unknown fact", { ...summary, chips: [{ fact: "unknown" }] }],
      ["a fractional count", { ...summary, chips: [{ ...chip, count: 1.5 }] }],
      ["a fractional total", { ...summary, chips: [{ ...chip, total: 1.5 }] }],
      ["a string count", { ...summary, chips: [{ ...chip, count: "1" }] }],
      ["a string total", { ...summary, chips: [{ ...chip, total: "1" }] }],
      ["a non-string value", { ...summary, chips: [{ ...chip, value: 1 }] }],
      ["an unknown tone", { ...summary, chips: [{ ...chip, tone: "muted" }] }],
      ["a non-string subject", { ...summary, subject: 1 }],
      ["a non-string service", { ...summary, service: 1 }],
      ["a subject longer than 80", { ...summary, subject: "s".repeat(81) }],
      ["a service longer than 24", { ...summary, service: "g".repeat(25) }],
      ["a value longer than 40", { ...summary, chips: [{ ...chip, value: "v".repeat(41) }] }],
    ] as const)("rejects %s", (_name, invalidSummary) => {
      expect(() => decode({ ...command, summary: invalidSummary, updatedAt })).toThrow();
    });

    it.each(["", "stdout", 1])("rejects commandRecord %j", (commandRecord) => {
      expect(() => decode({ ...userMessage, commandRecord, updatedAt })).toThrow();
    });
  });

  it.each([
    { field: "summary", item: command },
    { field: "commandRecord", item: userMessage },
  ] as const)("decodes a null $field only through the wire codec", ({ field, item }) => {
    const input = { ...item, [field]: null, updatedAt };
    const decodeWireItem = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2TurnItem));
    expect(decodeWireItem(input)).toStrictEqual({ ...item, [field]: undefined });
    expect(() => decodeOrchestrationV2TurnItemJson(input)).toThrow();
  });
});

||||||| 163c174803
describe("thread open stats", () => {
  it("reads a thread whose open stats this build cannot read, without them", () => {
    const shell = {
      id: "thread-test",
      projectId: "project-test",
      title: "Thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: "thread-test", parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    };
    const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const opens = { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] };
    expect(decode({ ...shell, opens }).opens).toEqual(opens);
    expect(decode({ ...shell, opens: { openedAt: "2026-10-01", score: 1 } }).opens).toBeNull();
  });
});

=======
>>>>>>> 48308f146c
describe("background work kinds from older or newer servers", () => {
  const storedNotification = (source: unknown) => ({
    id: "notification",
    threadId: "parent",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-09-09T00:00:00.000Z",
    type: "notification",
    outcome: "completed",
    summary: "Background activity updated",
    source,
  });

  it("decodes notification sources stored before specific kinds existed", () => {
    const sourceOf = (source: unknown) => {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      return item.type === "notification" ? item.source : undefined;
    };
    expect(
      sourceOf({ kind: "background_task", nativeRef: { driver: "claude", nativeId: "task-1" } }),
    ).toEqual({ kind: "background_task" });
    expect(sourceOf({ kind: "background_command" })).toEqual({ kind: "command" });
    expect(sourceOf({ kind: "monitor" })).toEqual({ kind: "monitor" });
  });

  it("sends and stores sources that clients from before specific kinds still decode", () => {
    const PreSpecificKindsNotification = Schema.Struct({
      type: Schema.Literal("notification"),
      source: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("delegated_task"), taskIds: Schema.Array(NodeId) }),
        Schema.Struct({
          kind: Schema.Literals(["background_task", "background_command", "monitor"]),
          nativeRef: Schema.optional(Schema.Unknown),
        }),
      ]),
      outcome: Schema.Literals(["completed", "failed", "cancelled", "updated", "unknown"]),
      summary: Schema.String,
      detail: Schema.optional(Schema.String),
    });
    const decodePreSpecificKinds = Schema.decodeUnknownSync(PreSpecificKindsNotification);
    const sendOverWire = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2TurnItem));
    const cases = [
      [{ kind: "subagent", childThreadId: "child" }, { kind: "background_task" }],
      [{ kind: "subagent" }, { kind: "background_task" }],
      [{ kind: "command" }, { kind: "background_command" }],
      [{ kind: "monitor" }, { kind: "monitor" }],
      [{ kind: "background_task" }, { kind: "background_task" }],
      [
        { kind: "delegated_task", taskIds: ["task-1"], childThreadId: "child" },
        { kind: "delegated_task", taskIds: ["task-1"] },
      ],
    ] as const;
    for (const [source, preSpecificKindsSource] of cases) {
      const item = decodeOrchestrationV2TurnItemJson(storedNotification(source));
      for (const encoded of [encodeOrchestrationV2TurnItemJson(item), sendOverWire(item)]) {
        expect(decodePreSpecificKinds(encoded).source).toEqual(preSpecificKindsSource);
        expect(decodeOrchestrationV2TurnItemJson(encoded)).toEqual(item);
      }
      expect(item).toMatchObject({ source });
    }
  });

  it("decodes a notification source kind from a newer server as generic background work", () => {
    const item = decodeOrchestrationV2TurnItemJson(
      storedNotification({ kind: "workflow", workflowId: "wf-1" }),
    );
    expect(item).toMatchObject({ type: "notification", source: { kind: "background_task" } });
  });

  it("decodes rosters stored before kinds existed, and kinds from a newer server, as generic tasks", () => {
    const providerThread = decodeOrchestrationV2ProviderThreadJson({
      id: "provider-thread-1",
      driver: "claude",
      providerInstanceId: "claudeAgent",
      providerSessionId: null,
      appThreadId: "thread-1",
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-04-20T00:00:00.000Z",
      updatedAt: "2026-04-20T00:00:00.000Z",
      pendingBackgroundTasks: [
        { taskId: "bg-1", description: "Background sleep", taskType: "local_bash" },
        { taskId: "bg-2" },
        { taskId: "bg-3", description: "Nightly", kind: "workflow", schedule: "0 3 * * *" },
        { taskId: "bg-4", description: "npm test", kind: "command" },
        { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
        { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
      ],
    });
    expect(providerThread.pendingBackgroundTasks).toEqual([
      { taskId: "bg-1", description: "Background sleep", kind: "background_task" },
      { taskId: "bg-2", kind: "background_task" },
      { taskId: "bg-3", description: "Nightly", kind: "background_task" },
      { taskId: "bg-4", description: "npm test", kind: "command" },
      { taskId: "bg-5", kind: "subagent", childThreadId: "thread-child" },
      { taskId: "bg-6", kind: "subagent", providerInstanceId: "claudeAgent" },
    ]);
    const encoded = encodeOrchestrationV2ProviderThreadJson(providerThread).pendingBackgroundTasks;
    expect(encoded).toEqual(providerThread.pendingBackgroundTasks);
    const decodePreKindsRoster = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          taskId: TrimmedNonEmptyString,
          description: Schema.optional(TrimmedNonEmptyString),
          taskType: Schema.optional(TrimmedNonEmptyString),
        }),
      ),
    );
    expect(decodePreKindsRoster(encoded).map((task) => task.taskId)).toEqual([
      "bg-1",
      "bg-2",
      "bg-3",
      "bg-4",
      "bg-5",
      "bg-6",
    ]);
    expect(() =>
      decodeOrchestrationV2ProviderThreadJson({
        ...encodeOrchestrationV2ProviderThreadJson(providerThread),
        pendingBackgroundTasks: [{ taskId: "", kind: "command" }],
      }),
    ).toThrow();
  });
});

describe("latestProviderTurnForAttempt", () => {
  it("returns the attempt's highest-ordinal turn, as a Codex goal run spans several", () => {
    const turns = [
      { id: "first", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 3 },
      { id: "other", runAttemptId: RunAttemptId.make("other-attempt"), ordinal: 9 },
      { id: "last", runAttemptId: RunAttemptId.make("goal-attempt"), ordinal: 5 },
      { id: "subagent", runAttemptId: null, ordinal: 7 },
    ];
    expect(latestProviderTurnForAttempt(turns, RunAttemptId.make("goal-attempt"))?.id).toBe("last");
    expect(latestProviderTurnForAttempt(turns, null)).toBeUndefined();
  });
});

describe("repositoryRewindCheckpoint", () => {
  const run = RunId.make("run");
  // Runs 2 and 6 changed the repository; a rewind to run 3 already discarded what run 5 recorded.
  // Run 11's snapshot failed, run 12 left the repository alone, run 13 changed it.
  const checkpoints = [
    { ordinalWithinScope: 1, runId: null, status: "ready" },
    { ordinalWithinScope: 2, runId: run, status: "ready" },
    { ordinalWithinScope: 4, runId: null, status: "stale" },
    { ordinalWithinScope: 5, runId: run, status: "stale" },
    { ordinalWithinScope: 5, runId: null, status: "ready" },
    { ordinalWithinScope: 6, runId: run, status: "ready" },
    { ordinalWithinScope: 8, runId: null, status: "missing" },
    { ordinalWithinScope: 9, runId: run, status: "ready" },
    { ordinalWithinScope: 10, runId: null, status: "missing" },
    { ordinalWithinScope: 11, runId: run, status: "error" },
    { ordinalWithinScope: 12, runId: null, status: "ready" },
    { ordinalWithinScope: 13, runId: run, status: "ready" },
  ] as const;

  it.each([
    { target: 0, restores: 1, why: "the baseline before the first change" },
    { target: 2, restores: 2, why: "the target run's own checkpoint" },
    { target: 3, restores: 5, why: "the baseline before the next change, past stale records" },
    { target: 7, restores: null, why: "nothing: the state before run 9 was never snapshotted" },
    { target: 10, restores: null, why: "nothing: run 11's failed snapshot hides what it changed" },
    {
      target: 11,
      restores: 12,
      why: "the baseline before the next change, its own snapshot failed",
    },
    { target: 14, restores: null, why: "nothing: no later run changed the repository" },
  ])("a rewind to run $target restores $why", ({ target, restores }) => {
    expect(repositoryRewindCheckpoint(checkpoints, target)?.ordinalWithinScope ?? null).toBe(
      restores,
    );
  });
});

describe("withMessageSenderNote", () => {
  const thread = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("t"),
  } as const;
  it.each([
<<<<<<< HEAD
    [
      thread,
      "Hi",
      '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]\n\nHi',
    ],
    [thread, "", '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]'],
||||||| 163c174803
    [thread, "Hi", '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]\n\nHi'],
    [thread, "", '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]'],
=======
    [thread, "Hi", '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]\n\nHi'],
>>>>>>> 48308f146c
    [thread, " /git/review staged", " /git/review staged"],
    [thread, "$deploy ship it", "$deploy ship it"],
    [
<<<<<<< HEAD
      thread,
      "$25 left",
      '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]\n\n$25 left',
    ],
    [
||||||| 163c174803
      thread,
      "$25 left",
      '[RuCode: the agent in RuCode thread "t" sent this message, not the user.]\n\n$25 left',
    ],
    [
=======
>>>>>>> 48308f146c
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: EnvironmentId.make("e"),
          threadId: ThreadId.make("r"),
          title: "x",
        },
      },
      "Hi",
      '[RuCode: the agent in RuCode thread "r" on linked environment "e" sent this message, not the user.]\n\nHi',
    ],
    [
      { createdBy: "user", creationSource: "web", scheduledTaskId: ScheduledTaskId.make("s") },
      "Hi",
      '[RuCode: scheduled task "s" sent this prompt, not the user typing in this chat.]\n\nHi',
    ],
    [
      { createdBy: "agent", creationSource: "mcp" },
      "Hi",
      "[RuCode: this message came through RuCode's tools, not from the user typing in this chat.]\n\nHi",
    ],
    [{ createdBy: "user", creationSource: "web" }, "Hi", "Hi"],
  ] as const)("labels %j's message %j for the provider", (message, text, expected) => {
    expect(withMessageSenderNote(message, text)).toBe(expected);
  });
});

describe("thread stream text-delta contract", () => {
  const codec = Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.output);
  const encodeItem = Schema.encodeSync(codec);
  const decodeItem = Schema.decodeUnknownSync(codec);
  const decodeSubscribeInput = Schema.decodeUnknownSync(OrchestrationV2SubscribeThreadInput);

  it("round-trips message, turn-item, and plan text-delta frames", () => {
    const later = DateTime.makeUnsafe("2026-04-20T00:00:01.000Z");
    const items = [
      {
        kind: "text-delta" as const,
        sequence: 10,
        target: "message" as const,
        id: MessageId.make("msg-1"),
        mirrorItemId: TurnItemId.make("item-1"),
        offset: 5,
        chunk: " world",
        occurredAt: later,
        updatedAt: now,
        mirrorUpdatedAt: later,
        done: true as const,
      },
      {
        kind: "text-delta" as const,
        sequence: 11,
        target: "turn-item" as const,
        id: TurnItemId.make("reasoning-1"),
        offset: 12,
        chunk: " next step",
        occurredAt: later,
      },
      {
        kind: "text-delta" as const,
        sequence: 12,
        target: "plan" as const,
        id: PlanId.make("plan-1"),
        mirrorItemId: TurnItemId.make("plan-item-1"),
        offset: 8,
        chunk: "\n- step 2",
        occurredAt: later,
      },
    ];
    for (const item of items) {
      const wire = JSON.parse(JSON.stringify(encodeItem(item)));
      expect(decodeItem(wire)).toEqual(item);
    }
  });

  it("accepts acceptTextDeltas as an additive opt-in on subscribeThread", () => {
    expect(decodeSubscribeInput({ threadId: "thread-1" })).toEqual({
      threadId: ThreadId.make("thread-1"),
    });
    expect(decodeSubscribeInput({ threadId: "thread-1", acceptTextDeltas: true })).toEqual({
      threadId: ThreadId.make("thread-1"),
      acceptTextDeltas: true,
    });
  });
});
