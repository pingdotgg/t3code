import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";

const runId = RunId.make("command-run-turn");
const at = (second: number) => `2026-12-03T10:00:${String(second).padStart(2, "0")}Z`;
type Status = "inProgress" | "completed" | "failed";

let clock = 0;
function call(
  id: string,
  view: string,
  status: Status = "completed",
  input = `mcp-gateway call jira_get_issue -a issueKey=${id}`,
): TimelineEntry {
  clock += 1;
  return {
    id: `${id}-entry`,
    kind: "work",
    createdAt: at(clock),
    entry: {
      id,
      createdAt: at(clock),
      runId,
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: status,
      structuredPayload: {
        type: "command_execution",
        input,
        summary: { view, subject: id, chips: [] },
      } as never,
    },
  };
}

function plain(id: string, status: Status = "completed"): TimelineEntry {
  clock += 1;
  return {
    id: `${id}-entry`,
    kind: "work",
    createdAt: at(clock),
    entry: {
      id,
      createdAt: at(clock),
      runId,
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: status,
    },
  };
}

function thought(id: string, status: Status = "completed"): TimelineEntry {
  clock += 1;
  return {
    id: `${id}-entry`,
    kind: "work",
    createdAt: at(clock),
    entry: {
      id,
      createdAt: at(clock),
      runId,
      label: "Thought",
      tone: "thinking",
      itemType: "reasoning",
      detail: "Checking the next service",
      toolLifecycleStatus: status,
    },
  };
}

function reply(id: string): TimelineEntry {
  clock += 1;
  return {
    id: `${id}-entry`,
    kind: "message",
    createdAt: at(clock),
    message: {
      id: id as never,
      role: "assistant",
      text: "Here is what I found.",
      runId,
      createdAt: at(clock),
      updatedAt: at(clock),
      streaming: false,
    },
  };
}

const GATEWAY = "mcp-gateway.call";

function rows(timelineEntries: TimelineEntry[], working = true) {
  return deriveMessagesTimelineRows({
    timelineEntries,
    isWorking: working,
    runningRunId: working ? runId : null,
    activeTurnStartedAt: working ? at(0) : null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });
}

const runs = (result: MessagesTimelineRow[]) =>
  result.flatMap((row) => (row.kind === "command-run" ? [row] : []));
const entryIds = (row: { entries: ReadonlyArray<{ id: string }> }) =>
  row.entries.map((entry) => entry.id);

describe("command runs", () => {
  it("draws consecutive calls to one CLI as a single card", () => {
    const result = runs(
      rows([call("a", GATEWAY), call("b", GATEWAY), call("c", GATEWAY), reply("r")]),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: "command-run:a-entry", program: "mcp-gateway" });
    expect(entryIds(result[0]!)).toEqual(["a", "b", "c"]);
  });

  it("keeps other tools out of the card, and groups them as before", () => {
    const result = rows([
      plain("read"),
      plain("ls"),
      call("a", GATEWAY),
      call("b", GATEWAY),
      plain("edit"),
      plain("test"),
      reply("r"),
    ]);
    const shapes = result
      .filter((row) => row.kind === "work-toggle" || row.kind === "command-run")
      .map((row) => (row.kind === "command-run" ? entryIds(row) : row.hiddenCount));
    expect(shapes).toEqual([2, ["a", "b"], 2]);
  });

  it("starts a new card when the CLI changes", () => {
    const result = runs(rows([call("a", GATEWAY), call("b", "recall.turns"), reply("r")]));
    expect(result.map((row) => [row.program, entryIds(row)])).toEqual([
      ["mcp-gateway", ["a"]],
      ["recall", ["b"]],
    ]);
  });

  it("takes in thoughts between calls but not before the first or after the last", () => {
    const result = rows([
      thought("before"),
      call("a", GATEWAY),
      thought("between"),
      call("b", GATEWAY),
      thought("after"),
      reply("r"),
    ]);
    const [run] = runs(result);
    expect(run?.id).toBe("command-run:a-entry");
    expect(entryIds(run!)).toEqual(["a", "between", "b"]);
  });

  it("ends a card at an assistant reply", () => {
    const result = runs(rows([call("a", GATEWAY), reply("r"), call("b", GATEWAY), reply("s")]));
    expect(result.map(entryIds)).toEqual([["a"], ["b"]]);
  });

  it("keeps one row id from the first call until the run settles behind a reply", () => {
    const first = call("a", GATEWAY);
    const running = rows([first, call("b", GATEWAY, "inProgress")]);
    const [live] = runs(running);
    expect(live).toMatchObject({ id: "command-run:a-entry", live: true });
    expect(running.some((row) => row.kind === "work-live")).toBe(false);
    expect(running.some((row) => row.kind === "thinking")).toBe(false);

    const thinking = rows([first, call("b", GATEWAY), thought("next", "inProgress")]);
    const [between] = runs(thinking);
    expect(between).toMatchObject({ id: "command-run:a-entry", live: true });
    expect(entryIds(between!)).toEqual(["a", "b"]);
    expect(thinking.some((row) => row.kind === "work-live" || row.kind === "thinking")).toBe(true);

    const settled = rows([first, call("b", GATEWAY), reply("r")]);
    expect(runs(settled)[0]).toMatchObject({ id: "command-run:a-entry", live: false });
  });

  it("keeps the card when the newest call fails mid-run", () => {
    const result = rows([call("a", GATEWAY), call("b", GATEWAY, "failed")]);
    const [run] = runs(result);
    expect(run).toMatchObject({ id: "command-run:a-entry", live: true });
    expect(entryIds(run!)).toEqual(["a", "b"]);
    expect(result.some((row) => row.kind === "thinking")).toBe(true);
  });

  it("opens a settled card only when its group was expanded", () => {
    const entries = [call("a", GATEWAY), call("b", GATEWAY), reply("r")];
    const base = {
      timelineEntries: entries,
      isWorking: true,
      runningRunId: runId,
      activeTurnStartedAt: at(0),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    expect(runs(deriveMessagesTimelineRows(base))[0]?.expanded).toBe(false);
    expect(
      runs(
        deriveMessagesTimelineRows({
          ...base,
          expandedWorkGroupIds: new Set(["work-group:a-entry"]),
        }),
      )[0]?.expanded,
    ).toBe(true);
  });

  it("reuses the card's row object when nothing about it changed", () => {
    const entries = [call("a", GATEWAY), call("b", GATEWAY), reply("r")];
    const first = computeStableMessagesTimelineRows(rows(entries), { byId: new Map(), result: [] });
    const second = computeStableMessagesTimelineRows(rows([...entries]), first);
    const card = (state: typeof first) => state.result.find((row) => row.kind === "command-run");
    expect(card(second)).toBe(card(first));
  });
});
