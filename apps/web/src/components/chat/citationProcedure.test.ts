import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../session-logic";
import {
  type CitedThreadSnapshot,
  citedThreadSnapshot,
  loadCitedHistory,
  resolveCitationPhase,
} from "./citationProcedure";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

function scriptedHistory(snapshots: ReadonlyArray<CitedThreadSnapshot | null>) {
  const controller = new AbortController();
  let reads = 0;
  let loads = 0;
  return {
    controller,
    get loads() {
      return loads;
    },
    run: (results: ReadonlyArray<"loaded" | "noop" | "error"> = []) =>
      loadCitedHistory({
        signal: controller.signal,
        readThread: async () => snapshots[Math.min(reads++, snapshots.length - 1)] ?? null,
        loadThrough: async () => {
          const result = results[loads++] ?? "loaded";
          return result === "error" ? { _tag: "error", message: "offline" } : { _tag: result };
        },
      }),
  };
}

const notLoaded = { message: null, hasMoreHistory: true } satisfies CitedThreadSnapshot;

describe("loadCitedHistory", () => {
  it("pages history toward a response outside the loaded window", async () => {
    const history = scriptedHistory([
      notLoaded,
      notLoaded,
      { message: "assistant", hasMoreHistory: true },
    ]);
    await expect(history.run()).resolves.toEqual({ _tag: "found" });
    expect(history.loads).toBe(2);
  });

  it("reports an unavailable response once the thread has no more history", async () => {
    const history = scriptedHistory([notLoaded, { message: null, hasMoreHistory: false }]);
    await expect(history.run()).resolves.toMatchObject({
      _tag: "failed",
      title: "The cited response is unavailable",
    });
  });
});

describe("citedThreadSnapshot", () => {
  const settledHistory = {
    historyCursor: null,
    hasMoreHistory: false,
    loading: false,
    error: null,
    expanded: false,
    latestLocalTurnOrdinal: null,
  };
  const unloaded = {
    thread: null,
    history: settledHistory,
    status: "synchronizing",
    error: null,
    messageId: "cited",
  } satisfies Parameters<typeof citedThreadSnapshot>[0];

  it("treats loaded deferredTurn anchors as unloaded history for missing cited messages", () => {
    const threadWithAnchor = (deferredTurn: boolean) =>
      ({
        projection: {
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: "thread-1",
              sourceItemId: "item-work-1",
              item: {
                id: "item-work-1",
                type: "command_execution",
                deferredWork: {
                  cursor: "work-cursor",
                  itemCount: 160,
                  lastOrdinal: 161,
                  ...(deferredTurn ? { deferredTurn: true as const } : {}),
                },
              },
            },
          ],
        },
      }) as unknown as NonNullable<Parameters<typeof citedThreadSnapshot>[0]["thread"]>;

    expect(
      citedThreadSnapshot({
        ...unloaded,
        status: "live",
        thread: threadWithAnchor(true),
      }),
    ).toEqual({ message: null, hasMoreHistory: true });
    expect(
      citedThreadSnapshot({
        ...unloaded,
        status: "live",
        thread: threadWithAnchor(false),
      }),
    ).toEqual({ message: null, hasMoreHistory: false });
  });
});

describe("resolveCitationPhase", () => {
  const at = "2026-01-01T00:00:00Z";
  const messageId = MessageId.make("cited");
  const runId = RunId.make("run-1");
  const entry: TimelineEntry = {
    kind: "message",
    id: "cited-entry",
    createdAt: at,
    message: {
      id: messageId,
      role: "assistant",
      text: "Answer",
      runId,
      streaming: false,
      createdAt: at,
      updatedAt: at,
    },
  };
  const row = {
    kind: "message",
    id: "cited-row",
    message: entry.message,
  } as MessagesTimelineRow;
  const phase = (input: {
    history?: "loading" | "found" | "failed";
    entries?: ReadonlyArray<TimelineEntry>;
    rows?: ReadonlyArray<MessagesTimelineRow>;
  }) =>
    resolveCitationPhase({
      history: { _tag: input.history ?? "loading" },
      messageId,
      entries: input.entries ?? [],
      rows: input.rows ?? [],
    });

  it("expands the turn that folds the cited response", () => {
    expect(phase({ entries: [entry] })).toEqual({ _tag: "expanding" });
  });

  it("is ready once the cited response has a row, even before paging settles", () => {
    expect(phase({ entries: [entry], rows: [row] })).toEqual({
      _tag: "ready",
      rowId: "cited-row",
    });
  });
});
