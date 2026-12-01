import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import {
  deriveMessagesTimelineRows,
  deriveTurns,
  timelineTurnFoldRunIdsByEntryId,
  type MessagesTimelineRow,
  type TimelineTurns,
} from "./MessagesTimeline.logic";

const runId = RunId.make("run");
const wakeRunId = RunId.make("wake-run");
const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const userMessage = (
  id: string,
  second: number,
  fields: { runId?: RunId | null; inputIntent?: "steer"; text?: string } = {},
): TimelineEntry => ({
  id,
  kind: "message",
  createdAt: time(second),
  message: {
    id: MessageId.make(id),
    role: "user",
    text: fields.text ?? id,
    runId: fields.runId === undefined ? runId : fields.runId,
    ...(fields.inputIntent ? { inputIntent: fields.inputIntent } : {}),
    createdAt: time(second),
    updatedAt: time(second),
    streaming: false,
  },
});
const steer = (id: string, second: number, steerRunId: RunId | null = runId) =>
  userMessage(id, second, { runId: steerRunId, inputIntent: "steer" });
const reply = (id: string, second: number, replyRunId: RunId | null = runId): TimelineEntry => ({
  id,
  kind: "message",
  createdAt: time(second),
  message: {
    id: MessageId.make(id),
    role: "assistant",
    text: id,
    runId: replyRunId,
    createdAt: time(second),
    updatedAt: time(second),
    streaming: false,
  },
});
const work = (
  id: string,
  second: number,
  entry: Partial<WorkLogEntry> = {},
  workRunId: RunId | null = runId,
): TimelineEntry => ({
  id,
  kind: "work",
  createdAt: time(second),
  entry: {
    id,
    createdAt: time(second),
    runId: workRunId,
    label: `Ran ${id}`,
    tone: "tool",
    itemType: "command_execution",
    command: id,
    toolLifecycleStatus: "completed",
    ...entry,
  },
});
const notification = (id: string, second: number, notificationRunId: RunId = runId) =>
  work(id, second, { itemType: "notification", tone: "info" }, notificationRunId);
const interrupted = (id: string, second: number): TimelineEntry =>
  ({
    id,
    kind: "event",
    createdAt: time(second),
    projectedItem: { item: { id, type: "run_interrupt_result", runId } },
  }) as never;

const shape = (timeline: TimelineTurns) =>
  timeline.turns.map((turn) => ({
    id: turn.id,
    trigger: turn.trigger,
    prompt: turn.prompt?.id ?? null,
    continuations: turn.continuations.map(({ kind, entry, startIndex }) => ({
      kind,
      id: entry.id,
      startIndex,
    })),
    entries: turn.entries.map((entry) => entry.id),
    reply: turn.reply?.id ?? null,
    anchorEntryId: turn.anchorEntryId,
    startedAt: turn.startedAt,
  }));

const settled = (timelineEntries: ReadonlyArray<TimelineEntry>, turnWorkFold: boolean) => ({
  timelineEntries,
  latestRun: { runId, status: "completed" as const, startedAt: time(0), completedAt: time(30) },
  isWorking: false,
  turnDiffSummaries: [],
  supportsConversationRollback: false,
  turnWorkFold,
});
const rowIds = (rows: ReadonlyArray<MessagesTimelineRow>) => rows.map((row) => row.id);

