import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import {
  CheckpointRef,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  TurnItemId,
  RuntimeRequestId,
  ScheduledTaskId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import {
  makeStreamingTimelineFixture,
  makeStreamingWorkTimelineFixture,
  withStreamedText,
} from "../../test-fixtures";
import type { TurnDiffSummary } from "../../types";
import { describe, expect, it, vi } from "vite-plus/test";
import { MessageId, RunId } from "@t3tools/contracts";
import {
  applyWorkingWindow,
  attachSwitchHandoffs,
  applyBackgroundActivityGroups,
  wakeUpsRailKey,
  wakeUpsRailRows,
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  timelineTurnFoldRunIdsByEntryId,
  liveAnswerPreview,
  withRunGroupsOpen,
  withTurnFoldOpen,
  deriveMessagesTimelineRowsWithState,
  isTimelineMinimapTurnVisible,
  pendingApprovalSlotLabel,
  resolveAssistantMessageCopyState,
  resolveTimelineMinimapHitStrip,
  type MessagesTimelineRow,
  workEntryDisplayLabel,
  workEntryReadOutput,
} from "./MessagesTimeline.logic";
import { workEntryIconName } from "./TimelineWorkEntryRow.logic";
import { presentSlashCommand } from "./timelineSlashCommands";

it.each([null, "0", "1", "true", "blocked"])(
  "reads the production gap recorder switch once with stored value %s",
  async (value) => {
    const getItem = vi.fn(() => {
      if (value === "blocked") throw new Error("Storage blocked");
      return value;
    });
    vi.stubEnv("DEV", false);
    vi.stubGlobal("localStorage", { getItem });
    vi.resetModules();
    try {
      const first = await import("./timelineGapRecorderEnabled");
      expect(first.timelineGapRecorderEnabled).toBe(value === "1");
      getItem.mockReturnValue(value === "1" ? null : "1");
      const second = await import("./timelineGapRecorderEnabled");
      expect(second.timelineGapRecorderEnabled).toBe(first.timelineGapRecorderEnabled);
      expect(getItem).toHaveBeenCalledExactlyOnceWith("t3:timeline-gap-recorder");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  },
);

it("always enables gap diagnostics in dev without reading storage", async () => {
  const getItem = vi.fn();
  vi.stubEnv("DEV", true);
  vi.stubGlobal("localStorage", { getItem });
  vi.resetModules();
  try {
    const { timelineGapRecorderEnabled } = await import("./timelineGapRecorderEnabled");
    expect(timelineGapRecorderEnabled).toBe(true);
    expect(getItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it.each([
  "prompt",
  "automation",
  "steer",
  "missing",
  "other-run",
  "other-thread",
  "superseded",
  "command",
] as const)(
  "places a provider switch with its %s prompt, or retains the standalone marker",
  (kind) => {
    const at = "2026-11-12T00:00:00Z";
    const runId = RunId.make("switch-run");
    const projectedItem = {
      sourceThreadId: ThreadId.make("switch-thread"),
      item: { type: "handoff", runId },
    } as OrchestrationV2ProjectedTurnItem;
    const marker: MessagesTimelineRow = {
      kind: "event",
      id: "handoff",
      createdAt: at,
      projectedItem,
    };
    const prompt: MessagesTimelineRow = {
      kind: "message",
      id: "prompt",
      createdAt: at,
      message: {
        id: MessageId.make("prompt"),
        role: "user",
        text: "continue",
        streaming: false,
        runId: kind === "other-run" ? RunId.make("other") : runId,
        createdAt: at,
        updatedAt: at,
        ...(kind === "automation" ? { scheduledTaskId: ScheduledTaskId.make("task") } : {}),
        ...(kind === "steer" ? { inputIntent: "steer" as const } : {}),
      },
      projectedItem: {
        ...projectedItem,
        sourceThreadId: ThreadId.make(kind === "other-thread" ? "other" : "switch-thread"),
      },
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: false,
      ...(kind === "superseded" ? { superseded: true } : {}),
      ...(kind === "command"
        ? {
            command: {
              sigil: "/",
              name: "compact",
              args: "",
              skill: false,
              standalone: true,
              state: "done",
              result: null,
            },
          }
        : {}),
    };
    const attaches = ["prompt", "automation", "steer"].includes(kind);
    const rows = attachSwitchHandoffs(kind === "missing" ? [marker] : [marker, prompt]);
    expect(rows.some((row) => row.kind === "event")).toBe(!attaches);
    if (attaches) expect(rows).toEqual([{ ...prompt, switchHandoff: projectedItem.item }]);
    else expect(rows).toContain(marker);
  },
);

describe("resolveTimelineMinimapHitStrip", () => {
  it.each([
    { gutter: 256, left: 32, width: 40 },
    { gutter: 48, left: 32, width: 16 },
    { gutter: 32, left: 0, width: 8 },
    { gutter: 24, left: 0, width: 8 },
    { gutter: 6, left: 0, width: 6 },
    { gutter: 0, left: 0, width: 0 },
    { gutter: -4, left: 0, width: 0 },
  ])("keeps the minimap inside a $gutter px gutter", ({ gutter, left, width }) => {
    expect(resolveTimelineMinimapHitStrip(gutter)).toEqual({ left, width });
  });
});

describe("resolveAssistantMessageCopyState", () => {
  it("copies the rendered representation of Codex directives", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: [
          'Created :codex-file-citation{path="outputs/report.xlsx" purpose="output"}.',
          "",
          '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}',
        ].join("\n"),
        streaming: false,
      }),
    ).toEqual({
      text: "Created [report.xlsx](<outputs/report.xlsx>).\n\nHello World (Document template)",
      visible: true,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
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
        code: "await sky.type_text({app:'T3 Code (Nightly)',text:'debug(ga.run)'});",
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
                    startedAt: null,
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

  it.each(["info", "warning", "error", undefined] as const)(
    "renders %s notices with compatible severity",
    (level) => {
      const fixture = makeStreamingTimelineFixture();
      const message = "TPS 227.1 tok/s · TTFT 3.4s";
      const id = TurnItemId.make("info-notice");
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          {
            ...fixture.visibleTurnItems[0]!,
            sourceItemId: id,
            item: {
              id,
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
              ...(level === undefined ? {} : { level }),
              title: message,
              status: "completed",
            },
          },
        ],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.sourceActivityKind).toBe(
        level === "info" ? undefined : "runtime.warning",
      );
      expect(workEntryIconName(notice.entry)).toBe(level === "info" ? "zap" : "circle-alert");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
    },
  );

  it.each([false, true])(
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

  it("shows each automatic compaction trigger as one live status, then a reasoned token divider", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const compactPrompt = (idleCompaction: "beforeCacheExpires" | "onReturn" | undefined) => ({
      ...liveUser,
      item: { ...liveUser.item, text: "/compact", idleCompaction },
    });
    const compaction = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        type: "compaction" as const,
        driver: null,
        beforeTokenCount: 899_000,
      },
    };
    const rowsFor = (visibleTurnItems: OrchestrationV2ProjectedTurnItem[], isWorking = true) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
          optimisticMessages: [],
        }),
        isWorking,
        runningRunId: fixture.runId,
        latestRun: {
          runId: fixture.runId,
          status: isWorking ? "running" : "completed",
          startedAt: fixture.time(5),
          completedAt: isWorking ? null : fixture.time(9),
        },
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    // Only compacting on return holds a sent message back, so only it speaks through the working
    // row; the others keep their live divider.
    for (const [reason, live, title] of [
      [
        "beforeCacheExpires",
        {
          kind: "context-compaction",
          active: true,
          label: "Compacting before the cache expires…",
        },
        "Auto-compacted before cache expiry",
      ],
      ["onReturn", { kind: "working", compacting: true }, "Context compacted before sending"],
    ] as const) {
      const prompt = compactPrompt(reason);
      for (const rows of [rowsFor([prompt]), rowsFor([prompt, compaction])]) {
        const liveRows = rows.slice(
          rows.findIndex((row) => row.id.includes("history-assistant")) + 1,
        );
        expect(liveRows).toMatchObject([live]);
      }
      const completed = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "completed", afterTokenCount: 19_000 },
          },
        ],
        false,
      );
      const liveRows = completed.slice(
        completed.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(liveRows).toMatchObject([
        {
          kind: "context-compaction",
          active: false,
          tokenCounts: { before: "899K", after: "19K" },
        },
      ]);
      expect(liveRows[0]?.kind === "context-compaction" ? liveRows[0].title : null).toBe(title);
      const terminalCompaction = {
        ...compaction,
        item: { ...compaction.item, status: "completed" as const, afterTokenCount: 19_000 },
      };
      const finishingRows = rowsFor([prompt, terminalCompaction]);
      const finishingLiveRows = finishingRows.slice(
        finishingRows.findIndex((row) => row.id.includes("history-assistant")) + 1,
      );
      expect(finishingLiveRows).toEqual(liveRows);
      const continuingRows = rowsFor([
        prompt,
        terminalCompaction,
        { ...liveAssistant, item: { ...liveAssistant.item, id: TurnItemId.make("continued") } },
      ]);
      expect(continuingRows.filter((row) => row.kind === "context-compaction")).toHaveLength(1);
      expect(continuingRows.filter((row) => row.kind === "working")).toMatchObject([
        { kind: "working" },
      ]);
      expect(continuingRows.some((row) => row.kind === "working" && row.compacting)).toBe(false);
      const retries = rowsFor(
        [
          prompt,
          {
            ...compaction,
            item: { ...compaction.item, status: "failed", summary: "retry needed" },
          },
          {
            ...compaction,
            item: {
              ...compaction.item,
              id: TurnItemId.make("retry-compaction"),
              status: "completed",
            },
          },
        ],
        false,
      ).filter((row) => row.kind === "context-compaction");
      expect(retries).toHaveLength(2);
      expect(retries[0]).toMatchObject({ failed: true, failure: "retry needed" });
      expect(new Set(retries.map((row) => row.id)).size).toBe(2);
      const stable = computeStableMessagesTimelineRows(retries, { result: [], byId: new Map() });
      expect(computeStableMessagesTimelineRows(retries, stable).result).toEqual(retries);
    }
  });

  it.each(["/compact", "Continue"])(
    "keeps a completed compaction divider visible while other settled work folds for %s",
    (promptText) => {
      const fixture = makeStreamingTimelineFixture();
      const [, , , liveUser, liveWork, liveAssistant] = fixture.visibleTurnItems;
      if (
        liveUser?.item.type !== "user_message" ||
        liveAssistant?.item.type !== "assistant_message" ||
        !liveWork
      )
        throw new Error("Expected live fixture items");
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            { ...liveUser, item: { ...liveUser.item, text: promptText } },
            liveWork,
            {
              ...liveAssistant,
              item: {
                ...liveAssistant.item,
                type: "compaction",
                driver: null,
                status: "completed",
                beforeTokenCount: 100_000,
                afterTokenCount: 20_000,
              },
            },
          ],
          optimisticMessages: [],
        }),
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "completed",
          startedAt: fixture.time(5),
          completedAt: fixture.time(8),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.filter((row) => row.kind === "turn-fold")).toHaveLength(1);
      expect(rows.some((row) => row.kind === "work")).toBe(false);
      if (promptText === "/compact") {
        expect(rows.some((row) => row.kind === "context-compaction")).toBe(false);
        expect(rows.find((row) => row.kind === "message")).toMatchObject({
          command: { name: "compact", standalone: true, result: "100K → 20K tokens" },
        });
      } else {
        expect(rows.filter((row) => row.kind === "context-compaction")).toMatchObject([
          { active: false, tokenCounts: { before: "100K", after: "20K" } },
        ]);
      }
    },
  );

  it("keeps only the latest compaction divider visible when a turn that compacted twice folds", () => {
    const fixture = makeStreamingTimelineFixture();
    const [, , , liveUser, liveWork, liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    if (!liveWork) throw new Error("Expected live work");
    const assistantItem = liveAssistant.item;
    const compaction = (id: string, position: number, before: number, after: number) => ({
      ...liveAssistant,
      position,
      sourceItemId: TurnItemId.make(id),
      item: {
        ...assistantItem,
        id: TurnItemId.make(id),
        type: "compaction" as const,
        driver: null,
        status: "completed" as const,
        beforeTokenCount: before,
        afterTokenCount: after,
      },
    });
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        liveUser,
        compaction("first-compaction", 4, 100_000, 20_000),
        { ...liveWork, position: 5 },
        compaction("second-compaction", 6, 90_000, 30_000),
      ],
      optimisticMessages: [],
    });
    const rowsFor = (expandedRunIds?: ReadonlySet<RunId>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "completed",
          startedAt: fixture.time(5),
          completedAt: fixture.time(8),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        ...(expandedRunIds ? { expandedRunIds } : {}),
      });
    const collapsed = rowsFor();
    expect(collapsed.filter((row) => row.kind === "turn-fold")).toHaveLength(1);
    expect(collapsed.some((row) => row.kind === "work")).toBe(false);
    expect(collapsed.filter((row) => row.kind === "context-compaction")).toMatchObject([
      { tokenCounts: { before: "90K", after: "30K" } },
    ]);
    const expanded = rowsFor(new Set([fixture.runId]));
    expect(expanded.filter((row) => row.kind === "context-compaction")).toMatchObject([
      { tokenCounts: { before: "100K", after: "20K" } },
      { tokenCounts: { before: "90K", after: "30K" } },
    ]);
  });

  it("folds an answered compact-on-return question into its compaction row", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, liveWork, liveAssistant] =
      fixture.visibleTurnItems;
    if (liveWork?.item.type !== "dynamic_tool" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const { toolName: _toolName, input: _input, output: _output, ...workBase } = liveWork.item;
    const question =
      "This session is 1h 5m old and uses 412,000 tokens. Compact it before continuing?";
    const requestId = RuntimeRequestId.make("resume-compaction");
    const answered = {
      ...liveWork,
      item: {
        ...workBase,
        type: "user_input_request" as const,
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          questionTextById: { resume: question },
          answers: { resume: "Compact and continue" },
          attachmentsByQuestionId: {},
        },
      },
    };
    const assistantItem = liveAssistant.item;
    // The answer can come long after the turn starts; the row times the compaction itself.
    const compactionStartedAt = DateTime.makeUnsafe(fixture.time(65));
    const compactionAt = (status: "running" | "completed") => ({
      ...liveAssistant,
      item: {
        ...assistantItem,
        type: "compaction" as const,
        status,
        driver: null,
        startedAt: compactionStartedAt,
      },
    });
    const rowsFor = (status: "running" | "completed", laterCompaction = false) =>
      deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            history0!,
            history1!,
            history2!,
            liveUser!,
            answered,
            compactionAt(laterCompaction ? "completed" : status),
            ...(laterCompaction
              ? [
                  {
                    ...compactionAt(status),
                    item: {
                      ...compactionAt(status).item,
                      id: TurnItemId.make("later-compaction"),
                    },
                  },
                ]
              : []),
          ],
          optimisticMessages: [],
        }),
        isWorking: status === "running",
        runningRunId: fixture.runId,
        activeTurnStartedAt: fixture.time(5),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const liveRows = (status: "running" | "completed") => {
      const rows = rowsFor(status);
      return rows.slice(rows.findIndex((row) => row.id.includes("live-user")) + 1);
    };
    expect(liveRows("running")).toMatchObject([
      { kind: "working", compacting: true, createdAt: DateTime.formatIso(compactionStartedAt) },
    ]);
    expect(liveRows("completed")).toMatchObject([
      { kind: "context-compaction", title: "Context compacted after 1h 5m idle" },
    ]);
    const laterRows = rowsFor("running", true);
    const dividers = laterRows.filter((row) => row.kind === "context-compaction");
    expect(dividers).toHaveLength(2);
    expect(dividers[0]).toMatchObject({
      title: "Context compacted after 1h 5m idle",
      active: false,
    });
    expect(dividers[1]).toMatchObject({ active: true });
    expect(dividers[1]).not.toHaveProperty("title");
    expect(laterRows.some((row) => row.kind === "working" && row.compacting !== undefined)).toBe(
      false,
    );
  });

  it("shows a skipped compaction as stopped, without a separate interrupted divider", () => {
    const fixture = makeStreamingTimelineFixture();
    const [history0, history1, history2, liveUser, , liveAssistant] = fixture.visibleTurnItems;
    if (liveUser?.item.type !== "user_message" || liveAssistant?.item.type !== "assistant_message")
      throw new Error("Expected live fixture items");
    const prompt = {
      ...liveUser,
      item: { ...liveUser.item, text: "/compact", idleCompaction: "onReturn" as const },
    };
    const compaction = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        type: "compaction" as const,
        status: "interrupted" as const,
        driver: null,
      },
    };
    const interruptResult = {
      ...liveAssistant,
      item: {
        ...liveAssistant.item,
        id: TurnItemId.make("interrupt-result"),
        type: "run_interrupt_result" as const,
        status: "interrupted" as const,
        message: "Skipped compaction to send a queued message",
      },
    };
    const liveRowsFor = (visibleTurnItems: OrchestrationV2ProjectedTurnItem[]) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [history0!, history1!, history2!, ...visibleTurnItems],
          optimisticMessages: [],
        }),
        isWorking: false,
        latestRun: {
          runId: fixture.runId,
          status: "interrupted",
          startedAt: fixture.time(5),
          completedAt: fixture.time(9),
        },
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        turnWorkFold: true,
      });
      return rows.slice(rows.findIndex((row) => row.id.includes("history-assistant")) + 1);
    };

    expect(liveRowsFor([prompt, compaction, interruptResult])).toMatchObject([
      { kind: "context-compaction", label: "Context compaction stopped" },
    ]);
    // Before the provider starts, the stopped fold still reports the interruption.
    expect(liveRowsFor([prompt, interruptResult])).toContainEqual(
      expect.objectContaining({ kind: "turn-fold", ending: "stopped", foldable: false }),
    );
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(false);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
  });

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
      turnWorkFold: true,
      threadStartCheckpointAvailable: true,
    });

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    expect(userRow?.revertTurnCount).toBe(0);
    expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({
      label: "Worked for 30s",
      foldable: false,
      diff: { additions: 3, deletions: 1 },
    });
  });

  it("keeps a text-only turn's bar through streaming, settlement, and the next turn", () => {
    const runId = RunId.make("text-only");
    const prompt: TimelineEntry = {
      id: "prompt",
      kind: "message",
      createdAt: "2026-01-01T00:00:00Z",
      message: {
        id: MessageId.make("prompt"),
        role: "user",
        text: "reply ok",
        runId,
        inputIntent: "turn_start",
        streaming: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    };
    const reply: TimelineEntry = {
      ...prompt,
      id: "reply",
      createdAt: "2026-01-01T00:00:02Z",
      message: {
        ...prompt.message,
        id: MessageId.make("reply"),
        role: "assistant",
        text: "ok",
        createdAt: "2026-01-01T00:00:02Z",
        updatedAt: "2026-01-01T00:00:03Z",
      },
    };
    const input = {
      timelineEntries: [prompt, reply],
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: prompt.createdAt,
        completedAt: null,
      },
      activeTurnStartedAt: prompt.createdAt,
      isWorking: true,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
    for (const streaming of [true, false]) {
      const running = {
        ...input,
        timelineEntries: [prompt, { ...reply, message: { ...reply.message, streaming } }],
      };
      const rows = applyWorkingWindow(deriveMessagesTimelineRows(running), running);
      expect(rows.map((row) => row.id)).toEqual(["prompt", "working-indicator-row", "reply"]);
      expect(rows.filter((row) => row.kind === "working")).toMatchObject([
        { createdAt: prompt.createdAt, window: { items: [], answering: true } },
      ]);
      expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    }
    const settled = deriveMessagesTimelineRows({
      ...input,
      isWorking: false,
      latestRun: { ...input.latestRun, status: "completed", completedAt: reply.message.updatedAt },
    });
    expect(settled.map((row) => row.id)).toEqual(["prompt", "turn-fold:text-only", "reply"]);
    expect(settled[1]).toMatchObject({ label: "Worked for 3s", foldable: false, diff: null });
    const next = {
      ...input,
      timelineEntries: [
        prompt,
        reply,
        { ...prompt, id: "next", message: { ...prompt.message, runId: RunId.make("next") } },
      ],
      latestRun: { ...input.latestRun, runId: RunId.make("next") },
    };
    expect(
      deriveMessagesTimelineRows(next).filter((row) => row.kind === "turn-fold"),
    ).toMatchObject([{ runId, label: "Worked for 3s", foldable: false }]);
  });

  it("folds the first assistant message and settled work before the terminal response", () => {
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
        id: "assistant-first-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-first" as never,
          role: "assistant" as const,
          text: "Synthetic deployment checklist\n1. Confirm the deployment is ready.",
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
      activeTurnStartedAt: null,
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
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-first-entry",
      "work-entry-1",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
  });

  it.each([1, 2, 3])("folds %i completed activities after the terminal response", (count) => {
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
  });

  it("derives a sane duration for a steer-superseded turn with one instant commentary message", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user" as const,
            text: "do it once more",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-before-message",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "work-before-message",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Status updated",
            tone: "info" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:09Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant" as const,
            text: "Kicking off call 1.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:09Z",
            updatedAt: "2026-01-01T00:00:09Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:12Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:12Z",
            runId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "steer-user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:14Z",
          message: {
            id: "user-2" as never,
            role: "user" as const,
            text: "actually do 15",
            runId: null,
            createdAt: "2026-01-01T00:00:14Z",
            updatedAt: "2026-01-01T00:00:14Z",
            streaming: false,
          },
        },
        {
          id: "assistant-next-turn-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:17Z",
          message: {
            id: "assistant-next" as never,
            role: "assistant" as const,
            text: "One down — adjusting.",
            runId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:17Z",
            updatedAt: "2026-01-01T00:00:17Z",
            streaming: true,
          },
        },
      ],
      latestRun: {
        runId: "turn-2" as never,
        status: "running",
        startedAt: "2026-01-01T00:00:14Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:14Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.label).toBe("Worked for 12s");
  });

  it.each([
    ["00:00:00.400Z", "Stopped at 0s"],
    ["00:00:59.700Z", "Stopped at 59s"],
    ["00:01:12.700Z", "Stopped at 1m 12s"],
    ["01:02:03.900Z", "Stopped at 1h 2m 3s"],
  ])("uses latest-turn timings and the live timer format, ending at %s", (completedAt, label) => {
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
      ],
      latestRun: {
        runId: "turn-1" as never,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: `2026-01-01T${completedAt}`,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        runId: "turn-1",
        label,
        ending: "stopped",
        expanded: false,
      }),
    ]);
  });

  it.each(["steer", "promoted_queued_to_steer"] as const)(
    "puts the fold after a %s that arrives before output",
    (inputIntent) => {
      const runId = RunId.make("steered-run");
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const prompt = (id: string, second: number, intent: "turn_start" | typeof inputIntent) => ({
        kind: "message" as const,
        id,
        createdAt: time(second),
        message: {
          id: MessageId.make(id),
          role: "user" as const,
          text: id,
          runId,
          inputIntent: intent,
          createdAt: time(second),
          updatedAt: time(second),
          streaming: false,
        },
      });
      const entries = [prompt("initial-prompt", 0, "turn_start"), prompt("steer", 5, inputIntent)];
      const work = {
        kind: "work" as const,
        id: "work",
        createdAt: time(8),
        entry: {
          id: "work",
          createdAt: time(8),
          runId,
          label: "Ran command",
          tone: "tool" as const,
        },
      };
      const final = {
        kind: "message" as const,
        id: "final",
        createdAt: time(20),
        message: {
          id: MessageId.make("final"),
          role: "assistant" as const,
          text: "Done",
          runId,
          createdAt: time(20),
          updatedAt: time(20),
          streaming: false,
        },
      };
      for (const isWorking of [true, false]) {
        for (const expanded of [true, false]) {
          const rows = deriveMessagesTimelineRows({
            timelineEntries: [...entries, work, final],
            latestRun: {
              runId,
              status: isWorking ? "running" : "completed",
              startedAt: time(0),
              completedAt: isWorking ? null : time(20),
            },
            isWorking,
            activeTurnStartedAt: time(0),
            expandedRunIds: expanded ? new Set([runId]) : new Set(),
            turnDiffSummaries: [],
            supportsConversationRollback: false,
            turnWorkFold: true,
          });
          expect(rows.slice(0, 3).map((row) => row.id)).toEqual(
            isWorking
              ? ["initial-prompt", "working-indicator-row", "steer"]
              : ["initial-prompt", "steer", `turn-fold:${runId}`],
          );
          const header = rows.find((row) => row.kind === "working" || row.kind === "turn-fold");
          expect(header?.createdAt).toBe(time(0));
          if (!isWorking) expect(header).toMatchObject({ expanded });
          expect(rows.some((row) => row.id === "final")).toBe(true);
          expect(rows.some((row) => row.id === "work")).toBe(isWorking || expanded);
        }
      }
    },
  );

  it("folds a steered turn once, after its last steer, and keeps replies between steers", () => {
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
    const edit = (id: string, second: number, additions: number): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: time(second),
      entry: {
        id,
        createdAt: time(second),
        runId,
        label: "Edited file",
        tone: "tool",
        itemType: "file_change",
        projectedItem: {
          position: 0,
          visibility: "local",
          sourceThreadId: ThreadId.make("thread"),
          sourceItemId: id,
          item: { id, runId, status: "completed", type: "file_change", additions, deletions: 1 },
        } as never,
      },
    });
    const rows = (
      status: "completed" | "interrupted",
      expandedRunIds: ReadonlySet<RunId> = new Set(),
      turnWorkFold = true,
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("prompt", 0, "user", "turn_start"),
          edit("edit-before-steers", 4, 10),
          message("first-steer", 10, "user", "steer"),
          message("second-steer", 12, "user", "steer"),
          edit("edit-before-reply", 15, 20),
          message("reply", 20, "assistant"),
          message("third-steer", 25, "user", "steer"),
          edit("edit-after-steers", 28, 30),
          message("final", 30, "assistant"),
          {
            kind: "event",
            id: "late-subagent",
            createdAt: time(50),
            projectedItem: { item: { type: "subagent", status: "completed", runId } } as never,
          },
        ],
        latestRun: { runId, status, startedAt: time(0), completedAt: time(30) },
        isWorking: false,
        expandedRunIds,
        turnDiffSummaries: [
          {
            runId,
            completedAt: time(30),
            assistantMessageId: MessageId.make("final"),
            checkpointTurnCount: 1,
            checkpointRef: "checkpoint-1" as never,
            status: "ready",
            files: [{ path: "a.ts", kind: "modified", additions: 30, deletions: 2 }],
          },
        ],
        supportsConversationRollback: false,
        turnWorkFold,
      });

    const collapsed = rows("completed");
    expect(collapsed.map((row) => row.id)).toEqual([
      "prompt",
      "first-steer",
      "second-steer",
      "reply",
      "third-steer",
      `turn-fold:${runId}`,
      "final",
      "late-subagent",
    ]);
    expect(collapsed[5]).toMatchObject({
      createdAt: time(0),
      ending: "worked",
      diff: { additions: 30, deletions: 2 },
    });
    expect(rows("interrupted").filter((row) => row.kind === "turn-fold")).toEqual([
      expect.objectContaining({ ending: "stopped" }),
    ]);

    const expanded = rows("completed", new Set([runId]));
    expect(expanded.map((row) => row.id)).toEqual([
      "prompt",
      "first-steer",
      "second-steer",
      "reply",
      "third-steer",
      `turn-fold:${runId}`,
      "work-toggle:edit-before-steers",
      "final",
      "late-subagent",
    ]);
    expect(expanded[6]).toMatchObject({ hiddenCount: 3 });

    // Without the Labs fold, main's rows: each steer folds the work after it under its own row.
    expect(
      rows("completed", new Set(), false).map((row) =>
        row.kind === "turn-fold" ? [row.id, row.label, row.diff] : row.id,
      ),
    ).toEqual([
      "prompt",
      [`turn-fold:${runId}`, "Worked for 30s", null],
      "first-steer",
      "second-steer",
      [`turn-fold:${runId}:steer:second-steer`, "Continued for 8s", null],
      "third-steer",
      [`turn-fold:${runId}:steer:third-steer`, "Continued for 5s", null],
      "final",
      "late-subagent",
    ]);
  });

  it("stacks back-to-back steers under their prompt as one burst", () => {
    const runId = RunId.make("double-steer-run");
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
    const prompt = message("prompt", 0, "user", "turn_start");
    const work: TimelineEntry = {
      kind: "work",
      id: "work",
      createdAt: time(4),
      entry: { id: "work", createdAt: time(4), runId, label: "Ran command", tone: "tool" },
    };
    const firstSteer = message("first-steer", 10, "user", "steer");
    const deriveRows = (timelineEntries: TimelineEntry[]) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: { runId, status: "completed", startedAt: time(0), completedAt: time(30) },
        isWorking: false,
        expandedRunIds: new Set(),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        turnWorkFold: true,
      });
    // The second steer arrives while the first message object is reused, as live updates do.
    const before = computeStableMessagesTimelineRows(deriveRows([prompt, work, firstSteer]), {
      result: [],
      byId: new Map(),
    });
    const rows = computeStableMessagesTimelineRows(
      deriveRows([
        prompt,
        work,
        firstSteer,
        message("second-steer", 12, "user", "steer"),
        message("final", 30, "assistant"),
      ]),
      before,
    ).result;

    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("prompt")).toMatchObject({ groupedWithNext: true });
    expect(byId.get("first-steer")).toMatchObject({
      groupedWithNext: true,
      groupedWithPrevious: true,
    });
    expect(byId.get("second-steer")).toMatchObject({
      groupedWithNext: false,
      groupedWithPrevious: true,
    });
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

  it("keeps a promptless restart in one active visual response", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "keep going",
            runId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "old-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "old-work",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-before-restart" as never,
            label: "Searched files",
            command: "rg restart",
            tone: "tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
        {
          id: "old-stale-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "old-stale-work",
            createdAt: "2026-01-01T00:00:06Z",
            runId: "turn-before-restart" as never,
            label: "Running stale command",
            command: "rg stale",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "old-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:08Z",
          message: {
            id: "old-commentary" as never,
            role: "assistant",
            text: "the server restarted, continuing here.",
            runId: "turn-before-restart" as never,
            createdAt: "2026-01-01T00:00:08Z",
            updatedAt: "2026-01-01T00:00:08Z",
            streaming: false,
          },
        },
        {
          id: "new-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "new-work",
            createdAt: "2026-01-01T00:01:05Z",
            runId: "turn-after-restart" as never,
            label: "Running tests",
            command: "vp test run",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ],
      latestRun: {
        runId: "turn-after-restart" as never,
        status: "running",
        startedAt: "2026-01-01T00:01:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.filter((row) => row.id === "working-indicator-row")).toHaveLength(1);
    expect(rows.findIndex((row) => row.id === "working-indicator-row")).toBeLessThan(
      rows.findIndex((row) => row.id === "old-work-entry"),
    );
    expect(rows.find((row) => row.id === "working-indicator-row")).toMatchObject({
      createdAt: "2026-01-01T00:01:00Z",
    });
    expect(rows.find((row) => row.id === "old-commentary-entry")).toMatchObject({
      showAssistantMeta: false,
      showAssistantCopyButton: false,
      assistantCopyStreaming: true,
    });
    expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual([
      expect.objectContaining({ entry: expect.objectContaining({ id: "new-work" }) }),
    ]);
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
  });

  it("carries the latest thought on the live row while a later tool runs", () => {
    type WorkEntry = Extract<
      Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"][number],
      { kind: "work" }
    >;
    const work = (
      id: string,
      at: string,
      fields: Omit<WorkEntry["entry"], "id" | "createdAt" | "runId" | "label">,
    ): WorkEntry => ({
      id: `${id}-entry`,
      kind: "work",
      createdAt: at,
      entry: { id, createdAt: at, runId: "turn-1" as never, label: id, ...fields },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work("old-thought", "2026-01-01T00:00:01Z", {
          itemType: "reasoning",
          detail: "First idea.",
          tone: "thinking" as const,
          toolLifecycleStatus: "completed" as const,
        }),
        work("new-thought", "2026-01-01T00:00:02Z", {
          itemType: "reasoning",
          detail: "Found the cause.",
          tone: "thinking" as const,
          toolLifecycleStatus: "completed" as const,
        }),
        work("running-command", "2026-01-01T00:00:03Z", {
          command: "rg cause",
          requestKind: "command",
          tone: "tool" as const,
          toolLifecycleStatus: "inProgress" as const,
        }),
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

    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "running-command" },
      thought: { id: "new-thought" },
    });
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
        turnWorkFold: true,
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

    // A failed run stays open under a fold that names how it ended and carries
    // the error, as on a normal thread.
    const failedRows = rows({ resume: "failed", working: false });
    expect(shape(failedRows)).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Failed after 8s",
      "work",
      "assistant:resume-answer",
    ]);
    expect(failedRows.findLast((row) => row.kind === "turn-fold")).toMatchObject({
      failureMessage: "Subagent failed",
    });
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

  it("keeps image reads inside their tool group", () => {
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
    const rows = (
      settled: boolean,
      expandedRunIds?: ReadonlySet<RunId>,
      expandedWorkGroupIds?: ReadonlySet<string>,
    ) =>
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
        ...(expandedWorkGroupIds === undefined ? {} : { expandedWorkGroupIds }),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    const expandedRunIds = new Set([runId]);
    for (const settled of [false, true]) {
      const collapsed = rows(settled, expandedRunIds);
      const group = collapsed.find((row) => row.kind === "work-live" || row.kind === "work-toggle");
      expect(group).toBeDefined();
      if (group?.kind !== "work-live" && group?.kind !== "work-toggle") continue;
      const expanded = rows(settled, expandedRunIds, new Set([group.groupId]));
      expect(collapsed.map((row) => row.kind)).not.toContain("viewed-images");
      expect(expanded.map((row) => row.kind)).not.toContain("viewed-images");
      expect(
        expanded.flatMap((row) =>
          row.kind === "work" && row.isExpandedToolGroup
            ? row.groupedEntries
                .filter((entry) => entry.itemType === "dynamic_tool")
                .map((entry) => entry.id)
            : [],
        ),
      ).toEqual([
        "read-sidebar",
        "read-notes",
        "read-missing",
        "read-sidebar-again",
        "read-topbar",
      ]);
    }
  });

  it("keeps imported V1 turns folded once the thread's first V2 run starts", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const message = (
      id: string,
      role: "user" | "assistant",
      second: number,
      runId: string | null = null,
    ) => ({
      id,
      kind: "message" as const,
      createdAt: at(second),
      message: {
        id: id as never,
        role,
        text: id,
        runId: runId as never,
        createdAt: at(second),
        updatedAt: at(second),
        streaming: false,
      },
    });
    const rows = (tail: ReadonlyArray<ReturnType<typeof message>>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          message("imported-prompt", "user", 0),
          message("imported-update", "assistant", 4),
          {
            id: "imported-command",
            kind: "work",
            createdAt: at(5),
            entry: {
              id: "imported-command",
              createdAt: at(5),
              runId: null,
              label: "Ran git",
              command: "git status",
              requestKind: "command",
              tone: "tool" as const,
              toolLifecycleStatus: "completed" as const,
            },
          },
          message("imported-answer", "assistant", 8),
          ...tail,
        ],
        latestRun: {
          runId: "run-1" as never,
          status: "running",
          startedAt: at(20),
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: at(20),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }).map((row) =>
        row.kind === "message" ? `${row.message.role}:${row.message.id}` : row.kind,
      );

    expect(rows([message("new-prompt", "user", 20, "run-1")]).slice(0, 4)).toEqual([
      "user:imported-prompt",
      "turn-fold",
      "assistant:imported-answer",
      "user:new-prompt",
    ]);
    const withoutPrompt = rows([]);
    expect(withoutPrompt).toContain("turn-fold");
    expect(withoutPrompt).not.toContain("assistant:imported-update");

    const timelineEntries = [
      message("imported-prompt", "user", 0),
      message("imported-update", "assistant", 4),
      message("imported-answer", "assistant", 8),
    ];
    const foldInput = { timelineEntries, latestRun: null, isWorking: false };
    const foldRunIds = timelineTurnFoldRunIdsByEntryId(foldInput);
    const foldRunId = foldRunIds.get("imported-update")?.runId ?? null;
    expect(foldRunId).not.toBeNull();
    const foldRow = deriveMessagesTimelineRows({
      ...foldInput,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    }).find((row) => row.kind === "turn-fold");
    expect(foldRow?.kind === "turn-fold" ? foldRow.runId : null).toBe(foldRunId);
    expect(foldRunIds.get("imported-answer") ?? null).toBeNull();
    const expanded = deriveMessagesTimelineRows({
      ...foldInput,
      expandedRunIds: new Set([foldRunId!]),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      expanded.some((row) => row.kind === "message" && row.message.id === "imported-update"),
    ).toBe(true);
  });

  it("does not treat runless entries as live work on a thread with runs", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "runless-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "runless-command",
            createdAt: "2026-01-01T00:00:05Z",
            runId: null,
            label: "Running git",
            command: "git status",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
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

    expect(rows.some((row) => row.kind === "work-live")).toBe(false);
    expect(rows.at(-1)?.kind).toBe("thinking");
  });

  it("keeps separated in-progress tool runs visible", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "first-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "first-running",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running first command",
            command: "rg first",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:06Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant",
            text: "Starting another command.",
            runId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:06Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "second-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:07Z",
          entry: {
            id: "second-running",
            createdAt: "2026-01-01T00:00:07Z",
            runId: "turn-1" as never,
            label: "Running second command",
            command: "rg second",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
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

    expect(rows.map((row) => row.kind)).toEqual(["working", "work-live", "message", "work-live"]);
    expect(rows.filter((row) => row.kind === "work-live").map((row) => row.entry.id)).toEqual([
      "first-running",
      "second-running",
    ]);
  });

  it("does not revive stale in-progress tools before a fresh send has a turn id", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "stale-running-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "stale-running",
            createdAt: "2026-01-01T00:00:05Z",
            runId: "turn-1" as never,
            label: "Running stale command",
            command: "rg stale",
            requestKind: "command",
            tone: "tool" as const,
            toolLifecycleStatus: "inProgress" as const,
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
      ],
      latestRun: null,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((row) => row.kind === "work-live")).toBe(false);
  });

  it.each([
    ["inProgress", true],
    ["completed", false],
    ["failed", null],
  ] as const)(
    "respects the %s lifecycle of trailing task progress",
    (toolLifecycleStatus, active) => {
      const runId = RunId.make("turn-task-progress");
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "task-progress-entry",
            kind: "work",
            createdAt: "2026-01-01T00:00:05Z",
            entry: {
              id: "task-progress",
              createdAt: "2026-01-01T00:00:05Z",
              runId,
              label: "Task progress",
              tone: "thinking",
              sourceActivityKind: "task.progress",
              ...(toolLifecycleStatus ? { toolLifecycleStatus } : {}),
            },
          },
        ],
        latestRun: {
          runId,
          status: "running",
          startedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
        },
        isWorking: true,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

      const workLiveRow = rows.find((row) => row.kind === "work-live");
      if (active === null) {
        expect(workLiveRow).toBeUndefined();
        expect(rows.at(-1)).toMatchObject({ kind: "thinking", id: "live-activity-row" });
      } else {
        expect(workLiveRow).toMatchObject({ active });
      }
    },
  );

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
    // Long enough to be kept when nothing but housekeeping follows it.
    const plan =
      "Round 2 scope covers the fold guard in client-runtime, the web and mobile timeline mappers, and the ACP closing-segment narration filter. Both reviewers get the same brief before we open the pull request.";

    it("drops a settled blank reply once its run has a real one", () => {
      expect(
        rowIds([
          message("user-1", "user", "Audit PRs", 0),
          tool("work-1", 2),
          message("assistant-real", "assistant", "Found two duplicate PRs.", 5),
          message("assistant-blank", "assistant", "   ", 8),
        ]),
      ).toEqual(["user-1", "turn-fold:turn-1", "assistant-real"]);
      expect(
        rowIds([
          message("user-1", "user", "Audit PRs", 0),
          tool("work-1", 2),
          message("assistant-blank", "assistant", "", 8),
        ]),
      ).toContain("assistant-blank");
    });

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

    it("counts subagents, result cards, and hidden tools as real work", () => {
      const turn = (...work: TimelineEntry[]) => [
        message("user-1", "user", "Review the diff", 0),
        message("assistant-plan", "assistant", plan, 2),
        ...work,
        message("assistant-final", "assistant", "Both reviewers approved.", 8),
      ];
      expect(rowIds(turn())).toContain("assistant-plan");
      const subagent = {
        id: "subagent-1",
        kind: "event",
        createdAt: at(5),
        projectedItem: { item: { id: "subagent-1", type: "subagent", status: "completed", runId } },
      } as never;
      const render = {
        id: "render-1",
        kind: "html-render",
        createdAt: at(5),
        runId,
        render: { title: "Dashboard", html: "<p>ok</p>" },
      } as never;
      const sent: TimelineEntry = {
        id: "sent-1",
        kind: "sent-message",
        createdAt: at(5),
        runId,
        text: "Posted the update.",
      };
      const proposedPlan = {
        id: "plan-1",
        kind: "proposed-plan",
        createdAt: at(5),
        proposedPlan: { id: "plan-1", runId, planMarkdown: "# Plan", status: "active" },
      } as never;
      for (const work of [subagent, render, sent, proposedPlan, tool("work-1", 5)]) {
        expect(rowIds(turn(work))).not.toContain("assistant-plan");
        expect(rowIds(turn(work), "zen")).not.toContain("assistant-plan");
        expect(rowIds(turn(work), "hideAll")).not.toContain("assistant-plan");
      }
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
      startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
      completedAt: null,
    };
    const activeAttempt = {
      id: activeAttemptId,
      runId,
      attemptOrdinal: 2,
      rootNodeId: "node-attempt-2" as never,
      status: "running" as const,
      startedAt: DateTime.makeUnsafe("2026-01-01T00:00:05Z"),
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
      turnWorkFold: true,
    };

    const completedInput = {
      ...common,
      latestRun: {
        ...common.latestRun,
        status: "completed" as const,
        startedAt: "2026-01-01T00:00:03Z",
        completedAt: "2026-01-01T00:00:08Z",
      },
      timelineEntries: timelineEntries.map((entry) =>
        entry.kind === "message" && entry.id === "active-assistant-entry"
          ? {
              ...entry,
              message: { ...entry.message, streaming: false, updatedAt: "2026-01-01T00:00:08Z" },
            }
          : entry,
      ),
    };
    const completedRows = deriveMessagesTimelineRows(completedInput);
    expect(completedRows.find((row) => row.kind === "turn-fold")).toMatchObject({
      label: "Worked for 8s",
    });

    const collapsedRows = deriveMessagesTimelineRows(common);
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    expect(collapsedRows.find((row) => row.id === "initial-user-entry")).toMatchObject({
      switchHandoff: { type: "handoff", runId },
    });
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
      startedAt: null,
      completedAt: DateTime.makeUnsafe(at(10)),
    };
    const nextAttempt = {
      id: RunAttemptId.make("attempt-2"),
      runId,
      attemptOrdinal: 2,
      rootNodeId: NodeId.make("node-attempt-2"),
      status: "completed" as const,
      startedAt: null,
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
      ["final_answer", 4, true],
      ["final_answer", 11, true],
      ["commentary", 4, false],
      ["commentary", 11, false],
      ["partial_answer", 11, false],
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

  it("folds a stopped turn and drops its interrupt request and result", () => {
    const runId = "turn-1" as never;
    const interruptEvent = (type: "run_interrupt_request" | "run_interrupt_result") => ({
      position: type === "run_interrupt_request" ? 0 : 2,
      visibility: "local" as const,
      sourceThreadId: "thread-1" as never,
      sourceItemId: `item-${type}` as never,
      item: {
        id: `item-${type}`,
        threadId: "thread-1",
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: type === "run_interrupt_request" ? 0 : 2,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: {},
        type,
        message: type === "run_interrupt_request" ? "Stopping" : "Stopped",
      },
    });
    const input = {
      timelineEntries: [
        {
          id: "interrupt-request",
          kind: "event",
          createdAt: "2026-01-01T00:00:01Z",
          projectedItem: interruptEvent("run_interrupt_request") as never,
        },
        {
          id: "work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:02Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:02Z",
            runId,
            label: "Finishing tool output",
            tone: "tool",
          },
        },
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
    const rows = deriveMessagesTimelineRows(input);

    expect(rows).toEqual([
      expect.objectContaining({ id: "turn-fold:turn-1", ending: "stopped", expanded: false }),
    ]);
    const expandedRows = deriveMessagesTimelineRows({
      ...input,
      expandedRunIds: new Set([runId]),
    });
    expect(expandedRows.map((row) => row.id)).toEqual(["turn-fold:turn-1", "work-entry"]);
    // Main keeps a stopped turn open, with its interrupt result as the last row.
    const mainRows = deriveMessagesTimelineRows({ ...input, turnWorkFold: false });
    expect(mainRows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(mainRows.at(-1)?.id).toBe("interrupt-result");
    // The interrupt result is a row of its turn: close under the turn, a turn gap before the next prompt.
    expect(mainRows.find((row) => row.id === "work-entry")).toMatchObject({
      continuesWorkLog: true,
    });
    const tailRows = deriveMessagesTimelineRows({
      ...input,
      turnWorkFold: false,
      timelineEntries: [
        {
          id: "reply",
          kind: "message",
          createdAt: "2026-01-01T00:00:02Z",
          message: {
            id: MessageId.make("reply"),
            role: "assistant",
            text: "Partial reply",
            runId,
            streaming: false,
            createdAt: "2026-01-01T00:00:02Z",
            updatedAt: "2026-01-01T00:00:02Z",
          },
        },
        input.timelineEntries[2]!,
        {
          id: "next-prompt",
          kind: "message",
          createdAt: "2026-01-01T00:00:04Z",
          message: {
            id: MessageId.make("next-prompt"),
            role: "user",
            text: "Keep going",
            runId: null,
            streaming: false,
            createdAt: "2026-01-01T00:00:04Z",
            updatedAt: "2026-01-01T00:00:04Z",
          },
        },
      ],
    });
    const resultIndex = tailRows.findIndex((row) => row.id === "interrupt-result");
    expect(tailRows.map((row) => row.id)).toEqual([
      "reply",
      "interrupt-result",
      "assistant-meta:reply",
      "next-prompt",
    ]);
    expect(tailRows[resultIndex - 1]).toMatchObject({
      kind: "message",
      showAssistantMeta: false,
      assistantMetaBelow: true,
    });
    expect(tailRows[resultIndex]?.precedesPrompt).toBeFalsy();
    // Without a reply above it, the interrupt result itself keeps the turn gap before the next prompt.
    const workOnlyInterrupted = deriveMessagesTimelineRows({
      ...input,
      turnWorkFold: false,
      timelineEntries: [
        input.timelineEntries[1]!,
        input.timelineEntries[2]!,
        {
          id: "next-prompt",
          kind: "message",
          createdAt: "2026-01-01T00:00:04Z",
          message: {
            id: MessageId.make("next-prompt"),
            role: "user",
            text: "Keep going",
            runId: null,
            streaming: false,
            createdAt: "2026-01-01T00:00:04Z",
            updatedAt: "2026-01-01T00:00:04Z",
          },
        },
      ],
    });
    expect(workOnlyInterrupted.find((row) => row.id === "interrupt-result")).toMatchObject({
      precedesPrompt: true,
    });
    const stoppedRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "stopped-command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "stopped-command",
            createdAt: "2026-01-01T00:00:01Z",
            runId,
            label: "Ran command",
            tone: "tool",
            itemType: "command_execution",
            command: "/bin/bash -lc 'sleep 90 && echo slept'",
            toolLifecycleStatus: "stopped",
          },
        },
        {
          id: "interrupt-result",
          kind: "event",
          createdAt: "2026-01-01T00:00:03Z",
          projectedItem: interruptEvent("run_interrupt_result") as never,
        },
      ],
      latestRun: {
        runId,
        status: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:03Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
      expandedRunIds: new Set([runId]),
    });
    expect(stoppedRows.map((row) => row.id)).toEqual(["turn-fold:turn-1", "stopped-command-entry"]);
    const stoppedRow = stoppedRows[1];
    expect(
      stoppedRow?.kind === "work" &&
        (stoppedRow.displayLabel ??
          workEntryDisplayLabel(stoppedRow.groupedEntries[0]!, undefined)),
    ).toBe("sleep 90 && echo slept");
    const steeredInput = {
      ...input,
      timelineEntries: [
        input.timelineEntries[1]!,
        {
          id: "steer",
          kind: "message",
          createdAt: "2026-01-01T00:00:02.500Z",
          message: {
            id: MessageId.make("steer"),
            role: "user",
            text: "Stop after this tool",
            runId,
            inputIntent: "steer",
            streaming: false,
            createdAt: "2026-01-01T00:00:02.500Z",
            updatedAt: "2026-01-01T00:00:02.500Z",
          },
        },
        input.timelineEntries[2]!,
      ],
    } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
    const steeredRows = deriveMessagesTimelineRows(steeredInput);
    expect(steeredRows).toEqual([
      expect.objectContaining({ id: "steer" }),
      expect.objectContaining({ id: "turn-fold:turn-1", ending: "stopped", foldable: true }),
    ]);
    expect(
      deriveMessagesTimelineRows({ ...steeredInput, expandedRunIds: new Set([runId]) }).map(
        (row) => row.id,
      ),
    ).toEqual(["steer", "turn-fold:turn-1", "work-entry"]);
    // A stop before any work still states the stop, with nothing to open.
    const noWorkRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        {
          id: "prompt",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: MessageId.make("prompt"),
            role: "user",
            text: "Run the suite",
            runId,
            streaming: false,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        },
        input.timelineEntries[0]!,
        input.timelineEntries[2]!,
      ],
    });
    expect(noWorkRows.map((row) => row.id)).toEqual(["prompt", "turn-fold:turn-1"]);
    expect(noWorkRows[1]).toMatchObject({ ending: "stopped", foldable: false });
  });

  it.each([false, true])(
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
      // The redesign's turn time runs to the stop marker.
      expect(rows.find((row) => row.id === "turn-fold:turn-1")).toMatchObject({
        label: "You stopped after 5s",
      });
    },
  );
});

