import { MessageId, RunId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../session-logic";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import { deriveTimelineMinimapItems } from "./timelineMinimapItems";
import { findTaskIdForEntryId, type TaskAccordionRun } from "./timelineTaskAccordion";

function userEntry(
  id: string,
  text: string,
  options: {
    runId?: RunId | null;
    createdAt?: string;
    inputIntent?: "steer" | "promoted_queued_to_steer";
  } = {},
): TimelineEntry {
  const createdAt = options.createdAt ?? "2026-12-21T00:00:00Z";
  return {
    id,
    kind: "message",
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: options.runId ?? null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
      ...(options.inputIntent ? { inputIntent: options.inputIntent } : {}),
    },
  };
}

function assistantEntry(
  id: string,
  text: string,
  options: { runId?: RunId | null; createdAt?: string; streaming?: boolean } = {},
): TimelineEntry {
  const createdAt = options.createdAt ?? "2026-12-21T00:00:10Z";
  return {
    id,
    kind: "message",
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      runId: options.runId ?? null,
      createdAt,
      updatedAt: createdAt,
      streaming: options.streaming ?? false,
    },
  };
}

function failedErrorEntry(id: string, runId: RunId, createdAt: string): TimelineEntry {
  return {
    id,
    kind: "work",
    createdAt,
    entry: {
      id,
      createdAt,
      runId,
      label: "Connection failed",
      tone: "error",
      itemType: "error",
      toolLifecycleStatus: "failed",
      projectedItem: {
        sourceItemId: TurnItemId.make(id),
        item: {
          id: TurnItemId.make(id),
          runId,
          parentItemId: null,
          ordinal: 1,
          type: "error",
          status: "failed",
          failure: { code: "connection_error", message: "Connection failed", retryable: true },
        },
      } as never,
    },
  };
}

function resumedNotificationEntry(id: string, runId: RunId, createdAt: string): TimelineEntry {
  return {
    id,
    kind: "work",
    createdAt,
    entry: {
      id,
      createdAt,
      runId,
      label: "Resumed thread",
      tone: "info",
      itemType: "notification",
      projectedItem: {
        sourceItemId: TurnItemId.make(id),
        item: {
          id: TurnItemId.make(id),
          runId,
          parentItemId: null,
          ordinal: 2,
          type: "notification",
          status: "completed",
          source: { kind: "system" },
          outcome: "updated",
          summary: "Resumed thread",
        },
      } as never,
    },
  };
}

