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
import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId } from "@t3tools/contracts";
import {
  applyWorkingWindow,
  applyBackgroundActivityGroups,
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  liveAnswerPreview,
  withRunGroupsOpen,
  withTurnFoldOpen,
  deriveMessagesTimelineRowsWithState,
  pendingApprovalSlotLabel,
  type MessagesTimelineRow,
  workEntryDisplayLabel,
  timelineTurnFoldRunIdsByEntryId,
  workEntryIsVisibleInGroup,
} from "./MessagesTimeline.logic";
import { presentSlashCommand } from "./timelineSlashCommands";

describe("deriveMessagesTimelineRows", () => {
  it.each(["waiting"] as const)(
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
    };
    for (const streaming of [true, false]) {
      const running = {
        ...input,
        timelineEntries: [prompt, { ...reply, message: { ...reply.message, streaming } }],
      };
      const rows = applyWorkingWindow(deriveMessagesTimelineRows(running), running);
      expect(rows.map((row) => row.id)).toEqual(["prompt", "working-indicator-row", "reply"]);
      expect(rows.filter((row) => row.kind === "working")).toMatchObject([
        { createdAt: prompt.createdAt, window: { items: [], answering: streaming } },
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

  it.each([
    [false, "interrupted", 5, "Stopped at 5s"],
    // The turn runs until its stop lands; a background command that finished later adds nothing.
    [false, "completed", 9, "Stopped at 5s"],
    // A restart cancels the command without a stop event.
    [false, "cancelled", 7, "Worked for 7s"],
  ] as const)(
    "folds a stopped turn once a newer turn has run after it (stop requested first: %s, last work %s)",
    (requestedFirst, lastWorkStatus, lastWorkEnd, expectedLabel) => {
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const work = (id: string, runId: string, second: number, endedSecond?: number) => ({
        id,
        kind: "work" as const,
        createdAt: time(second),
        entry: {
          id,
          createdAt: time(second),
          runId: runId as never,
          label: "Ran command",
          tone: "tool" as const,
          ...(endedSecond === undefined
            ? {}
            : {
                projectedItem: {
                  item: {
                    type: "command_execution",
                    status: lastWorkStatus,
                    completedAt: DateTime.makeUnsafe(time(endedSecond)),
                  },
                } as never,
              }),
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
          work("stopped-work-2", "turn-1", 4, lastWorkEnd),
          ...(lastWorkStatus === "cancelled" ? [] : [interrupt("run_interrupt_result", 5)]),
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
        label: expectedLabel,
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

  it("counts delegate_task children while their delegation rows trail the run", () => {
    const child = (id: string): TimelineEntry => ({
      id,
      kind: "event",
      createdAt: "2026-09-08T10:00:02Z",
      projectedItem: {
        item: {
          id,
          type: "subagent",
          runId,
          status: "running",
          origin: "app_owned",
          subagentId: id,
          prompt: id,
          childThreadId: null,
        },
      } as OrchestrationV2ProjectedTurnItem,
    });
    const delegation = (id: string, taskId: string): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: "2026-09-08T10:00:03Z",
      entry: {
        id,
        runId,
        createdAt: "2026-09-08T10:00:03Z",
        label: "Delegated a child task",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        projectedItem: {
          item: {
            id,
            runId,
            type: "dynamic_tool",
            status: "completed",
            toolName: "t3-code.delegate_task",
            input: { task: taskId },
            output: { taskId },
          },
        } as OrchestrationV2ProjectedTurnItem,
      },
    });
    const rows = deriveMessagesTimelineRows({
      ...common,
      isWorking: true,
      runningRunId: runId,
      timelineEntries: [
        child("a"),
        child("b"),
        delegation("delegate-a", "a"),
        delegation("delegate-b", "b"),
      ],
    });
    expect(rows.find((row) => row.kind === "thinking")).toMatchObject({
      label: "Waiting on subagents",
    });
  });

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

it.each([false, true])(
  "folds settled subagent wakes into the response that launched them, working=%s",
  (isWorking) => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const work = (
      id: string,
      run: string,
      second: number,
      notice?: "delegated_task" | "monitor",
    ) => ({
      kind: "work" as const,
      id,
      createdAt: time(second),
      entry: {
        id,
        runId: RunId.make(run),
        createdAt: time(second),
        label: id,
        tone: "info" as const,
        ...(notice
          ? {
              itemType: "notification" as const,
              projectedItem: {
                item: {
                  type: "notification",
                  source: notice === "monitor" ? { kind: notice } : { kind: notice, taskIds: [id] },
                  outcome: "completed",
                },
              } as never,
            }
          : {}),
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
    const present = (intervening: TimelineEntry[] = []) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          work("launch-tools", "initial", 1),
          ...["wake-a", "wake-b"].map((subagentId) => ({
            kind: "event" as const,
            id: `child-${subagentId}`,
            createdAt: time(2),
            projectedItem: {
              item: { type: "subagent", runId: "initial", subagentId, status: "completed" },
            } as never,
          })),
          answer("launched", "initial", 5),
          work("wake-a", "wake-a", 20, "delegated_task"),
          work("monitor-notice", "wake-a", 21, "monitor"),
          work("read-a", "wake-a", 22),
          answer("ack-a", "wake-a", 25),
          ...intervening,
          work("wake-b", "wake-b", 40, "delegated_task"),
          work("read-b", "wake-b", 41),
          ...(!isWorking ? [answer("summary", "wake-b", 45)] : []),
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
    const rows = present();
    const ids = rows.map((row) => row.id);
    expect(ids.filter((id) => id.startsWith("turn-fold:"))).toEqual(["turn-fold:initial"]);
    expect(ids).toContain("monitor-notice");
    for (const hidden of ["launch-tools", "launched", "wake-a", "read-a"]) {
      expect(ids).not.toContain(hidden);
    }
    if (isWorking) {
      // The wake still answering stays itemized; the reply before it stays in view.
      expect(ids).toContain("ack-a");
      expect(ids).toContain("wake-b");
    } else {
      expect(ids).not.toContain("ack-a");
      expect(ids).not.toContain("wake-b");
      expect(ids).toContain("summary");
      expect(rows.find((row) => row.id === "turn-fold:initial")).toMatchObject({
        label: "Worked for 44s",
      });
      const intervening = answer("question", "other", 30);
      const separated = present([
        { ...intervening, message: { ...intervening.message, role: "user" } },
        answer("unrelated", "other", 31),
      ]).map((row) => row.id);
      expect(separated).toContain("unrelated");
      expect(separated).toContain("summary");
    }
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
      expect(rows.some((row) => row.kind === "attempt-fold")).toBe(false);
      const workToggle = rows.find((row) => row.kind === "work-toggle");
      expect(workToggle).toEqual(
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
        const expandedWorkRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedWorkRows
            .flatMap((row) => (row.kind === "work" ? row.groupedEntries : []))
            .map((entry) => entry.id),
        ).toEqual(["command", "command-1", "command-2"]);

        const collapsedRows = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(collapsedRows.find((row) => row.kind === "turn-fold")).toMatchObject({
          runId,
          expanded: false,
        });
        expect(collapsedRows.find((row) => row.kind === "work-toggle")).toBeUndefined();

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
          expanded: true,
        });
        expect(noticeRows.find((row) => row.kind === "work-toggle")).toEqual(
          expect.objectContaining({ hiddenCount: 3, expanded: false }),
        );
        return;
      }
      const historicalCollapsedRows = deriveMessagesTimelineRows({
        timelineEntries,
        latestRun,
        expandedRunIds: new Set([runId]),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(historicalCollapsedRows.find((row) => row.kind === "turn-fold")).toMatchObject({
        runId,
        expanded: false,
      });
      expect(
        historicalCollapsedRows.flatMap((row) =>
          row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
        ),
      ).toEqual([]);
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
          expandedRunIds: new Set([runId]),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(collapsed.some((row) => row.kind === "turn-fold" && !row.expanded)).toBe(true);
        expect(collapsed.some((row) => row.kind === "work-toggle")).toBe(false);
        expect(standaloneWorkGroups(collapsed)).toEqual(nonCompletedIds.map((id) => [id]));

        const expanded = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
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
          ]);
        }

        const expandedTools = deriveMessagesTimelineRows({
          timelineEntries,
          latestRun,
          expandedWorkGroupIds: new Set(workToggle ? [workToggle.groupId] : []),
          isWorking: false,
          turnDiffSummaries: [],
          supportsConversationRollback: false,
        });
        expect(
          expandedTools.flatMap((row) =>
            row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
          ),
        ).toEqual(["command-before", ...trailingItems.map((item) => String(item.id))]);
      }
    },
  );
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
  const run = (entries: ReadonlyArray<unknown>) => {
    const input = {
      timelineEntries: entries as never,
      latestRun: { runId, status: "running" as const, startedAt: time(0), completedAt: null },
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: time(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    return applyWorkingWindow(deriveMessagesTimelineRows(input), input);
  };
  const workingRow = (rows: ReadonlyArray<MessagesTimelineRow>) =>
    rows.find(
      (row): row is Extract<MessagesTimelineRow, { kind: "working" }> => row.kind === "working",
    );

  it("moves the running turn's work under the bar and keeps steers and replies above it", () => {
    const rows = run([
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
    ]);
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

  it("leaves rows alone when nothing is running", () => {
    const input = {
      timelineEntries: [prompt("prompt", 0)] as never,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = deriveMessagesTimelineRows(input);
    expect(applyWorkingWindow(rows, input)).toBe(rows);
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
      active: false,
      expanded,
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
  if (active) {
    const streaming = deriveMessagesTimelineRows(input);
    expect(keptAnswer(streaming)).toMatchObject([{ message: { streaming: true } }]);
    expect(applyBackgroundActivityGroups(streaming, input).slice(1)).toEqual(keptAnswer(streaming));
  }
  expect(collapsed[0]).toMatchObject({
    kind: "background-activity",
    updateCount: 2,
    active,
    expanded: false,
    runIds: [fixture.historyRunId, fixture.runId],
  });
  if (!active) {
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
    expect(queued.slice(1)).toEqual(keptAnswer(queuedRows));
    expect(queued[0]).toMatchObject({
      id: collapsed[0]!.id,
      updateCount: 2,
      active: true,
      runIds: [fixture.historyRunId, fixture.runId, queuedRunId],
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
  const recentGroup = applyBackgroundActivityGroups(recent, recentInput);
  expect(applyBackgroundActivityGroups(original, input, recentGroup)[0]?.id).toBe(
    recentGroup[0]?.id,
  );
  const restored = applyBackgroundActivityGroups(original, {
    ...input,
    expandedWorkGroupIds: new Set([recentGroup[0]!.id]),
  });
  expect(restored[0]).toMatchObject({ id: recentGroup[0]!.id, expanded: true, updateCount: 2 });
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

it.each([
  "user",
  "approval",
  "question",
  "failure",
  "notification-failure",
  "system-notice",
  "pending",
  "thread-error",
] as const)("keeps the original response visible for %s", (condition) => {
  const fixture = makeStreamingTimelineFixture("Response");
  const visibleTurnItems = fixture.visibleTurnItems.map((row): OrchestrationV2ProjectedTurnItem => {
    if (row.item.runId !== fixture.runId) return row;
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
    if (condition === "failure") return { ...row, item: { ...row.item, status: "failed" } };
    return row;
  });
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems,
    optimisticMessages: [],
  });
  const input = {
    timelineEntries: entries,
    runningRunId: fixture.runId,
    isWorking: true,
    activeTurnStartedAt: fixture.time(5),
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    hasPendingRequest: condition === "pending",
    hasThreadError: condition === "thread-error",
  };
  const original = applyWorkingWindow(deriveMessagesTimelineRows(input), input);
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
  const prompt = (text: string): OrchestrationV2TurnItem => ({
    ...base,
    id: TurnItemId.make("prompt"),
    ordinal: 0,
    type: "user_message",
    messageId: MessageId.make("prompt"),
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
      expect(legacyCollapsed.some((row) => row.kind === "turn-fold" && row.foldable)).toBe(false);
    },
  );
});