it("shows a lone read relative to the workspace", () => {
  const rows = deriveMessagesTimelineRows({
    timelineEntries: [
      {
        id: "read-entry",
        kind: "work",
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "read",
          createdAt: "2026-01-01T00:00:01Z",
          label: "Read /repo/package.json",
          tone: "tool",
          itemType: "dynamic_tool",
          toolTitle: "Read",
          toolData: { toolName: "Read", input: { path: "/repo/package.json" } },
          toolLifecycleStatus: "completed",
        },
      },
    ],
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
  const row = rows.find((candidate) => candidate.kind === "work");
  expect(
    row?.kind === "work" &&
      (row.displayLabel ?? workEntryDisplayLabel(row.groupedEntries[0]!, "/repo")),
  ).toBe("Read repo/package.json");
});

it.each([
  [undefined, ["first"]],
  [["first"], ["second"]],
  [["first"], []],
  [
    ["first", "second"],
    ["second", "first"],
  ],
  [undefined, []],
] as const)("keeps deferred fold anchors current from %j to %j", (before, after) => {
  const row: Extract<MessagesTimelineRow, { kind: "turn-fold" }> = {
    kind: "turn-fold",
    id: "fold",
    ending: "worked",
    diff: null,
    foldable: true,
    failureMessage: null,
    noticeMessage: null,
    resetAt: null,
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

it("hands the list rows whose spacing, wake-up span or setup placement changed", () => {
  const fold: MessagesTimelineRow = {
    kind: "turn-fold",
    id: "fold",
    ending: "worked",
    diff: null,
    foldable: true,
    failureMessage: null,
    noticeMessage: null,
    resetAt: null,
    runId: RunId.make("run"),
    createdAt: "2026-01-01T00:00:00Z",
    label: "Worked for 1m",
    expanded: true,
  };
  const wakeUps: MessagesTimelineRow = {
    kind: "background-activity",
    id: "background-activity:wake",
    createdAt: null,
    runIds: [],
    updateCount: 1,
    updates: [],
    automations: [],
    active: false,
    expanded: true,
    revealedRowIds: ["first"],
  };
  const setup: MessagesTimelineRow = {
    kind: "worktree-setup",
    id: "setup",
    createdAt: null,
    snapshot: {} as never,
  };
  const previous = computeStableMessagesTimelineRows([fold, wakeUps, setup], {
    result: [],
    byId: new Map(),
  });
  const next = [
    { ...fold, continuesWorkLog: true },
    { ...wakeUps, revealedRowIds: ["first", "second"] },
    { ...setup, snapshot: { phase: "failed" } as never },
  ];
  expect(computeStableMessagesTimelineRows(next, previous).result).toEqual(next);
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
    [" \n", "Now visible"],
    ["Visible", ""],
    ["", " \t\n"],
    ["Visible", "★ Insight\nKeep these line breaks"],
  ])("keeps row parity and history identity from %j to %j", (before, after) => {
    const initial = fixture(before);
    const previous = deriveMessagesTimelineRowsWithState({
      ...initial.input,
      availableRevertTurnCounts: new Set([0]),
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
      availableRevertTurnCounts: new Set([0]),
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

  it.each(["reasoning", "proposed_plan"] as const)(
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

  it.each(["reasoning", "proposed_plan"] as const)(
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

  it("groups adjacent subagents without merging across a resource or run boundary", () => {
    const rows = deriveMessagesTimelineRows({
      ...common,
      timelineEntries: [
        event("a", "subagent"),
        event("b", "subagent"),
        event("c", "thread_created"),
        event("d", "subagent"),
        event("e", "subagent", RunId.make("other-run")),
      ],
      expandedRunIds: new Set([runId, RunId.make("other-run")]),
    });
    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:resource-run",
      "a",
      "c",
      "d",
      "turn-fold:other-run",
      "e",
    ]);
    expect(rows[1]).toMatchObject({ subagents: [{ item: { id: "a" } }, { item: { id: "b" } }] });
  });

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

  it("folds a created chat after a steer under the turn's one fold", () => {
    const message = (id: string, role: "user" | "assistant", second: number) => ({
      kind: "message" as const,
      id,
      createdAt: `2026-09-08T10:00:0${second}Z`,
      message: {
        id: MessageId.make(id),
        role,
        text: id,
        runId,
        ...(role === "user" ? { inputIntent: "steer" as const } : {}),
        streaming: false,
        createdAt: `2026-09-08T10:00:0${second}Z`,
        updatedAt: `2026-09-08T10:00:0${second}Z`,
      },
    });
    const timelineEntries = [
      message("intro", "assistant", 0),
      message("steer", "user", 1),
      event("created", "thread_created"),
      message("after-steer", "assistant", 3),
      message("final", "assistant", 4),
    ];
    const rowIds = (expanded: RunId[]) =>
      deriveMessagesTimelineRows({
        ...common,
        timelineEntries,
        expandedRunIds: new Set(expanded),
        turnWorkFold: true,
      }).map((row) => row.id);
    expect(rowIds([])).not.toContain("created");
    expect(rowIds([runId])).toEqual([
      "intro",
      "steer",
      `turn-fold:${runId}`,
      "created",
      "after-steer",
      "final",
      "summary:created",
      "assistant-meta:final",
    ]);
  });
});

it.each([true, false])(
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
    turnWorkFold: true,
    worktreeSetup: snapshot,
  });
  // The working row draws a running setup's stages itself.
  expect(withoutMessages).toEqual([
    { kind: "working", id: "working-indicator-row", createdAt: snapshot.startedAt },
  ]);

  const withMessages = deriveMessagesTimelineRows({
    timelineEntries: [userEntry, assistantEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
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
    turnWorkFold: true,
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
    turnWorkFold: true,
    worktreeSetup: asyncSnapshot,
  });
  expect(handoffRows.map((row) => row.kind)).toEqual(["message", "working"]);

  const settledRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
    worktreeSetup: {
      ...snapshot,
      phase: "done",
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(settledRows.map((row) => row.kind)).toEqual(["message", "working"]);

  const finishedRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
    worktreeSetup: {
      ...asyncSnapshot,
      stages: [stage("setup-script", "done"), stage("agent", "done")],
    },
  });
  expect(finishedRows.map((row) => row.kind)).toEqual(["message", "working", "thinking"]);

  // A run that prepared a worktree counts from its send, live and in its final duration.
  const preparedTurn = {
    ...liveTurn,
    requestedAt: "2026-01-01T00:00:00Z",
    preparedWorktree: true,
  } as const;
  const preparedRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: preparedTurn,
    isWorking: true,
    activeTurnStartedAt: preparedTurn.startedAt,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
  });
  expect(preparedRows.find((row) => row.kind === "working")?.createdAt).toBe(
    preparedTurn.requestedAt,
  );
  const { preparedWorktree: _prepared, ...queuedTurn } = preparedTurn;
  const queuedRows = deriveMessagesTimelineRows({
    timelineEntries: [userEntry],
    latestRun: queuedTurn,
    isWorking: true,
    activeTurnStartedAt: preparedTurn.startedAt,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
  });
  expect(queuedRows.find((row) => row.kind === "working")?.createdAt).toBe(preparedTurn.startedAt);
  const doneEntry = {
    ...assistantEntry,
    createdAt: "2026-01-01T00:00:20Z",
    message: { ...assistantEntry.message, streaming: false, updatedAt: "2026-01-01T00:00:20Z" },
  };
  const toolEntry = {
    id: "tool-entry",
    kind: "work",
    createdAt: "2026-01-01T00:00:15Z",
    entry: {
      id: "tool-1",
      createdAt: "2026-01-01T00:00:15Z",
      runId: "turn-1" as never,
      label: "Ran command",
      tone: "tool",
    },
  } as const;
  const preparedFold = deriveMessagesTimelineRows({
    timelineEntries: [userEntry, toolEntry, doneEntry],
    latestRun: { ...preparedTurn, status: "completed", completedAt: "2026-01-01T00:00:20Z" },
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold: true,
  }).find((row) => row.kind === "turn-fold");
  expect(preparedFold).toMatchObject({ label: "Worked for 20s" });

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

  // An ended setup stays where the turn starts while the turn runs, never below newer work.
  const failedAfterHandoff: WorktreeSetupSnapshot = {
    ...snapshot,
    phase: "done",
    endedAt: "2026-01-01T00:00:12Z",
    stages: [{ ...stage("setup-script", "done"), status: "failed" }, stage("agent", "done")],
  };
  const runningInput = (turnWorkFold: boolean, worktreeSetup: WorktreeSetupSnapshot) => ({
    timelineEntries: [userEntry, toolEntry],
    latestRun: liveTurn,
    isWorking: true,
    activeTurnStartedAt: "2026-01-01T00:00:00Z",
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    turnWorkFold,
    worktreeSetup,
  });
  for (const turnWorkFold of [true, false]) {
    const input = runningInput(turnWorkFold, failedAfterHandoff);
    const rows = deriveMessagesTimelineRows(input);
    expect(rows.some((row) => row.kind === "worktree-setup")).toBe(false);
    expect(rows.findIndex((row) => row.kind === "working")).toBe(1);
  }
  const failedInput = runningInput(true, failedAfterHandoff);
  expect(
    applyWorkingWindow(deriveMessagesTimelineRows(failedInput), failedInput).map((row) => row.kind),
  ).toEqual(["message", "working"]);
  const checkoutFailedInput = runningInput(true, { ...snapshot, phase: "failed" });
  expect(
    applyWorkingWindow(deriveMessagesTimelineRows(checkoutFailedInput), checkoutFailedInput).map(
      (row) => row.kind,
    ),
  ).toEqual(["message", "worktree-setup", "working"]);

  const runningFollowUpInput = {
    ...runningInput(true, { ...failedAfterHandoff, endedAt: "2026-01-01T00:01:15Z" }),
    timelineEntries: [userEntry, doneEntry, followUpEntry, followUpReply],
    latestRun: { ...liveTurn, runId: "turn-2" as never, startedAt: "2026-01-01T00:01:05Z" },
    activeTurnStartedAt: "2026-01-01T00:01:05Z",
  };
  expect(
    deriveMessagesTimelineRows(runningFollowUpInput).some((row) => row.kind === "worktree-setup"),
  ).toBe(false);
  expect(settledSetupRows("2026-01-01T00:01:15Z")).toEqual([
    "user-1",
    "assistant-1",
    "user-2",
    "worktree-setup",
    "assistant-2",
  ]);
});

describe("failed turn transcript", () => {
  it.each([
    { position: "historical", failureClass: "provider_error" },
    { position: "historical", failureClass: "usage_limit" },
    { position: "latest", failureClass: "usage_limit" },
  ] as const)(
    "keeps $position $failureClass failures visible with preceding work grouped appropriately",
    ({ position, failureClass }) => {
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
            status: "completed",
            input,
            output: "",
            exitCode: 0,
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
      const input = {
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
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
                  startedAt: null,
                  completedAt: null,
                },
              },
        ),
        latestRun: {
          runId: isLatest ? runId : RunId.make("newer-run"),
          status: isLatest ? "failed" : "completed",
          startedAt: DateTime.formatIso(at),
          completedAt: DateTime.formatIso(at),
        },
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        turnWorkFold: true,
      } satisfies Parameters<typeof deriveMessagesTimelineRows>[0];
      const rows = deriveMessagesTimelineRows(input);
      // Main leaves a failed turn unfolded.
      expect(
        deriveMessagesTimelineRows({ ...input, turnWorkFold: false }).some(
          (row) => row.kind === "turn-fold" || row.kind === "attempt-fold",
        ),
      ).toBe(false);
      expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
      expect(rows.find((row) => row.kind === "work-toggle")).toEqual(
        isLatest ? expect.objectContaining({ hiddenCount: 3, expanded: false }) : undefined,
      );
      expect(rows.filter((row) => row.kind === "turn-fold")).toEqual([
        expect.objectContaining({
          ending: failureClass === "usage_limit" ? "limited" : "failed",
          expanded: true,
          foldable: true,
          failureMessage: "The provider stopped this turn.\nRetry later.",
        }),
      ]);
      const work = rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));
      expect(work.map((entry) => entry.id)).toEqual(isLatest ? [] : ["command"]);
      if (isLatest) {
        // The recovery notice hides the failure row; the run's work stays grouped.
        const noticeRows = deriveMessagesTimelineRows({
          timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: items.filter((row) => row.item.type !== "error"),
            optimisticMessages: [],
          }),
          latestRun: {
            runId,
            status: "failed",
            startedAt: DateTime.formatIso(at),
            completedAt: DateTime.formatIso(at),
          },
          usageLimitRunId: runId,
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(noticeRows.find((row) => row.kind === "work-toggle")).toEqual(
          expect.objectContaining({ hiddenCount: 3, expanded: false }),
        );
        return;
      }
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
        turnWorkFold: true,
      });
      // With nothing else to fold, the fold only names the failure; the text keeps its footer.
      expect(compactRows.map((row) => row.kind)).toEqual(["message", "turn-fold", "message"]);
      expect(compactRows[1]).toMatchObject({
        foldable: false,
        failureMessage: "The provider stopped this turn.\nRetry later.",
      });
      expect(compactRows[2]).toMatchObject({
        showAssistantMeta: true,
        message: { id: "assistant-before-failure" },
      });
    },
  );

  it("shows a retried prompt once, with the retry's answer under it", () => {
    const threadId = ThreadId.make("retried-thread");
    const failedRunId = RunId.make("failed-run");
    const retryRunId = RunId.make("retry-run");
    const at = DateTime.makeUnsafe("2026-09-20T12:00:00Z");
    const row = (
      position: number,
      runId: RunId,
      item: Record<string, unknown> & { id: string },
    ): OrchestrationV2ProjectedTurnItem => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(item.id),
      item: {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: position,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        status: "completed",
        ...item,
        id: TurnItemId.make(item.id),
      } as OrchestrationV2TurnItem,
    });
    const prompt = {
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      text: "Build it",
      attachments: [],
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          row(0, failedRunId, { ...prompt, id: "user", messageId: MessageId.make("user") }),
          row(1, failedRunId, {
            id: "failure",
            type: "error",
            status: "failed",
            failure: { class: "provider_error", message: "Failed.", code: null, retryable: true },
          }),
          row(2, retryRunId, {
            ...prompt,
            id: "retry",
            messageId: MessageId.make("retry"),
            retryOfRunId: failedRunId,
          }),
          row(3, retryRunId, {
            id: "answer",
            type: "assistant_message",
            messageId: MessageId.make("answer"),
            text: "Built it",
            streaming: false,
          }),
        ],
        optimisticMessages: [],
      }),
      latestRun: {
        runId: retryRunId,
        status: "completed",
        startedAt: DateTime.formatIso(at),
        completedAt: DateTime.formatIso(at),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(
      rows.flatMap((row) => (row.kind === "message" ? [[row.message.role, row.message.text]] : [])),
    ).toEqual([
      ["user", "Build it"],
      ["assistant", "Built it"],
    ]);
  });
});