describe("timelineTaskAccordion", () => {
  it("leaves single-task timelines untouched without accordion headers", () => {
    const run1 = RunId.make("run-1");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry("u1", "Fix the bug", { runId: run1 }),
        assistantEntry("a1", "Fixed!", { runId: run1 }),
      ],
      runs: [{ id: run1, ordinal: 1, status: "completed", userMessageId: MessageId.make("u1") }],
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.some((r) => r.kind === "task-header")).toBe(false);
    expect(rows.map((r) => r.id)).toEqual(["u1", "a1"]);
  });

  it("auto-collapses earlier completed tasks while keeping the active task expanded", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const runs: TaskAccordionRun[] = [
      { id: run1, ordinal: 1, status: "completed", userMessageId: MessageId.make("u1") },
      { id: run2, ordinal: 2, status: "running", userMessageId: MessageId.make("u2") },
    ];

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry("u1", "First task prompt", { runId: run1, createdAt: "2026-12-21T00:00:00Z" }),
        assistantEntry("a1", "First answer", { runId: run1, createdAt: "2026-12-21T00:00:10Z" }),
        userEntry("u2", "Second active task", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
        assistantEntry("a2", "Streaming...", {
          runId: run2,
          createdAt: "2026-12-21T00:01:05Z",
          streaming: true,
        }),
      ],
      runs,
      latestRun: {
        runId: run2,
        status: "running",
        startedAt: "2026-12-21T00:01:00Z",
        completedAt: null,
      },
      runningRunId: run2,
      isWorking: true,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((r) => r.id)).toEqual([
      "task-header:u1",
      "task-header:u2",
      "u2",
      "working-indicator-row",
      "a2",
    ]);
    expect(rows[0]).toMatchObject({
      kind: "task-header",
      taskId: "u1",
      status: "completed",
      expanded: false,
      promptPreview: "First task prompt",
      assistantPreview: "First answer",
    });
    expect(rows[1]).toMatchObject({
      kind: "task-header",
      taskId: "u2",
      status: "active",
      expanded: true,
    });

    // Minimap sees both tasks without duplicating expanded task headers + user rows
    const minimap = deriveTimelineMinimapItems(rows);
    expect(minimap).toEqual([
      {
        id: "task-header:u1",
        rowIndex: 0,
        userText: "First task prompt",
        assistantText: "First answer",
        collapsedTaskId: "u1",
      },
      {
        id: "task-header:u2",
        rowIndex: 1,
        userText: "Second active task",
        assistantText: "Streaming...",
      },
    ]);
  });

  it("keeps failed earlier tasks visibly expanded even after a newer task starts", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const runs: TaskAccordionRun[] = [
      { id: run1, ordinal: 1, status: "failed", userMessageId: MessageId.make("u1") },
      { id: run2, ordinal: 2, status: "completed", userMessageId: MessageId.make("u2") },
    ];

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry("u1", "Broken task", { runId: run1, createdAt: "2026-12-21T00:00:00Z" }),
        failedErrorEntry("err-1", run1, "2026-12-21T00:00:05Z"),
        userEntry("u2", "Later task", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
        assistantEntry("a2", "All good", { runId: run2, createdAt: "2026-12-21T00:01:10Z" }),
      ],
      runs,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((r) => r.id)).toEqual([
      "task-header:u1",
      "u1",
      "err-1",
      "task-header:u2",
      "u2",
      "a2",
    ]);
    expect(rows[0]).toMatchObject({
      kind: "task-header",
      taskId: "u1",
      status: "failed",
      expanded: true,
    });
  });

  it("groups manual and restart retries under the original prompt and resolves completed status", () => {
    const run1 = RunId.make("run-1");
    const run1Retry = RunId.make("run-1-retry");
    const run2 = RunId.make("run-2");
    const runs: TaskAccordionRun[] = [
      { id: run1, ordinal: 1, status: "failed", userMessageId: MessageId.make("u1") },
      {
        id: run1Retry,
        ordinal: 2,
        status: "completed",
        userMessageId: MessageId.make("u1"),
        manualContinuationOfRunId: run1,
      },
      { id: run2, ordinal: 3, status: "completed", userMessageId: MessageId.make("u2") },
    ];

    const timelineEntries: TimelineEntry[] = [
      userEntry("u1", "Upgrade Bun and fix OMP", {
        runId: run1,
        createdAt: "2026-12-21T00:00:00Z",
      }),
      failedErrorEntry("err-1", run1, "2026-12-21T00:00:05Z"),
      resumedNotificationEntry("resume-1", run1Retry, "2026-12-21T00:00:10Z"),
      assistantEntry("a1-retry", "Upgraded and verified", {
        runId: run1Retry,
        createdAt: "2026-12-21T00:00:20Z",
      }),
      userEntry("u2", "Push everything", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
      assistantEntry("a2", "Pushed!", { runId: run2, createdAt: "2026-12-21T00:01:10Z" }),
    ];

    const rows = deriveMessagesTimelineRows({
      timelineEntries,
      runs,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    // Retry did NOT create a second task header; u1 resolved to completed and auto-collapsed
    const headers = rows.filter((r) => r.kind === "task-header");
    expect(headers).toHaveLength(2);
    expect(headers[0]).toMatchObject({
      taskId: "u1",
      status: "completed",
      expanded: false,
      retryCount: 1,
      assistantPreview: "Upgraded and verified",
    });

    // findTaskIdForEntryId maps retried assistant reply back to u1
    expect(findTaskIdForEntryId({ timelineEntries, runs, entryId: "a1-retry" })).toBe("u1");
  });

  it("groups steers under their parent task and preserves paged prefix rows", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const timelineEntries: TimelineEntry[] = [
      assistantEntry("paged-orphan", "Earlier paged reply", {
        createdAt: "2026-12-20T23:59:00Z",
      }),
      userEntry("u1", "Initial task", { runId: run1, createdAt: "2026-12-21T00:00:00Z" }),
      userEntry("u1-steer", "Also check dark mode", {
        runId: run1,
        createdAt: "2026-12-21T00:00:05Z",
        inputIntent: "steer",
      }),
      assistantEntry("a1", "Checked both", { runId: run1, createdAt: "2026-12-21T00:00:15Z" }),
      userEntry("u2", "Next task", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
      assistantEntry("a2", "Done", { runId: run2, createdAt: "2026-12-21T00:01:10Z" }),
    ];

    const rows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((r) => r.id)).toEqual([
      "paged-orphan",
      "task-header:u1",
      "task-header:u2",
      "u2",
      "a2",
    ]);
    expect(rows[1]).toMatchObject({
      kind: "task-header",
      taskId: "u1",
      steerCount: 1,
      expanded: false,
    });
    expect(findTaskIdForEntryId({ timelineEntries, entryId: "u1-steer" })).toBe("u1");
  });

  it("honors manual expand/collapse overrides and forced-open find/citation/approval targets", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const reqId = RuntimeRequestId.make("req-1");
    const timelineEntries: TimelineEntry[] = [
      userEntry("u1", "First task", { runId: run1, createdAt: "2026-12-21T00:00:00Z" }),
      assistantEntry("a1", "First reply", { runId: run1, createdAt: "2026-12-21T00:00:10Z" }),
      userEntry("u2", "Second task", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
      assistantEntry("a2", "Second reply", { runId: run2, createdAt: "2026-12-21T00:01:10Z" }),
    ];

    // Manual expand of u1 + manual collapse of u2
    const manualRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      taskFoldOverrides: new Map([
        ["u1", true],
        ["u2", false],
      ]),
    });
    expect(manualRows.map((r) => r.id)).toEqual(["task-header:u1", "u1", "a1", "task-header:u2"]);

    // Forced open overrides manual collapse (e.g., find/citation)
    const forcedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      taskFoldOverrides: new Map([["u2", false]]),
      forcedExpandedTaskIds: new Set(["u2"]),
      pendingApprovalRequestIds: new Set([reqId]),
    });
    expect(forcedRows.map((r) => r.id)).toEqual(["task-header:u1", "task-header:u2", "u2", "a2"]);
  });

  it("keeps context-compaction and handoff dividers visible when the preceding task collapses", () => {
    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const handoffEntry: TimelineEntry = {
      id: "handoff-1",
      kind: "event",
      createdAt: "2026-12-21T00:00:30Z",
      projectedItem: {
        sourceItemId: TurnItemId.make("handoff-item-1"),
        item: {
          id: TurnItemId.make("handoff-item-1"),
          runId: run1,
          parentItemId: null,
          ordinal: 3,
          type: "handoff",
          status: "completed",
        },
      } as never,
    };
    const compactionEntry: TimelineEntry = {
      id: "compact-1",
      kind: "work",
      createdAt: "2026-12-21T00:00:45Z",
      entry: {
        id: "compact-1",
        createdAt: "2026-12-21T00:00:45Z",
        runId: run1,
        label: "Context compacted",
        tone: "info",
        sourceActivityKind: "context-compaction",
        toolLifecycleStatus: "completed",
      },
    };

    const timelineEntries: TimelineEntry[] = [
      userEntry("u1", "First task", { runId: run1, createdAt: "2026-12-21T00:00:00Z" }),
      assistantEntry("a1", "First reply", { runId: run1, createdAt: "2026-12-21T00:00:10Z" }),
      handoffEntry,
      compactionEntry,
      userEntry("u2", "Second task", { runId: run2, createdAt: "2026-12-21T00:01:00Z" }),
      assistantEntry("a2", "Second reply", { runId: run2, createdAt: "2026-12-21T00:01:10Z" }),
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(collapsedRows.map((r) => r.id)).toEqual([
      "task-header:u1",
      "handoff-1",
      "compact-1",
      "task-header:u2",
      "u2",
      "a2",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      taskFoldOverrides: new Map([["u1", true]]),
    });
    expect(expandedRows.map((r) => r.id)).toEqual([
      "task-header:u1",
      "u1",
      "a1",
      "handoff-1",
      "compact-1",
      "task-header:u2",
      "u2",
      "a2",
    ]);
  });
});