describe("deriveTurns", () => {
  it.each([false, true])(
    "groups a prompt's work and reply into one user turn, turnWorkFold=%s",
    (turnWorkFold) => {
      const notice = work("notice", 4, { itemType: "system_notice", tone: "info" });
      const entries = [
        userMessage("prompt", 0),
        work("cmd", 1),
        reply("answer", 2),
        interrupted("stopped", 3),
        notice,
      ];
      const timeline = deriveTurns(entries, { turnWorkFold });
      expect(shape(timeline)).toEqual([
        {
          id: runId,
          trigger: "user",
          prompt: "prompt",
          continuations: [],
          entries: ["cmd", "answer", "stopped"],
          reply: "answer",
          anchorEntryId: "cmd",
          startedAt: time(0),
        },
      ]);
      expect(timeline.latestBoundaryIndex).toBe(0);
      // A failed run's notice joins its turn only where the fold names the failure.
      expect(
        deriveTurns(entries, { turnWorkFold, failedRunIds: new Set([runId]) }).turns[0]?.entries,
      ).toEqual(turnWorkFold ? entries.slice(1) : entries.slice(1, 4));
      // The reply's footer sits below the turn's stop and notices.
      expect(rowIds(deriveMessagesTimelineRows(settled(entries, turnWorkFold)))).toEqual(
        turnWorkFold
          ? ["prompt", `turn-fold:${runId}`, "answer", "notice", "assistant-meta:answer"]
          : ["prompt", "cmd", "answer", "stopped", "notice", "assistant-meta:answer"],
      );
    },
  );

  it("keeps a steer in its turn, and a late-read steer opens its own", () => {
    const lateRunId = RunId.make("late-run");
    const entries = [
      userMessage("prompt", 0),
      work("cmd-1", 1),
      reply("early-answer", 2),
      steer("steer", 3),
      work("cmd-2", 4),
      reply("answer", 5),
      steer("late-steer", 6, lateRunId),
      work("cmd-3", 7, {}, lateRunId),
    ];
    const redesign = deriveTurns(entries, { turnWorkFold: true });
    expect(
      shape(redesign).map(({ id, trigger, continuations, anchorEntryId }) => ({
        id,
        trigger,
        continuations,
        anchorEntryId,
      })),
    ).toEqual([
      {
        id: runId,
        trigger: "user",
        continuations: [{ kind: "steer", id: "steer", startIndex: 2 }],
        // The redesign's fold sits below the latest steer.
        anchorEntryId: "cmd-2",
      },
      { id: lateRunId, trigger: "steer", continuations: [], anchorEntryId: "cmd-3" },
    ]);
    // The reply sent before each steer was read stays visible above it.
    expect([...redesign.steerReplyIds]).toEqual(["early-answer", "answer"]);
    // Main keeps the fold under the prompt, folds the early reply, and splits the work at the steer.
    expect(deriveTurns(entries, { turnWorkFold: false }).turns[0]?.anchorEntryId).toBe("cmd-1");
    expect(rowIds(deriveMessagesTimelineRows(settled(entries.slice(0, 6), false)))).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${runId}:steer:steer`,
      "answer",
    ]);
  });

  it("keeps a mid-turn notification in the running turn; a wake-up opens a new one", () => {
    const entries = [
      userMessage("prompt", 0),
      work("cmd-1", 1),
      notification("mid-turn", 2),
      work("cmd-2", 3),
      reply("answer", 4),
      notification("wake", 5, wakeRunId),
      work("cmd-3", 6, {}, wakeRunId),
    ];
    const redesign = deriveTurns(entries, { turnWorkFold: true });
    expect(
      shape(redesign).map(({ id, trigger, prompt, continuations, entries: ids }) => ({
        id,
        trigger,
        prompt,
        continuations,
        entries: ids,
      })),
    ).toEqual([
      {
        id: runId,
        trigger: "user",
        prompt: "prompt",
        continuations: [{ kind: "notification", id: "mid-turn", startIndex: 1 }],
        entries: ["cmd-1", "cmd-2", "answer"],
      },
      {
        id: wakeRunId,
        trigger: "notification",
        prompt: "wake",
        continuations: [],
        entries: ["cmd-3"],
      },
    ]);
    expect(redesign.latestBoundaryIndex).toBe(5);
    // Main opens a turn boundary at every notification, but the run still holds one turn.
    const main = deriveTurns(entries.slice(0, 5), { turnWorkFold: false });
    expect(main.latestBoundaryIndex).toBe(2);
    expect(main.turns.map((turn) => turn.entries.map((entry) => entry.id))).toEqual([
      ["cmd-1", "cmd-2", "answer"],
    ]);
    expect(deriveTurns(entries.slice(0, 5), { turnWorkFold: true }).latestBoundaryIndex).toBe(0);
  });

  it("gives a standalone slash command its own turn", () => {
    const nextRunId = RunId.make("next-run");
    const entries = [
      userMessage("command", 0, { text: "/compact" }),
      work("compaction", 1, {
        itemType: "compaction",
        sourceActivityKind: "context-compaction",
        label: "Compacted",
      }),
      userMessage("prompt", 2, { runId: nextRunId }),
      work("cmd", 3, {}, nextRunId),
    ];
    expect(
      shape(deriveTurns(entries, { turnWorkFold: true })).map(({ id, prompt, entries: ids }) => ({
        id,
        prompt,
        entries: ids,
      })),
    ).toEqual([
      { id: runId, prompt: "command", entries: ["compaction"] },
      { id: nextRunId, prompt: "prompt", entries: ["cmd"] },
    ]);
  });

  it("keys a runless prompt's turn by the prompt so later runs never open it", () => {
    const entries = [userMessage("imported", 0, { runId: null }), work("cmd", 1, {}, null)];
    const timeline = deriveTurns(entries, { turnWorkFold: true });
    expect(timeline.turns.map((turn) => [turn.id, turn.runId])).toEqual([
      [RunId.make("runless:imported"), null],
    ]);
    expect(timeline.liveRunlessTurnId).toBe(RunId.make("runless:imported"));
  });

  it.each([false, true])(
    "maps every folded entry to the fold the rows draw, turnWorkFold=%s",
    (turnWorkFold) => {
      const input = settled(
        [
          userMessage("prompt", 0),
          work("cmd-1", 1),
          notification("mid-turn", 2),
          work("cmd-2", 3),
          steer("steer", 4),
          work("cmd-3", 5),
          reply("answer", 6),
        ],
        turnWorkFold,
      );
      const foldRowIds = deriveMessagesTimelineRows(input).flatMap((row) =>
        row.kind === "turn-fold" ? [row.runId] : [],
      );
      const byEntryId = timelineTurnFoldRunIdsByEntryId(input);
      expect(new Set([...byEntryId.values()].map((fold) => fold.runId))).toEqual(
        new Set(foldRowIds),
      );
      expect(Object.fromEntries([...byEntryId].map(([id, fold]) => [id, fold.runId]))).toEqual(
        turnWorkFold
          ? { "cmd-1": runId, "cmd-2": runId, "cmd-3": runId }
          : {
              "cmd-1": runId,
              "cmd-2": runId,
              "cmd-3": RunId.make(`${runId}:steer:steer`),
            },
      );
    },
  );
});