describe("working window", () => {
  const runId = RunId.make("window-run");
  const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const prompt = (id: string, second: number, inputIntent?: "steer") => ({
    id,
    kind: "message" as const,
    createdAt: time(second),
    message: {
      id: MessageId.make(id),
      role: "user" as const,
      text: id,
      ...(inputIntent ? { inputIntent, runId } : {}),
      createdAt: time(second),
      updatedAt: time(second),
      streaming: false,
    },
  });
  const turnItem = (id: string, fields: Record<string, unknown>) => ({
    position: 0,
    visibility: "local" as const,
    sourceThreadId: ThreadId.make("thread"),
    sourceItemId: id,
    item: { id, runId, status: "completed", parentItemId: null, ...fields },
  });
  const work = (
    id: string,
    second: number,
    entry: Partial<WorkLogEntry> & { readonly label: string },
  ) => ({
    id,
    kind: "work" as const,
    createdAt: time(second),
    entry: { id, createdAt: time(second), runId, tone: "tool" as const, ...entry },
  });
  const run = (entries: ReadonlyArray<unknown>, activeTurnStartedAt = time(0)) => {
    const input = {
      timelineEntries: entries as never,
      latestRun: { runId, status: "running" as const, startedAt: time(0), completedAt: null },
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
    return applyWorkingWindow(deriveMessagesTimelineRows(input), input);
  };
  const workingRow = (rows: ReadonlyArray<MessagesTimelineRow>) =>
    rows.find(
      (row): row is Extract<MessagesTimelineRow, { kind: "working" }> => row.kind === "working",
    );

  it("moves the running turn's work under the bar and keeps steers and replies above it", () => {
    const entries = [
      prompt("prompt", 0),
      work("edit", 2, {
        label: "Edited a.ts",
        itemType: "file_change",
        projectedItem: turnItem("edit", {
          type: "file_change",
          additions: 84,
          deletions: 22,
        }) as never,
      }),
      {
        id: "reply",
        kind: "message",
        createdAt: time(2),
        message: {
          id: MessageId.make("reply"),
          role: "assistant",
          text: "reply",
          runId,
          createdAt: time(2),
          updatedAt: time(2),
          streaming: false,
        },
      },
      prompt("steer", 3, "steer"),
      work("command", 4, {
        label: "Running bun typecheck",
        itemType: "command_execution",
        toolLifecycleStatus: "inProgress",
      }),
    ];
    const rows = run(entries);
    expect(rows.map((row) => row.id)).toEqual([
      "prompt",
      "reply",
      "steer",
      "working-indicator-row",
    ]);
    const window = workingRow(rows)?.window;
    expect(window?.items.map((item) => item.id)).toEqual(["edit", "command"]);
    expect(window?.diff).toEqual({ additions: 84, deletions: 22 });
    // Sending a steer re-keys the window, which closes an open history.
    expect(window?.key).toBe("steer");
    expect(window?.historyOpen).toBe(false);

    const [promptEntry, edit, reply, , command] = entries;
    const pendingSteer = prompt("steer", 3);
    const pendingSteerEntry = {
      ...pendingSteer,
      message: { ...pendingSteer.message, inputIntent: "steer" as const, runId: null },
    };
    const pendingRows = run([promptEntry, edit, reply, pendingSteerEntry, command]);
    expect(pendingRows.map((row) => row.id)).toEqual(["prompt", "steer", "working-indicator-row"]);
    expect(workingRow(pendingRows)?.window?.items.map((item) => item.id)).toEqual([
      "edit",
      "reply",
      "command",
    ]);

    const attempt = (ordinal: number, status: "superseded" | "running", second: number) => ({
      id: RunAttemptId.make(`attempt-${ordinal}`),
      runId,
      attemptOrdinal: ordinal,
      rootNodeId: NodeId.make(`node-${ordinal}`),
      status,
      startedAt: DateTime.makeUnsafe(time(second)),
      completedAt: status === "superseded" ? DateTime.makeUnsafe(time(3)) : null,
    });
    const restarted = run(
      entries.map((entry, index) => ({
        ...entry,
        attempt: index < 3 ? attempt(1, "superseded", 0) : attempt(2, "running", 3),
      })),
      time(3),
    );
    expect(restarted.map((row) => row.id)).toEqual([
      "prompt",
      "steer",
      "attempt-fold:attempt-1",
      "working-indicator-row",
    ]);
    expect(workingRow(restarted)).toMatchObject({
      createdAt: time(0),
      window: { diff: { additions: 84, deletions: 22 } },
    });
  });

  it("keeps one working window and one settled fold across mid-turn notifications and steers", () => {
    const notification = (id: string, second: number, entryRunId = runId) => ({
      id,
      kind: "work" as const,
      createdAt: time(second),
      entry: {
        id,
        createdAt: time(second),
        runId: entryRunId,
        label: `Delegated task finished: ${id}`,
        tone: "info" as const,
        itemType: "notification" as const,
      },
    });
    const cmd = (id: string, second: number, status: "completed" | "inProgress" = "completed") =>
      work(id, second, {
        label: `Ran ${id}`,
        command: id,
        itemType: "command_execution",
        toolLifecycleStatus: status,
      });
    const entries = [
      prompt("prompt", 0),
      cmd("cmd-0", 1),
      notification("notif-1", 2),
      cmd("cmd-1", 3),
      prompt("steer", 4, "steer"),
      cmd("cmd-2", 5),
      cmd("cmd-3", 6),
      notification("notif-2", 7),
      cmd("cmd-4", 8, "inProgress"),
    ];
    const runningRows = run(entries);
    expect(runningRows.map((row) => row.id)).toEqual([
      "prompt",
      "notif-1",
      "steer",
      "notif-2",
      "working-indicator-row",
    ]);
    expect(runningRows[1]).toMatchObject({ precedesPrompt: true, continuesWorkLog: false });
    expect(runningRows[3]).toMatchObject({ precedesPrompt: false, continuesWorkLog: false });
    expect(workingRow(runningRows)).toMatchObject({
      createdAt: time(0),
      window: {
        key: "steer",
        items: ["cmd-0", "cmd-1", "cmd-2", "cmd-3", "cmd-4"].map((id) =>
          expect.objectContaining({ id }),
        ),
      },
    });

    const settledInput = {
      timelineEntries: [
        ...entries.slice(0, -1),
        cmd("cmd-4", 8, "completed"),
        {
          id: "answer",
          kind: "message" as const,
          createdAt: time(10),
          message: {
            id: MessageId.make("answer"),
            role: "assistant" as const,
            text: "All done.",
            runId,
            createdAt: time(10),
            updatedAt: time(10),
            streaming: false,
          },
        },
      ] as never,
      latestRun: { runId, status: "completed" as const, startedAt: time(0), completedAt: time(10) },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
    const closed = deriveMessagesTimelineRows(settledInput);
    expect(closed.map((row) => row.id)).toEqual([
      "prompt",
      "notif-1",
      "steer",
      "notif-2",
      `turn-fold:${runId}`,
      "answer",
    ]);
    expect(closed[4]).toMatchObject({ createdAt: time(0), label: "Worked for 10s" });
    const opened = deriveMessagesTimelineRows({
      ...settledInput,
      expandedRunIds: new Set([runId]),
    });
    expect(opened.map((row) => row.id)).toEqual([
      "prompt",
      "notif-1",
      "steer",
      "notif-2",
      `turn-fold:${runId}`,
      "work-toggle:cmd-0",
      "answer",
    ]);
    expect(opened[5]).toMatchObject({ hiddenCount: 5 });

    // A wake-up notification that starts a new run still begins its own working window.
    const wakeRunId = RunId.make("wake-run");
    const wakeEntries = [
      ...(settledInput.timelineEntries as ReadonlyArray<unknown>),
      notification("wake-notif", 20, wakeRunId),
      {
        ...cmd("wake-cmd", 21, "inProgress"),
        entry: { ...cmd("wake-cmd", 21, "inProgress").entry, runId: wakeRunId },
      },
    ];
    const wakeInput = {
      timelineEntries: wakeEntries as never,
      latestRun: {
        runId: wakeRunId,
        status: "running" as const,
        startedAt: time(20),
        completedAt: null,
      },
      runningRunId: wakeRunId,
      isWorking: true,
      activeTurnStartedAt: time(20),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
    const wakeRows = applyWorkingWindow(deriveMessagesTimelineRows(wakeInput), wakeInput);
    expect(wakeRows.map((row) => row.id)).toEqual([
      "prompt",
      "notif-1",
      "steer",
      "notif-2",
      `turn-fold:${runId}`,
      "answer",
      "wake-notif",
      "working-indicator-row",
    ]);
    expect(workingRow(wakeRows)).toMatchObject({
      createdAt: time(20),
      window: {
        key: "wake-notif",
        items: [expect.objectContaining({ id: "wake-cmd" })],
      },
    });
  });

  it("groups a steer with its prompt once the bar moves below both", () => {
    const rows = run([
      prompt("prompt", 0),
      work("command", 2, { label: "Running sleep", itemType: "command_execution" }),
      prompt("steer", 3, "steer"),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["prompt", "steer", "working-indicator-row"]);
    expect(rows[0]).toMatchObject({ groupedWithNext: true, groupedWithPrevious: false });
    expect(rows[1]).toMatchObject({ groupedWithNext: false, groupedWithPrevious: true });
  });

  it("puts the settled fold where the bar was, after the steer", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        prompt("prompt", 0),
        work("command", 2, { label: "Ran sleep", itemType: "command_execution" }),
        prompt("steer", 3, "steer"),
        {
          id: "answer",
          kind: "message",
          createdAt: time(5),
          message: {
            id: MessageId.make("answer"),
            role: "assistant",
            text: "done",
            runId,
            createdAt: time(5),
            updatedAt: time(5),
            streaming: false,
          },
        },
        prompt("next", 6),
      ] as never,
      latestRun: { runId, status: "completed", startedAt: time(0), completedAt: time(5) },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    });
    expect(rows.map((row) => row.id)).toEqual([
      "prompt",
      "steer",
      `turn-fold:${runId}`,
      "answer",
      "next",
    ]);
  });

  it("reports the latest failed test run until a rerun passes", () => {
    const testRun = (id: string, second: number, failed: boolean) =>
      work(id, second, {
        label: "Ran pnpm vitest run",
        command: "pnpm vitest run",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload: {
          type: "command_execution",
          input: "pnpm vitest run",
          ...(failed ? { outputIndicatesFailure: true } : {}),
        } as never,
        projectedItem: turnItem(id, {
          type: "command_execution",
          input: "pnpm vitest run",
          ...(failed ? { outputIndicatesFailure: true, failedTestCount: 2 } : {}),
        }) as never,
      });
    expect(workingRow(run([prompt("prompt", 0), testRun("first", 2, true)]))?.window).toMatchObject(
      { failedTests: { count: 2 } },
    );
    expect(
      workingRow(run([prompt("prompt", 0), testRun("first", 2, true), testRun("second", 5, false)]))
        ?.window?.failedTests,
    ).toBeNull();
  });

  it("names a provider retry and a pending stop", () => {
    const window = workingRow(
      run([
        prompt("prompt", 0),
        work("retry", 2, {
          label: "Retrying provider (2/5)",
          itemType: "error",
          toolLifecycleStatus: "inProgress",
          projectedItem: turnItem("retry", {
            type: "error",
            status: "running",
            failure: { class: "transport_error", message: "dropped", code: null, retryable: true },
            retry: { attempt: 2, maxAttempts: 5, retryDelayMs: null },
          }) as never,
        }),
        {
          id: "stop",
          kind: "event",
          createdAt: time(3),
          projectedItem: turnItem("stop", { type: "run_interrupt_request", message: "Stopping" }),
        },
      ]),
    )?.window;
    expect(window).toMatchObject({ retryAttempt: 2, stopping: true });
  });

  it("settles thinking that later activity superseded", () => {
    const window = workingRow(
      run([
        prompt("prompt", 0),
        work("thought", 1, {
          label: "Thinking",
          detail: "Checking the workspace",
          itemType: "reasoning",
          toolLifecycleStatus: "inProgress",
        }),
        work("command", 2, {
          label: "Ran pwd",
          itemType: "command_execution",
          toolLifecycleStatus: "completed",
        }),
      ]),
    )?.window;
    const thought = window?.items.find((item) => item.id === "thought");
    expect(thought?.kind === "work" && thought.entry.toolLifecycleStatus).toBe("completed");
  });

  it("holds a runless subagent thread's live work", () => {
    const input = {
      timelineEntries: [
        prompt("prompt", 0),
        {
          ...work("command", 2, {
            label: "Running pwd",
            itemType: "command_execution",
            toolLifecycleStatus: "inProgress",
          }),
          entry: {
            id: "command",
            createdAt: time(2),
            label: "Running pwd",
            tone: "tool" as const,
            itemType: "command_execution" as const,
            toolLifecycleStatus: "inProgress" as const,
          },
        },
      ] as never,
      isWorking: true,
      runlessWorkActive: true,
      activeTurnStartedAt: time(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
    expect(rows.map((row) => row.id)).toEqual(["prompt", "working-indicator-row"]);
    expect(workingRow(rows)?.window?.items.map((item) => item.id)).toEqual(["command"]);
  });

  it("streams the answer below the bar and folds it once work follows", () => {
    const answer = {
      id: "answer",
      kind: "message" as const,
      createdAt: time(3),
      message: {
        id: MessageId.make("answer"),
        role: "assistant" as const,
        text: "Look",
        runId,
        createdAt: time(3),
        updatedAt: time(3),
        streaming: true,
      },
    };
    const command = work("command", 2, {
      label: "Ran pwd",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
    });
    const answering = run([prompt("prompt", 0), command, answer]);
    expect(answering.map((row) => row.id)).toEqual(["prompt", "working-indicator-row", "answer"]);
    expect(workingRow(answering)?.window?.items.map((item) => item.id)).toEqual(["command"]);
    const followed = run([
      prompt("prompt", 0),
      command,
      { ...answer, message: { ...answer.message, streaming: false } },
      work("next", 4, {
        label: "Running ls",
        itemType: "command_execution",
        toolLifecycleStatus: "inProgress",
      }),
    ]);
    expect(followed.map((row) => row.id)).toEqual(["prompt", "working-indicator-row"]);
    expect(workingRow(followed)?.window?.items.map((item) => item.id)).toEqual([
      "command",
      "answer",
      "next",
    ]);
  });

  it("keeps unchanged window items when a later one changes", () => {
    const command = work("command", 2, {
      label: "Ran pwd",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
    });
    const next = (status: "inProgress" | "completed") =>
      work("next", 3, {
        label: "Ran ls",
        itemType: "command_execution",
        toolLifecycleStatus: status,
      });
    const first = computeStableMessagesTimelineRows(
      run([prompt("prompt", 0), command, next("inProgress")]),
      { result: [], byId: new Map() },
    );
    const later = computeStableMessagesTimelineRows(
      run([prompt("prompt", 0), command, next("completed")]),
      first,
    );
    const [firstCommand, firstNext] = workingRow(first.result)!.window!.items;
    const [laterCommand, laterNext] = workingRow(later.result)!.window!.items;
    expect(laterCommand).toBe(firstCommand);
    expect(laterNext).not.toBe(firstNext);
  });
});

describe("turn fold endings", () => {
  const failedRunId = RunId.make("failed-fold-run");
  const failedFoldInput = (failureMessage: string) => {
    const threadId = ThreadId.make("thread");
    const at = DateTime.makeUnsafe("2026-01-01T00:00:01Z");
    const base = {
      threadId,
      runId: failedRunId,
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
    const projected = (position: number, item: OrchestrationV2TurnItem) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    });
    return {
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          projected(0, {
            ...base,
            id: TurnItemId.make("command"),
            type: "command_execution",
            status: "completed",
            input: "pwd",
            output: "",
            exitCode: 0,
          }),
          projected(1, {
            ...base,
            id: TurnItemId.make("failure"),
            type: "error",
            status: "failed",
            failure: {
              class: "provider_error",
              message: failureMessage,
              code: null,
              retryable: false,
            },
          }),
        ],
        optimisticMessages: [],
      }),
      latestRun: {
        runId: failedRunId,
        status: "failed" as const,
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:02Z",
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
  };

  it("finds the work a collapsed failed fold hides and opens it by dropping the collapse", () => {
    const input = failedFoldInput("Provider stopped");
    const fold = timelineTurnFoldRunIdsByEntryId(input).get("command");
    expect(fold).toEqual({ runId: failedRunId, ending: "failed" });
    // The failure itself stays on the fold line at any fold state.
    expect(timelineTurnFoldRunIdsByEntryId(input).has("failure")).toBe(false);
    const collapsed = new Set([failedRunId]);
    expect(
      deriveMessagesTimelineRows({ ...input, expandedRunIds: collapsed }).some(
        (row) => row.id === "command",
      ),
    ).toBe(false);
    const opened = withTurnFoldOpen(collapsed, fold!);
    expect(opened.has(failedRunId)).toBe(false);
    expect(withTurnFoldOpen(opened, fold!)).toBe(opened);
    expect(
      deriveMessagesTimelineRows({ ...input, expandedRunIds: opened }).some(
        (row) => row.id === "command",
      ),
    ).toBe(true);
    const workedRun = RunId.make("worked");
    expect(withTurnFoldOpen(new Set(), { runId: workedRun, ending: "worked" })).toEqual(
      new Set([workedRun]),
    );
  });

  it("repaints a fold whose failure text changes", () => {
    const first = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows(failedFoldInput("Provider stopped")),
      { result: [], byId: new Map() },
    );
    const next = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows(failedFoldInput("Usage limit reached")),
      first,
    );
    expect(next.result.find((row) => row.kind === "turn-fold")).toMatchObject({
      failureMessage: "Usage limit reached",
    });
  });

  it("opens only the closed update groups that hold a run", () => {
    const runId = RunId.make("background-run");
    const group = (id: string, runIds: RunId[], expanded: boolean) => ({
      kind: "background-activity" as const,
      id,
      createdAt: "2026-01-01T00:00:00Z",
      runIds,
      updateCount: 1,
      updates: [],
      automations: [],
      active: false,
      expanded,
      revealedRowIds: [],
    });
    const rows = [group("a", [runId], false), group("b", [RunId.make("other")], false)];
    expect(withRunGroupsOpen(new Set(), rows, runId)).toEqual(new Set(["a"]));
    const open = new Set(["a"]);
    expect(withRunGroupsOpen(open, rows, runId)).toBe(open);
  });

  it.each([false, true])("keeps checkpoint fold totals, capped=%s", (capped) => {
    const runId = RunId.make("diff-run");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work",
            createdAt: "2026-01-01T00:00:05Z",
            runId,
            label: "Ran command",
            tone: "tool",
          },
        },
      ],
      latestRun: {
        runId,
        status: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:01:34Z",
      },
      isWorking: false,
      turnDiffSummaries: [
        {
          runId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/diff-run"),
          status: "ready",
          files: [
            { path: "a.ts", kind: "modified", additions: 54, deletions: 22 },
            { path: "b.ts", kind: "added", additions: 30, deletions: 0 },
          ],
          ...(capped ? { filesTotal: { count: 250, additions: 1000, deletions: 500 } } : {}),
          assistantMessageId: null,
          completedAt: "2026-01-01T00:01:34Z",
        },
      ],
      supportsConversationRollback: false,
      turnWorkFold: true,
    });
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        label: "Worked for 1m 34s",
        ending: "worked",
        diff: { additions: capped ? 1000 : 84, deletions: capped ? 500 : 22 },
      }),
    ]);
  });

  it("names pending approvals by what they would run", () => {
    expect(
      pendingApprovalSlotLabel({ requestKind: "command", detail: "git push origin main" }),
    ).toBe("Approve git push");
    expect(pendingApprovalSlotLabel({ requestKind: "command", detail: "CI=1 bun test" })).toBe(
      "Approve bun test",
    );
    expect(pendingApprovalSlotLabel({ requestKind: "file-change" })).toBe("Approve file change");
  });
});

