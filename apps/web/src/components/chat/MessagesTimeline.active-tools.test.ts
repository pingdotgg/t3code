import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveMessagesTimelineRows, liveWorkEntryLabel } from "./MessagesTimeline.logic";

describe("long active tool groups", () => {
  it.each([false, true])(
    "preserves chronological order and the latest activity, expanded=%s",
    (expanded) => {
      const runId = RunId.make("long-active-run");
      const createdAt = "2026-10-12T00:00:00Z";
      const timelineEntries = Array.from({ length: 1_000 }, (_, index) => ({
        id: `work-entry-${index}`,
        kind: "work" as const,
        createdAt,
        entry: {
          id: `work-${index}`,
          createdAt,
          runId,
          label: `Tool ${index}`,
          tone: index % 2 === 0 ? ("thinking" as const) : ("tool" as const),
          itemType: index % 2 === 0 ? ("reasoning" as const) : ("command_execution" as const),
          ...(index % 2 === 0 ? { detail: `Thought ${index}` } : {}),
          toolLifecycleStatus: index === 999 ? ("inProgress" as const) : ("completed" as const),
        },
      }));
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: true,
        runningRunId: runId,
        activeTurnStartedAt: createdAt,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        expandedWorkGroupIds: new Set(expanded ? ["work-group:work-entry-0"] : []),
      });
      const live = rows.find((row) => row.kind === "work-live");
      expect(live).toBeDefined();
      expect(live?.entry.id).toBe("work-999");
      expect(live && liveWorkEntryLabel(live.entry, undefined, live.active)).toContain("999");
      expect(live?.thought?.id).toBe("work-998");
      expect(live?.groupedEntries.map(({ id }) => id)).toEqual(
        timelineEntries.map(({ entry }) => entry.id),
      );
      expect(live?.groupId).toBe("work-group:work-entry-0");
      const details = rows.filter((row) => row.kind === "work");
      expect(details).toHaveLength(expanded ? 1 : 0);
      if (expanded) {
        expect(details[0]?.groupedEntries).toEqual(live?.groupedEntries);
      }
    },
  );
});

it.each([
  { status: "inProgress", label: "Running pwd" },
  { status: "completed", label: "Ran pwd" },
] as const)("labels a $status command in an active turn as $label", ({ status, label }) => {
  const runId = RunId.make("active-run");
  const createdAt = "2026-10-12T00:00:00Z";
  const rows = deriveMessagesTimelineRows({
    timelineEntries: [
      {
        id: "command",
        kind: "work",
        createdAt,
        entry: {
          id: "command",
          createdAt,
          runId,
          label: "Command",
          tone: "tool",
          itemType: "command_execution",
          command: "pwd",
          toolLifecycleStatus: status,
        },
      },
    ],
    isWorking: true,
    runningRunId: runId,
    activeTurnStartedAt: createdAt,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });

  const row = rows.find((row) => row.kind === "work-live");
  expect(row?.active).toBe(true);
  expect(row && liveWorkEntryLabel(row.entry, undefined, row.active)).toBe(label);
});

