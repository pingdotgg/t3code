import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { buildFeedRows } from "./feed.ts";

type ProjectedItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
type Item = ProjectedItem["item"];

const threadId = ThreadId.make("thread");
const start = DateTime.makeUnsafe("2026-11-27T10:00:00.000Z");
const at = (seconds: number) => DateTime.makeUnsafe(start.epochMilliseconds + seconds * 1000);

let ordinal = 0;
function base(id: string, runId: string | null) {
  ordinal += 1;
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: runId === null ? null : RunId.make(runId),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: start,
    completedAt: start,
    updatedAt: start,
  };
}

const user = (id: string, runId: string, text: string): Item => ({
  ...base(id, runId),
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  messageId: MessageId.make(id),
  inputIntent: "turn_start",
  text,
  attachments: [],
});

const assistant = (id: string, runId: string, text: string): Item => ({
  ...base(id, runId),
  type: "assistant_message",
  messageId: MessageId.make(id),
  text,
  streaming: false,
});

const command = (id: string, runId: string, input: string): Item => ({
  ...base(id, runId),
  type: "command_execution",
  input,
});

const projected = (items: ReadonlyArray<Item>): ReadonlyArray<ProjectedItem> =>
  items.map((item, position) => ({
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));

const run = (id: string, status: "completed" | "running", seconds: number | null) => ({
  id: RunId.make(id),
  status,
  requestedAt: start,
  startedAt: start,
  completedAt: seconds === null ? null : at(seconds),
});

describe("buildFeedRows", () => {
  const items = projected([
    user("u1", "r1", "Add clamp"),
    assistant("a1", "r1", "Reading the module first."),
    command("c1", "r1", "vp test run"),
    assistant("a2", "r1", "Done."),
  ]);

  it("folds a run's commentary and tools under one row and keeps its final answer", () => {
    const rows = buildFeedRows(
      { visibleTurnItems: items, runs: [run("r1", "completed", 5.2)] },
      new Set(),
      0,
    );
    expect(rows.map((row) => row.type)).toEqual(["user", "work", "assistant"]);
    expect(rows[1]).toMatchObject({ label: "Worked for 5.2s", expanded: false, working: false });
    expect(rows[2]).toMatchObject({ itemId: "a2" });
  });

  it("lists the folded items when the run is expanded", () => {
    const rows = buildFeedRows(
      { visibleTurnItems: items, runs: [run("r1", "completed", 5.2)] },
      new Set(["r1"]),
      0,
    );
    expect(rows.map((row) => (row.type === "activity" ? row.label : row.type))).toEqual([
      "user",
      "work",
      "Reading the module first.",
      "vp test run",
      "assistant",
    ]);
  });

  it("times a running turn against the current clock", () => {
    const rows = buildFeedRows(
      { visibleTurnItems: items.slice(0, 3), runs: [run("r1", "running", null)] },
      new Set(),
      start.epochMilliseconds + 75_000,
    );
    expect(rows[1]).toMatchObject({ label: "Working for 1m 15s", working: true });
    // While running, the latest assistant text is the visible answer.
    expect(rows.at(-1)).toMatchObject({ type: "assistant", itemId: "a1", streaming: true });
  });
});