it.each([
  [true, "updated"],
  [true, "failed"],
  [false, "updated"],
  [false, "completed"],
  [false, "failed"],
] as const)("groups consecutive notification responses (%s, %s)", (active, outcome) => {
  const fixture = makeStreamingTimelineFixture("Update received");
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: fixture.visibleTurnItems.map((row) => ({
      ...row,
      item:
        row.item.type === "user_message"
          ? {
              ...row.item,
              type: "notification",
              source: { kind: outcome === "failed" ? "monitor" : "background_task" },
              outcome: active && row.item.runId === fixture.runId ? "updated" : outcome,
              summary:
                outcome === "failed" ? "#28844: checks failed" : "Background activity updated",
            }
          : row.item.type === "command_execution"
            ? { ...row.item, status: "completed", exitCode: 0, output: "Passed" }
            : row.item.type === "assistant_message"
              ? {
                  ...row.item,
                  streaming: active && row.item.runId === fixture.runId,
                  status: active && row.item.runId === fixture.runId ? "running" : "completed",
                }
              : row.item,
    })),
    optimisticMessages: [],
  });
  const input = {
    timelineEntries: entries,
    latestRun: {
      runId: fixture.runId,
      status: active ? ("running" as const) : ("completed" as const),
      startedAt: fixture.time(5),
      completedAt: active ? null : fixture.time(8),
    },
    isWorking: active,
    activeTurnStartedAt: fixture.time(5),
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    hasPendingRequest: false,
    hasThreadError: false,
  };
  const original = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
  const collapsed = applyBackgroundActivityGroups(original, input);
  // The running wake-up stays in view, which leaves one settled wake: a reply, not a group.
  if (active) {
    expect(collapsed).toEqual(original);
    return;
  }
  const answerRows = (runId: RunId, rows = original) =>
    rows.filter(
      (row) =>
        (row.kind === "message" || row.kind === "assistant-meta") && row.message.runId === runId,
    );
  const keptAnswer = (rows: MessagesTimelineRow[]) => {
    const answer = answerRows(fixture.runId, rows);
    return answer.length > 0 ? answer : answerRows(fixture.historyRunId, rows);
  };
  expect(keptAnswer(original)).not.toEqual([]);
  expect(collapsed.slice(1)).toEqual(keptAnswer(original));
  expect(collapsed[0]).toMatchObject({
    kind: "background-activity",
    updateCount: 2,
    active: false,
    expanded: false,
    runIds: [fixture.historyRunId, fixture.runId],
  });
  {
    const queuedRunId = RunId.make("queued-wake-run");
    const queuedInput = {
      ...input,
      latestRun: {
        runId: queuedRunId,
        status: "queued" as const,
        startedAt: fixture.time(9),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: fixture.time(9),
    };
    const queuedRows = applyWorkingWindow(deriveMessagesTimelineRows(queuedInput), queuedInput);
    const queued = applyBackgroundActivityGroups(queuedRows, queuedInput);
    expect(keptAnswer(queuedRows)).toMatchObject([{ message: { streaming: false } }]);
    expect(queued).toEqual(expect.arrayContaining(keptAnswer(queuedRows)));
    // The next run's work row stays in view below the fold; it does not join it.
    const working = queuedRows.filter((row) => row.kind === "working");
    expect(working).not.toEqual([]);
    expect(queued).toEqual(expect.arrayContaining(working));
    expect(queued[0]).toMatchObject({
      id: collapsed[0]!.id,
      updateCount: 2,
      active: false,
      runIds: [fixture.historyRunId, fixture.runId],
    });
    const silentInput = {
      ...input,
      timelineEntries: entries.filter(
        (entry) => entry.kind !== "message" || entry.message.runId !== fixture.runId,
      ),
    };
    const silent = applyBackgroundActivityGroups(
      applyWorkingWindow(deriveMessagesTimelineRows(silentInput), silentInput),
      silentInput,
    );
    expect(silent.slice(1)).toEqual(answerRows(fixture.historyRunId));
  }
  const expanded = applyBackgroundActivityGroups(original, {
    ...input,
    expandedWorkGroupIds: new Set([collapsed[0]!.id]),
  });
  expect(expanded.slice(1)).toEqual(original);
  expect(expanded.slice(1).every((row, index) => row === original[index])).toBe(true);
  const railKey = wakeUpsRailKey(expanded);
  const rail = wakeUpsRailRows(railKey);
  expect(rail.size).toBeGreaterThan(0);
  expect([...rail.values()].every((part) => part.foldId === collapsed[0]!.id)).toBe(true);
  expect([...rail.values()].at(-1)?.position).toBe("end");
  expect(rail.has(collapsed[0]!.id)).toBe(false);
  expect(wakeUpsRailKey(expanded.map((row) => ({ ...row })))).toBe(railKey);
  expect(expanded[0]).toMatchObject({
    revealedRowIds: original
      .filter((row) => !keptAnswer(original).includes(row))
      .map((row) => row.id),
  });
  expect(applyBackgroundActivityGroups(original, input)).toEqual(collapsed);

  const recentInput = {
    ...input,
    timelineEntries: entries.filter((entry) =>
      entry.kind === "message"
        ? entry.message.runId === fixture.runId
        : entry.kind === "work" && entry.entry.runId === fixture.runId,
    ),
  };
  const recent = applyWorkingWindow(deriveMessagesTimelineRows(recentInput), recentInput);
  // Loaded on its own, the latest wake-up is a reply; its older one arriving makes the fold.
  expect(applyBackgroundActivityGroups(recent, recentInput)).toEqual(recent);
  // An open fold restored under its latest wake-up's key keeps that key.
  const restoredId = `background-activity:${recent[0]!.id}`;
  const restored = applyBackgroundActivityGroups(original, {
    ...input,
    expandedWorkGroupIds: new Set([restoredId]),
  });
  expect(restored[0]).toMatchObject({ id: restoredId, expanded: true, updateCount: 2 });
  expect(restored.slice(1)).toEqual(original);

  // A matching label without typed delivery metadata is never a grouping signal.
  const untyped = entries.map((entry) => {
    if (entry.kind !== "work" || entry.entry.itemType !== "notification") return entry;
    const work = { ...entry.entry };
    delete work.projectedItem;
    delete work.structuredPayload;
    return { ...entry, entry: work };
  });
  expect(applyBackgroundActivityGroups(original, { ...input, timelineEntries: untyped })).toBe(
    original,
  );
});

