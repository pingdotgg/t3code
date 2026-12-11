import {
  ThreadId,
  type PluginCard,
  type PluginCardPlacement,
  type PluginDecisionAnswerProgress,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import {
  CheckpointRef,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  TurnItemId,
  RuntimeRequestId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
} from "../../session-logic";
import {
  makeStreamingTimelineFixture,
  makeStreamingWorkTimelineFixture,
  withStreamedText,
} from "../../test-fixtures";
import type { TurnDiffSummary } from "../../types";
import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId } from "@t3tools/contracts";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  liveAnswerPreview,
  deriveMessagesTimelineRowsWithState,
<<<<<<< HEAD
  isTimelineMinimapTurnVisible,
  resolveAssistantMessageCopyState,
  resolveTimelineMinimapHitStrip,
  sameRowsInput,
  timelineEntryStartsResponse,
||||||| 163c174803
  isTimelineMinimapTurnVisible,
  resolveAssistantMessageCopyState,
  resolveTimelineMinimapHitStrip,
=======
>>>>>>> 48308f146c
  type MessagesTimelineRow,
  workEntryDisplayLabel,
  workEntryIsVisibleInGroup,
} from "./MessagesTimeline.logic";

describe("deriveMessagesTimelineRows", () => {
<<<<<<< HEAD
  it.each([
    ["html-render", "reply-run", true],
    ["mcp-app", "reply-run", true],
    ["html-render", "other-run", false],
    ["html-render", null, false],
    [null, null, false],
  ] as const)("suppresses the empty fallback for %s in %s: %s", (kind, renderRun, expected) => {
    const at = "2026-11-06T00:00:00Z";
    const runId = RunId.make("reply-run");
    const renderBase = {
      id: "render",
      createdAt: at,
      runId: renderRun ? RunId.make(renderRun) : null,
    };
    const embedded: TimelineEntry[] =
      kind === "html-render"
        ? [
            {
              ...renderBase,
              kind,
              htmlRender: { attachmentId: "preview", title: "Preview", height: 420 },
            },
          ]
        : kind === "mcp-app"
          ? [
              {
                ...renderBase,
                kind,
                sourceThreadId: ThreadId.make("thread"),
                itemId: TurnItemId.make("app"),
                revision: "1",
                mcpApp: {
                  attachmentId: "app",
                  server: "weather",
                  tool: "weather",
                  resourceUri: "ui://weather",
                },
              },
            ]
          : [];
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        ...embedded,
        {
          kind: "message",
          id: "reply",
          createdAt: at,
          message: {
            id: MessageId.make("reply"),
            role: "assistant",
            runId,
            text: "",
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ],
      latestRun: null,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const reply = rows.find((row) => row.kind === "message" && row.id === "reply");
    expect(reply).toMatchObject({ suppressEmptyResponse: expected });
  });

  it.each(["alone", "before tool", "before commentary and tool"])(
    "keeps an unfinished task update static %s",
    (placement) => {
      const runId = RunId.make("task-update-run");
      const at = "2026-11-06T00:00:00Z";
      const tasks: TimelineEntry = {
        kind: "work",
        id: "tasks",
        createdAt: at,
        entry: {
          id: "tasks",
          runId,
          createdAt: at,
          itemType: "todo_list",
          tone: "info",
          label: "Tasks 0/1 · Inspect the captures",
          toolLifecycleStatus: "inProgress",
        },
      };
      const commentary: TimelineEntry = {
        kind: "message",
        id: "commentary",
        createdAt: at,
        message: {
          id: MessageId.make("commentary"),
          role: "assistant",
          text: "Checking the rendering.",
          runId,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      };
      const tool: TimelineEntry = {
        kind: "work",
        id: "tool",
        createdAt: at,
        entry: {
          id: "tool",
          runId,
          createdAt: at,
          label: "Running sed",
          command: "sed",
          tone: "tool",
          toolLifecycleStatus: "inProgress",
        },
      };
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          tasks,
          ...(placement === "before commentary and tool" ? [commentary] : []),
          ...(placement === "alone" ? [] : [tool]),
        ],
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.id === "tasks")).toMatchObject({
        kind: "work",
        groupedEntries: [tasks.entry],
      });
      expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual(
        placement === "alone" ? [] : [expect.objectContaining({ entry: tool.entry })],
      );
    },
  );

  it("stops stranded thinking after a steer and follows the next thought or tool", () => {
    const runId = RunId.make("steered-run");
    const at = "2026-10-01T06:19:10Z";
    const thought = (id: string): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: at,
      entry: {
        id,
        runId,
        createdAt: at,
        label: "Thinking",
        tone: "thinking",
        itemType: "reasoning",
        detail: id,
        toolLifecycleStatus: "inProgress",
      },
    });
    const steer: TimelineEntry = {
      kind: "message",
      id: "steer",
      createdAt: at,
      message: {
        id: MessageId.make("steer"),
        role: "user",
        text: "Also evaluate speed",
        runId,
        inputIntent: "steer",
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    };
    const first = thought("first-thought");
    const next = thought("next-thought");
    const tool: TimelineEntry = {
      kind: "work",
      id: "tool",
      createdAt: at,
      entry: {
        id: "tool",
        runId,
        createdAt: at,
        label: "Running cat",
        tone: "tool",
        command: "cat file",
        toolLifecycleStatus: "inProgress",
      },
    };
    const rows = (timelineEntries: ReadonlyArray<TimelineEntry>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    expect(rows([first]).find((row) => row.kind === "work-live")).toMatchObject({
      active: true,
      entry: { id: "first-thought" },
    });
    const afterSteer = rows([first, steer]);
    expect(afterSteer.some((row) => row.kind === "work-live")).toBe(false);
    expect(afterSteer.at(-1)?.kind).toBe("thinking");
    expect(afterSteer.find((row) => row.kind === "work")).toMatchObject({
      groupedEntries: [{ id: "first-thought", toolLifecycleStatus: "completed" }],
    });
    for (const entries of [
      [first, steer, next],
      [first, next],
      [first, steer, next, tool],
    ]) {
      const live = rows(entries).filter((row) => row.kind === "work-live" && row.active);
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ entry: { id: entries.at(-1)!.id } });
    }
    expect(first.kind === "work" && first.entry.toolLifecycleStatus).toBe("inProgress");
  });

  it("recovers the failed Sky call stored as a generic js integration", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
    const item = {
      ...source.item,
      type: "dynamic_tool" as const,
      status: "failed" as const,
      title: "js",
      toolName: "node_repl.js",
      toolSource: { key: "mcp:node_repl", name: "node repl", kind: "integration" as const },
      input: {
        title: "Restrict the breakpoint to Git actions",
        code: "await sky.type_text({app:'RuCode (Nightly)',text:'debug(ga.run)'});",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [{ ...source, item }],
      optimisticMessages: [],
    });
    const entry = entries.find((row) => row.kind === "work");
    expect(entry?.kind === "work" && workEntryDisplayLabel(entry.entry, undefined)).toBe(
      "Restrict the breakpoint to Git actions",
    );
    expect(entry?.kind === "work" && entry.entry).toMatchObject({
      toolSurface: "computer",
      toolSource: { key: "computer-use", kind: "computer" },
    });
  });

  it.each(["waiting", "completed"] as const)(
||||||| 163c174803
  it.each([
    ["html-render", "reply-run", true],
    ["mcp-app", "reply-run", true],
    ["html-render", "other-run", false],
    ["html-render", null, false],
    [null, null, false],
  ] as const)("suppresses the empty fallback for %s in %s: %s", (kind, renderRun, expected) => {
    const at = "2026-11-06T00:00:00Z";
    const runId = RunId.make("reply-run");
    const renderBase = {
      id: "render",
      createdAt: at,
      runId: renderRun ? RunId.make(renderRun) : null,
    };
    const embedded: TimelineEntry[] =
      kind === "html-render"
        ? [
            {
              ...renderBase,
              kind,
              htmlRender: { attachmentId: "preview", title: "Preview", height: 420 },
            },
          ]
        : kind === "mcp-app"
          ? [
              {
                ...renderBase,
                kind,
                sourceThreadId: ThreadId.make("thread"),
                itemId: TurnItemId.make("app"),
                revision: "1",
                mcpApp: {
                  attachmentId: "app",
                  server: "weather",
                  tool: "weather",
                  resourceUri: "ui://weather",
                },
              },
            ]
          : [];
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        ...embedded,
        {
          kind: "message",
          id: "reply",
          createdAt: at,
          message: {
            id: MessageId.make("reply"),
            role: "assistant",
            runId,
            text: "",
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ],
      latestRun: null,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const reply = rows.find((row) => row.kind === "message" && row.id === "reply");
    expect(reply).toMatchObject({ suppressEmptyResponse: expected });
  });

  it.each(["alone", "before tool", "before commentary and tool"])(
    "keeps an unfinished task update static %s",
    (placement) => {
      const runId = RunId.make("task-update-run");
      const at = "2026-11-06T00:00:00Z";
      const tasks: TimelineEntry = {
        kind: "work",
        id: "tasks",
        createdAt: at,
        entry: {
          id: "tasks",
          runId,
          createdAt: at,
          itemType: "todo_list",
          tone: "info",
          label: "Tasks 0/1 · Inspect the captures",
          toolLifecycleStatus: "inProgress",
        },
      };
      const commentary: TimelineEntry = {
        kind: "message",
        id: "commentary",
        createdAt: at,
        message: {
          id: MessageId.make("commentary"),
          role: "assistant",
          text: "Checking the rendering.",
          runId,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      };
      const tool: TimelineEntry = {
        kind: "work",
        id: "tool",
        createdAt: at,
        entry: {
          id: "tool",
          runId,
          createdAt: at,
          label: "Running sed",
          command: "sed",
          tone: "tool",
          toolLifecycleStatus: "inProgress",
        },
      };
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          tasks,
          ...(placement === "before commentary and tool" ? [commentary] : []),
          ...(placement === "alone" ? [] : [tool]),
        ],
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.id === "tasks")).toMatchObject({
        kind: "work",
        groupedEntries: [tasks.entry],
      });
      expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual(
        placement === "alone" ? [] : [expect.objectContaining({ entry: tool.entry })],
      );
    },
  );

  it("stops stranded thinking after a steer and follows the next thought or tool", () => {
    const runId = RunId.make("steered-run");
    const at = "2026-10-01T06:19:10Z";
    const thought = (id: string): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: at,
      entry: {
        id,
        runId,
        createdAt: at,
        label: "Thinking",
        tone: "thinking",
        itemType: "reasoning",
        detail: id,
        toolLifecycleStatus: "inProgress",
      },
    });
    const steer: TimelineEntry = {
      kind: "message",
      id: "steer",
      createdAt: at,
      message: {
        id: MessageId.make("steer"),
        role: "user",
        text: "Also evaluate speed",
        runId,
        inputIntent: "steer",
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    };
    const first = thought("first-thought");
    const next = thought("next-thought");
    const tool: TimelineEntry = {
      kind: "work",
      id: "tool",
      createdAt: at,
      entry: {
        id: "tool",
        runId,
        createdAt: at,
        label: "Running cat",
        tone: "tool",
        command: "cat file",
        toolLifecycleStatus: "inProgress",
      },
    };
    const rows = (timelineEntries: ReadonlyArray<TimelineEntry>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    expect(rows([first]).find((row) => row.kind === "work-live")).toMatchObject({
      active: true,
      entry: { id: "first-thought" },
    });
    const afterSteer = rows([first, steer]);
    expect(afterSteer.some((row) => row.kind === "work-live")).toBe(false);
    expect(afterSteer.at(-1)?.kind).toBe("thinking");
    expect(afterSteer.find((row) => row.kind === "work")).toMatchObject({
      groupedEntries: [{ id: "first-thought", toolLifecycleStatus: "completed" }],
    });
    for (const entries of [
      [first, steer, next],
      [first, next],
      [first, steer, next, tool],
    ]) {
      const live = rows(entries).filter((row) => row.kind === "work-live" && row.active);
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ entry: { id: entries.at(-1)!.id } });
    }
    expect(first.kind === "work" && first.entry.toolLifecycleStatus).toBe("inProgress");
  });

  it("recovers the failed Sky call stored as a generic js integration", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems.find((row) => row.item.type === "dynamic_tool")!;
    if (source.item.type !== "dynamic_tool") throw new Error("Expected tool fixture");
    const item = {
      ...source.item,
      type: "dynamic_tool" as const,
      status: "failed" as const,
      title: "js",
      toolName: "node_repl.js",
      toolSource: { key: "mcp:node_repl", name: "node repl", kind: "integration" as const },
      input: {
        title: "Restrict the breakpoint to Git actions",
        code: "await sky.type_text({app:'RuCode (Nightly)',text:'debug(ga.run)'});",
      },
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [{ ...source, item }],
      optimisticMessages: [],
    });
    const entry = entries.find((row) => row.kind === "work");
    expect(entry?.kind === "work" && workEntryDisplayLabel(entry.entry, undefined)).toBe(
      "Restrict the breakpoint to Git actions",
    );
    expect(entry?.kind === "work" && entry.entry).toMatchObject({
      toolSurface: "computer",
      toolSource: { key: "computer-use", kind: "computer" },
    });
  });

  it.each(["waiting", "completed"] as const)(
=======
  it.each(["waiting"] as const)(
>>>>>>> 48308f146c
    "groups approval and user-input requests with commands without expanding them when %s",
    (status) => {
      const fixture = makeStreamingTimelineFixture();
      const source = fixture.visibleTurnItems[0]!;
      const common = {
        ...source.item,
        threadId: fixture.threadId,
        runId: fixture.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status,
      };
      const items: OrchestrationV2ProjectedTurnItem["item"][] = [
        {
          ...common,
          id: TurnItemId.make("command"),
          type: "command_execution",
          input: "pwd",
          output: "",
          summary: undefined,
        },
        {
          ...common,
          id: TurnItemId.make("approval"),
          type: "approval_request",
          requestId: RuntimeRequestId.make("approval-request"),
          requestKind: "command",
          prompt: "Allow pwd?",
        },
        {
          ...common,
          id: TurnItemId.make("input"),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("input-request"),
          questions: [],
        },
      ];
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          ...source,
          item,
          position,
          sourceItemId: item.id,
        })),
        optimisticMessages: [],
      });
      expect(entries.map((entry) => entry.kind)).toEqual(["work", "work", "work"]);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const workRows = rows.filter((row) => row.kind === "work-toggle" || row.kind === "work-live");
      expect(workRows).toHaveLength(1);
      expect(workRows[0]).toMatchObject({ expanded: false });
      const expandedRows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        expandedWorkGroupIds: new Set([workRows[0]!.groupId]),
      });
      const expanded = expandedRows.find((row) => row.kind === "work" && row.isExpandedToolGroup);
      expect(
        expanded?.kind === "work" && expanded.groupedEntries.map((entry) => entry.itemType),
      ).toEqual(["command_execution", "approval_request", "user_input_request"]);
      expect(rows.some((row) => row.kind === "event")).toBe(false);
      expect(workRows[0]).not.toMatchObject({ expanded: true });
      expect(workRows[0]).not.toMatchObject({ isExpandedToolGroup: true });
      const pendingRows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        pendingApprovalRequestIds: new Set([RuntimeRequestId.make("approval-request")]),
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(pendingRows.filter((row) => row.kind === "work")).toContainEqual(
        expect.objectContaining({
          groupedEntries: [expect.objectContaining({ itemType: "approval_request" })],
          isExpandedToolGroup: false,
        }),
      );
      expect(
        pendingRows
          .filter((row) => row.kind === "work-live")
          .flatMap((row) => row.groupedEntries)
          .some((entry) => entry.itemType === "approval_request"),
      ).toBe(false);
      const approvalOnlyRows = deriveMessagesTimelineRows({
        timelineEntries: entries.slice(1, 2),
        pendingApprovalRequestIds: new Set([RuntimeRequestId.make("approval-request")]),
        isWorking: status === "waiting",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(0),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(approvalOnlyRows.some((row) => row.kind === "thinking")).toBe(false);
    },
  );

  it.each(["running", "completed", "superseded"] as const)(
    "keeps system notices visible as non-failing warnings through %s work",
    (state) => {
      const fixture = makeStreamingTimelineFixture();
      const message =
        "Claude changed its safety mode.\nReview the active permission settings before continuing.";
      const source: OrchestrationV2ProjectedTurnItem = {
        ...fixture.visibleTurnItems[0]!,
        sourceItemId: TurnItemId.make("safety-notice"),
        item: {
          id: TurnItemId.make("safety-notice"),
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(fixture.time(1)),
          completedAt: DateTime.makeUnsafe(fixture.time(1)),
          updatedAt: DateTime.makeUnsafe(fixture.time(1)),
          type: "system_notice",
          message,
          title: message,
          status: "completed",
        },
      };
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [source],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.projectedItem).toBe(source);
      expect(notice.entry.sourceActivityKind).toBe("runtime.warning");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
      expect(workEntryDisplayIndicatesToolFailure(notice.entry)).toBe(false);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            ...notice,
            ...(state === "superseded"
              ? {
                  attempt: {
                    id: "old-attempt" as never,
                    runId: fixture.runId,
                    status: "superseded" as const,
                    attemptOrdinal: 0,
                    rootNodeId: "old-root" as never,
                    completedAt: null,
                  },
                }
              : {}),
          },
          {
            id: "nearby-tool",
            kind: "work",
            createdAt: notice.createdAt,
            entry: {
              id: "nearby-tool",
              runId: fixture.runId,
              createdAt: notice.createdAt,
              label: "Ran command",
              tone: "tool",
              toolLifecycleStatus: "completed",
            },
          },
          {
            id: "terminal-message",
            kind: "message",
            createdAt: notice.createdAt,
            message: {
              id: MessageId.make("terminal-message"),
              runId: fixture.runId,
              role: "assistant",
              text: "Continuing with the selected settings.",
              createdAt: notice.createdAt,
              updatedAt: notice.createdAt,
              streaming: state === "running",
            },
          },
        ],
        isWorking: state === "running",
        activeTurnStartedAt: notice.createdAt,
        latestRun: {
          runId: fixture.runId,
          status: state === "running" ? "running" : "completed",
          startedAt: notice.createdAt,
          completedAt: state === "running" ? null : notice.createdAt,
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      const row = rows.find(
        (row) => row.kind === "work" && row.groupedEntries.includes(notice.entry),
      );
      expect(row).toMatchObject({ kind: "work", groupedEntries: [notice.entry] });
    },
  );

  it.each([false])(
    "gives live compaction the activity slot and restores Thinking (runless: %s)",
    (runless) => {
      const fixture = makeStreamingTimelineFixture();
      const last = fixture.visibleTurnItems.at(-1)!;
      if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
      const compact = {
        ...last,
        item: {
          ...last.item,
          type: "compaction" as const,
          status: "running" as const,
          driver: null,
          beforeTokenCount: 899_000,
        },
      };
      const input = {
        isWorking: true,
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      };
      const runningEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), compact],
        optimisticMessages: [],
      });
      const runningRows = deriveMessagesTimelineRows({
        ...input,
        runningRunId: runless ? null : fixture.runId,
        runlessWorkActive: runless,
        timelineEntries: runless
          ? runningEntries.map((entry) =>
              entry.kind === "work" ? { ...entry, entry: { ...entry.entry, runId: null } } : entry,
            )
          : runningEntries,
      });
      expect(runningRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: true,
        label: "Compacting context",
      });
      expect(runningRows.some((row) => row.kind === "thinking")).toBe(false);

      const completedRows = deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            ...fixture.visibleTurnItems.slice(0, -1),
            {
              ...compact,
              item: { ...compact.item, status: "completed", afterTokenCount: 19_000 },
            },
          ],
          optimisticMessages: [],
        }),
      });
      expect(completedRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: false,
        label: "Context compacted 899K → 19K tokens",
        tokenCounts: { before: "899K", after: "19K" },
      });
      expect(completedRows.at(-1)?.kind).toBe("thinking");

      const settledRows = deriveMessagesTimelineRows({
        ...input,
        isWorking: false,
        timelineEntries: runningEntries,
      });
      expect(settledRows.find((row) => row.kind === "context-compaction")).toMatchObject({
        active: false,
      });
      const stable = computeStableMessagesTimelineRows(runningRows, {
        result: [],
        byId: new Map(),
      });
      expect(computeStableMessagesTimelineRows(settledRows, stable).result).toEqual(settledRows);
    },
  );

  it("rewinds the first visible run to thread start after a rewind", () => {
    const checkpoint = {
      runId: "turn-1" as never,
      completedAt: "2026-01-01T00:00:30Z",
      assistantMessageId: "assistant-1" as never,
      checkpointTurnCount: 2,
      checkpointRef: "checkpoint-1" as never,
      status: "ready" as const,
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Do the thing",
            runId: "turn-1" as never,
            inputIntent: "turn_start",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Done",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [checkpoint],
      supportsConversationRollback: true,
      threadStartCheckpointAvailable: true,
    });

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    expect(userRow?.revertTurnCount).toBe(0);
  });

  it.each([1])("folds %i completed activities after the terminal response", (count) => {
    const runId = RunId.make("turn-1");
    const timelineEntries = [
      {
        id: "work-entry-before-text",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "work-before-text",
          createdAt: "2026-01-01T00:00:01Z",
          runId,
          label: "Status updated",
          tone: "info" as const,
        },
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "CI is re-running. Waiting.",
          runId,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      ...Array.from({ length: count }, (_, index) => ({
        id: `work-entry-after-text-${index}`,
        kind: "work" as const,
        createdAt: `2026-01-01T00:00:0${index + 7}Z`,
        entry: {
          id: `work-after-text-${index}`,
          createdAt: `2026-01-01T00:00:0${index + 7}Z`,
          runId,
          label: "Ran command",
          tone: "tool" as const,
          itemType: "command_execution" as const,
          toolLifecycleStatus: "completed" as const,
        },
      })),
    ];

    const input = {
      latestRun: {
        runId,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:10Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = deriveMessagesTimelineRows({ ...input, timelineEntries });

    expect(rows.map((row) => row.id)).toEqual(["turn-fold:turn-1", "assistant-final-entry"]);
    const expanded = deriveMessagesTimelineRows({
      ...input,
      timelineEntries,
      expandedRunIds: new Set([runId]),
    });
    expect(
      expanded.some(
        (row) =>
          row.id === "work-entry-after-text-0" ||
          (row.kind === "work-toggle" &&
            row.id === "work-toggle:work-entry-after-text-0" &&
            row.hiddenCount === count),
      ),
    ).toBe(true);

    const failedEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === "work-entry-after-text-0"
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "failed" as const } }
        : entry,
    );
    const failedRows = deriveMessagesTimelineRows({ ...input, timelineEntries: failedEntries });
    expect(failedRows.some((row) => row.id === "work-entry-after-text-0")).toBe(true);

    const pendingEntries = timelineEntries.map((entry) =>
      entry.kind === "work" && entry.id === "work-entry-after-text-0"
        ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus: "inProgress" as const } }
        : entry,
    );
    const pendingRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: pendingEntries,
      latestRun: { ...input.latestRun, status: "running", completedAt: null },
      isWorking: true,
      activeTurnStartedAt: input.latestRun.startedAt,
    });
    expect(
      pendingRows.some((row) => row.kind === "work-live" && row.entry.id === "work-after-text-0"),
    ).toBe(true);
    for (const expandedRunIds of [new Set<RunId>(), new Set([runId])]) {
      const settledRows = deriveMessagesTimelineRows({
        ...input,
        timelineEntries: pendingEntries,
        latestRun: { ...input.latestRun, status: "failed" },
        expandedRunIds,
      });
      expect(
        settledRows
          .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
          .map((entry) => entry.id),
      ).toContain("work-after-text-0");
      expect(settledRows.some((row) => row.kind === "work-live")).toBe(false);
    }
  });

  it("splits a settled turn's work at each steer and keeps the total time on top", () => {
    const runId = RunId.make("steered-run");
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const message = (
      id: string,
      second: number,
      role: "user" | "assistant",
      inputIntent?: "turn_start" | "steer",
    ): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        ...(inputIntent ? { inputIntent } : {}),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const work = (id: string, second: number): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: time(second),
      entry: { id, createdAt: time(second), runId, label: "Ran command", tone: "tool" },
    });
    const rows = (expandedRunIds: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("prompt", 0, "user", "turn_start"),
          work("work-before-steer", 4),
          message("steer", 10, "user", "steer"),
          work("work-after-steer", 15),
          message("final", 30, "assistant"),
          {
            kind: "event",
            id: "late-subagent",
            createdAt: time(50),
            projectedItem: { item: { type: "subagent", status: "completed", runId } } as never,
          },
        ],
        // A later wake run is the latest, so this turn's times come from its entries.
        latestRun: {
          runId: RunId.make("wake-run"),
          status: "completed",
          startedAt: time(55),
          completedAt: time(58),
        },
        isWorking: false,
        expandedRunIds,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const segmentKey = RunId.make(`${runId}:steer:steer`);
    const collapsed = rows(new Set());
    expect(collapsed.map((row) => row.id)).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "final",
      "late-subagent",
    ]);
    expect(collapsed[1]).toMatchObject({ label: "Worked for 30s" });
    expect(collapsed[3]).toMatchObject({ label: "Continued for 20s", createdAt: time(10) });

    expect(rows(new Set([segmentKey])).map((row) => row.id)).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "work-after-steer",
      "final",
      "late-subagent",
    ]);
  });

  it("keeps the previous turn folded while a newly sent message awaits its turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Done",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:22Z",
            streaming: false,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "yooo",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:22Z",
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
      "user-followup-entry",
      "working-indicator-row",
      "live-activity-row",
    ]);
    const finalRow = rows.find((row) => row.id === "assistant-final-entry");
    expect(finalRow?.kind === "message" && finalRow.showAssistantMeta).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: "thinking" });
  });

  it("does not show Thinking once the provider turn has ended or its reply is streaming", () => {
    const input = {
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message" as const,
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user" as never,
            role: "user" as const,
            text: "Take over the queue",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    expect(deriveMessagesTimelineRows(input).at(-1)?.kind).toBe("thinking");
    const ended = deriveMessagesTimelineRows({
      ...input,
      latestRun: { ...input.latestRun, turnEnded: true },
    });
    expect(ended.some((row) => row.kind === "thinking")).toBe(false);

    const streamingReply = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        ...input.timelineEntries,
        {
          id: "assistant-entry",
          kind: "message" as const,
          createdAt: "2026-01-01T00:00:05Z",
          message: {
            id: "assistant" as never,
            role: "assistant" as const,
            text: "Here is the first paragraph of the answer",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:05Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: true,
          },
        },
      ],
    });
    expect(streamingReply.at(-1)?.id).toBe("assistant-entry");
    expect(streamingReply.some((row) => row.kind === "thinking")).toBe(false);
  });

  it("keeps an actually running tool in the shared activity row", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "running-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "running-command",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running rg",
            command: "rg toolCall",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "completed-edit-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "completed-edit",
            createdAt: "2026-01-01T00:00:06Z",
            runId: "turn-1" as never,
            label: "Edited files",
            requestKind: "file-change",
            changedFiles: ["src/one.ts", "src/two.ts"],
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
        {
          id: "completed-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "completed-command",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Ran tests",
            command: "vp test run",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.kind)).toEqual(["working", "work-live"]);
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "running-command" },
      active: true,
      groupedEntries: [
        { id: "running-command" },
        { id: "completed-edit" },
        { id: "completed-command" },
      ],
    });
  });

  it("folds each run of a provider-native subagent thread like a normal turn", () => {
    const threadId = ThreadId.make("subagent-child");
    const rootNodeId = NodeId.make("task-root");
    const at = (second: number) =>
      DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 25, 22, 51, second)).toISOString());
    const base = (id: string, ordinal: number, second: number, endSecond = second) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: at(second),
      completedAt: at(endSecond),
      updatedAt: at(endSecond),
    });
    const prompt = (id: string, ordinal: number, second: number) => ({
      ...base(id, ordinal, second),
      type: "user_message" as const,
      messageId: MessageId.make(id),
      text: `Prompt ${id}`,
      attachments: [],
      inputIntent: "turn_start" as const,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
    });
    const answer = (id: string, ordinal: number, second: number) => ({
      ...base(id, ordinal, second),
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      text: `Answer ${id}`,
      streaming: false,
    });
    type ResumeState = "running" | "completed" | "failed";
    const items = (resume: ResumeState) =>
      [
        prompt("launch", 1, 0),
        { ...base("launch-ls", 2, 4), type: "command_execution" as const, input: "ls src" },
        {
          ...base("launch-thinking", 3, 8),
          type: "reasoning" as const,
          title: "Thinking",
          text: "Not there.",
          streaming: false,
        },
        answer("launch-answer", 4, 8),
        prompt("resume", 5, 72),
        {
          ...base("resume-ls", 6, 77),
          type: "command_execution" as const,
          input: "ls src",
          status: resume === "running" ? ("running" as const) : ("completed" as const),
          completedAt: resume === "running" ? null : at(77),
        },
        ...(resume === "failed"
          ? [
              {
                ...base("resume-error", 7, 80),
                type: "error" as const,
                status: "failed" as const,
                failure: {
                  class: "provider_error" as const,
                  message: "Subagent failed",
                  code: null,
                  retryable: null,
                },
              },
            ]
          : []),
        ...(resume === "running" ? [] : [answer("resume-answer", 8, 80)]),
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }));
    const rows = (input: {
      resume: ResumeState;
      working: boolean;
      expandedRunIds?: ReadonlySet<RunId>;
    }) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items(input.resume),
          optimisticMessages: [],
        }),
        latestRun: null,
        isWorking: input.working,
        runlessWorkActive: input.working,
        ...(input.expandedRunIds === undefined ? {} : { expandedRunIds: input.expandedRunIds }),
        activeTurnStartedAt: input.working ? DateTime.formatIso(at(72)) : null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
      timeline.map((row) =>
        row.kind === "turn-fold"
          ? `fold:${row.label}`
          : row.kind === "message"
            ? `${row.message.role}:${row.message.id}`
            : row.kind,
      );

    const settled = rows({ resume: "completed", working: false });
    expect(shape(settled)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);

    const launchFold = settled.find((row) => row.kind === "turn-fold");
    if (launchFold?.kind !== "turn-fold") throw new Error("Expected the launch fold");
    const expanded = rows({
      resume: "completed",
      working: false,
      expandedRunIds: new Set([launchFold.runId]),
    });
    expect(shape(expanded)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "work-toggle",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);

    expect(shape(rows({ resume: "running", working: true }))).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "working",
      "work-live",
    ]);

    expect(shape(rows({ resume: "failed", working: false }))).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "work",
      "assistant:resume-answer",
    ]);
  });

  it("keeps answered questions in their own row outside tool groups and turn folds", () => {
    const threadId = ThreadId.make("answered-question-thread");
    const runId = RunId.make("answered-question-run");
    const requestId = RuntimeRequestId.make("scope-question");
    const at = (second: number) =>
      DateTime.makeUnsafe(new Date(Date.UTC(2026, 9, 17, 12, 0, second)).toISOString());
    const base = (id: string, ordinal: number, second: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: at(second),
      completedAt: at(second),
      updatedAt: at(second),
    });
    const command = (id: string, ordinal: number, second: number) => ({
      ...base(id, ordinal, second),
      type: "command_execution" as const,
      input: `cat ${id}`,
    });
    const items = (settled: boolean) =>
      [
        {
          ...base("prompt", 0, 0),
          type: "user_message" as const,
          messageId: MessageId.make("prompt"),
          text: "Pick a repository",
          attachments: [],
          inputIntent: "turn_start" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
        command("before", 1, 1),
        {
          ...base("question", 2, 2),
          type: "user_input_request" as const,
          requestId,
          questions: [],
          questionAnswer: {
            requestId,
            questionTextById: { scope: "Which repository?" },
            answers: { scope: "The private one" },
            attachmentsByQuestionId: {},
          },
        },
        command("after", 3, 3),
        settled
          ? {
              ...base("answer", 4, 5),
              type: "assistant_message" as const,
              messageId: MessageId.make("answer"),
              text: "Done",
              streaming: false,
            }
          : { ...command("running", 4, 4), status: "running" as const, completedAt: null },
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }));
    const rows = (settled: boolean, expandedRunIds?: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items(settled),
          optimisticMessages: [],
        }),
        latestRun: {
          runId,
          status: settled ? "completed" : "running",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: settled ? DateTime.formatIso(at(5)) : null,
        },
        runningRunId: settled ? null : runId,
        isWorking: !settled,
        activeTurnStartedAt: settled ? null : DateTime.formatIso(at(0)),
        ...(expandedRunIds === undefined ? {} : { expandedRunIds }),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
      timeline.map((row) =>
        row.kind === "turn-fold"
          ? "fold"
          : row.kind === "message"
            ? `${row.message.role}:${row.message.id}`
            : row.kind === "work" || row.kind === "work-live"
              ? `${row.kind}:${row.groupedEntries.map((entry) => entry.id).join(" + ")}`
              : row.kind,
      );

    expect(shape(rows(true))).toEqual(["user:prompt", "fold", "work:question", "assistant:answer"]);
    expect(shape(rows(true, new Set([runId])))).toEqual([
      "user:prompt",
      "fold",
      "work:before",
      "work:question",
      "work:after",
      "assistant:answer",
    ]);
    expect(shape(rows(false))).toEqual([
      "user:prompt",
      "working",
      "work:before",
      "work:question",
      "work-live:after + running",
    ]);
  });

  it("shows images the agent viewed outside their collapsed tool group", () => {
    const threadId = ThreadId.make("viewed-images-thread");
    const runId = RunId.make("viewed-images-run");
    const at = (second: number) =>
      DateTime.makeUnsafe(new Date(Date.UTC(2026, 10, 4, 12, 0, second)).toISOString());
    const base = (id: string, ordinal: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: at(ordinal),
      completedAt: at(ordinal),
      updatedAt: at(ordinal),
    });
    const read = (
      id: string,
      ordinal: number,
      filePath: string,
      status: "completed" | "failed" = "completed",
    ) => ({
      ...base(id, ordinal),
      status,
      type: "dynamic_tool" as const,
      toolName: "Read",
      // Claude and ACP adapters tag reads of image files even when the read fails.
      ...(filePath.endsWith(".png") ? { viewedImagePath: filePath } : {}),
      input: { file_path: filePath },
      ...(status === "failed" ? { output: "Error: File does not exist." } : {}),
    });
    const items = (settled: boolean) =>
      [
        {
          ...base("prompt", 0),
          type: "user_message" as const,
          messageId: MessageId.make("prompt"),
          text: "Show me the mockups",
          attachments: [],
          inputIntent: "turn_start" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
        },
        read("read-sidebar", 1, "/repo/docs/sidebar.png"),
        read("read-notes", 2, "/repo/docs/notes.md"),
        read("read-missing", 3, "/repo/docs/missing.png", "failed"),
        read("read-sidebar-again", 4, "/repo/docs/sidebar.png"),
        read("read-topbar", 5, "/repo/docs/topbar.png"),
        settled
          ? {
              ...base("answer", 6),
              type: "assistant_message" as const,
              messageId: MessageId.make("answer"),
              text: "Here are both layouts",
              streaming: false,
            }
          : {
              ...base("ask-again", 6),
              status: "waiting" as const,
              completedAt: null,
              type: "user_input_request" as const,
              requestId: RuntimeRequestId.make("layout-question"),
              questions: [],
            },
      ].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }));
    const viewedImages = (settled: boolean, expandedRunIds?: ReadonlySet<RunId>) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items(settled),
          optimisticMessages: [],
        }),
        latestRun: {
          runId,
          status: settled ? "completed" : "running",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: settled ? DateTime.formatIso(at(5)) : null,
        },
        runningRunId: settled ? null : runId,
        isWorking: !settled,
        activeTurnStartedAt: settled ? null : DateTime.formatIso(at(0)),
        ...(expandedRunIds === undefined ? {} : { expandedRunIds }),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      return rows.flatMap((row, index) =>
        row.kind === "viewed-images"
          ? [{ after: rows[index - 1]?.kind, paths: row.images.map(({ path }) => path) }]
          : [],
      );
    };
    const paths = ["/repo/docs/sidebar.png", "/repo/docs/topbar.png"];

    expect(viewedImages(false)).toEqual([{ after: "work-live", paths }]);
    // A settled turn's fold keeps hiding its work, images included, until it is opened.
    expect(viewedImages(true)).toEqual([]);
    expect(viewedImages(true, new Set([runId]))).toEqual([{ after: "work-toggle", paths }]);
  });

  it("reuses one activity row for initial thinking and the latest tool", () => {
    const deriveRows = (
      toolLifecycleStatus: "inProgress" | "completed" | "failed" | "declined" | null,
      expandedWorkGroupIds?: ReadonlySet<string>,
    ) =>
      deriveMessagesTimelineRows({
        ...(expandedWorkGroupIds ? { expandedWorkGroupIds } : {}),
        timelineEntries:
          toolLifecycleStatus === null
            ? []
            : [
                {
                  id: "latest-command-entry",
                  kind: "work",
                  createdAt: "2026-01-01T00:00:05Z",
                  entry: {
                    id: "latest-command",
                    createdAt: "2026-01-01T00:00:05Z",
                    runId: "turn-1" as never,
                    label: toolLifecycleStatus === "inProgress" ? "Running rg" : "Ran rg",
                    command: "rg toolCall",
                    requestKind: "command",
                    tone: "tool" as const,
                    toolLifecycleStatus,
                    ...(toolLifecycleStatus === "inProgress" ? { detail: "exit code 1" } : {}),
                  },
                },
              ],
        latestRun: {
          runId: "turn-1" as never,
          status: "running",
          startedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const initialRows = deriveRows(null);
    const runningRows = deriveRows("inProgress");
    const completedRows = deriveRows("completed");
    const failedRows = deriveRows("failed");
    const declinedRows = deriveRows("declined");
    const initialActivityRow = initialRows.find((row) => row.id === "live-activity-row");
    const runningActivityRow = runningRows.find((row) => row.id === "live-activity-row");
    const completedActivityRow = completedRows.find((row) => row.id === "live-activity-row");

    expect(initialActivityRow).toMatchObject({ kind: "thinking" });
    expect(runningActivityRow).toMatchObject({ kind: "work-live", active: true });
    expect(completedActivityRow).toMatchObject({ kind: "work-live", active: true });
    expect(failedRows.some((row) => row.kind === "work-live")).toBe(false);
    expect(failedRows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
    const failedThinkingRow = failedRows.at(-1);
    const failedGroupId =
      failedThinkingRow?.kind === "thinking" ? failedThinkingRow.groupId : undefined;
    expect(failedGroupId).toBeDefined();
    const expandedFailedRows = deriveRows("failed", new Set([failedGroupId!]));
    expect(expandedFailedRows.slice(-2)).toMatchObject([
      { kind: "thinking", id: "live-activity-row", expanded: true },
      {
        kind: "work",
        isExpandedToolGroup: true,
        groupedEntries: [{ id: "latest-command" }],
      },
    ]);
    expect(declinedRows.find((row) => row.kind === "work-live")).toMatchObject({ active: false });
    expect(declinedRows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
    expect(initialRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(runningRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(completedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(failedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
    expect(declinedRows.filter((row) => row.id === "live-activity-row")).toHaveLength(1);
  });
<<<<<<< HEAD

  it("does not fold the session's running turn when latestRun regresses", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "previous-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "previous-work",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "continue",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
        {
          id: "running-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "running-work",
            createdAt: "2026-01-01T00:01:05Z",
            runId: "turn-2" as never,
            label: "Searched files",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:25Z",
      },
      runningRunId: "turn-2" as never,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.filter((row) => row.kind === "turn-fold").map((row) => row.runId)).toEqual([
      "turn-1",
    ]);
    expect(rows.map((row) => row.id)).toContain("live-activity-row");
  });

  it.each([
    ["the later success is hidden", ["failed", "completed", "info"], false],
    ["the later success is visible", ["failed", "info", "completed"], false],
    ["an error-toned entry recovers", ["error", "info", "completed"], false],
    ["the final failure is hidden", ["completed", "failed", "info"], true],
    ["the final failure is visible", ["failed", "info", "failed"], true],
    ["the only failure is visible", ["completed", "info", "failed"], true],
  ] as const)(
    "uses the final tool call for mixed work groups when %s",
    (_, statuses, hasFailure) => {
      const timelineEntries = statuses.map((status, index) => {
        const id = `work-${index}`;
        const createdAt = `2026-01-01T00:00:0${index}Z`;

        return {
          id: `work-entry-${index}`,
          kind: "work" as const,
          createdAt,
          entry:
            status === "info"
              ? { id, createdAt, label: "Status updated", tone: "info" as const }
              : status === "error"
                ? { id, createdAt, label: "Command failed", tone: "error" as const }
                : {
                    id,
                    createdAt,
                    label: "Ran command",
                    tone: "tool" as const,
                    toolLifecycleStatus: status,
                  },
        };
      });

      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
        hiddenCount: statuses.some((status) => status === "error") ? 2 : 3,
        summary: statuses.some((status) => status === "error")
          ? "Received 1 update and used 1 tool"
          : "Used 2 tools and received 1 update",
        hasFailure,
      });
      if (statuses.some((status) => status === "error")) {
        expect(rows[0]).toMatchObject({
          kind: "work",
          groupedEntries: [{ tone: "error", label: "Command failed" }],
        });
      }
    },
  );

  describe("Claude command records", () => {
    const at = "2026-11-28T00:00:00Z";
    const commandEntry = (
      id: string,
      text: string,
      commandRecord?: "command" | "output",
    ): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role: "user",
        text,
        runId: null,
        streaming: false,
        createdAt: at,
        updatedAt: at,
        inputIntent: "turn_start",
      },
      projectedItem: {
        item: { type: "user_message", messageId: id, text, commandRecord },
      } as unknown as OrchestrationV2ProjectedTurnItem,
    });
    const reply: TimelineEntry = {
      kind: "message",
      id: "reply",
      createdAt: at,
      message: {
        id: MessageId.make("reply"),
        role: "assistant",
        text: "Switched.",
        runId: null,
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    };
    const derive = (timelineEntries: TimelineEntry[]) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: null,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    it("turns an output record into one system note between the command and the reply", () => {
      const rows = derive([
        commandEntry("cmd", "/model opus", "command"),
        commandEntry("note", "Set model to `Opus 5.5`", "output"),
        reply,
      ]);
      expect(rows.map((row) => row.kind)).toEqual(["message", "system-note", "message"]);
      expect(rows[1]).toMatchObject({
        kind: "system-note",
        id: "note",
        text: "Set model to Opus 5.5",
      });
    });

    it.each(["", "   \n"])("renders no row for an output record with text %j", (text) => {
      const rows = derive([commandEntry("note", text, "output"), reply]);
      expect(rows.map((row) => row.id)).toEqual(["reply"]);
    });

    it.each([
      ["/model opus", { name: "/model", args: "opus" }],
      ["/clear", { name: "/clear", args: "" }],
      ["/review  the diff\nplease", { name: "/review", args: "the diff\nplease" }],
    ])("keeps %j as a message row carrying its command parts", (text, localCommand) => {
      const rows = derive([commandEntry("cmd", text, "command")]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "message", id: "cmd", localCommand });
    });

    it("gives no command parts to a command record whose text is not a slash command", () => {
      const rows = derive([commandEntry("cmd", "opus", "command")]);
      expect(rows[0]).toMatchObject({ kind: "message" });
      expect(rows[0]).not.toHaveProperty("localCommand");
    });

    it.each([
      ["a slash-led prompt typed in a client", "/model opus", undefined],
      ["an absolute path", "/usr/bin/env node", undefined],
    ] as const)("leaves %s without command parts", (_label, text, record) => {
      const rows = derive([commandEntry("cmd", text, record)]);
      expect(rows[0]).toMatchObject({ kind: "message", id: "cmd" });
      expect(rows[0]).not.toHaveProperty("localCommand");
    });

    it("does not let a note start a response or count as a user prompt", () => {
      const note = commandEntry("note", "Set model to `Opus 5.5`", "output");
      expect(timelineEntryStartsResponse(note)).toBe(false);
      expect(timelineEntryStartsResponse(commandEntry("cmd", "/model opus", "command"))).toBe(true);
    });
  });
||||||| 163c174803

  it("does not fold the session's running turn when latestRun regresses", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "previous-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "previous-work",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "continue",
            runId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
        {
          id: "running-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "running-work",
            createdAt: "2026-01-01T00:01:05Z",
            runId: "turn-2" as never,
            label: "Searched files",
            tone: "tool" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:25Z",
      },
      runningRunId: "turn-2" as never,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.filter((row) => row.kind === "turn-fold").map((row) => row.runId)).toEqual([
      "turn-1",
    ]);
    expect(rows.map((row) => row.id)).toContain("live-activity-row");
  });

  it.each([
    ["the later success is hidden", ["failed", "completed", "info"], false],
    ["the later success is visible", ["failed", "info", "completed"], false],
    ["an error-toned entry recovers", ["error", "info", "completed"], false],
    ["the final failure is hidden", ["completed", "failed", "info"], true],
    ["the final failure is visible", ["failed", "info", "failed"], true],
    ["the only failure is visible", ["completed", "info", "failed"], true],
  ] as const)(
    "uses the final tool call for mixed work groups when %s",
    (_, statuses, hasFailure) => {
      const timelineEntries = statuses.map((status, index) => {
        const id = `work-${index}`;
        const createdAt = `2026-01-01T00:00:0${index}Z`;

        return {
          id: `work-entry-${index}`,
          kind: "work" as const,
          createdAt,
          entry:
            status === "info"
              ? { id, createdAt, label: "Status updated", tone: "info" as const }
              : status === "error"
                ? { id, createdAt, label: "Command failed", tone: "error" as const }
                : {
                    id,
                    createdAt,
                    label: "Ran command",
                    tone: "tool" as const,
                    toolLifecycleStatus: status,
                  },
        };
      });

      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      expect(rows.find((row) => row.kind === "work-toggle")).toMatchObject({
        hiddenCount: statuses.some((status) => status === "error") ? 2 : 3,
        summary: statuses.some((status) => status === "error")
          ? "Received 1 update and used 1 tool"
          : "Used 2 tools and received 1 update",
        hasFailure,
      });
      if (statuses.some((status) => status === "error")) {
        expect(rows[0]).toMatchObject({
          kind: "work",
          groupedEntries: [{ tone: "error", label: "Command failed" }],
        });
      }
    },
  );