describe("running background command visibility", () => {
  it("surfaces a running command below an interim assistant message and settles it back when done", () => {
    const runId = RunId.make("bg-cmd-run");
    const createdAt = "2026-10-12T00:00:00Z";
    const makeEntries = (status: "inProgress" | "completed") => [
      {
        id: "user-1",
        kind: "message" as const,
        createdAt,
        message: {
          id: MessageId.make("user-1"),
          role: "user" as const,
          text: "Capture 60 frames",
          createdAt,
          updatedAt: createdAt,
          streaming: false,
          runId,
        },
      },
      {
        id: "cmd-1",
        kind: "work" as const,
        createdAt,
        entry: {
          id: "cmd-1",
          createdAt,
          runId,
          label: "Check outer moons sky level and capture 60 frames if clean",
          toolTitle: "Check outer moons sky level and capture 60 frames if clean",
          tone: "tool" as const,
          itemType: "command_execution" as const,
          command: "python3 capture.py",
          toolLifecycleStatus: status,
        },
      },
      {
        id: "assistant-1",
        kind: "message" as const,
        createdAt,
        message: {
          id: MessageId.make("assistant-1"),
          role: "assistant" as const,
          text: "Checking 1 frame right now.",
          createdAt,
          updatedAt: createdAt,
          streaming: false,
          runId,
        },
      },
    ];

    const runningRows = deriveMessagesTimelineRows({
      timelineEntries: makeEntries("inProgress"),
      isWorking: true,
      runningRunId: runId,
      activeTurnStartedAt: createdAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const assistantIdx = runningRows.findIndex(
      (row) => row.kind === "message" && row.id === "assistant-1",
    );
    const liveIdx = runningRows.findIndex((row) => row.kind === "work-live");
    expect(assistantIdx).toBeGreaterThan(-1);
    expect(liveIdx).toBeGreaterThan(assistantIdx);
    const liveRow = runningRows[liveIdx];
    expect(liveRow?.kind).toBe("work-live");
    expect(liveRow?.id).toBe("live-activity-row");
    expect(
      liveRow?.kind === "work-live" && liveWorkEntryLabel(liveRow.entry, undefined, liveRow.active),
    ).toBe("Running · Check outer moons sky level and capture 60 frames if clean");
    // Not duplicated above the interim message, and no generic Thinking row underneath.
    expect(runningRows.filter((row) => row.kind === "work-live")).toHaveLength(1);
    expect(runningRows.some((row) => row.kind === "thinking")).toBe(false);

    // Even when a completed tool lands after the interim reply, keep the running command pinned
    // and preserve its expanded disclosure state if the user had already opened it.
    const withTailTool = deriveMessagesTimelineRows({
      timelineEntries: [
        ...makeEntries("inProgress"),
        {
          id: "search-1",
          kind: "work" as const,
          createdAt,
          entry: {
            id: "search-1",
            createdAt,
            runId,
            label: "Searched files",
            toolTitle: "grep_search",
            tone: "tool" as const,
            itemType: "dynamic_tool" as const,
            toolLifecycleStatus: "completed" as const,
          },
        },
      ],
      isWorking: true,
      runningRunId: runId,
      activeTurnStartedAt: createdAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      expandedWorkGroupIds: new Set(["work-group:cmd-1"]),
    });
    const tailLiveRow = withTailTool.find((row) => row.kind === "work-live");
    expect(tailLiveRow?.kind).toBe("work-live");
    if (tailLiveRow?.kind === "work-live") {
      expect(tailLiveRow.id).toBe("live-activity-row");
      expect(tailLiveRow.active).toBe(true);
      expect(tailLiveRow.expanded).toBe(true);
      expect(tailLiveRow.groupId).toBe("work-group:cmd-1");
      expect(tailLiveRow.entry.id).toBe("cmd-1");
      expect(tailLiveRow.groupedEntries.map((entry) => entry.id)).toEqual(["search-1", "cmd-1"]);
    }
    expect(
      withTailTool.filter(
        (row) =>
          row.kind === "work" &&
          row.isExpandedToolGroup &&
          row.groupedEntries.some((entry) => entry.id === "cmd-1"),
      ),
    ).toHaveLength(1);
    expect(
      withTailTool.filter(
        (row) =>
          row.kind === "work" &&
          !row.isExpandedToolGroup &&
          row.groupedEntries.some((entry) => entry.id === "cmd-1"),
      ),
    ).toHaveLength(0);

    const completedRows = deriveMessagesTimelineRows({
      timelineEntries: makeEntries("completed"),
      isWorking: false,
      runningRunId: null,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      expandedRunIds: new Set([runId]),
    });
    const settledCmdIdx = completedRows.findIndex((row) => row.id === "cmd-1");
    const settledAssistantIdx = completedRows.findIndex(
      (row) => row.kind === "message" && row.id === "assistant-1",
    );
    expect(settledCmdIdx).toBeGreaterThan(-1);
    expect(settledCmdIdx).toBeLessThan(settledAssistantIdx);

    // When a completed tool preceded the running command before the interim reply, expanding the
    // original group keeps the relocated live command expanded (both with and without a later tool).
    const leadingSearch = {
      id: "search-0",
      kind: "work" as const,
      createdAt,
      entry: {
        id: "search-0",
        createdAt,
        runId,
        label: "Searched files",
        toolTitle: "grep_search",
        tone: "tool" as const,
        itemType: "dynamic_tool" as const,
        toolLifecycleStatus: "completed" as const,
      },
    };
    const [userEntry, cmdEntry, assistantEntry] = makeEntries("inProgress");
    const relocatedWithPriorTool = deriveMessagesTimelineRows({
      timelineEntries: [userEntry!, leadingSearch, cmdEntry!, assistantEntry!],
      isWorking: true,
      runningRunId: runId,
      activeTurnStartedAt: createdAt,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      expandedWorkGroupIds: new Set(["work-group:search-0"]),
    });
    const priorToolLiveRow = relocatedWithPriorTool.find((row) => row.kind === "work-live");
    expect(priorToolLiveRow?.kind).toBe("work-live");
    if (priorToolLiveRow?.kind === "work-live") {
      expect(priorToolLiveRow.groupId).toBe("work-group:search-0");
      expect(priorToolLiveRow.expanded).toBe(true);
    }
    expect(
      relocatedWithPriorTool.filter(
        (row) =>
          row.kind === "work" &&
          row.isExpandedToolGroup &&
          row.groupedEntries.some((entry) => entry.id === "cmd-1"),
      ),
    ).toHaveLength(1);
  });
});