it("keeps a running wake-up in view with its live work row", () => {
  const fixture = makeStreamingTimelineFixture("Checking the nightly build");
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: fixture.visibleTurnItems.map(
      (row): OrchestrationV2ProjectedTurnItem =>
        row.item.type === "user_message" && row.item.runId === fixture.runId
          ? {
              ...row,
              item: {
                ...row.item,
                type: "notification",
                source: { kind: "background_task" },
                outcome: "updated",
                summary: "Background activity updated",
              },
            }
          : row,
    ),
    optimisticMessages: [],
  });
  const input = {
    timelineEntries: entries,
    latestRun: {
      runId: fixture.runId,
      status: "running" as const,
      startedAt: fixture.time(5),
      completedAt: null,
    },
    isWorking: true,
    activeTurnStartedAt: fixture.time(5),
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    hasPendingRequest: false,
    hasThreadError: false,
    turnWorkFold: true,
  };
  const original = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
  expect(original.some((row) => row.kind === "working")).toBe(true);
  expect(applyBackgroundActivityGroups(original, input)).toEqual(original);
});

describe("wake-ups that fold", () => {
  const nextRunId = RunId.make("next-run");
  // Two settled wake-ups, then a typed message that is only sent, running or answered.
  const build = (
    next: "none" | "sent" | "running" | "answered",
    secondReply = "No change.",
  ) => {
    const fixture = makeStreamingTimelineFixture(secondReply);
    const visibleTurnItems = fixture.visibleTurnItems.map(
      (row): OrchestrationV2ProjectedTurnItem => {
        const item = row.item;
        if (item.type === "user_message") {
          return {
            ...row,
            item: {
              ...item,
              type: "notification",
              source: { kind: "background_task" },
              outcome: "completed",
              summary: "Nightly check finished",
            },
          };
        }
        if (item.type === "command_execution") {
          return { ...row, item: { ...item, status: "completed", exitCode: 0, output: "Passed" } };
        }
        if (item.type === "assistant_message") {
          return { ...row, item: { ...item, streaming: false, status: "completed" } };
        }
        return row;
      },
    );
    const add = (item: OrchestrationV2ProjectedTurnItem["item"]) =>
      visibleTurnItems.push({
        ...visibleTurnItems.at(-1)!,
        position: visibleTurnItems.length,
        sourceItemId: item.id,
        item,
      });
    if (next !== "none") {
      add({
        ...fixture.base("next-user-item", nextRunId, 9),
        type: "user_message",
        messageId: MessageId.make("next-user"),
        text: "Anything else?",
        attachments: [],
        inputIntent: "turn_start",
        createdBy: "user",
        creationSource: "web",
      });
    }
    if (next === "running" || next === "answered") {
      add({
        ...fixture.base("next-assistant-item", nextRunId, 10),
        type: "assistant_message",
        messageId: MessageId.make("next-assistant"),
        text: "Nothing else.",
        streaming: next === "running",
        ...(next === "running" ? { status: "running" as const, completedAt: null } : {}),
      });
    }
    const running = next === "sent" || next === "running";
    const input = {
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems,
        optimisticMessages: [],
      }),
      latestRun:
        next === "none"
          ? {
              runId: fixture.runId,
              status: "completed" as const,
              startedAt: fixture.time(5),
              completedAt: fixture.time(8),
            }
          : {
              runId: nextRunId,
              status: running ? ("running" as const) : ("completed" as const),
              startedAt: fixture.time(9),
              completedAt: running ? null : fixture.time(11),
            },
      isWorking: running,
      ...(running ? { activeTurnStartedAt: fixture.time(9) } : {}),
      turnWorkFold: true,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      hasPendingRequest: false,
      hasThreadError: false,
    };
    const original = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
    const answer = original.filter(
      (row) =>
        (row.kind === "message" || row.kind === "assistant-meta") &&
        row.message.role === "assistant" &&
        row.message.runId === fixture.runId,
    );
    return { fixture, input, original, answer };
  };

  it("keeps the latest answer under the fold when a message is sent or running", () => {
    for (const next of ["none", "sent", "running"] as const) {
      const { fixture, input, original, answer } = build(next);
      const grouped = applyBackgroundActivityGroups(original, input);
      expect(grouped[0]).toMatchObject({
        kind: "background-activity",
        runIds: [fixture.historyRunId, fixture.runId],
      });
      expect(grouped[0]).not.toHaveProperty("foldedAnswer");
      expect(grouped.slice(1, 1 + answer.length)).toEqual(answer);
    }
  });

  it("folds the latest answer once the next turn settles", () => {
    const { input, original, answer } = build("answered", "\n**Tests** pass now.\nSecond line");
    const collapsed = applyBackgroundActivityGroups(original, input);
    expect(collapsed[0]).toMatchObject({
      kind: "background-activity",
      expanded: false,
      foldedAnswer: "**Tests** pass now.",
      endsTurn: true,
    });
    expect(collapsed).not.toEqual(expect.arrayContaining(answer));
    const nextTurn = original.findIndex((row) => row.kind === "message" && row.message.role === "user");
    expect(collapsed.slice(1)).toEqual(original.slice(nextTurn));

    // Opened, the answer sits in place on the rail with the rest of the wake-ups.
    const opened = applyBackgroundActivityGroups(original, {
      ...input,
      expandedWorkGroupIds: new Set([collapsed[0]!.id]),
    });
    const wakeRows = original.slice(0, nextTurn);
    expect(opened[0]).toMatchObject({ expanded: true, revealedRowIds: wakeRows.map((r) => r.id) });
    expect(opened[0]).not.toHaveProperty("foldedAnswer");
    expect(opened[0]).not.toHaveProperty("endsTurn");
    expect(wakeUpsRailRows(wakeUpsRailKey(opened)).get(wakeRows.at(-1)!.id)?.position).toBe("end");

    // Scrolled away when the turn settled, the answer on screen stays; the fold keeps its id.
    const sent = build("sent", "\n**Tests** pass now.\nSecond line");
    const atEnd = applyBackgroundActivityGroups(sent.original, sent.input);
    const held = applyBackgroundActivityGroups(original, { ...input, holdAnswers: true }, atEnd);
    expect(held[0]?.id).toBe(atEnd[0]!.id);
    expect(held.slice(1)).toEqual([...answer, ...original.slice(nextTurn)]);
    expect(applyBackgroundActivityGroups(original, input, atEnd)).toEqual(collapsed);
    expect(
      applyBackgroundActivityGroups(original, { ...input, holdAnswers: true }, collapsed),
    ).toEqual(collapsed);
  });

  it("draws one wake-up, or one with a reply to read, as a reply in full", () => {
    const reply = [
      "Nothing in the thread is fixed yet: 0 of 44 asks have a merged PR.",
      "",
      "| ask | state |",
      "| --- | --- |",
      "| usage limits | on nightly |",
    ].join("\n");
    for (const [next, text] of [
      ["none", reply],
      ["sent", reply],
      ["answered", reply],
    ] as const) {
      const { input, original } = build(next, text);
      expect(applyBackgroundActivityGroups(original, input)).toEqual(original);
    }
    const { fixture, input, original } = build("none");
    const single = {
      ...input,
      timelineEntries: input.timelineEntries.filter((entry) =>
        entry.kind === "message"
          ? entry.message.runId !== fixture.historyRunId
          : entry.kind !== "work" || entry.entry.runId !== fixture.historyRunId,
      ),
    };
    const singleRows = applyWorkingWindow(deriveMessagesTimelineRows(single), single);
    expect(singleRows.length).toBeLessThan(original.length);
    expect(applyBackgroundActivityGroups(singleRows, single)).toEqual(singleRows);
  });
});