=======
>>>>>>> 48308f146c
});

describe("v2 run and attempt history", () => {
  it("folds settled-turn commentary and work behind a Worked-for row", () => {
    const timelineEntries = [
      {
        id: "user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "user-1" as never,
          role: "user" as const,
          text: "Build it",
          runId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "assistant-thought-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-thought" as never,
          role: "assistant" as const,
          text: "Looking around first.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:08Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:08Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        },
      },
      {
        id: "provider-recovered-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:09Z",
        entry: {
          id: "provider-recovered",
          createdAt: "2026-01-01T00:00:09Z",
          runId: "turn-1" as never,
          label: "Provider recovered (2/5 retries)",
          tone: "info" as const,
          itemType: "error" as const,
          toolLifecycleStatus: "completed" as const,
        },
      },
      {
        id: "thread-created-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:10Z",
        projectedItem: {
          item: {
            type: "thread_created",
          },
        } as never,
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Done",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:22Z",
          streaming: false,
        },
      },
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = collapsedRows.find(
      (row): row is Extract<(typeof collapsedRows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.expanded).toBe(false);
    expect(foldRow?.label).toBe("Worked for 22s");
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-thought-entry",
      "work-toggle:work-entry-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
    const openedActivity = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const expandedWork = openedActivity.find((row) => row.kind === "work");
    expect(expandedWork?.kind === "work" ? expandedWork.groupedEntries : []).toEqual([
      expect.objectContaining({ id: "work-1" }),
      expect.objectContaining({ id: "provider-recovered" }),
    ]);
  });

  describe("replies kept outside a turn fold", () => {
    const runId = RunId.make("turn-1");
    const at = (second: number) => `2026-01-01T00:00:0${second}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      text: string,
      second: number,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(second),
      message: {
        id: id as never,
        role,
        text,
        runId,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
      },
    });
    const tool = (id: string, second: number, toolName?: string): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(second),
      entry: {
        id,
        createdAt: at(second),
        runId,
        label: "Ran tool",
        tone: "tool",
        itemType: toolName === undefined ? "command_execution" : "dynamic_tool",
        ...(toolName === undefined
          ? {}
          : {
              projectedItem: {
                item: { id, type: "dynamic_tool", toolName, runId },
              } as never,
            }),
      },
    });
    const rowIds = (timelineEntries: TimelineEntry[], toolCallVisibility?: "zen" | "hideAll") =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(toolCallVisibility === undefined ? {} : { toolCallVisibility }),
      }).map((row) => row.id);
    const summary =
      "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.";

    it("keeps the answer before a sign-off that only housekeeping tools separate", () => {
      const entries = [
        message("user-1", "user", "Ship the PR", 0),
        tool("work-edit", 2),
        message("assistant-summary", "assistant", summary, 5),
        tool("work-watch", 6, "mcp__t3-code__watch_pull_request"),
        message("assistant-final", "assistant", "Watching #25632.", 8),
      ];
      expect(rowIds(entries)).toEqual([
        "user-1",
        "turn-fold:turn-1",
        "assistant-summary",
        "assistant-final",
      ]);
      expect(rowIds(entries, "zen")).toEqual(["user-1", "assistant-summary", "assistant-final"]);
    });
  });

  it("hides tool calls or everything but the final answer", () => {
    const runId = RunId.make("turn-1");
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      second: number,
      inputIntent?: "steer",
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(second),
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId: role === "user" ? null : runId,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
        ...(inputIntent ? { inputIntent } : {}),
      },
    });
    const command = (
      id: string,
      status: "completed" | "failed",
      second: number,
    ): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(second),
      entry: {
        id,
        createdAt: at(second),
        runId,
        label: "Ran command",
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: status,
      },
    });
    const [user, step, passed, failed, final] = [
      message("user", "user", 0),
      message("step", "assistant", 5),
      command("passed", "completed", 8),
      command("failed", "failed", 9),
      message("final", "assistant", 20),
    ];
    const running = { runId, status: "running" as const, startedAt: at(0), completedAt: null };
    const ended = { ...running, turnEnded: true };
    const rows = (
      timelineEntries: ReadonlyArray<TimelineEntry>,
      toolCallVisibility: "hideSuccessful" | "hideAll" | "zen",
      latestRun?: typeof ended | typeof running,
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        expandedRunIds: new Set([runId]),
        isWorking: latestRun !== undefined,
        ...(latestRun ? { latestRun } : {}),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      }).map((row) => row.id);

    const turn = [user, step, passed, failed, final];
    expect(rows(turn, "hideSuccessful")).toEqual([
      "user",
      "turn-fold:turn-1",
      "step",
      "failed",
      "final",
    ]);
    expect(rows([user, failed, final], "hideAll")).toEqual(["user", "final"]);
    expect(rows(turn, "zen")).toEqual(["user", "final"]);
    const [steer, answer] = [
      message("steer", "user", 4, "steer"),
      message("answer", "assistant", 7),
    ];
    expect(rows([user, steer, answer, final], "zen")).toEqual(["user", "steer", "answer", "final"]);
    expect(rows([user, steer, step, passed, final], "zen")).toEqual(["user", "steer", "final"]);
    expect(rows([user, steer, answer, step], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "steer",
      "answer",
      "live-activity-row",
    ]);
    expect(rows([user, step, passed], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "live-activity-row",
    ]);
    expect(liveAnswerPreview([user, step, passed])).toBe("step");
    expect(rows(turn, "zen", ended)).toEqual(["user", "final"]);
    const followUp = message("follow-up", "user", 30);
    expect(rows([...turn, followUp], "zen", ended)).toEqual([
      "user",
      "final",
      "follow-up",
      "working-indicator-row",
    ]);
    const wake: TimelineEntry = {
      id: "wake",
      kind: "work",
      createdAt: at(30),
      entry: {
        id: "wake",
        createdAt: at(30),
        runId: RunId.make("wake"),
        label: "Task finished",
        tone: "info",
        itemType: "notification",
      },
    };
    expect(rows([user, final, wake], "zen", { ...running, runId: RunId.make("wake") })).toEqual([
      "user",
      "final",
      "wake",
      "working-indicator-row",
      "live-activity-row",
    ]);
  });
  it("collapses only output from a superseded V2 attempt within the active logical run", () => {
    const runId = "run-steered" as never;
    const supersededAttemptId = "attempt-1" as never;
    const activeAttemptId = "attempt-2" as never;
    const supersededAttempt = {
      id: supersededAttemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: "node-attempt-1" as never,
      status: "superseded" as const,
      completedAt: null,
    };
    const activeAttempt = {
      id: activeAttemptId,
      runId,
      attemptOrdinal: 2,
      rootNodeId: "node-attempt-2" as never,
      status: "running" as const,
      completedAt: null,
    };
    const timelineEntries = [
      {
        id: "context-handoff-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:00Z",
        attempt: supersededAttempt,
        projectedItem: {
          item: { type: "handoff", runId },
        } as never,
      },
      {
        id: "initial-user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        attempt: supersededAttempt,
        message: {
          id: "initial-user" as never,
          role: "user" as const,
          text: "Build it",
          runId,
          inputIntent: "turn_start" as const,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "superseded-assistant-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:02Z",
        attempt: supersededAttempt,
        message: {
          id: "superseded-assistant" as never,
          role: "assistant" as const,
          text: "Partial old response",
          runId,
          createdAt: "2026-01-01T00:00:02Z",
          updatedAt: "2026-01-01T00:00:03Z",
          streaming: false,
        },
      },
      {
        id: "superseded-work-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:04Z",
        attempt: supersededAttempt,
        entry: {
          id: "superseded-work",
          createdAt: "2026-01-01T00:00:04Z",
          runId,
          label: "Old command",
          tone: "tool" as const,
          projectedItem: {
            sourceItemId: "old-work-anchor",
            item: {
              type: "command_execution",
              deferredWork: { cursor: "old-work", itemCount: 200, lastOrdinal: 200 },
            },
          } as never,
        },
      },
      {
        id: "superseded-thread-created-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:04.500Z",
        attempt: supersededAttempt,
        projectedItem: {
          item: {
            type: "thread_created",
          },
        } as never,
      },
      {
        id: "steer-user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        attempt: activeAttempt,
        message: {
          id: "steer-user" as never,
          role: "user" as const,
          text: "Change direction",
          runId,
          inputIntent: "steer" as const,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:05Z",
          streaming: false,
        },
      },
      {
        id: "active-assistant-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:06Z",
        attempt: activeAttempt,
        message: {
          id: "active-assistant" as never,
          role: "assistant" as const,
          text: "Current response",
          runId,
          createdAt: "2026-01-01T00:00:06Z",
          updatedAt: "2026-01-01T00:00:07Z",
          streaming: true,
        },
      },
    ];
    const common = {
      timelineEntries,
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    const collapsedRows = deriveMessagesTimelineRows(common);
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    expect(collapsedRows.find((row) => row.kind === "attempt-fold")).toMatchObject({
      attemptId: supersededAttemptId,
      runId,
      label: "Superseded attempt",
      expanded: false,
      deferredWorkItemIds: ["old-work-anchor"],
    });

    const expandedRows = deriveMessagesTimelineRows({
      ...common,
      expandedAttemptIds: new Set([supersededAttemptId]),
    });
    expect(expandedRows.map((row) => row.id)).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-assistant-entry",
      "superseded-work-entry",
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    const settledRows = deriveMessagesTimelineRows({
      ...common,
      latestRun: { ...common.latestRun, status: "completed", completedAt: "2026-01-01T00:00:08Z" },
      timelineEntries: timelineEntries.map((entry) =>
        entry.kind === "message" && entry.id === "active-assistant-entry"
          ? { ...entry, message: { ...entry.message, streaming: false } }
          : entry,
      ),
      expandedRunIds: new Set([runId]),
    });
    expect(settledRows.find((row) => row.kind === "attempt-fold")).toMatchObject({
      deferredWorkItemIds: ["old-work-anchor"],
    });
    expect(
      settledRows
        .filter((row) => row.kind === "turn-fold")
        .flatMap((row) => row.deferredWorkItemIds ?? []),
    ).not.toContain("old-work-anchor");
    const deferredTailRows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        timelineEntries[0]!,
        timelineEntries[2]!,
        timelineEntries[1]!,
        ...timelineEntries.slice(3),
      ].map((entry) => ({
        ...entry,
        attempt:
          entry.attempt.id === supersededAttemptId
            ? { ...entry.attempt, completedAt: DateTime.makeUnsafe("2026-01-01T00:00:08Z") }
            : entry.attempt,
        ...(entry.id === "superseded-assistant-entry"
          ? {
              projectedItem: {
                item: {
                  type: "assistant_message",
                  ordinal: 2,
                  status: "completed",
                  completedAt: DateTime.makeUnsafe("2026-01-01T00:00:03Z"),
                },
              } as never,
            }
          : {}),
      })),
    });
    expect(deferredTailRows.some((row) => row.kind === "attempt-fold")).toBe(true);
  });

  describe("a steer that supersedes an attempt", () => {
    const runId = RunId.make("run-steered");
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const supersededAttempt = {
      id: RunAttemptId.make("attempt-1"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("node-attempt-1"),
      status: "superseded" as const,
      completedAt: DateTime.makeUnsafe(at(10)),
    };
    const nextAttempt = {
      id: RunAttemptId.make("attempt-2"),
      runId,
      attemptOrdinal: 2,
      rootNodeId: NodeId.make("node-attempt-2"),
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe(at(14)),
    };
    const assistantEntry = (
      id: string,
      attempt: typeof supersededAttempt | typeof nextAttempt,
      completedSecond: number,
      phase?: "commentary" | "partial_answer" | "final_answer",
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at(2),
      attempt,
      message: {
        id: MessageId.make(id),
        role: "assistant",
        text: `${id} text`,
        runId,
        createdAt: at(2),
        updatedAt: at(completedSecond),
        streaming: false,
      },
      projectedItem: {
        item: {
          type: "assistant_message",
          ...(phase === undefined ? {} : { phase }),
          status: "completed",
          completedAt: DateTime.makeUnsafe(at(completedSecond)),
        },
      } as never,
    });
    const rowsFor = (
      replyCompletedSecond: number,
      runStatus: "running" | "completed" = "completed",
      toolCallVisibility: "showAll" | "zen" = "showAll",
      phase?: "commentary" | "partial_answer" | "final_answer",
      nativeSteer = false,
    ) =>
      deriveMessagesTimelineRows({
        toolCallVisibility,
        timelineEntries: (
          [
            {
              id: "initial-user-entry",
              kind: "message",
              createdAt: at(0),
              attempt: supersededAttempt,
              message: {
                id: MessageId.make("initial-user"),
                role: "user",
                text: "Build it",
                runId,
                inputIntent: "turn_start",
                createdAt: at(0),
                updatedAt: at(0),
                streaming: false,
              },
            },
            {
              id: "old-work-entry",
              kind: "work",
              createdAt: at(1),
              attempt: supersededAttempt,
              entry: { id: "old-work", createdAt: at(1), runId, label: "Read", tone: "tool" },
            },
            assistantEntry("status-entry", supersededAttempt, 1, "commentary"),
            assistantEntry("old-reply-entry", supersededAttempt, replyCompletedSecond, phase),
            {
              id: "steer-user-entry",
              kind: "message",
              createdAt: at(10),
              attempt: nextAttempt,
              message: {
                id: MessageId.make("steer-user"),
                role: "user",
                text: "What are you working on?",
                runId,
                inputIntent: "steer",
                createdAt: at(10),
                updatedAt: at(10),
                streaming: false,
              },
            },
            assistantEntry("new-reply-entry", nextAttempt, 14),
          ] satisfies ReadonlyArray<TimelineEntry>
        ).map((entry) => (nativeSteer ? { ...entry, attempt: nextAttempt } : entry)),
        latestRun: {
          runId,
          status: runStatus,
          startedAt: at(0),
          completedAt: runStatus === "completed" ? at(14) : null,
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    it.each([
      ["final_answer", 11, true],
      ["commentary", 4, false],
      [undefined, 4, true],
      [undefined, 11, false],
    ] as const)(
      "retains phase %s ending at %s only when it is a final reply: %s",
      (phase, completedSecond, retained) => {
        for (const runStatus of ["running", "completed"] as const) {
          for (const visibility of ["showAll", "zen"] as const) {
            const rows = rowsFor(completedSecond, runStatus, visibility, phase);
            expect(rows.some((row) => row.id === "old-reply-entry")).toBe(retained);
            if (phase !== undefined && runStatus === "completed") {
              const nativeRows = rowsFor(completedSecond, runStatus, visibility, phase, true);
              expect(nativeRows.some((row) => row.id === "old-reply-entry")).toBe(retained);
              expect(nativeRows.some((row) => row.id === "status-entry")).toBe(false);
            }
            if (runStatus === "completed") {
              expect(rows.some((row) => row.id === "status-entry")).toBe(false);
            }
          }
        }
      },
    );
  });

  it.each([false])(
    "folds a stopped turn once a newer turn has run after it (stop requested first: %s)",
    (requestedFirst) => {
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const work = (id: string, runId: string, second: number) => ({
        id,
        kind: "work" as const,
        createdAt: time(second),
        entry: {
          id,
          createdAt: time(second),
          runId: runId as never,
          label: "Ran command",
          tone: "tool" as const,
        },
      });
      const message = (
        id: string,
        role: "user" | "assistant",
        runId: string | null,
        second: number,
      ) => ({
        id,
        kind: "message" as const,
        createdAt: time(second),
        message: {
          id: id as never,
          role,
          text: id,
          runId: runId as never,
          createdAt: time(second),
          updatedAt: time(second),
          streaming: false,
        },
      });
      const interrupt = (
        type: "run_interrupt_request" | "run_interrupt_result",
        second: number,
      ) => ({
        id: type,
        kind: "event" as const,
        createdAt: time(second),
        projectedItem: {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: "thread-1" as never,
          sourceItemId: `item-${type}` as never,
          item: {
            id: `item-${type}`,
            threadId: "thread-1",
            runId: "turn-1",
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: {},
            type,
            message: "Stopped",
          },
        } as never,
      });
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          message("prompt-1", "user", null, 0),
          ...(requestedFirst ? [interrupt("run_interrupt_request", 1)] : []),
          work("stopped-work-1", "turn-1", 2),
          work("stopped-work-2", "turn-1", 4),
          interrupt("run_interrupt_result", 5),
          message("prompt-2", "user", null, 10),
          work("next-work", "turn-2", 12),
          message("next-reply", "assistant", "turn-2", 14),
        ],
        latestRun: {
          runId: "turn-2" as never,
          status: "completed",
          startedAt: time(10),
          completedAt: time(14),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      const foldedRunIds = rows.flatMap((row) => (row.kind === "turn-fold" ? [row.runId] : []));
      expect(foldedRunIds).toContain("turn-2");
      expect(foldedRunIds).toContain("turn-1");
      expect(rows.some((row) => row.id === "stopped-work-1")).toBe(false);
      expect(rows.find((row) => row.id === "turn-fold:turn-1")).toMatchObject({
        label: "You stopped after 4s",
      });
    },
  );
});

it.each([
  [undefined, ["first"]],
  [["first"], ["second"]],
] as const)("keeps deferred fold anchors current from %j to %j", (before, after) => {
  const row: Extract<MessagesTimelineRow, { kind: "turn-fold" }> = {
    kind: "turn-fold",
    id: "fold",
    runId: RunId.make("run"),
    createdAt: "2026-01-01T00:00:00Z",
    label: "Worked for 1m",
    expanded: true,
    ...(before === undefined ? {} : { deferredWorkItemIds: before }),
  };
  const previous = computeStableMessagesTimelineRows([row], { result: [], byId: new Map() });
  const nextRow = { ...row, deferredWorkItemIds: after };
  const next = computeStableMessagesTimelineRows([nextRow], previous);
  const fold = next.result[0];
  expect(fold?.kind === "turn-fold" ? (fold.deferredWorkItemIds ?? []) : null).toEqual(after);
  expect(
    computeStableMessagesTimelineRows([{ ...nextRow, deferredWorkItemIds: [...after] }], next),
  ).toBe(next);
});

describe("streaming v2 row projection", () => {
  function fixture(text = "") {
    const source = makeStreamingTimelineFixture(text);
    const timelineInput = { visibleTurnItems: source.visibleTurnItems, optimisticMessages: [] };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
    const input = {
      timelineEntries: timeline.entries,
      latestRun: {
        runId: source.runId,
        status: "running" as const,
        startedAt: source.time(5),
        completedAt: null,
      },
      runningRunId: source.runId,
      isWorking: true,
      activeTurnStartedAt: source.time(5),
      turnDiffSummaries: [
        {
          runId: source.historyRunId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/history"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("history-assistant"),
          completedAt: source.time(4),
        },
      ] satisfies ReadonlyArray<TurnDiffSummary>,
      supportsConversationRollback: true,
    } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
    return { ...source, timelineInput, timeline, input };
  }

  function updateText(items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>, text: string) {
    return items.map((row) =>
      row.item.type === "assistant_message" && row.item.streaming
        ? {
            ...row,
            item: { ...row.item, text, updatedAt: DateTime.makeUnsafe("2026-09-04T00:00:08.000Z") },
          }
        : row,
    );
  }

  it.each([
    ["", "Now visible"],
    ["Visible", ""],
    ["Visible", "★ Insight\nKeep these line breaks"],
  ])("keeps row parity and history identity from %j to %j", (before, after) => {
    const initial = fixture(before);
    const previous = deriveMessagesTimelineRowsWithState({
      ...initial.input,
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    });
    Object.freeze(previous.rows);
    for (const row of previous.rows) Object.freeze(row);
    const timelineInput = {
      ...initial.timelineInput,
      visibleTurnItems: updateText(initial.visibleTurnItems, after),
    };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      timelineInput,
      initial.timeline,
    );
    const input = {
      ...initial.input,
      timelineEntries: timeline.entries,
      latestRun: { ...initial.input.latestRun },
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({ ...summary })),
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    };
    const next = deriveMessagesTimelineRowsWithState(input, previous);
    expect(next.rows).toEqual(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
      }),
    );
    for (const [index, row] of previous.rows.entries()) {
      if (
        (row.kind === "message" || row.kind === "assistant-meta") &&
        row.message.id === "live-assistant"
      ) {
        expect(next.rows[index]).toMatchObject({ message: { text: after } });
        expect(next.rows[index]).toHaveProperty(
          "projectedItem",
          timelineInput.visibleTurnItems.at(-1),
        );
        expect(row.message.text).toBe(before);
      } else {
        expect(next.rows[index]).toBe(row);
      }
    }
  });

  it.each(["file", "image", "handoff", "streaming-image"] as const)(
    "keeps history references with %s previews through the v2 materializer",
    (kind) => {
      const initial = fixture("Partial");
      const image = {
        type: "image" as const,
        id: "image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 42,
      };
      const file = {
        type: "file" as const,
        id: "file",
        name: "file.txt",
        mimeType: "text/plain",
        sizeBytes: 8,
      };
      const timelineInput = {
        ...initial.timelineInput,
        visibleTurnItems: initial.visibleTurnItems.map((row, index) =>
          (row.item.type === "user_message" && index === 0) ||
          (row.item.type === "assistant_message" &&
            row.item.streaming &&
            kind === "streaming-image")
            ? {
                ...row,
                item: { ...row.item, attachments: kind === "file" ? [file] : [image, file] },
              }
            : row,
        ),
        attachmentUrlById: new Map([
          [image.id, kind === "handoff" ? "blob:handoff" : "https://server.test/image"],
        ]),
      };
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      const input = { ...initial.input, timelineEntries: timeline.entries };
      const previous = deriveMessagesTimelineRowsWithState(input);
      const nextTimelineInput = {
        ...timelineInput,
        visibleTurnItems: updateText(timelineInput.visibleTurnItems, "Next token"),
        attachmentUrlById: new Map(timelineInput.attachmentUrlById),
      };
      const nextTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        nextTimelineInput,
        timeline,
      );
      const nextInput = { ...input, timelineEntries: nextTimeline.entries };
      const next = deriveMessagesTimelineRowsWithState(nextInput, previous);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(nextInput));
      for (const [index, row] of previous.rows.entries()) {
        if (
          (row.kind === "message" || row.kind === "assistant-meta") &&
          row.message.id === "live-assistant"
        )
          continue;
        expect(next.rows[index]).toBe(row);
      }
      const renewedInput = {
        ...nextTimelineInput,
        attachmentUrlById: new Map([[image.id, "https://renewed.test/image"]]),
      };
      const renewedTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        renewedInput,
        nextTimeline,
      );
      const renewedRowsInput = { ...input, timelineEntries: renewedTimeline.entries };
      const renewed = deriveMessagesTimelineRowsWithState(renewedRowsInput, next);
      expect(renewed.rows).toEqual(deriveMessagesTimelineRows(renewedRowsInput));
      if (kind !== "file") {
        expect(renewed.rows.find((row) => row.id === "history-user")).toMatchObject({
          message: { attachments: [{ previewUrl: "https://renewed.test/image" }, file] },
        });
      }
    },
  );

  it("rebuilds for completion, late failure, metadata, expansion, and older history", () => {
    const initial = fixture("Partial");
    let timeline = initial.timeline;
    let timelineInput = initial.timelineInput;
    let input: Parameters<typeof deriveMessagesTimelineRows>[0] = initial.input;
    let projection = deriveMessagesTimelineRowsWithState(input);
    const check = (changes: Partial<typeof input> = {}) => {
      const previous = projection;
      timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
      input = { ...input, ...changes, timelineEntries: timeline.entries };
      projection = deriveMessagesTimelineRowsWithState(input, previous);
      expect(projection.rows).toEqual(
        deriveMessagesTimelineRows({
          ...input,
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
        }),
      );
      expect(previous.rows).toEqual(deriveMessagesTimelineRows(previous.input));
    };
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.streaming
          ? {
              ...row,
              item: {
                ...row.item,
                streaming: false,
                status: "completed",
                text: "Complete",
                updatedAt: DateTime.makeUnsafe(initial.time(9)),
              },
            }
          : row,
      ),
    };
    check({
      latestRun: { ...initial.input.latestRun, status: "completed", completedAt: initial.time(9) },
      runningRunId: null,
      isWorking: false,
    });
    const lateFailure = initial.visibleTurnItems[1]!;
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        ...timelineInput.visibleTurnItems,
        {
          ...lateFailure,
          position: 6,
          sourceItemId: TurnItemId.make("late-failure"),
          item: {
            ...lateFailure.item,
            id: TurnItemId.make("late-failure"),
            runId: initial.runId,
            ordinal: 10,
            startedAt: DateTime.makeUnsafe(initial.time(10)),
          },
        },
      ],
    };
    check();
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: timelineInput.visibleTurnItems.map((row) =>
        row.item.type === "assistant_message" && row.item.messageId === "live-assistant"
          ? {
              ...row,
              item: {
                ...row.item,
                text: "Corrected final text",
                updatedAt: DateTime.makeUnsafe(initial.time(11)),
              },
            }
          : row,
      ),
    };
    check();
    check({
      latestRun: {
        ...initial.input.latestRun,
        status: "interrupted",
        completedAt: initial.time(12),
      },
    });
    check({ expandedRunIds: new Set([initial.historyRunId, initial.runId]) });
    const group = projection.rows.find((row) => row.kind === "work-toggle");
    check({ expandedWorkGroupIds: new Set(group ? [group.groupId] : []) });
    const first = initial.visibleTurnItems[0]!;
    if (first.item.type !== "user_message") throw new Error("Expected user fixture");
    timelineInput = {
      ...timelineInput,
      visibleTurnItems: [
        {
          ...first,
          sourceItemId: TurnItemId.make("older-user-item"),
          item: {
            ...first.item,
            id: TurnItemId.make("older-user-item"),
            messageId: MessageId.make("older-user"),
            startedAt: DateTime.makeUnsafe(initial.time(-60)),
          },
        },
        ...timelineInput.visibleTurnItems,
      ].map((row, position) => ({ ...row, position })),
    };
    check();
    check({ supportsConversationRollback: false });
    check({
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({
        ...summary,
        status: "stale" as const,
      })),
    });
  });

  it.each(["reasoning"] as const)(
    "keeps every row not holding streaming %s text when it changes",
    (kind) => {
      const source = makeStreamingWorkTimelineFixture(kind);
      const rowsInput = (timelineEntries: ReadonlyArray<TimelineEntry>) => ({
        timelineEntries,
        latestRun: {
          runId: source.runId,
          status: "running" as const,
          startedAt: source.time(5),
          completedAt: null,
        },
        runningRunId: source.runId,
        isWorking: true,
        activeTurnStartedAt: source.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: true,
      });
      let timelineInput = {
        visibleTurnItems: withStreamedText(
          source.visibleTurnItems,
          source.streamingItemId,
          "Let",
          source.time(20),
        ),
        optimisticMessages: [],
      };
      let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries));
      for (const [step, text] of ["Let me", "Let me check the tests"].entries()) {
        timelineInput = {
          visibleTurnItems: withStreamedText(
            timelineInput.visibleTurnItems,
            source.streamingItemId,
            text,
            source.time(21 + step),
          ),
          optimisticMessages: [],
        };
        const previous = projection;
        timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
        projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries), previous);
        expect(projection.rows).toEqual(
          deriveMessagesTimelineRows(
            rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput)),
          ),
        );
        expect(projection.rows).toHaveLength(previous.rows.length);
        for (const [index, row] of previous.rows.entries()) {
          const holdsItem =
            row.id === source.streamingItemId ||
            ((row.kind === "work" || row.kind === "work-live") &&
              row.groupedEntries.some((entry) => entry.id === source.streamingItemId));
          if (!holdsItem) expect(projection.rows[index]).toBe(row);
        }
      }
    },
  );

  it.each(["reasoning"] as const)(
    "matches a full derivation when streaming %s text turns blank or completes",
    (kind) => {
      const source = makeStreamingWorkTimelineFixture(kind);
      const rowsInput = (timelineEntries: ReadonlyArray<TimelineEntry>) => ({
        timelineEntries,
        latestRun: {
          runId: source.runId,
          status: "running" as const,
          startedAt: source.time(5),
          completedAt: null,
        },
        runningRunId: source.runId,
        isWorking: true,
        activeTurnStartedAt: source.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: true,
      });
      let visibleTurnItems = source.visibleTurnItems;
      let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState({
        visibleTurnItems,
        optimisticMessages: [],
      });
      let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries));
      const steps = [
        ...["Let", " ", "Let me"].map(
          (text, step) => (rows: typeof visibleTurnItems) =>
            withStreamedText(rows, source.streamingItemId, text, source.time(20 + step)),
        ),
        (rows: typeof visibleTurnItems) =>
          rows.map((row) =>
            row.item.id === source.streamingItemId &&
            (row.item.type === "reasoning" || row.item.type === "proposed_plan")
              ? {
                  ...row,
                  item: {
                    ...row.item,
                    status: "completed" as const,
                    streaming: false,
                    completedAt: DateTime.makeUnsafe(source.time(30)),
                    updatedAt: DateTime.makeUnsafe(source.time(30)),
                  },
                }
              : row,
          ),
      ];
      for (const step of steps) {
        visibleTurnItems = step(visibleTurnItems);
        const timelineInput = { visibleTurnItems, optimisticMessages: [] };
        timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
        expect(timeline.entries).toEqual(deriveTimelineEntriesFromVisibleTurnItems(timelineInput));
        projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries), projection);
        expect(projection.rows).toEqual(
          deriveMessagesTimelineRows(
            rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput)),
          ),
        );
      }
    },
  );

  it.each([
    "expanded live group",
    "expanded live group followed by a hidden tool",
    "thinking superseded by a running tool",
    "settled turn",
  ] as const)("matches a full derivation when streaming thinking sits in a %s", (scenario) => {
    const source = makeStreamingWorkTimelineFixture("reasoning");
    const running = scenario !== "settled turn";
    const hiddenTool = scenario === "expanded live group followed by a hidden tool";
    const rowsInput = (
      timelineEntries: ReadonlyArray<TimelineEntry>,
      expandedWorkGroupIds?: ReadonlySet<string>,
    ) => ({
      timelineEntries,
      latestRun: {
        runId: source.runId,
        status: running ? ("running" as const) : ("completed" as const),
        startedAt: source.time(5),
        completedAt: running ? null : source.time(40),
      },
      runningRunId: running ? source.runId : null,
      isWorking: running,
      activeTurnStartedAt: source.time(5),
      turnDiffSummaries: [],
      supportsConversationRollback: true,
      ...(expandedWorkGroupIds ? { expandedWorkGroupIds } : {}),
      ...(running ? {} : { expandedRunIds: new Set([source.runId]) }),
      ...(hiddenTool ? { toolCallVisibility: "hideAll" as const } : {}),
    });
    const tool = source.visibleTurnItems.find((row) => row.item.id === "live-work")!;
    const laterTool = (status: "running" | "completed") => ({
      ...tool,
      position: source.visibleTurnItems.length,
      sourceItemId: TurnItemId.make("live-later-tool"),
      item: {
        ...tool.item,
        id: TurnItemId.make("live-later-tool"),
        ordinal: 8,
        status,
        ...(status === "running" ? { completedAt: null } : {}),
      },
    });
    let visibleTurnItems =
      scenario === "thinking superseded by a running tool" || hiddenTool
        ? [...source.visibleTurnItems, laterTool(hiddenTool ? "completed" : "running")]
        : // Alone in a settled group, the thought's text becomes the group summary.
          source.visibleTurnItems.filter((row) => running || row !== tool);
    visibleTurnItems = withStreamedText(
      visibleTurnItems,
      source.streamingItemId,
      "Let",
      source.time(20),
    );
    let timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState({
      visibleTurnItems,
      optimisticMessages: [],
    });
    const liveRow = deriveMessagesTimelineRows(rowsInput(timeline.entries)).find(
      (row) => row.kind === "work-live",
    );
    const expanded =
      scenario.startsWith("expanded live group") && liveRow?.kind === "work-live"
        ? new Set([liveRow.groupId])
        : undefined;
    let projection = deriveMessagesTimelineRowsWithState(rowsInput(timeline.entries, expanded));
    for (const [step, text] of ["Let me", "Let me check the tests"].entries()) {
      visibleTurnItems = withStreamedText(
        visibleTurnItems,
        source.streamingItemId,
        text,
        source.time(21 + step),
      );
      const timelineInput = { visibleTurnItems, optimisticMessages: [] };
      const previous = projection;
      timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput, timeline);
      projection = deriveMessagesTimelineRowsWithState(
        rowsInput(timeline.entries, expanded),
        previous,
      );
      expect(projection.rows).toEqual(
        deriveMessagesTimelineRows(
          rowsInput(deriveTimelineEntriesFromVisibleTurnItems(timelineInput), expanded),
        ),
      );
      if (!running) continue;
      for (const [index, row] of previous.rows.entries()) {
        const holdsItem =
          (row.kind === "work" || row.kind === "work-live") &&
          row.groupedEntries.some((entry) => entry.id === source.streamingItemId);
        if (!holdsItem) expect(projection.rows[index]).toBe(row);
      }
    }
  });
});

describe("linked timeline resources", () => {
  const runId = RunId.make("resource-run");
  const event = (id: string, type: "subagent" | "thread_created", eventRunId = runId) => ({
    id,
    kind: "event" as const,
    createdAt: "2026-09-08T10:00:02Z",
    projectedItem: { item: { id, type, runId: eventRunId } } as OrchestrationV2ProjectedTurnItem,
  });
  const common = { isWorking: false, turnDiffSummaries: [], supportsConversationRollback: false };

  it.each([
    { status: "completed", envelope: "direct", role: "general" },
    { status: "completed", envelope: "structured", role: "general" },
    { status: "completed", envelope: "text", role: "general" },
    { status: "completed", envelope: "structured", role: "research" },
    { status: "running", envelope: "direct", role: "general" },
    { status: "running", envelope: "direct", role: "research" },
  ] as const)(
    "matches $status $role delegation calls by child identity with $envelope output",
    ({ status, envelope, role }) => {
      const child = (id: string) => {
        const entry = event(id, "subagent");
        return {
          ...entry,
          projectedItem: {
            item: {
              ...entry.projectedItem.item,
              origin: "app_owned",
              subagentId: id,
              prompt:
                role === "general" ? id : `Act as the ${role} sub-agent for this task.\n\n${id}`,
              childThreadId: null,
            },
          } as OrchestrationV2ProjectedTurnItem,
        };
      };
      const delegation = (id: string, taskId: string, failed = false): TimelineEntry => ({
        id,
        kind: "work",
        createdAt: "2026-09-08T10:00:02Z",
        entry: {
          id,
          runId,
          createdAt: "2026-09-08T10:00:02Z",
          label: "Delegated a child task",
          tone: failed ? "error" : "tool",
          itemType: "dynamic_tool",
          toolLifecycleStatus: failed
            ? "failed"
            : status === "running"
              ? "inProgress"
              : "completed",
          projectedItem: {
            item: {
              id,
              runId,
              type: "dynamic_tool",
              status: failed ? "failed" : status,
              toolName: "t3-code.delegate_task",
              input: { task: taskId === "b" ? "a" : taskId, role },
              ...(status === "completed"
                ? {
                    output:
                      envelope === "structured"
                        ? { content: JSON.stringify({ taskId }), structuredContent: { taskId } }
                        : envelope === "text"
                          ? { content: [{ type: "text", text: JSON.stringify({ taskId }) }] }
                          : { taskId },
                  }
                : {}),
            },
          } as OrchestrationV2ProjectedTurnItem,
        },
      });
      const rows = deriveMessagesTimelineRows({
        ...common,
        isWorking: status === "running",
        runningRunId: status === "running" ? runId : null,
        timelineEntries: [
          child("a"),
          delegation("delegate-a", "a"),
          ...(status === "completed" ? [child("b")] : []),
          delegation("delegate-b", "b"),
          delegation("unmatched", "other-child"),
          child("c"),
          delegation("failed", "c", true),
          child("d"),
        ],
        expandedRunIds: new Set([runId]),
      });
      if (status === "completed") {
        expect(rows.find((row) => row.id === "a")).toMatchObject({
          subagents: [{ item: { id: "a" } }, { item: { id: "b" } }],
        });
        expect(rows.some((row) => row.id === "b")).toBe(false);
      } else {
        expect(rows.find((row) => row.id === "a")).toBeDefined();
        expect(rows.find((row) => row.id === "b")).toBeUndefined();
      }
      expect(rows.find((row) => row.id === "c")).toBeDefined();
      expect(rows.find((row) => row.id === "d")).toBeDefined();
      const visibleTools = rows.flatMap((row) =>
        row.kind === "work" || row.kind === "work-live"
          ? row.groupedEntries.map((entry) => entry.id)
          : [],
      );
      expect(visibleTools).toContain("unmatched");
      expect(visibleTools).toContain("failed");
      expect(visibleTools.includes("delegate-a")).toBe(status === "running");
      expect(visibleTools.includes("delegate-b")).toBe(status === "running");
    },
  );

  it("keeps created-chat summaries after the final answer and folds only their timeline rows", () => {
    const timelineEntries = [
      {
        kind: "message" as const,
        id: "intro",
        createdAt: "2026-09-08T10:00:00Z",
        message: {
          id: MessageId.make("intro"),
          role: "assistant" as const,
          text: "Creating the chat",
          runId,
          streaming: false,
          createdAt: "2026-09-08T10:00:00Z",
          updatedAt: "2026-09-08T10:00:00Z",
        },
      },
      event("created", "thread_created"),
      {
        kind: "message" as const,
        id: "final",
        createdAt: "2026-09-08T10:00:04Z",
        message: {
          id: MessageId.make("final"),
          role: "assistant" as const,
          text: "Chat is ready",
          runId,
          streaming: false,
          createdAt: "2026-09-08T10:00:04Z",
          updatedAt: "2026-09-08T10:00:04Z",
        },
      },
    ];
    const collapsed = deriveMessagesTimelineRows({ ...common, timelineEntries });
    expect(collapsed.map((row) => row.id)).toEqual([
      "turn-fold:resource-run",
      "final",
      "summary:created",
      "assistant-meta:final",
    ]);
    expect(collapsed.find((row) => row.id === "summary:created")).toMatchObject({
      resourceSummary: true,
    });
    const expanded = deriveMessagesTimelineRows({
      ...common,
      timelineEntries,
      expandedRunIds: new Set([runId]),
    });
    expect(expanded.map((row) => row.id)).toEqual([
      "turn-fold:resource-run",
      "intro",
      "created",
      "final",
      "summary:created",
      "assistant-meta:final",
    ]);
  });
});

it.each([true])(
  "keeps completed responses folded across notification wakes, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const work = (id: string, run: string, second: number, notification = false) => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(notification ? { itemType: "notification" as const } : {}),
      },
    });
    const answer = (id: string, run: string, second: number) => ({
      kind: "message" as const,
      id,
      createdAt: time(second),
      message: {
        id: MessageId.make(id),
        role: "assistant" as const,
        text: id,
        runId: RunId.make(run),
        createdAt: time(second),
        updatedAt: time(second),
        streaming: false,
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("launch-tools", "initial", 1),
        answer("launched", "initial", 5),
        work("notification-a", "wake-a", 20, true),
        work("read-a", "wake-a", 21),
        answer("ack-a", "wake-a", 25),
        work("notification-b", "wake-b", 40, true),
        work("read-b", "wake-b", 41),
        ...(!isWorking ? [answer("ack-b", "wake-b", 45)] : []),
      ],
      latestRun: {
        runId: RunId.make("wake-b"),
        status: isWorking ? "running" : "completed",
        startedAt: time(40),
        completedAt: isWorking ? null : time(45),
      },
      isWorking,
      activeTurnStartedAt: time(40),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const ids = rows.map((row) => row.id);
    expect(ids).toContain("turn-fold:initial");
    expect(ids).not.toContain("launch-tools");
    expect(ids).toContain("turn-fold:wake-a");
    expect(ids.indexOf("notification-a")).toBeLessThan(ids.indexOf("turn-fold:wake-a"));
    expect(ids.indexOf("turn-fold:wake-a")).toBeLessThan(ids.indexOf("ack-a"));
    const boundary = isWorking ? "working-indicator-row" : "turn-fold:wake-b";
    expect(ids).toContain(boundary);
    expect(ids.indexOf("notification-b")).toBeLessThan(ids.indexOf(boundary));
    if (isWorking) expect(rows.find((row) => row.id === boundary)?.createdAt).toBe(time(40));
  },
);

it("keeps the working header in place across worktree setup handoff", () => {
  const snapshot: WorktreeSetupSnapshot = {
    threadId: ThreadId.make("thread-setup"),
    phase: "running",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: null,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [],
    error: null,
    sequence: 3,
  };
  const userEntry = {
    id: "user-entry",
    kind: "message",
    createdAt: "2026-01-01T00:00:00Z",
    message: {
      id: "user-1" as never,
      role: "user",
      text: "Build it",
      runId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    },
  } as const;
  const assistantEntry = {
    id: "assistant-entry",
    kind: "message",
    createdAt: "2026-01-01T00:00:30Z",
    message: {
      id: "assistant-1" as never,
      role: "assistant",
      text: "On it",
      runId: "turn-1" as never,
      createdAt: "2026-01-01T00:00:30Z",
      updatedAt: "2026-01-01T00:00:30Z",
      streaming: true,
    },
  } as const;
  const withoutMessages = deriveMessagesTimelineRows({
    timelineEntries: [],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: snapshot,
  });
  expect(withoutMessages).toEqual([
    { kind: "working", id: "working-indicator-row", createdAt: snapshot.startedAt },
    {
      kind: "worktree-setup",
      id: "worktree-setup-row",
      createdAt: "2026-01-01T00:00:00Z",
      snapshot,
      embedded: false,
    },
  ]);

  const withMessages = deriveMessagesTimelineRows({
    timelineEntries: [userEntry, assistantEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: { ...snapshot, phase: "failed" },
  });
  expect(withMessages.map((row) => row.kind)).toEqual([
    "message",
    "worktree-setup",
    "working",
    "message",
  ]);

  const stage = (id: "agent" | "setup-script", status: "done" | "running") =>
    ({
      id,
      status,
      startedAt: "2026-01-01T00:00:10Z",
      endedAt: status === "done" ? "2026-01-01T00:00:11Z" : null,
      percent: null,
      detail: null,
      tail: [],
    }) as const;
  const asyncSnapshot: WorktreeSetupSnapshot = {
    ...snapshot,
    stages: [stage("setup-script", "running"), stage("agent", "done")],
  };
  const liveTurn = {
    runId: "turn-1" as never,
    status: "running",
    startedAt: "2026-01-01T00:00:11Z",
    completedAt: null,
  } as const;
  const asyncRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(asyncRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);

  const endedTurnRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: { ...liveTurn, status: "completed", completedAt: "2026-01-01T00:00:20Z" },
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(endedTurnRows.map((row) => row.kind)).toEqual(["message", "worktree-setup"]);
  expect(endedTurnRows[1]).toMatchObject({ snapshot: asyncSnapshot, embedded: true });

  const zenAnsweredRows = deriveMessagesTimelineRows({
    timelineEntries: [
      userEntry,
      { ...assistantEntry, message: { ...assistantEntry.message, streaming: false } },
    ],
    latestRun: { ...liveTurn, turnEnded: true },
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    toolCallVisibility: "zen",
    worktreeSetup: asyncSnapshot,
  });
  expect(zenAnsweredRows.map((row) => row.kind)).toEqual(["message", "worktree-setup", "message"]);

  const handoffRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: asyncSnapshot,
  });
  expect(handoffRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);
  expect(handoffRows[2]).toMatchObject({ kind: "worktree-setup", embedded: false });

  const settledRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: {
      ...snapshot,
      phase: "done",
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(settledRows.map((row) => row.kind)).toEqual(["message", "working", "worktree-setup"]);

  const finishedRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    worktreeSetup: {
      ...asyncSnapshot,
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(finishedRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);

  const followUpEntry = {
    ...userEntry,
    id: "follow-up-entry",
    createdAt: "2026-01-01T00:01:00Z",
    message: { ...userEntry.message, id: "user-2" as never, createdAt: "2026-01-01T00:01:00Z" },
  } as const;
  const followUpReply = {
    ...assistantEntry,
    id: "reply-2",
    createdAt: "2026-01-01T00:01:20Z",
    message: {
      ...assistantEntry.message,
      id: "assistant-2" as never,
      runId: "turn-2" as never,
      createdAt: "2026-01-01T00:01:20Z",
      streaming: false,
    },
  } as const;
  const settledSetupRows = (endedAt: string) =>
    deriveMessagesTimelineRows({
      timelineEntries: [userEntry, assistantEntry, followUpEntry, followUpReply],
      latestRun: {
        runId: "turn-2" as never,
        status: "completed",
        startedAt: "2026-01-01T00:01:10Z",
        completedAt: "2026-01-01T00:01:30Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      worktreeSetup: {
        ...snapshot,
        phase: "done",
        endedAt,
        stages: [{ ...stage("setup-script", "done"), status: "failed" }, stage("agent", "done")],
      },
    }).flatMap((row): string[] =>
      row.kind === "message" ? [row.message.id] : row.kind === "worktree-setup" ? [row.kind] : [],
    );
  expect(settledSetupRows("2026-01-01T00:02:00Z")).toEqual([
    "user-1",
    "assistant-1",
    "user-2",
    "assistant-2",
    "worktree-setup",
  ]);
  expect(settledSetupRows("2026-01-01T00:00:40Z")).toEqual([
    "user-1",
    "worktree-setup",
    "assistant-1",
    "user-2",
    "assistant-2",
  ]);
});

describe("failed turn transcript", () => {
  it.each(
    (
      [
        { position: "historical", failureClass: "provider_error" },
        { position: "latest", failureClass: "provider_error" },
        { position: "historical", failureClass: "usage_limit" },
        { position: "latest", failureClass: "usage_limit" },
      ] as const
    ).flatMap((scenario) =>
      (["completed", "running"] as const).map((toolStatus) => ({ ...scenario, toolStatus })),
    ),
  )(
    "keeps $position $failureClass failures visible with preceding $toolStatus work grouped appropriately",
    ({ position, failureClass, toolStatus }) => {
      const isLatest = position === "latest";
      const commands = isLatest ? ["pwd", "ls", "false"] : ["pwd"];
      const runId = RunId.make("failed-run");
      const threadId = ThreadId.make("failed-thread");
      const at = DateTime.makeUnsafe("2026-09-20T12:00:00Z");
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      };
      const items: OrchestrationV2ProjectedTurnItem[] = [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("user"),
          item: {
            ...base,
            id: TurnItemId.make("user"),
            type: "user_message",
            status: "completed",
            messageId: MessageId.make("user"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Build it",
            attachments: [],
          },
        },
        ...commands.map((input, index): OrchestrationV2ProjectedTurnItem => ({
          position: index + 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(index === 0 ? "command" : `command-${index}`),
          item: {
            ...base,
            id: TurnItemId.make(index === 0 ? "command" : `command-${index}`),
            ordinal: index + 1,
            type: "command_execution",
            status: toolStatus,
            completedAt: toolStatus === "running" ? null : at,
            input,
            output: "",
            ...(toolStatus === "completed" ? { exitCode: 0 } : {}),
          },
        })),
        {
          position: commands.length + 1,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("failure"),
          item: {
            ...base,
            id: TurnItemId.make("failure"),
            type: "error",
            status: "failed",
            failure: {
              class: failureClass,
              message: "The provider stopped this turn.\nRetry later.",
              code: null,
              retryable: true,
            },
          },
        },
      ];
      const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items,
        optimisticMessages: [],
      }).map((entry) =>
        isLatest
          ? entry
          : {
              ...entry,
              attempt: {
                id: RunAttemptId.make("superseded-attempt"),
                runId,
                attemptOrdinal: 1,
                rootNodeId: NodeId.make("superseded-root"),
                status: "superseded" as const,
                completedAt: null,
              },
            },
      );
      const latestRun = {
        runId: isLatest ? runId : RunId.make("newer-run"),
        status: isLatest ? ("failed" as const) : ("completed" as const),
        startedAt: DateTime.formatIso(at),
        completedAt: DateTime.formatIso(at),
      };
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({
        runId,
        expanded: false,
      });
      expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
      const work = rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));
      expect(rows.find((row) => row.kind === "work-toggle")).toBeUndefined();
      expect(work.map((entry) => entry.id)).toEqual(["failure"]);
      expect(work.at(-1)?.detail).toBe("The provider stopped this turn.\nRetry later.");
      expect(work.at(-1)?.createdAt).toBe("2026-09-20T12:00:00.000Z");
      if (isLatest) {
        const expandedRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(expandedRows.find((row) => row.kind === "turn-fold")).toMatchObject({
          runId,
          expanded: true,
        });
        const workToggle = expandedRows.find((row) => row.kind === "work-toggle");
        expect(workToggle).toEqual(expect.objectContaining({ hiddenCount: 3, expanded: false }));
        expect(
          expandedRows
            .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
            .map((entry) => entry.id),
        ).toEqual(["failure"]);
        const expandedWorkRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedWorkRows
            .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
            .map((entry) => entry.id),
        ).toEqual(["command", "command-1", "command-2", "failure"]);

        // The recovery notice hides the failure row; the run's work stays grouped.
        const noticeRows = deriveMessagesTimelineRows({
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: items.filter((row) => row.item.type !== "error"),
            optimisticMessages: [],
          }),
          latestRun,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(noticeRows.find((row) => row.kind === "turn-fold")).toMatchObject({
          runId,
          expanded: false,
        });
        return;
      }
      const historicalExpandedRows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun,
        expandedRunIds: new Set([runId]),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(
        historicalExpandedRows.flatMap((row) =>
          row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
        ),
      ).toEqual(["command", "failure"]);
      const entriesWithoutTools = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.filter((row) => row.item.type !== "command_execution"),
        optimisticMessages: [],
      });
      entriesWithoutTools.splice(1, 0, {
        kind: "message",
        id: "assistant-before-failure",
        createdAt: DateTime.formatIso(at),
        message: {
          id: MessageId.make("assistant-before-failure"),
          role: "assistant",
          runId,
          text: "Checking the workspace.",
          createdAt: DateTime.formatIso(at),
          updatedAt: DateTime.formatIso(at),
          streaming: false,
        },
      });
      const compactRows = deriveMessagesTimelineRows({
        timelineEntries: entriesWithoutTools,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(compactRows.map((row) => row.kind)).toEqual([
        "message",
        "message",
        "work",
        "assistant-meta",
      ]);
      expect(compactRows[1]).toMatchObject({ showAssistantMeta: false });
      expect(compactRows.at(-1)).toMatchObject({
        kind: "assistant-meta",
        showAssistantCopyButton: true,
        message: { id: "assistant-before-failure" },
      });
    },
  );

  it.each(
    (
      [
        ["running"],
        ["failed"],
        ["running", "running"],
        ["failed", "failed"],
        ["failed", "running"],
        ["failed", "completed"],
        ["completed", "running"],
        ["completed", "completed"],
        ["failed", "completed", "completed"],
      ] as const
    ).map((statuses) => ({ statuses })),
  )(
    "keeps non-foldable trailing $statuses tools standalone while completed-only trailing groups stay collapsible",
    ({ statuses }) => {
      const runId = RunId.make("failed-trailing-run");
      const threadId = ThreadId.make("failed-trailing-thread");
      const at = (second: number) => DateTime.makeUnsafe(`2026-09-20T12:00:0${second}.000Z`);
      const base = (id: string, ordinal: number) => ({
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: at(ordinal),
        completedAt: at(ordinal),
        updatedAt: at(ordinal),
      });
      const projected = (
        item: OrchestrationV2TurnItem,
        position: number,
      ): OrchestrationV2ProjectedTurnItem => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      });
      const trailingItems = statuses.map((status, index): OrchestrationV2TurnItem => ({
        ...base(`trailing-${index}`, index + 3),
        type: "command_execution",
        status,
        completedAt: status === "running" ? null : at(index + 3),
        input: status === "failed" ? "false" : "pwd",
        output: status === "failed" ? "exit status 1" : "",
        ...(status === "running" ? {} : { exitCode: status === "failed" ? 1 : 0 }),
      }));
      const items: OrchestrationV2ProjectedTurnItem[] = [
        projected(
          {
            ...base("prompt", 0),
            type: "user_message",
            messageId: MessageId.make("prompt"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Run checks",
            attachments: [],
          },
          0,
        ),
        projected(
          {
            ...base("command-before", 1),
            type: "command_execution",
            input: "pwd",
            output: "",
            exitCode: 0,
          },
          1,
        ),
        projected(
          {
            ...base("reply", 2),
            type: "assistant_message",
            messageId: MessageId.make("reply"),
            text: "Running the final checks.",
            streaming: false,
          },
          2,
        ),
        ...trailingItems.map((item, index) => projected(item, index + 3)),
        projected(
          {
            ...base("failure", statuses.length + 3),
            type: "error",
            status: "failed",
            failure: {
              class: "provider_error",
              message: "The provider stopped this turn.",
              code: null,
              retryable: true,
            },
          },
          statuses.length + 3,
        ),
      ];
      const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items,
        optimisticMessages: [],
      });
      const hasCollapsibleCompletedPair = statuses.some(
        (status, index) => status === "completed" && statuses[index + 1] === "completed",
      );
      const nonCompletedIds = trailingItems
        .filter((item) => item.status !== "completed")
        .map((item) => String(item.id));
      const standaloneWorkGroups = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
        rows.flatMap((row) =>
          row.kind === "work" && !row.isExpandedToolGroup
            ? [row.groupedEntries.map((entry) => entry.id)]
            : [],
        );
      for (const latestRun of [
        {
          runId,
          status: "failed" as const,
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(statuses.length + 3)),
        },
        {
          runId: RunId.make("newer-run"),
          status: "completed" as const,
          startedAt: DateTime.formatIso(at(statuses.length + 3)),
          completedAt: DateTime.formatIso(at(statuses.length + 3)),
        },
      ]) {
        const collapsed = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(collapsed.some((row) => row.kind === "turn-fold")).toBe(true);
        expect(collapsed.some((row) => row.kind === "work-toggle")).toBe(false);
        expect(standaloneWorkGroups(collapsed)).toEqual([
          ...nonCompletedIds.map((id) => [id]),
          ["failure"],
        ]);

        const expanded = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        const workToggle = expanded.find((row) => row.kind === "work-toggle");
        if (hasCollapsibleCompletedPair) {
          expect(workToggle).toMatchObject({ hiddenCount: 2, expanded: false });
          for (const id of nonCompletedIds) {
            expect(standaloneWorkGroups(expanded)).toContainEqual([id]);
          }
        } else {
          expect(workToggle).toBeUndefined();
          expect(standaloneWorkGroups(expanded)).toEqual([
            ["command-before"],
            ...trailingItems.map((item) => [String(item.id)]),
            ["failure"],
          ]);
        }

        const expandedTools = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedTools.flatMap((row) =>
            row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
          ),
        ).toEqual(["command-before", ...trailingItems.map((item) => String(item.id)), "failure"]);
      }
    },
  );
});

describe("live subagents after their parent turn settles", () => {
  const runId = RunId.make("parent-run");
  const threadId = ThreadId.make("parent-thread");
  const providerTurnId = ProviderTurnId.make("parent-provider-turn");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-06T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const projected = (item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  });
  const child = (
    id: string,
    second: number,
    status: OrchestrationV2TurnItem["status"],
    origin: "app_owned" | "provider_native" = "app_owned",
  ): OrchestrationV2TurnItem => ({
    ...base(id, second),
    status,
    completedAt: status === "running" ? null : at(second),
    type: "subagent",
    subagentId: NodeId.make(id),
    origin,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: origin === "app_owned" ? ThreadId.make(`${id}-thread`) : null,
    prompt: `Inspect ${id}`,
    result: null,
  });
  const rowsFor = (children: ReadonlyArray<OrchestrationV2TurnItem>) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: (
          [
            {
              ...base("user", 0),
              status: "completed",
              type: "user_message",
              messageId: MessageId.make("user"),
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              text: "Delegate the review",
              attachments: [],
            },
            {
              ...base("reasoning", 1),
              status: "completed",
              type: "reasoning",
              text: "Two children can split this.",
              streaming: false,
            },
            {
              ...base("command", 2),
              status: "completed",
              type: "command_execution",
              input: "pwd",
              output: "/repo",
              exitCode: 0,
            },
            ...children,
            {
              ...base("assistant", 8),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make("assistant"),
              text: "Both children are running.",
              streaming: false,
            },
          ] satisfies OrchestrationV2TurnItem[]
        ).map(projected),
        optimisticMessages: [],
      }),
      latestRun: {
        runId,
        status: "completed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(8)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  it.each(["app_owned"] as const)(
    "keeps a running %s child visible while the rest of the settled turn folds",
    (origin) => {
      const rows = rowsFor([child("child", 3, "running", origin)]);
      expect(rows.map((row) => row.id)).toEqual([
        "user",
        `turn-fold:${runId}`,
        "child",
        "assistant",
      ]);
    },
  );

  it("keeps a launch batch visible while any member is still running", () => {
    const rows = rowsFor([child("done", 3, "completed"), child("live", 4, "running")]);
    expect(rows.map((row) => row.id)).toEqual(["user", `turn-fold:${runId}`, "done", "assistant"]);
    expect(rows.find((row) => row.id === "done")).toMatchObject({
      subagents: [{ item: { id: "done" } }, { item: { id: "live" } }],
    });
  });
});

it("keeps compacted reasoning entries visible in work groups when textOmitted is set", () => {
  const threadId = ThreadId.make("thread-reasoning-visible");
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make("reasoning-omitted"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "reasoning",
    text: "",
    textOmitted: true,
    streaming: false,
  };
  const projected: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
  expect(
    workEntryIsVisibleInGroup({
      id: String(item.id),
      createdAt: "2026-06-20T00:00:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      projectedItem: projected,
    }),
  ).toBe(true);
});

describe("deferredTurn anchors under toolCallVisibility", () => {
  const threadId = ThreadId.make("thread-deferred-turn-vis");
  const run1 = RunId.make("run-deferred-turn-vis");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const makeEntries = (deferredTurn: boolean) => {
    const items: OrchestrationV2TurnItem[] = [
      {
        id: TurnItemId.make("prompt-1"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(0),
        completedAt: at(0),
        updatedAt: at(0),
        type: "user_message",
        messageId: MessageId.make("prompt-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Refactor the module",
        attachments: [],
      },
      {
        id: TurnItemId.make("cmd-anchor"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "Run checks",
        startedAt: at(1),
        completedAt: at(2),
        updatedAt: at(2),
        type: "command_execution",
        input: "vp test run",
        exitCode: 0,
        deferredWork: {
          cursor: "cursor-v2",
          itemCount: 160,
          lastOrdinal: 161,
          ...(deferredTurn ? { deferredTurn: true as const } : {}),
        },
      },
      {
        id: TurnItemId.make("answer-1"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 162,
        status: "completed",
        title: null,
        startedAt: at(10),
        completedAt: at(10),
        updatedAt: at(10),
        type: "assistant_message",
        messageId: MessageId.make("answer-1"),
        text: "Done refactoring.",
        streaming: false,
      },
    ];
    return deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
<<<<<<< HEAD
    expect(rows.map((row) => row.id)).toEqual([
      "prompt-1",
      `turn-fold:${run1}`,
      "answer-1",
      "prompt-2",
      `turn-fold:${run2}`,
      "closing-2",
    ]);
  });
});

describe("isTimelineMinimapTurnVisible", () => {
  it("keeps a turn lit while only its reply is on screen", () => {
    // Turn rows 10..499, viewport inside the reply.
    expect(isTimelineMinimapTurnVisible(10, 500, 200, 210)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 600, 610)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 200, 210)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, 500, 510)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, null, null)).toBe(false);
  });
});

describe("plugin card rows", () => {
  const threadId = ThreadId.make("card-thread");
  const runId = RunId.make("card-run");
  const time = (second: number) => new Date(Date.UTC(2026, 10, 21, 0, 0, second)).toISOString();
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    status: "completed" as const,
    title: null,
    startedAt: DateTime.makeUnsafe(time(second)),
    completedAt: DateTime.makeUnsafe(time(second)),
    updatedAt: DateTime.makeUnsafe(time(second)),
  });
  const command = (id: string, second: number): OrchestrationV2TurnItem => ({
    ...base(id, second),
    type: "command_execution",
    input: `dp decision show ${id}`,
    output: "",
    exitCode: 0,
  });
  const assistant = (id: string, second: number, text: string): OrchestrationV2TurnItem => ({
    ...base(id, second),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    {
      ...base("prompt", 0),
      type: "user_message",
      messageId: MessageId.make("prompt"),
      text: "Run the plan",
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
    },
    command("raise", 1),
    command("wait", 2),
    command("show", 3),
    assistant("progress", 4, "Waiting on a decision"),
    command("answer", 5),
    assistant("final", 6, "Done"),
  ];
  const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    optimisticMessages: [],
  });
  const rowsInput = (
    pluginCards?: ReadonlyArray<PluginCard>,
    expandedWorkGroupIds: ReadonlySet<string> = new Set(),
  ) => ({
    timelineEntries,
    latestRun: {
      runId,
      status: "completed" as const,
      startedAt: time(0),
      completedAt: time(6),
      turnEnded: true,
    },
    isWorking: false,
    expandedRunIds: new Set([runId]),
    expandedWorkGroupIds,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...(pluginCards === undefined ? {} : { pluginCards }),
  });
  const decisionCard = (
    key: string,
    placement: PluginCardPlacement,
    overrides: { updatedAt?: string; answer?: PluginDecisionAnswerProgress | null } = {},
  ): PluginCard => ({
    id: `dispatch.decision:${key}`,
    threadId,
    placement,
    updatedAt: overrides.updatedAt ?? time(30),
    actions: [],
    kind: "dispatch.decision",
    data: {
      decisionId: key,
      dir: "/repo",
      decisionKind: "choice",
      question: "Ship it?",
      options: [{ key: "a", label: "Yes", recommended: true }],
      defaultKey: null,
      state: "open",
      choice: null,
      chosenBy: null,
      chosenVia: null,
      raisedAt: time(1),
      applyAfter: null,
      resolvedAt: null,
      needsPerson: true,
      protection: null,
      initiative: null,
      part: "core",
      wave: 1,
      phase: null,
      answerable: "yes",
      answer: overrides.answer ?? null,
    },
  });
  const onItem = (id: string): PluginCardPlacement => ({
    type: "turnItem",
    turnItemId: TurnItemId.make(id),
  });
  const runCard = (
    key: string,
    outcome: "running" | "passed" | "failed",
    startSecond: number,
  ): PluginCard => ({
    id: `dispatch.runProgress:${key}`,
    threadId,
    placement: onItem("answer"),
    updatedAt: time(30),
    actions: [],
    kind: "dispatch.runProgress",
    data: {
      runId: key,
      dir: "/repo",
      part: "api",
      wave: 2,
      initiative: null,
      spec: "api.md",
      outcome,
      reason: null,
      phases: [],
      phasesTotal: 0,
      startedAt: time(startSecond),
      settledAt: null,
      costUsd: null,
    },
  });
  const ids = (rows: ReadonlyArray<MessagesTimelineRow>) => rows.map((row) => row.id);
  const rowById = (rows: ReadonlyArray<MessagesTimelineRow>, id: string) =>
    rows.find((row) => row.id === id);
  const neighbours = (rows: ReadonlyArray<MessagesTimelineRow>, rowId: string) => {
    const index = rows.findIndex((row) => row.id === rowId);
    expect(index).toBeGreaterThanOrEqual(0);
    return [rows[index - 1]?.id ?? null, rows[index + 1]?.id ?? null];
  };

  it("draws a card on a single command directly after that command's row", () => {
    const rows = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", onItem("answer"))]));
    expect(neighbours(rows, "plugin-card:dispatch.decision:d1")).toEqual(["answer", "final"]);
  });

  it.each([
    ["the first", "raise"],
    ["a middle", "wait"],
    ["the last", "show"],
  ])("draws a card on %s item of a collapsed group after the whole group", (_label, itemId) => {
    const rows = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", onItem(itemId))]));
    expect(neighbours(rows, "plugin-card:dispatch.decision:d1")).toEqual([
      "work-toggle:raise",
      "progress",
    ]);
  });

  it("draws a card on a grouped item after the group's expanded details", () => {
    const rows = deriveMessagesTimelineRows(
      rowsInput([decisionCard("d1", onItem("raise"))], new Set(["work-group:raise"])),
    );
    expect(neighbours(rows, "plugin-card:dispatch.decision:d1")).toEqual([
      "work-group:raise:details",
      "progress",
    ]);
  });

  it("keeps the anchor's turn and every other row in place", () => {
    const without = deriveMessagesTimelineRows(rowsInput());
    const rows = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", onItem("wait"))]));
    expect(ids(rows).filter((id) => !id.startsWith("plugin-card:"))).toEqual(ids(without));
    expect(rows.find((row) => row.kind === "plugin-card")).toMatchObject({
      createdAt: time(2),
      card: { id: "dispatch.decision:d1" },
    });
  });

  it.each([
    ["exactly at a row's time", time(4), ["progress", "answer"]],
    ["between two rows", time(4).replace(".000Z", ".500Z"), ["progress", "answer"]],
    ["in another offset", "2026-11-21T03:00:04.500+03:00", ["progress", "answer"]],
    ["after every row", time(59), ["final", null]],
  ] as const)(
    "draws a time card placed %s after the last row at or before it",
    (_l, at, around) => {
      const rows = deriveMessagesTimelineRows(
        rowsInput([decisionCard("d1", { type: "time", at })]),
      );
      expect(neighbours(rows, "plugin-card:dispatch.decision:d1")).toEqual(around);
      expect(rows.find((row) => row.kind === "plugin-card")?.createdAt).toBe(at);
    },
  );

  it("draws a time card older than every row first", () => {
    const at = "2026-11-20T23:59:59.000Z";
    const rows = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", { type: "time", at })]));
    expect(ids(rows)[0]).toBe("plugin-card:dispatch.decision:d1");
  });

  it("keeps the live thinking row last below a time card", () => {
    const input = {
      ...rowsInput([decisionCard("d1", { type: "time", at: time(59) })]),
      isWorking: true,
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: time(0),
        completedAt: null,
      },
      runningRunId: runId,
      activeTurnStartedAt: time(0),
    };
    const rows = deriveMessagesTimelineRows(input);
    expect(rows.at(-1)?.kind).toBe("thinking");
    expect(rows.at(-2)?.id).toBe("plugin-card:dispatch.decision:d1");
  });

  it("orders time cards by their time, each after the last row at or before it", () => {
    const rows = deriveMessagesTimelineRows(
      rowsInput([
        decisionCard("late", { type: "time", at: time(5) }),
        decisionCard("early", { type: "time", at: time(4) }),
        decisionCard("anchored", onItem("answer")),
      ]),
    );
    expect(ids(rows).slice(-5)).toEqual([
      "plugin-card:dispatch.decision:early",
      "answer",
      "plugin-card:dispatch.decision:anchored",
      "plugin-card:dispatch.decision:late",
      "final",
    ]);
  });

  it("does not draw a card whose anchor is not loaded until the item loads", () => {
    const missing = decisionCard("d1", onItem("not-loaded"));
    const rows = deriveMessagesTimelineRows(rowsInput([missing]));
    expect(rows).toEqual(deriveMessagesTimelineRows(rowsInput()));
    const loaded = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", onItem("answer"))]));
    expect(ids(loaded)).toContain("plugin-card:dispatch.decision:d1");
  });

  it.each([
    ["missing", undefined],
    ["empty", []],
  ] as const)("draws a timeline with a %s card snapshot exactly as without cards", (_l, cards) => {
    const plain = deriveMessagesTimelineRows(rowsInput());
    expect(deriveMessagesTimelineRows(rowsInput(cards))).toEqual(plain);
  });

  it("treats a copied card list as the same row input only if the cards stay the same", () => {
    const first = decisionCard("d1", onItem("raise"));
    const second = decisionCard("d2", onItem("answer"));
    const input = rowsInput([first, second]);
    expect(sameRowsInput(input, { ...input, pluginCards: [first, second] })).toBe(true);
    expect(sameRowsInput(input, { ...input, pluginCards: [second, first] })).toBe(false);
    expect(sameRowsInput(input, { ...input, pluginCards: [{ ...first }, second] })).toBe(false);
  });

  it("rebuilds only the changed card's row when one card's data changes", () => {
    const first = decisionCard("d1", onItem("raise"));
    const second = decisionCard("d2", { type: "time", at: time(5) });
    const shared = rowsInput();
    const previous = deriveMessagesTimelineRowsWithState({
      ...shared,
      pluginCards: [first, second],
    });
    const stable = computeStableMessagesTimelineRows(previous.rows, {
      byId: new Map(),
      result: [],
    });
    const updated = decisionCard("d1", onItem("raise"), { updatedAt: time(40) });
    const next = deriveMessagesTimelineRowsWithState(
      { ...shared, pluginCards: [updated, second] },
      previous,
    );
    expect(ids(next.rows)).toEqual(ids(previous.rows));
    for (const [index, row] of next.rows.entries()) {
      if (row.id === "plugin-card:dispatch.decision:d1") {
        expect(row).toMatchObject({ card: { updatedAt: time(40) } });
        expect(row).not.toBe(previous.rows[index]);
      } else {
        expect(row).toBe(previous.rows[index]);
      }
    }
    const nextStable = computeStableMessagesTimelineRows(next.rows, stable);
    expect(
      nextStable.result.filter((row, index) => row !== stable.result[index]).map((row) => row.id),
    ).toEqual(["plugin-card:dispatch.decision:d1"]);
  });

  it.each([
    ["a new updatedAt", { updatedAt: time(40) }, true],
    [
      "new answer progress",
      { answer: { optionKey: "a", status: "posting", reason: null, detail: null } },
      true,
    ],
    ["an equal snapshot decoded again", {}, false],
  ] as const)("treats a card row with %s as changed: %s", (_l, overrides, changed) => {
    const placement = onItem("answer");
    const before = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", placement)]));
    const stable = computeStableMessagesTimelineRows(before, { byId: new Map(), result: [] });
    const after = deriveMessagesTimelineRows(rowsInput([decisionCard("d1", placement, overrides)]));
    const next = computeStableMessagesTimelineRows(after, stable);
    const index = next.result.findIndex((row) => row.id === "plugin-card:dispatch.decision:d1");
    expect(next.result[index] !== stable.result[index]).toBe(changed);
  });

  it("treats answer progress moving from posting to failed as a change", () => {
    const placement = onItem("answer");
    const posting = { optionKey: "a", status: "posting", reason: null, detail: null } as const;
    const failed = { ...posting, status: "failed", reason: "dp-failed", detail: "exit 1" } as const;
    const before = deriveMessagesTimelineRows(
      rowsInput([decisionCard("d1", placement, { answer: posting })]),
    );
    const stable = computeStableMessagesTimelineRows(before, { byId: new Map(), result: [] });
    const after = deriveMessagesTimelineRows(
      rowsInput([decisionCard("d1", placement, { answer: failed })]),
    );
    const next = computeStableMessagesTimelineRows(after, stable);
    expect(next.result.find((row) => row.kind === "plugin-card")).toMatchObject({
      card: { data: { answer: failed } },
    });
  });

  it("draws a background card collapsed until its id is expanded, and a failed card open", () => {
    const passed = runCard("passed", "passed", 1);
    const failed = runCard("failed", "failed", 2);
    const passedId = "plugin-card:dispatch.runProgress:passed";
    const failedId = "plugin-card:dispatch.runProgress:failed";
    const rows = deriveMessagesTimelineRows(rowsInput([passed, failed]));
    expect(rowById(rows, passedId)).toMatchObject({ presence: "background", collapsed: true });
    expect(rowById(rows, failedId)).toMatchObject({ presence: "failed", collapsed: false });

    const expanded = deriveMessagesTimelineRows(rowsInput([passed, failed], new Set([passedId])));
    expect(rowById(expanded, passedId)).toMatchObject({ presence: "background", collapsed: false });
  });

  it("collapses a failed run's row once a later run of its part passes", () => {
    const failed = runCard("first", "failed", 1);
    const previous = deriveMessagesTimelineRowsWithState(
      rowsInput([failed, runCard("second", "running", 2)]),
    );
    const next = deriveMessagesTimelineRowsWithState(
      rowsInput([failed, runCard("second", "passed", 2)]),
      previous,
    );
    expect(rowById(next.rows, "plugin-card:dispatch.runProgress:first")).toMatchObject({
      presence: "background",
      collapsed: true,
    });
  });

  it("moves a card whose placement changes", () => {
    const previous = deriveMessagesTimelineRowsWithState(
      rowsInput([decisionCard("d1", onItem("raise"))]),
    );
    const next = deriveMessagesTimelineRowsWithState(
      rowsInput([decisionCard("d1", onItem("answer"))]),
      previous,
    );
    expect(neighbours(next.rows, "plugin-card:dispatch.decision:d1")).toEqual(["answer", "final"]);
  });

  it.each([false, true])(
    "keeps streaming updates incremental with a copied card list: %s",
    (copyCards) => {
      const source = makeStreamingTimelineFixture("Hel");
      const cards = [
        decisionCard("d1", { type: "time", at: source.time(1) }),
      ] satisfies ReadonlyArray<PluginCard>;
      const input = (entries: ReadonlyArray<TimelineEntry>) => ({
        timelineEntries: entries,
        latestRun: {
          runId: source.runId,
          status: "running" as const,
          startedAt: source.time(5),
          completedAt: null,
        },
        runningRunId: source.runId,
        isWorking: true,
        activeTurnStartedAt: source.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        pluginCards: copyCards ? [...cards] : cards,
      });
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState({
        visibleTurnItems: source.visibleTurnItems,
        optimisticMessages: [],
      });
      const previous = deriveMessagesTimelineRowsWithState(input(timeline.entries));
      const streamed = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        {
          visibleTurnItems: source.visibleTurnItems.map((row) =>
            row.item.type === "assistant_message" && row.item.streaming
              ? { ...row, item: { ...row.item, text: "Hello" } }
              : row,
          ),
          optimisticMessages: [],
        },
        timeline,
      );
      const next = deriveMessagesTimelineRowsWithState(input(streamed.entries), previous);
      expect(previous.rows.some((row) => row.kind === "plugin-card")).toBe(true);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(input(streamed.entries)));
      expect(
        next.rows.filter((row, index) => row !== previous.rows[index]).map((row) => row.id),
      ).toEqual(["live-assistant"]);
    },
  );
});

describe("workEntryReadOutput", () => {
  it("joins relative paths to the workspace root but keeps home paths as written", () => {
    expect(
      workEntryReadOutput(
        { changedFiles: ["src/app.ts", "~/.claude/CLAUDE.md", "~\\.gitconfig"] },
        "/workspace/t3code",
      ),
    ).toBe("/workspace/t3code/src/app.ts\n~/.claude/CLAUDE.md\n~/.gitconfig");
  });
});

it("updates cached rows whose spacing or setup handoff changed without new content", () => {
  const working: MessagesTimelineRow = {
    kind: "working",
    id: "working",
    createdAt: "2026-01-01T00:00:00Z",
    continuesWorkLog: true,
||||||| 163c174803
    expect(rows.map((row) => row.id)).toEqual([
      "prompt-1",
      `turn-fold:${run1}`,
      "answer-1",
      "prompt-2",
      `turn-fold:${run2}`,
      "closing-2",
    ]);
  });
});

describe("isTimelineMinimapTurnVisible", () => {
  it("keeps a turn lit while only its reply is on screen", () => {
    // Turn rows 10..499, viewport inside the reply.
    expect(isTimelineMinimapTurnVisible(10, 500, 200, 210)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 600, 610)).toBe(true);
    expect(isTimelineMinimapTurnVisible(500, undefined, 200, 210)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, 500, 510)).toBe(false);
    expect(isTimelineMinimapTurnVisible(10, 500, null, null)).toBe(false);
  });
});

describe("workEntryReadOutput", () => {
  it("joins relative paths to the workspace root but keeps home paths as written", () => {
    expect(
      workEntryReadOutput(
        { changedFiles: ["src/app.ts", "~/.claude/CLAUDE.md", "~\\.gitconfig"] },
        "/workspace/t3code",
      ),
    ).toBe("/workspace/t3code/src/app.ts\n~/.claude/CLAUDE.md\n~/.gitconfig");
  });
});

it("updates cached rows whose spacing or setup handoff changed without new content", () => {
  const working: MessagesTimelineRow = {
    kind: "working",
    id: "working",
    createdAt: "2026-01-01T00:00:00Z",
    continuesWorkLog: true,
=======
>>>>>>> 48308f146c
  };

  it.each(["hideAll", "hideSuccessful"] as const)(
    "keeps a deferredTurn fold reachable under %s without leaking the hidden tool row",
    (toolCallVisibility) => {
      const timelineEntries = makeEntries(true);
      const collapsed = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      const fold = collapsed.find((row) => row.kind === "turn-fold");
      expect(fold).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: false,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(collapsed.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(
        false,
      );

      // While expanded before view=work clears deferredWork, the hidden tool row still stays hidden.
      const expanded = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        expandedRunIds: new Set([run1]),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      expect(expanded.find((row) => row.kind === "turn-fold")).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: true,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(expanded.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(false);

      // Legacy tool-only deferredWork without deferredTurn remains hidden under hideAll/hideSuccessful.
      const legacyCollapsed = deriveMessagesTimelineRows({
        timelineEntries: makeEntries(false),
        latestRun: {
          runId: run1,
          status: "completed",
          startedAt: DateTime.formatIso(at(0)),
          completedAt: DateTime.formatIso(at(10)),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });
      expect(legacyCollapsed.some((row) => row.kind === "turn-fold")).toBe(false);
    },
  );
});