function wakeWithLiveItem(
  condition:
    | "user"
    | "approval"
    | "question"
    | "turn-failure"
    | "stopped"
    | "notification-failure"
    | "system-notice"
    | "pending"
    | "thread-error"
    | "tool-failure"
    | "retried-error"
    | "info-notice"
    | "mcp-sign-in",
  // Settled, after a first wake-up: two wake-ups, the least a fold holds.
  settled = false,
) {
  const fixture = makeStreamingTimelineFixture("Response");
  const visibleTurnItems = fixture.visibleTurnItems.map((row): OrchestrationV2ProjectedTurnItem => {
    if (settled && row.item.type === "assistant_message") {
      return { ...row, item: { ...row.item, streaming: false, status: "completed" } };
    }
    if (settled && row.item.type === "command_execution") {
      return { ...row, item: { ...row.item, status: "completed", exitCode: 0, output: "Passed" } };
    }
    if (row.item.runId !== fixture.runId && !(settled && row.item.type === "user_message")) {
      return row;
    }
    if (row.item.type === "user_message" && condition !== "user") {
      return {
        ...row,
        item: {
          ...row.item,
          type: "notification",
          source: { kind: "monitor" },
          outcome: condition === "notification-failure" ? "failed" : "updated",
          summary: "Monitor updated",
        },
      };
    }
    if (row.item.type !== "dynamic_tool") return row;
    if (condition === "system-notice")
      return {
        ...row,
        item: {
          ...row.item,
          type: "system_notice",
          status: "completed",
          message: "Usage limit reached. Resets at 3pm.",
        },
      };
    if (condition === "approval")
      return {
        ...row,
        item: {
          ...row.item,
          type: "approval_request",
          status: "waiting",
          requestId: RuntimeRequestId.make("approval"),
          requestKind: "command",
          prompt: "Allow command?",
        },
      };
    if (condition === "question")
      return {
        ...row,
        item: {
          ...row.item,
          type: "user_input_request",
          status: "waiting",
          requestId: RuntimeRequestId.make("question"),
          questions: [],
        },
      };
    if (condition === "tool-failure") return { ...row, item: { ...row.item, status: "failed" } };
    if (condition === "turn-failure" || condition === "retried-error")
      return {
        ...row,
        item: {
          ...row.item,
          type: "error",
          status: condition === "turn-failure" ? "failed" : "completed",
          failure: {
            class: "provider_error",
            message: "Provider failed",
            code: null,
            retryable: true,
          },
        },
      };
    if (condition === "stopped")
      return {
        ...row,
        item: { ...row.item, type: "run_interrupt_result", message: "Stopped" },
      };
    if (condition === "info-notice" || condition === "mcp-sign-in")
      return {
        ...row,
        item: {
          ...row.item,
          type: "system_notice",
          status: "completed",
          message: "The linear MCP server needs a sign-in.",
          ...(condition === "info-notice"
            ? { level: "info" as const }
            : { mcpSignIn: { server: "linear" } }),
        },
      };
    return row;
  });
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems,
    optimisticMessages: [],
  });
  const input = {
    timelineEntries: entries,
    ...(settled
      ? {
          latestRun: {
            runId: fixture.runId,
            status: "completed" as const,
            startedAt: fixture.time(5),
            completedAt: fixture.time(8),
          },
        }
      : { runningRunId: fixture.runId, activeTurnStartedAt: fixture.time(5) }),
    isWorking: !settled,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    hasPendingRequest: condition === "pending",
    hasThreadError: condition === "thread-error",
  };
  return { input, original: applyWorkingWindow(deriveMessagesTimelineRows(input), input) };
}

it.each([
  "user",
  "approval",
  "question",
  "turn-failure",
  "stopped",
  "notification-failure",
  "system-notice",
  "pending",
  "thread-error",
] as const)("keeps the original response visible for %s", (condition) => {
  const { input, original } = wakeWithLiveItem(condition);
  expect(applyBackgroundActivityGroups(original, input)).toBe(original);
  if (condition === "system-notice") {
    expect(original).toContainEqual(
      expect.objectContaining({
        kind: "work",
        groupedEntries: expect.arrayContaining([
          expect.objectContaining({ itemType: "system_notice" }),
        ]),
      }),
    );
  }
});

describe("scheduled runs in the wake-ups fold", () => {
  const taskId = ScheduledTaskId.make("monitor-task");
  const build = (
    history: "scheduled" | "typed" | "notification",
    live: "settled" | "running" | "stopped" | "failed" = "settled",
  ) => {
    const fixture = makeStreamingTimelineFixture("no change");
    const visibleTurnItems = fixture.visibleTurnItems.map(
      (row): OrchestrationV2ProjectedTurnItem => {
        const item = row.item;
        if (item.type === "user_message") {
          if (item.runId === fixture.historyRunId && history === "notification") {
            return {
              ...row,
              item: {
                ...item,
                type: "notification",
                source: { kind: "background_task" },
                outcome: "completed",
                summary: "Background task finished",
              },
            };
          }
          if (item.runId === fixture.historyRunId && history === "typed") return row;
          return { ...row, item: { ...item, scheduledTaskId: taskId, freshContext: true } };
        }
        if (item.type === "command_execution") {
          return { ...row, item: { ...item, status: "completed", exitCode: 0, output: "Passed" } };
        }
        if (item.type === "assistant_message" && item.runId === fixture.runId) {
          const running = live === "running";
          return {
            ...row,
            item: { ...item, streaming: running, status: running ? "running" : "completed" },
          };
        }
        return row;
      },
    );
    if (live === "stopped") {
      visibleTurnItems.push({
        ...visibleTurnItems.at(-1)!,
        position: visibleTurnItems.length,
        item: {
          ...fixture.base("live-interrupt", fixture.runId, 8),
          type: "run_interrupt_result",
          message: "Stopped",
        },
      });
    }
    const input = {
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems,
        optimisticMessages: [],
      }),
      latestRun: {
        runId: fixture.runId,
        status:
          live === "running"
            ? ("running" as const)
            : live === "stopped"
              ? ("interrupted" as const)
              : live === "failed"
                ? ("failed" as const)
                : ("completed" as const),
        startedAt: fixture.time(5),
        completedAt: live === "running" ? null : fixture.time(8),
      },
      isWorking: live === "running",
      activeTurnStartedAt: fixture.time(5),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      hasPendingRequest: false,
      hasThreadError: false,
    };
    const original = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
    const runRows = (runId: RunId) =>
      original.filter((row) => row.kind === "message" && row.message.runId === runId);
    return { fixture, input, original, runRows };
  };

  it("folds settled scheduled runs with wake-ups and keeps the latest answer", () => {
    const { fixture, input, original } = build("scheduled");
    const collapsed = applyBackgroundActivityGroups(original, input);
    expect(collapsed[0]).toMatchObject({
      kind: "background-activity",
      updateCount: 2,
      updates: [],
      automations: [taskId, taskId],
      runIds: [fixture.historyRunId, fixture.runId],
      active: false,
    });
    // The prompts, and the "New session" dividers they draw, fold away; the latest answer stays.
    expect(collapsed.slice(1)).toEqual(
      original.filter(
        (row) =>
          (row.kind === "message" || row.kind === "assistant-meta") &&
          row.message.role === "assistant" &&
          row.message.runId === fixture.runId,
      ),
    );
    const expanded = applyBackgroundActivityGroups(original, {
      ...input,
      expandedWorkGroupIds: new Set([collapsed[0]!.id]),
    });
    expect(expanded.slice(1).every((row, index) => row === original[index])).toBe(true);

    const mixed = build("notification");
    expect(applyBackgroundActivityGroups(mixed.original, mixed.input)[0]).toMatchObject({
      updateCount: 2,
      updates: [{ summary: "Background task finished" }],
      automations: [taskId],
    });
  });

  it("keeps a typed prompt's run out of the fold", () => {
    const { fixture, input, original, runRows } = build("typed");
    const grouped = applyBackgroundActivityGroups(original, input);
    expect(grouped).toEqual(expect.arrayContaining(runRows(fixture.historyRunId)));
    // The one scheduled run left is drawn as its reply.
    expect(grouped).toEqual(original);
  });

  it.each(["running", "stopped", "failed"] as const)("keeps a %s scheduled run in view", (live) => {
    const { fixture, input, original, runRows } = build("scheduled", live);
    const grouped = applyBackgroundActivityGroups(original, input);
    expect(grouped).toEqual(expect.arrayContaining(runRows(fixture.runId)));
    // That leaves one settled scheduled run, drawn as its reply.
    expect(grouped).toEqual(original);
  });
});

it.each(["tool-failure", "retried-error", "info-notice", "mcp-sign-in"] as const)(
  "folds a wake that carried on past %s",
  (condition) => {
    const { input, original } = wakeWithLiveItem(condition, true);
    const collapsed = applyBackgroundActivityGroups(original, input);
    const fold = collapsed.find((row) => row.kind === "background-activity");
    expect(fold).toMatchObject({
      updateCount: 2,
      runIds: [RunId.make("history-run"), RunId.make("live-run")],
    });
    const opened = applyBackgroundActivityGroups(original, {
      ...input,
      expandedWorkGroupIds: new Set([fold!.id]),
    });
    // Opened, the fold hands back the original rows, failed tool look included.
    expect(opened.filter((row) => row.kind !== "background-activity")).toEqual(original);
  },
);

describe("scheduled runs under the wake-ups answer rules", () => {
  const taskId = ScheduledTaskId.make("monitor-task");
  // "scheduled-first": a scheduled run with a failed command, then a typed turn.
  // "stopped-first": a typed turn that was stopped, then a scheduled run at the thread's end.
  const build = (order: "scheduled-first" | "stopped-first") => {
    const fixture = makeStreamingTimelineFixture("Draft ready");
    const visibleTurnItems = fixture.visibleTurnItems.map(
      (row): OrchestrationV2ProjectedTurnItem => {
        const item = row.item;
        const inHistory = item.runId === fixture.historyRunId;
        if (item.type === "user_message") {
          return inHistory === (order === "scheduled-first")
            ? { ...row, item: { ...item, scheduledTaskId: taskId, freshContext: true } }
            : row;
        }
        if (item.type === "assistant_message" && inHistory && order === "stopped-first") {
          return {
            ...row,
            item: {
              ...fixture.base("history-interrupt", fixture.historyRunId, 3),
              type: "run_interrupt_result",
              message: "Stopped",
            },
          };
        }
        if (item.type === "assistant_message") {
          const text = inHistory ? "No change since the last check.\nNothing new." : "Draft ready";
          return { ...row, item: { ...item, text, streaming: false, status: "completed" } };
        }
        return row;
      },
    );
    const input = {
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems,
        optimisticMessages: [],
      }),
      latestRun: {
        runId: fixture.runId,
        status: "completed" as const,
        startedAt: fixture.time(5),
        completedAt: fixture.time(8),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      hasPendingRequest: false,
      hasThreadError: false,
      turnWorkFold: true,
    };
    return { fixture, input, original: deriveMessagesTimelineRows(input) };
  };

  it.each(["scheduled-first", "stopped-first"] as const)(
    "draws a lone scheduled run as its reply (%s)",
    (order) => {
      const { input, original } = build(order);
      expect(applyBackgroundActivityGroups(original, input)).toEqual(original);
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

  it.each(["app_owned", "provider_native"] as const)(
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

  it("keeps a running child visible when a steer supersedes its attempt", () => {
    const attempt = {
      id: RunAttemptId.make("superseded-attempt"),
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("superseded-root"),
      status: "superseded" as const,
      startedAt: null,
      completedAt: null,
    };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: (
        [
          {
            ...base("command", 2),
            status: "completed",
            type: "command_execution",
            input: "pwd",
            output: "/repo",
            exitCode: 0,
          },
          child("child", 3, "running"),
        ] satisfies OrchestrationV2TurnItem[]
      ).map(projected),
      optimisticMessages: [],
    }).map((entry) => ({ ...entry, attempt }));
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "running",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.map((row) => row.id)).toEqual([`attempt-fold:${attempt.id}`, "child"]);
  });

  it("keeps a subagent waiting on approval outside the working window", () => {
    const childThreadId = ThreadId.make("child-awaiting-approval");
    const subagent = { ...child("waiting-child", 2, "waiting"), childThreadId };
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: (
        [
          {
            ...base("user", 1),
            status: "completed",
            type: "user_message",
            messageId: MessageId.make("user"),
            inputIntent: "turn_start",
            text: "Delegate work",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          subagent,
        ] satisfies OrchestrationV2TurnItem[]
      ).map(projected),
      optimisticMessages: [],
    });
    const baseInput = {
      timelineEntries: entries,
      latestRun: {
        runId,
        status: "running" as const,
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: DateTime.formatIso(at(0)),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      turnWorkFold: true,
    };
    const waitingInput = {
      ...baseInput,
      childApprovalThreadIds: new Set([childThreadId]),
    };
    const waitingRows = applyWorkingWindow(deriveMessagesTimelineRows(waitingInput), waitingInput);
    expect(waitingRows.map((row) => row.id)).toEqual([
      "user",
      "working-indicator-row",
      "waiting-child",
    ]);
    const settledRows = applyWorkingWindow(deriveMessagesTimelineRows(baseInput), baseInput);
    expect(settledRows.map((row) => row.id)).toEqual(["user", "working-indicator-row"]);
  });
});

describe("parent run waiting on foreground subagents", () => {
  const runId = RunId.make("parent-run");
  const threadId = ThreadId.make("parent-thread");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-06T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: ProviderTurnId.make("parent-provider-turn"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    title: null,
    startedAt: at(second),
    completedAt: at(second),
    updatedAt: at(second),
  });
  const child = (id: string, second: number): OrchestrationV2TurnItem => ({
    ...base(id, second),
    status: "running",
    completedAt: null,
    type: "subagent",
    subagentId: NodeId.make(id),
    origin: "provider_native",
    driver: ProviderDriverKind.make("opencode"),
    providerInstanceId: ProviderInstanceId.make("opencode"),
    childThreadId: null,
    prompt: `Read ${id}`,
    result: null,
  });

  const liveRow = (later: ReadonlyArray<OrchestrationV2TurnItem>, toolCallVisibility?: "hideAll") =>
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
              text: "Research these in parallel",
              attachments: [],
            },
            {
              ...base("assistant", 1),
              status: "completed",
              type: "assistant_message",
              messageId: MessageId.make("assistant"),
              text: "Dispatching three subagents.",
              streaming: false,
            },
            child("a", 2),
            { ...child("b", 3), status: "completed", completedAt: at(3) },
            child("c", 4),
            ...later,
          ] satisfies OrchestrationV2TurnItem[]
        ).map((item) => ({
          position: item.ordinal,
          visibility: "local" as const,
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId,
        status: "running",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: DateTime.formatIso(at(0)),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      ...(toolCallVisibility ? { toolCallVisibility } : {}),
    }).find((row) => row.id === "live-activity-row");
  const thinking = {
    kind: "thinking",
    id: "live-activity-row",
    createdAt: DateTime.formatIso(at(0)),
  };

  it("names the running children while the open run has done nothing since launching them", () => {
    expect(liveRow([])).toEqual({ ...thinking, label: "Waiting on subagents" });
    expect(liveRow([], "hideAll")).toEqual({ ...thinking, label: "Waiting on subagents" });
  });

  // regression: #40551 a finished status after the children is the parent parking, not new work
  it("names the running children when the parent's finished status message follows them", () => {
    const status: OrchestrationV2TurnItem = {
      ...base("status", 5),
      status: "completed",
      type: "assistant_message",
      messageId: MessageId.make("status"),
      text: "Subagents launched; waiting for them to report back.",
      streaming: false,
    };
    expect(liveRow([status])).toEqual({ ...thinking, label: "Waiting on subagents" });
    expect(liveRow([{ ...status, runId: RunId.make("other-run") }])).toEqual(thinking);
  });

  it("keeps Thinking when a hidden newer parent command follows the children", () => {
    const command: OrchestrationV2TurnItem = {
      ...base("command", 5),
      status: "running",
      completedAt: null,
      type: "command_execution",
      input: "sleep 5",
    };
    expect(liveRow([command], "hideAll")).toEqual(thinking);
  });
});

describe("subagent continued by a later turn", () => {
  const threadId = ThreadId.make("parent-thread");
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const at = (second: number) =>
    DateTime.makeUnsafe(`2026-10-09T10:00:${String(second).padStart(2, "0")}Z`);
  const base = (id: string, runId: RunId, ordinal: number, second: number) => ({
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
  const user = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, runId: RunId, ordinal: number, second: number) => ({
    ...base(id, runId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", run1, 1_000_001, 0),
    reasoning("reasoning-1", run1, 1_000_002, 1),
    {
      ...base("subagent", run2, 1_000_003, 2),
      completedAt: at(40),
      updatedAt: at(40),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", run1, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...base("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps each turn's fold between its own prompt and answer", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item) => ({
          position: item.ordinal,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      latestRun: {
        runId: run2,
        status: "completed",
        startedAt: DateTime.formatIso(at(30)),
        completedAt: DateTime.formatIso(at(41)),
      },
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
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

describe("slash command prompts", () => {
  const runId = RunId.make("command-run");
  const threadId = ThreadId.make("command-thread");
  const at = DateTime.makeUnsafe("2026-09-20T12:00:00Z");
  const base = {
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    status: "completed" as const,
  };
  const prompt = (text: string, id = "prompt", ordinal = 0): OrchestrationV2TurnItem => ({
    ...base,
    id: TurnItemId.make(id),
    ordinal,
    type: "user_message",
    messageId: MessageId.make(id),
    createdBy: "user",
    creationSource: "web",
    inputIntent: "turn_start",
    text,
    attachments: [],
  });
  const compaction: OrchestrationV2TurnItem = {
    ...base,
    id: TurnItemId.make("compaction"),
    ordinal: 1,
    type: "compaction",
    driver: null,
    beforeTokenCount: 182_400,
    afterTokenCount: 24_100,
  };
  const rowsFor = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    status: "running" | "completed" | "failed" | "interrupted" = "completed",
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          position,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      }),
      isWorking: status === "running",
      activeTurnStartedAt: status === "running" ? "2026-09-20T12:00:00Z" : null,
      latestRun: {
        runId,
        status,
        startedAt: "2026-09-20T12:00:00Z",
        completedAt: status === "running" ? null : "2026-09-20T12:00:04Z",
      },
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      slashCommands: {
        commands: [{ name: "doctor" }],
        skills: [{ name: "file-pr" }, { name: "compact" }],
      },
    });
  const commandOf = (rows: ReadonlyArray<MessagesTimelineRow>) => {
    const row = rows.find((candidate) => candidate.kind === "message");
    return row?.kind === "message" ? row.command : undefined;
  };

  it("shows a lone /compact and its compaction as one row with the token counts", () => {
    const rows = rowsFor([prompt("/compact"), compaction]);
    expect(rows.some((row) => row.kind === "context-compaction")).toBe(false);
    const command = commandOf(rows)!;
    expect(command).toMatchObject({ name: "compact", standalone: true, state: "done" });
    expect(presentSlashCommand(command, command.state, command.result)).toMatchObject({
      verb: "Compacted",
      target: "182K → 24.1K tokens",
    });
    expect(commandOf(rowsFor([prompt("/compact")], "running"))?.state).toBe("running");
    const withNext = rowsFor([
      prompt("/compact"),
      compaction,
      prompt("continue", "prompt-next", 2),
    ]);
    expect(withNext[0]).toMatchObject({ kind: "message", precedesPrompt: true });
    expect(rows[0]?.precedesPrompt).toBeFalsy();
  });

  it("keeps a running /compact's compaction out of the working window", () => {
    const running = { ...compaction, status: "running" as const, completedAt: null };
    const items = [prompt("/compact"), running];
    const rows = rowsFor(items, "running");
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
    const working = applyWorkingWindow(rows, {
      timelineEntries: entries,
      latestRun: { runId, status: "running", startedAt: "2026-09-20T12:00:00Z", completedAt: null },
      isWorking: true,
    }).find((row) => row.kind === "working");
    expect(working?.kind === "working" ? working.window?.items : null).toEqual([]);
    expect(working?.kind === "working" ? working.window?.compactCommand : false).toBe(true);
  });

  it.each([
    { text: "/compact", skill: false, ownsProgress: true, verb: "Compacting the conversation" },
    { text: "$compact", skill: true, ownsProgress: false, verb: "Using skill" },
  ])(
    "keeps the correct progress owner for $text with no work yet",
    ({ text, skill, ownsProgress, verb }) => {
      const items = [prompt(text)];
      const rows = rowsFor(items, "running");
      const entries = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items.map((item, position) => ({
          position,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
        optimisticMessages: [],
      });
      const command = commandOf(rows)!;
      expect(command).toMatchObject({ name: "compact", skill, standalone: true, state: "running" });
      expect(presentSlashCommand(command, command.state, command.result).verb).toBe(verb);
      const working = applyWorkingWindow(rows, {
        timelineEntries: entries,
        latestRun: {
          runId,
          status: "running",
          startedAt: "2026-09-20T12:00:00Z",
          completedAt: null,
        },
        isWorking: true,
      }).find((row) => row.kind === "working");
      expect(working).toMatchObject({
        createdAt: "2026-09-20T12:00:00Z",
        window: { items: [], compactCommand: ownsProgress },
      });
    },
  );

  it("keeps a command followed by text as the user's message", () => {
    expect(commandOf(rowsFor([prompt("/goal ship snake with pause")]))).toMatchObject({
      sigil: "/",
      name: "goal",
      args: "ship snake with pause",
      standalone: false,
    });
    const pause = commandOf(rowsFor([prompt("/goal pause")]))!;
    expect(pause.standalone).toBe(true);
    expect(presentSlashCommand(pause, "done", null)).toMatchObject({
      verb: "Goal paused",
      target: null,
    });
  });

  it("presents a provider command without its own presentation as a generic run", () => {
    const command = commandOf(rowsFor([prompt("/doctor --fix")]))!;
    expect(presentSlashCommand(command, "done", null)).toMatchObject({
      verb: "Ran",
      target: "--fix",
    });
    expect(presentSlashCommand(command, "failed", null).verb).toBe("Couldn't run");
    expect(commandOf(rowsFor([prompt("/doctor")], "failed"))?.state).toBe("failed");
    expect(commandOf(rowsFor([prompt("/doctor")], "interrupted"))?.state).toBe("stopped");
  });

  it("presents a skill sent alone as a used skill", () => {
    for (const text of ["/file-pr", "$file-pr"]) {
      const command = commandOf(rowsFor([prompt(text)]))!;
      expect(command).toMatchObject({ name: "file-pr", skill: true, standalone: true });
      expect(presentSlashCommand(command, "done", null).verb).toBe("Used skill");
    }
  });

  it("leaves paths and unlisted names as plain prompts", () => {
    for (const text of ["/usr/bin/foo is broken", "/usr is broken", "/tmp", "$doctor"]) {
      expect(commandOf(rowsFor([prompt(text)])), text).toBeUndefined();
    }
  });
});

it("moves a reply footer below trailing notices, notifications, and interrupt rows in the same run", () => {
  const run1 = RunId.make("run-1");
  const run2 = RunId.make("run-2");
  const run3 = RunId.make("run-3");
  const run4 = RunId.make("run-4");
  const at = (sec: number) => `2026-09-20T12:00:${String(sec).padStart(2, "0")}Z`;
  const user = (id: string, runId: RunId, sec: number) => ({
    id,
    kind: "message" as const,
    createdAt: at(sec),
    message: {
      id: MessageId.make(id),
      role: "user" as const,
      text: id,
      runId,
      streaming: false,
      createdAt: at(sec),
      updatedAt: at(sec),
    },
  });
  const assistant = (id: string, runId: RunId, sec: number) => ({
    id,
    kind: "message" as const,
    createdAt: at(sec),
    message: {
      id: MessageId.make(id),
      role: "assistant" as const,
      text: id,
      runId,
      streaming: false,
      createdAt: at(sec),
      updatedAt: at(sec),
    },
  });
  const notice = (id: string, runId: RunId, sec: number) => ({
    id,
    kind: "work" as const,
    createdAt: at(sec),
    entry: {
      id,
      createdAt: at(sec),
      runId,
      label: `Notice ${id}`,
      tone: "info" as const,
      itemType: "system_notice" as const,
    },
  });
  const notification = (id: string, runId: RunId, sec: number) => ({
    id,
    kind: "work" as const,
    createdAt: at(sec),
    entry: {
      id,
      createdAt: at(sec),
      runId,
      label: `Notification ${id}`,
      tone: "info" as const,
      itemType: "notification" as const,
    },
  });
  const input = {
    timelineEntries: [
      // Run 1: reply + two trailing notices + next prompt
      user("u1", run1, 1),
      assistant("a1", run1, 2),
      notice("n1", run1, 3),
      notice("n2", run1, 4),
      // Run 2: notice before reply (unchanged) + trailing notification of same run
      user("u2", run2, 5),
      notice("n-pre", run2, 6),
      assistant("a2", run2, 7),
      notification("notif-tail", run2, 8),
      // Run 3: reply followed immediately by a different run's notification (must NOT move a3's footer)
      user("u3", run3, 9),
      assistant("a3", run3, 10),
      notification("notif-run4", run4, 11),
      assistant("a4", run4, 12),
    ],
    latestRun: {
      runId: run4,
      status: "completed" as const,
      startedAt: at(11),
      completedAt: at(12),
    },
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  };

  const first = deriveMessagesTimelineRowsWithState(input);
  expect(first.rows.map((row) => row.id)).toEqual([
    "u1",
    "a1",
    "n1",
    "n2",
    "assistant-meta:a1",
    "u2",
    "n-pre",
    "a2",
    "notif-tail",
    "assistant-meta:a2",
    "u3",
    "a3",
    "notif-run4",
    "a4",
  ]);
  expect(first.rows.find((row) => row.id === "a1")).toMatchObject({
    showAssistantMeta: false,
    assistantMetaBelow: true,
  });
  expect(first.rows.find((row) => row.id === "n1")).toMatchObject({
    continuesWorkLog: true,
  });
  expect(first.rows.find((row) => row.id === "n1")?.precedesPrompt).toBeFalsy();
  expect(first.rows.find((row) => row.id === "n2")?.continuesWorkLog).toBeFalsy();
  expect(first.rows.find((row) => row.id === "n2")?.precedesPrompt).toBeFalsy();
  expect(first.rows.find((row) => row.id === "a3")).toMatchObject({
    showAssistantMeta: true,
  });

  // Unchanged rebuild keeps exact row identities.
  const second = deriveMessagesTimelineRowsWithState(input, first);
  expect(second.rows).toBe(first.rows);
  for (const [index, row] of first.rows.entries()) {
    expect(second.rows[index]).toBe(row);
  }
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
  };
  const snapshot: WorktreeSetupSnapshot = {
    threadId: ThreadId.make("thread-setup"),
    phase: "failed",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:01:00Z",
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [],
    error: null,
    sequence: 3,
  };
  const setup: MessagesTimelineRow = {
    kind: "worktree-setup",
    id: "setup",
    createdAt: snapshot.startedAt,
    snapshot,
  };
  const cached = computeStableMessagesTimelineRows([setup, working], {
    result: [],
    byId: new Map(),
  });
  const { continuesWorkLog: _continued, ...settledWorking } = working;
  const next = computeStableMessagesTimelineRows([setup, settledWorking], cached);
  expect(next.result).toEqual([setup, settledWorking]);
});
