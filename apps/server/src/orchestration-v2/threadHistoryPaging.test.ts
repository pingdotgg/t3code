import {
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  buildBoundedThreadProjection,
  deferWorkHistoryRows,
  boundedTimelineEncodedBytes,
  computeLatestLocalTurnOrdinal,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  selectDeferredWorkPage,
  selectRecentTimelineWindow,
  selectTurnFoldCandidateRuns,
  type SelectTimelinePageResult,
  THREAD_HISTORY_PAGE_POLICY,
} from "./threadHistoryPaging.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const THREAD = ThreadId.make("thread-1");
const RUN = RunId.make("run-interrupt-1");
const NODE = NodeId.make("node-interrupt-1");

function makeRow(
  index: number,
  options?: { readonly outputBytes?: number },
): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make(`item-${index}`);
  const output =
    options?.outputBytes !== undefined ? "x".repeat(options.outputBytes) : `output-${index}`;
  return {
    position: index,
    visibility: "local",
    sourceThreadId: THREAD,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId: THREAD,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed",
      title: `Command ${index}`,
      input: `cmd-${index}`,
      output,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  };
}

it("reads before a rolled-back history anchor even after new rows occupy its old position", () => {
  const beforeRollback = Array.from({ length: 974 }, (_, index) => makeRow(index));
  const initial = selectRecentTimelineWindow({ items: beforeRollback, snapshotSequence: 1 });
  expect(initial.items[0]?.item.ordinal).toBe(900);
  const afterRollback = [
    ...beforeRollback.slice(0, 299),
    ...Array.from({ length: 900 }, (_, index) => makeRow(1200 + index)),
  ].map((row, position) => ({ ...row, position }));

  const older = selectHistoryPageFromCursor({
    items: afterRollback,
    cursor: initial.nextCursor!,
    snapshotSequence: 2,
  });
  expect(older.items.map((row) => row.item.ordinal)).toEqual(
    Array.from(
      { length: OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems },
      (_, index) => 300 - OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems + index,
    ),
  );
});

function makeTurnStart(
  index: number,
  createdBy: "user" | "agent",
): OrchestrationV2ProjectedTurnItem {
  const row = makeRow(index);
  return {
    ...row,
    item: {
      ...row.item,
      type: "user_message",
      createdBy,
      creationSource: "provider",
      inputIntent: "turn_start",
      messageId: MessageId.make(`prompt-${index}`),
      text: `Prompt ${index}`,
      attachments: [],
    },
  } as OrchestrationV2ProjectedTurnItem;
}

function interruptItem(
  id: string,
  type: "run_interrupt_request" | "run_interrupt_result",
  ordinal: number,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    type,
    threadId: THREAD,
    runId: RUN,
    nodeId: NODE,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: type,
    message: type === "run_interrupt_request" ? "Stopping" : "Stopped",
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  } as OrchestrationV2TurnItem;
}

function interruptRow(
  index: number,
  type: "run_interrupt_request" | "run_interrupt_result",
): OrchestrationV2ProjectedTurnItem {
  const item = interruptItem(
    type === "run_interrupt_request" ? "interrupt-req" : "interrupt-res",
    type,
    index + 1,
  );
  return {
    position: index,
    visibility: "local",
    sourceThreadId: THREAD,
    sourceItemId: item.id,
    item,
  };
}

function makeProjection(visibleTurnItems: OrchestrationV2ProjectedTurnItem[]) {
  return {
    thread: {
      id: THREAD,
      projectId: "project-1",
      title: "Thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: THREAD,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
    },
    runs: [{ id: "run-1" }],
    attempts: [{ id: "attempt-1" }],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [{ id: "req-1" }],
    messages: [],
    plans: [],
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: NOW,
  } as unknown as Parameters<typeof buildBoundedThreadProjection>[0]["projection"];
}

describe("threadHistoryPaging", () => {
  it("defers completed work above 150 items and keeps conversation and persistent rows", () => {
    const work = Array.from({ length: 151 }, (_, index) => {
      const row = makeRow(index);
      return { ...row, item: { ...row.item, runId: RUN, runStatus: "completed" } };
    });
    expect(deferWorkHistoryRows(work.slice(0, 150))).toHaveLength(150);
    // A jump to an entry folds the smaller groups on its way too.
    const folded = deferWorkHistoryRows(work.slice(0, 2), 1);
    expect(folded.map((row) => row.item.deferredWork?.itemCount)).toEqual([2]);
    const target = work[1]!;
    expect(deferWorkHistoryRows(work.slice(0, 2), 1, target.sourceItemId)).toEqual([
      ...folded,
      target,
    ]);
    expect(deferWorkHistoryRows(work.slice(0, 1), 1)[0]!.item.deferredWork).toBeUndefined();
    const deferredWork = deferWorkHistoryRows(work)[0]!.item.deferredWork!;
    expect(deferredWork.itemCount).toBe(151);
    expect(decodeThreadHistoryCursor(deferredWork.cursor).p).toBe(151);
    const superseded = work.map((row) => ({
      ...row,
      item: { ...row.item, runStatus: "running", attemptId: "old", attemptStatus: "superseded" },
    }));
    const active = work.map((row, index) => ({
      ...row,
      sourceItemId: TurnItemId.make(`active-${index}`),
      position: row.position + work.length,
      item: { ...row.item, runStatus: "running", attemptId: "active", attemptStatus: "running" },
    }));
    const attempts = deferWorkHistoryRows([...superseded, ...active]);
    expect(attempts[0]?.item.deferredWork?.itemCount).toBe(151);
    expect(attempts.slice(1)).toEqual(active);
    const compaction = {
      ...work[0]!,
      sourceItemId: TurnItemId.make("compaction"),
      item: {
        ...work[0]!.item,
        type: "compaction" as const,
      },
    };
    const persistent = {
      ...work[0]!,
      sourceItemId: TurnItemId.make("render"),
      item: {
        ...work[0]!.item,
        type: "dynamic_tool" as const,
        persistentOutput: true,
      },
    };
    const deferred = deferWorkHistoryRows([
      ...work.slice(0, 30),
      compaction,
      persistent,
      ...work.slice(30),
    ]);
    expect(deferred.map((row) => row.sourceItemId)).toEqual(["item-0", "compaction", "render"]);
    expect(deferred[0]?.item.deferredWork?.itemCount).toBe(151);
    for (const runStatus of ["running", "failed", "interrupted", "cancelled"]) {
      expect(
        deferWorkHistoryRows(work.map((row) => ({ ...row, item: { ...row.item, runStatus } }))),
      ).toHaveLength(151);
    }
    const interrupted = {
      ...compaction,
      item: { ...compaction.item, type: "run_interrupt_result" as const },
    };
    expect(deferWorkHistoryRows([...work, interrupted])).toHaveLength(152);
    const failed = {
      ...compaction,
      item: {
        ...compaction.item,
        type: "error" as const,
        status: "failed" as const,
        nodeId: "root-node",
        parentItemId: null,
      },
    };
    expect(deferWorkHistoryRows([...work, failed])).toHaveLength(152);
  });

  it("keeps a human turn whole up to the turn row budget and pages a longer one from inside", () => {
    const humanTurn = (length: number) => {
      const items = Array.from({ length }, (_, index) => makeRow(index));
      items[0] = {
        ...items[0]!,
        item: {
          ...items[0]!.item,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          messageId: MessageId.make("long-human-turn"),
          text: "Continue",
          attachments: [],
        },
      } as OrchestrationV2ProjectedTurnItem;
      return items;
    };

    const whole = selectRecentTimelineWindow({ items: humanTurn(180), snapshotSequence: 1 });
    expect(whole.items).toHaveLength(180);
    expect(whole.hasMoreHistory).toBe(false);

    const items = humanTurn(OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 100);
    const recent = selectRecentTimelineWindow({ items, snapshotSequence: 1 });
    expect(recent.items).toHaveLength(THREAD_HISTORY_PAGE_POLICY.maxItems);
    const loaded = [...recent.items];
    let cursor = recent.nextCursor;
    for (let pages = 0; cursor !== null; pages += 1) {
      expect(pages).toBeLessThan(items.length);
      const page = selectHistoryPageFromCursor({ items, cursor, snapshotSequence: 1 });
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems);
      expect(page.hasEarlierUserMessage).toBe(
        page.items[0]?.item.type === "user_message" ? undefined : true,
      );
      loaded.unshift(...page.items);
      cursor = page.nextCursor;
    }
    expect(loaded.map((row) => row.sourceItemId)).toEqual(items.map((row) => row.sourceItemId));

    const large = items
      .slice(0, 12)
      .map((row) =>
        row.item.type === "command_execution"
          ? { ...row, item: { ...row.item, output: "x".repeat(200_000) } }
          : row,
      );
    const bounded = buildBoundedThreadProjection({
      projection: makeProjection(large),
      snapshotSequence: 1,
    });
    expect(bounded.projection.visibleTurnItems.length).toBeLessThan(large.length);
    expect(boundedTimelineEncodedBytes(bounded.projection)).toBeLessThanOrEqual(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
    );
  });

  it("keeps background turns with user turns, with main's 150-turn fan-out ceiling", () => {
    const items = Array.from({ length: 161 }, (_, turn) => {
      const row = makeRow(turn * 2);
      if (row.item.type !== "command_execution") throw new Error("Expected command fixture");
      const prompt: OrchestrationV2ProjectedTurnItem = {
        ...row,
        item: {
          ...row.item,
          type: "user_message",
          createdBy: turn === 0 ? "user" : "agent",
          creationSource: "provider",
          inputIntent: "turn_start",
          messageId: MessageId.make(`prompt-${turn}`),
          text: `Prompt ${turn}`,
          attachments: [],
        },
      };
      return [prompt, makeRow(turn * 2 + 1)];
    }).flat();
    const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxItems: 1_000, maxEncodedBytes: 10_000_000 };
    const first = selectRecentTimelineWindow({ items, snapshotSequence: 1, policy });
    expect(first.items).toHaveLength(300);
    expect(first.items[0]?.sourceItemId).toBe("item-22");
    const older = selectHistoryPageFromCursor({
      items,
      cursor: first.nextCursor!,
      snapshotSequence: 1,
      policy,
    });
    expect(older.items).toHaveLength(22);
    expect(older.hasMoreHistory).toBe(false);
    expect([...older.items, ...first.items].map((row) => row.sourceItemId)).toEqual(
      items.map((row) => row.sourceItemId),
    );
  });

  it("counts runs that a notification started toward the 150-turn ceiling", () => {
    const inRun = (index: number, run: number, item: object = {}) => {
      const row = makeRow(index);
      return {
        ...row,
        item: { ...row.item, runId: RunId.make(`run-${run}`), ...item },
      } as OrchestrationV2ProjectedTurnItem;
    };
    const notification = (summary: string) => ({
      type: "notification",
      source: { kind: "monitor" },
      outcome: "completed",
      summary,
    });
    const items = Array.from({ length: 161 }, (_, run) => [
      inRun(run * 4, run),
      inRun(
        run * 4 + 1,
        run,
        run === 0
          ? {
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              messageId: MessageId.make("prompt-0"),
              text: "Prompt 0",
              attachments: [],
            }
          : notification(`Wake ${run}`),
      ),
      inRun(run * 4 + 2, run, notification(`Steer ${run}`)),
      inRun(run * 4 + 3, run),
    ]).flat();
    const policy = {
      ...THREAD_HISTORY_PAGE_POLICY,
      maxItems: 1_000,
      maxTurnItems: 1_000,
      maxEncodedBytes: 10_000_000,
    };
    const first = selectRecentTimelineWindow({ items, snapshotSequence: 1, policy });
    expect(first.items).toHaveLength(150 * 4 - 1);
    expect(first.items[0]?.sourceItemId).toBe(`item-${11 * 4 + 1}`);
    const older = selectHistoryPageFromCursor({
      items,
      cursor: first.nextCursor!,
      snapshotSequence: 1,
      policy,
    });
    expect([...older.items, ...first.items].map((row) => row.sourceItemId)).toEqual(
      items.map((row) => row.sourceItemId),
    );

    // A caller that holds only the newest rows gets the same page when it says what it left
    // out: a user turn, and run 3, whose late notification is then not a new turn.
    const late = items.with(402, inRun(402, 3, notification("Late")));
    const cursor = encodeThreadHistoryCursor({
      snapshotSequence: 1,
      sourceThreadId: THREAD,
      sourceItemId: late.at(-1)!.sourceItemId,
      position: late.length - 1,
    });
    const prefix = { hasUserTurn: true, startedRuns: new Set(["run-3"]) };
    const whole = selectHistoryPageFromCursor({ items: late, cursor, snapshotSequence: 1, policy });
    expect(whole.items[0]?.sourceItemId).toBe(`item-${11 * 4 + 1}`);
    expect(
      selectHistoryPageFromCursor({
        items: late.slice(22),
        cursor,
        snapshotSequence: 1,
        policy,
        prefix,
      }),
    ).toEqual({ ...whole, oldestScanned: late[45] });
    // A part that ends above the page reports its first row, so the caller reads further back.
    expect(
      selectHistoryPageFromCursor({
        items: late.slice(60),
        cursor,
        snapshotSequence: 1,
        policy,
        prefix,
      }).oldestScanned,
    ).toBe(late[60]);
  });

  it("pages agent-only child transcripts instead of dropping their earlier activity", () => {
    const commandRows = Array.from({ length: 90 }, (_, index) => makeRow(index + 1));
    const first = makeRow(0);
    const prompt = {
      ...first,
      item: {
        ...first.item,
        type: "user_message" as const,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        inputIntent: "turn_start" as const,
        messageId: MessageId.make("child-prompt"),
        text: "Inspect this project",
        attachments: [],
      },
    } as OrchestrationV2ProjectedTurnItem;
    const items = [prompt, ...commandRows];
    const recent = selectRecentTimelineWindow({ items, snapshotSequence: 1 });

    expect(recent.items).toHaveLength(THREAD_HISTORY_PAGE_POLICY.maxItems);
    expect(recent.hasMoreHistory).toBe(true);
    const older = selectHistoryPageFromCursor({
      items,
      cursor: recent.nextCursor!,
      snapshotSequence: 1,
    });
    expect(older.items[0]?.item.type).toBe("user_message");
    expect([...older.items, ...recent.items]).toHaveLength(items.length);
  });

  it("always includes at least one pathological oversized item", () => {
    for (const humanTurn of [false, true]) {
      const oversized = makeRow(0, { outputBytes: 2_000_000 });
      const items = [
        humanTurn
          ? ({
              ...oversized,
              item: {
                ...oversized.item,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                inputIntent: "turn_start",
                messageId: MessageId.make("oversized-human-turn"),
                text: "x".repeat(2_000_000),
                attachments: [],
              },
            } as OrchestrationV2ProjectedTurnItem)
          : oversized,
        makeRow(1, { outputBytes: 10 }),
      ];
      const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxItems: 50, maxEncodedBytes: 1_024 };
      const page = selectRecentTimelineWindow({ items, snapshotSequence: 1, policy });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.sourceItemId).toBe("item-1");
      expect(page.hasMoreHistory).toBe(true);

      const older = selectHistoryPageFromCursor({
        items,
        cursor: page.nextCursor!,
        snapshotSequence: 1,
        policy,
      });
      expect(older.items).toHaveLength(1);
      expect(older.items[0]?.sourceItemId).toBe("item-0");
      expect(older.hasMoreHistory).toBe(false);
      expect(older.nextCursor).toBeNull();
      expect([...older.items, ...page.items].map((row) => row.sourceItemId)).toEqual(
        items.map((row) => row.sourceItemId),
      );
    }
  });

  it.each([
    {
      name: "item ceiling",
      items: Array.from({ length: 5 }, (_, index) => makeRow(index)),
      policy: { maxItems: 3, maxEncodedBytes: 1_000 },
      admitted: 3,
      measured: 3,
    },
    {
      name: "user turn ceiling",
      items: [makeRow(0), makeTurnStart(1, "user"), makeRow(2)],
      policy: { maxUserTurns: 1, maxItems: 100, maxEncodedBytes: 1_000 },
      admitted: 2,
      measured: 2,
    },
    {
      name: "raw turn ceiling",
      items: [
        makeTurnStart(0, "user"),
        ...Array.from({ length: 151 }, (_, index) => makeTurnStart(index + 1, "agent")),
      ],
      policy: { maxUserTurns: 10, maxItems: 1_000, maxEncodedBytes: 1_000_000 },
      admitted: 150,
      measured: 150,
    },
    {
      name: "byte budget, which still admits an exact fit",
      items: Array.from({ length: 5 }, (_, index) => makeRow(index)),
      policy: { maxItems: 100, maxEncodedBytes: 20 },
      admitted: 2,
      measured: 3,
    },
    {
      name: "byte budget, which still admits an oversized first row",
      items: Array.from({ length: 5 }, (_, index) => makeRow(index)),
      policy: { maxItems: 100, maxEncodedBytes: 5 },
      admitted: 1,
      measured: 2,
    },
  ])("measures only the rows needed to stop at the $name", (testCase) => {
    const measured: OrchestrationV2ProjectedTurnItem[] = [];
    const page = selectRecentTimelineWindow({
      items: testCase.items,
      snapshotSequence: 1,
      policy: testCase.policy,
      rowEncodedBytes: (row) => {
        measured.push(row);
        return 10;
      },
    });

    expect(page.items.map((row) => row.sourceItemId)).toEqual(
      testCase.items.slice(-testCase.admitted).map((row) => row.sourceItemId),
    );
    expect(measured).toHaveLength(testCase.measured);
    expect(page.hasMoreHistory).toBe(true);
    expect(decodeThreadHistoryCursor(page.nextCursor!).si).toBe(page.items[0]?.sourceItemId);
  });

  it("recovers identity-miss cursors when position is past a shrunken timeline", () => {
    const items = Array.from({ length: 5 }, (_, index) => makeRow(index));
    const cursor = encodeThreadHistoryCursor({
      snapshotSequence: 3,
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-deleted-long-ago"),
      position: 40,
    });
    const page = selectHistoryPageFromCursor({
      items,
      cursor,
      snapshotSequence: 3,
      policy: { maxItems: 2, maxEncodedBytes: 10_000_000 },
    });
    expect(page.items.map((row) => row.sourceItemId)).toEqual(["item-3", "item-4"]);
    expect(page.hasMoreHistory).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    const sparse = [makeRow(0), makeRow(10), makeRow(20)];
    const middle = selectHistoryPageFromCursor({
      items: sparse,
      cursor: encodeThreadHistoryCursor({
        snapshotSequence: 3,
        sourceThreadId: THREAD,
        sourceItemId: "item-hidden",
        position: 15,
      }),
      snapshotSequence: 3,
    });
    expect(middle.items.map((row) => row.sourceItemId)).toEqual(["item-0", "item-10"]);
    const work = Array.from({ length: 80 }, (_, index) => {
      const row = makeRow(index);
      return { ...row, item: { ...row.item, runId: RUN, ordinal: index + 100 } };
    });
    const tail = work[75]!;
    const deferred = selectDeferredWorkPage({
      items: work.filter((row) => row !== tail).map((row, position) => ({ ...row, position })),
      cursor: encodeThreadHistoryCursor({
        snapshotSequence: 3,
        sourceThreadId: THREAD,
        sourceItemId: tail.sourceItemId,
        position: tail.item.ordinal,
        inclusive: true,
      }),
      throughEntryId: work[0]!.sourceItemId,
      snapshotSequence: 3,
    });
    expect(deferred.items.map((row) => row.sourceItemId)).toEqual(
      work.slice(0, 75).map((row) => row.sourceItemId),
    );
    expect(deferred.nextCursor).toBeNull();
  });

  it("reaches a jump target far back in one page that stops at its turn", () => {
    // 200 user turns of 10 rows; the cursor sits at the newest row.
    const items = Array.from({ length: 2000 }, (_, index) =>
      index % 10 === 0 ? makeTurnStart(index, "user") : makeRow(index),
    );
    const newest = items.at(-1)!;
    const cursor = encodeThreadHistoryCursor({
      snapshotSequence: 1,
      sourceThreadId: THREAD,
      sourceItemId: newest.sourceItemId,
      position: newest.position,
    });
    const target = items[505]!;
    const page = selectHistoryPageFromCursor({
      items,
      cursor,
      snapshotSequence: 1,
      throughEntryId: target.item.id,
    });
    expect(page.items[0]!.sourceItemId).toBe(items[500]!.sourceItemId);
    expect(page.items).toHaveLength(1499);
    expect(page.hasMoreHistory).toBe(true);
  });

  it("keeps cursor resolution stable when newer items append", () => {
    const initial = Array.from({ length: 20 }, (_, index) => makeRow(index));
    const recent = selectRecentTimelineWindow({
      items: initial,
      snapshotSequence: 2,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    const cursor = recent.nextCursor!;
    const grown = [...initial, makeRow(20), makeRow(21)];
    const older = selectHistoryPageFromCursor({
      items: grown,
      cursor,
      snapshotSequence: 5,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    expect(older.items.map((row) => row.sourceItemId)).toEqual([
      "item-10",
      "item-11",
      "item-12",
      "item-13",
      "item-14",
    ]);
    expect(older.hasMoreHistory).toBe(true);
  });

  it("builds a bounded projection that preserves non-timeline control state", () => {
    const full = makeProjection(Array.from({ length: 40 }, (_, index) => makeRow(index)));
    const bounded = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 7,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    expect(bounded.projection.runs).toEqual(full.runs);
    expect(bounded.projection.runtimeRequests).toEqual(full.runtimeRequests);
    expect(bounded.projection.attempts).toEqual(full.attempts);
    expect(bounded.projection.visibleTurnItems).toHaveLength(5);
    expect(bounded.projection.turnItems).toHaveLength(5);
    expect(bounded.hasMoreHistory).toBe(true);
    expect(bounded.historyCursor).not.toBeNull();
    expect(bounded.projection.visibleTurnItems.map((row) => row.position)).toEqual([0, 1, 2, 3, 4]);
    expect(bounded.latestLocalTurnOrdinal).toBe(40);
    expect(computeLatestLocalTurnOrdinal(full.turnItems)).toBe(40);
  });

  it("carries a full-projection watermark when the bounded window is inherited-only", () => {
    const localOlder = makeRow(0);
    const localMid = makeRow(1);
    const inherited = {
      ...makeRow(2),
      visibility: "inherited" as const,
      sourceThreadId: ThreadId.make("parent-thread"),
      item: {
        ...makeRow(2).item,
        threadId: ThreadId.make("parent-thread"),
      },
    };
    const full = makeProjection([localOlder, localMid, inherited]);
    const inheritedOnly = {
      ...full,
      visibleTurnItems: [inherited],
      turnItems: [localOlder.item, localMid.item],
    };
    const bounded = buildBoundedThreadProjection({
      projection: inheritedOnly,
      snapshotSequence: 2,
      policy: { maxItems: 1, maxEncodedBytes: 10_000_000 },
    });
    expect(bounded.projection.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
      String(inherited.sourceItemId),
    ]);
    expect(bounded.latestLocalTurnOrdinal).toBe(2);
    expect(computeLatestLocalTurnOrdinal([])).toBeNull();
  });

  it("retains an out-of-window run_interrupt_request needed by a visible result", () => {
    const request = interruptRow(0, "run_interrupt_request");
    const filler = makeRow(1);
    const result = interruptRow(2, "run_interrupt_result");
    const full = makeProjection([request, filler, result]);
    const bounded = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 3,
      policy: { maxItems: 1, maxEncodedBytes: 10_000_000 },
    });

    expect(bounded.projection.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
      "interrupt-res",
    ]);
    expect(bounded.projection.turnItems.map((item) => String(item.id)).sort()).toEqual([
      "interrupt-req",
      "interrupt-res",
    ]);
    expect(bounded.hasMoreHistory).toBe(true);
  });

  it("charges local row.item duplication when measuring bounded timeline bytes", () => {
    const rows = Array.from({ length: 8 }, (_, index) => makeRow(index, { outputBytes: 2_000 }));
    const full = makeProjection(rows);
    const maxEncodedBytes = 12_000;
    const bounded = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 1,
      policy: { maxItems: 50, maxEncodedBytes },
    });

    const contribution = boundedTimelineEncodedBytes({
      visibleTurnItems: bounded.projection.visibleTurnItems,
      turnItems: bounded.projection.turnItems,
    });
    expect(contribution).toBeLessThanOrEqual(maxEncodedBytes);
    expect(bounded.projection.visibleTurnItems.length).toBeGreaterThan(0);
    expect(bounded.projection.visibleTurnItems.length).toBeLessThan(rows.length);

    const historyPage = selectRecentTimelineWindow({
      items: rows,
      snapshotSequence: 1,
      policy: { maxItems: 50, maxEncodedBytes },
    });
    const historyBytes = historyPage.items.reduce(
      (sum, row) => sum + projectedRowEncodedBytes(row),
      0,
    );
    expect(historyBytes).toBeLessThanOrEqual(maxEncodedBytes);
    expect(historyPage.items.length).toBeGreaterThan(bounded.projection.visibleTurnItems.length);

    const sample = rows[0]!;
    expect(projectedRowBoundedSnapshotEncodedBytes(sample, THREAD)).toBeGreaterThan(
      projectedRowEncodedBytes(sample),
    );
  });

  it("does not carry the full duplicated message table into a bounded snapshot", () => {
    const projection = makeProjection(Array.from({ length: 120 }, (_, index) => makeRow(index)));
    const full = {
      ...projection,
      messages: Array.from({ length: 2_000 }, (_, index) => ({
        id: MessageId.make(`message-${index}`),
        threadId: THREAD,
        runId: RunId.make(`old-run-${index}`),
        nodeId: null,
        role: "assistant" as const,
        text: "x".repeat(1_000),
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    } as typeof projection;

    const bounded = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 9,
    });

    expect(bounded.projection.messages).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(bounded.projection), "utf8")).toBeLessThan(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes + 100_000,
    );
  });

  it("keeps a workflow coordinator's script outside the bounded window", () => {
    const projection = makeProjection(Array.from({ length: 120 }, (_, index) => makeRow(index)));
    const message = (index: number, workflowScript?: boolean) => ({
      id: MessageId.make(`message-${index}`),
      threadId: THREAD,
      runId: RunId.make(`old-run-${index}`),
      nodeId: null,
      role: "user" as const,
      text: `message ${index}`,
      attachments: [],
      streaming: false,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: NOW,
      updatedAt: NOW,
      ...(workflowScript === undefined ? {} : { workflowScript }),
    });
    const full = {
      ...projection,
      messages: [message(0, true), message(1, false), message(2)],
    } as typeof projection;

    const bounded = buildBoundedThreadProjection({ projection: full, snapshotSequence: 9 });

    expect(bounded.projection.messages.map((retained) => retained.id)).toEqual([
      MessageId.make("message-0"),
    ]);
  });

  it("omits historical control details that remain available from history items", () => {
    const projection = makeProjection(Array.from({ length: 200 }, (_, index) => makeRow(index)));
    const populated = {
      ...projection,
      plans: Array.from({ length: 120 }, (_, index) => ({
        id: `plan-${index}`,
        threadId: THREAD,
        runId: null,
        nodeId: `node-${index}`,
        status: "completed",
        kind: "proposed_plan",
        markdown: "p".repeat(2_097_152),
      })),
      contextHandoffs: Array.from({ length: 120 }, (_, index) => ({
        id: `handoff-${index}`,
        threadId: THREAD,
        targetRunId: "run-1",
        fromProviderThreadIds: [],
        toProviderThreadId: "provider-thread-1",
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "manual_context",
        status: "superseded",
        summaryMessageId: null,
        summaryText: "h".repeat(2_097_152),
        createdByProviderInstanceId: null,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    } as unknown as typeof projection;

    const bounded = buildBoundedThreadProjection({
      projection: projectThreadProjectionForWire(populated),
      snapshotSequence: 9,
    });
    const serializedBytes = Buffer.byteLength(JSON.stringify(bounded.projection), "utf8");

    expect(serializedBytes).toBeLessThanOrEqual(THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes);
    expect(bounded.projection.plans).toEqual([]);
    expect(bounded.projection.contextHandoffs).toEqual([]);
    expect(populated.plans).toHaveLength(120);
    expect(
      populated.plans[0]?.kind === "proposed_plan" ? populated.plans[0].markdown.length : 0,
    ).toBe(2_097_152);
  });

  it.each([40_000, 80_000])(
    "reserves pending question cards before visible history: %s bytes",
    (questionBytes) => {
      const rows = Array.from({ length: 20 }, (_, index) =>
        makeRow(index + 1, { outputBytes: 1_500 }),
      );
      const requestId = RuntimeRequestId.make("pending-question");
      const card: OrchestrationV2TurnItem = {
        id: TurnItemId.make("pending-question-card"),
        type: "user_input_request",
        threadId: THREAD,
        runId: null,
        nodeId: NODE,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        requestId,
        responseMode: "message",
        questions: [
          { id: "scope", header: "Scope", question: "q".repeat(questionBytes), options: [] },
        ],
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
      };
      const projection = {
        ...makeProjection(rows),
        turnItems: [card, ...rows.map((row) => row.item)],
        runtimeRequests: [
          {
            id: requestId,
            nodeId: NODE,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: NOW,
            resolvedAt: null,
          },
        ],
      };
      const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxEncodedBytes: 64_000 };

      const bounded = buildBoundedThreadProjection({ projection, snapshotSequence: 9, policy });

      expect(bounded.projection.turnItems).toContain(card);
      expect(bounded.projection.visibleTurnItems.length).toBeGreaterThan(0);
      expect(bounded.hasMoreHistory).toBe(true);
      if (questionBytes < policy.maxEncodedBytes) {
        expect(Buffer.byteLength(JSON.stringify(bounded.projection), "utf8")).toBeLessThanOrEqual(
          policy.maxEncodedBytes,
        );
      } else {
        expect(bounded.projection.visibleTurnItems).toHaveLength(1);
      }
    },
  );

  it("preserves oversized actionable state", () => {
    const projection = makeProjection([makeRow(0)]);
    const actionable = {
      ...projection,
      plans: [
        {
          id: "plan-actionable",
          threadId: THREAD,
          runId: null,
          nodeId: "node-actionable",
          status: "active",
          kind: "proposed_plan",
          markdown: "a".repeat(2_097_152),
        },
      ],
    } as unknown as typeof projection;

    const bounded = buildBoundedThreadProjection({ projection: actionable, snapshotSequence: 9 });

    expect(bounded.projection.plans[0]).toEqual(actionable.plans[0]);
    expect(bounded.projection.visibleTurnItems).toEqual(actionable.visibleTurnItems);
  });

  it.each([false, true])(
    "keeps agent-only turns visible when checkpoint file lists fill the byte budget (stored interrupt request: %s)",
    (withInterruptRequest) => {
      const items = Array.from({ length: 3 }, (_, turn) => {
        const first = makeRow(turn * 5);
        const prompt = {
          ...first,
          item: {
            ...first.item,
            type: "user_message" as const,
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            inputIntent: "turn_start" as const,
            messageId: MessageId.make(`agent-prompt-${turn}`),
            text: `Step ${turn}`,
            attachments: [],
          },
        } as OrchestrationV2ProjectedTurnItem;
        return [prompt, ...Array.from({ length: 4 }, (_, index) => makeRow(turn * 5 + index + 1))];
      }).flat();
      const files = Array.from(
        { length: 15_000 },
        (_, index) =>
          `work/ws-${index % 40}/.jj/repo/store/extra/${index.toString(16).padStart(40, "0")}`,
      );
      const base = makeProjection(items);
      const projection = {
        ...base,
        turnItems: withInterruptRequest
          ? [interruptItem("old-interrupt-req", "run_interrupt_request", 0), ...base.turnItems]
          : base.turnItems,
        checkpoints: [{ id: "checkpoint-1", files }],
      } as unknown as ReturnType<typeof makeProjection>;

      const bounded = buildBoundedThreadProjection({ projection, snapshotSequence: 1 });

      expect(bounded.projection.visibleTurnItems).toHaveLength(items.length);
      expect(bounded.hasMoreHistory).toBe(false);
    },
  );

  it("keeps paged historical plan detail in the turn item and only status in its artifact", () => {
    const detail = "Implement the historical plan exactly.\n".repeat(1_000);
    const item = {
      ...makeRow(0).item,
      type: "proposed_plan",
      planId: "plan-historical-visible",
      markdown: detail,
      streaming: false,
    } as OrchestrationV2TurnItem;
    const row = {
      ...makeRow(0),
      sourceItemId: item.id,
      item,
    } as OrchestrationV2ProjectedTurnItem;
    const base = makeProjection([row]);
    const projection = {
      ...base,
      plans: [
        {
          id: "plan-historical-visible",
          threadId: THREAD,
          runId: null,
          nodeId: "node-historical-visible",
          status: "completed",
          kind: "proposed_plan",
          markdown: detail,
        },
      ],
    } as unknown as typeof base;

    const bounded = buildBoundedThreadProjection({ projection, snapshotSequence: 9 });

    expect(bounded.projection.visibleTurnItems[0]?.item).toMatchObject({
      type: "proposed_plan",
      markdown: detail,
    });
    expect(bounded.projection.plans[0]).toMatchObject({
      status: "completed",
      markdown: "",
      detailInTurnItem: true,
    });
  });

  it("flags hasEarlierUserMessage across notifications and agent turns until a human user message arrives", () => {
    const notification = (index: number) =>
      ({
        ...makeRow(index),
        item: {
          ...makeRow(index).item,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: `Notice ${index}`,
        },
      }) as OrchestrationV2ProjectedTurnItem;
    const steer = (index: number) =>
      ({
        ...makeTurnStart(index, "user"),
        item: { ...makeTurnStart(index, "user").item, inputIntent: "steer" },
      }) as OrchestrationV2ProjectedTurnItem;

    // Human turn -> work -> steer -> notifications + agent turns -> tail (exceeds maxTurnItems + cold open).
    const longHumanItems = [
      makeTurnStart(0, "user"),
      ...Array.from({ length: 1_200 }, (_, index) =>
        index === 400
          ? steer(index + 1)
          : index % 50 === 0
            ? makeTurnStart(index + 1, "agent")
            : index % 25 === 0
              ? notification(index + 1)
              : makeRow(index + 1),
      ),
    ];
    const recent = selectRecentTimelineWindow({ items: longHumanItems, snapshotSequence: 1 });
    const page1 = selectHistoryPageFromCursor({
      items: longHumanItems,
      cursor: recent.nextCursor!,
      snapshotSequence: 1,
    });
    expect(page1.items).toHaveLength(OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems);
    expect(page1.hasEarlierUserMessage).toBe(true);

    const page2 = selectHistoryPageFromCursor({
      items: longHumanItems,
      cursor: page1.nextCursor!,
      snapshotSequence: 1,
    });
    expect(page2.items[0]?.sourceItemId).toBe("item-0");
    expect(page2.hasEarlierUserMessage).toBeUndefined();
    expect(page2.hasMoreHistory).toBe(false);

    // Pure agent-only thread never sets hasEarlierUserMessage and pages by 2x maxItems (150).
    const agentOnly = Array.from({ length: 400 }, (_, index) =>
      index % 40 === 0 ? makeTurnStart(index, "agent") : makeRow(index),
    );
    const agentRecent = selectRecentTimelineWindow({ items: agentOnly, snapshotSequence: 1 });
    const agentPage = selectHistoryPageFromCursor({
      items: agentOnly,
      cursor: agentRecent.nextCursor!,
      snapshotSequence: 1,
    });
    expect(agentPage.items).toHaveLength(OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems);
    expect(agentPage.hasEarlierUserMessage).toBeUndefined();

    // Agent-started thread with a lone human steer flags hasEarlierUserMessage until the steer loads, then stops.
    const agentWithSteer = [
      makeTurnStart(0, "agent"),
      ...Array.from({ length: 30 }, (_, index) => makeRow(index + 1)),
      steer(31),
      ...Array.from({ length: 250 }, (_, index) =>
        index % 20 === 0 ? notification(index + 32) : makeRow(index + 32),
      ),
    ];
    const steerRecent = selectRecentTimelineWindow({ items: agentWithSteer, snapshotSequence: 1 });
    const steerPage1 = selectHistoryPageFromCursor({
      items: agentWithSteer,
      cursor: steerRecent.nextCursor!,
      snapshotSequence: 1,
    });
    expect(steerPage1.hasEarlierUserMessage).toBe(true);
    const steerPage2 = selectHistoryPageFromCursor({
      items: agentWithSteer,
      cursor: steerPage1.nextCursor!,
      snapshotSequence: 1,
    });
    expect(steerPage2.items.some((row) => row.sourceItemId === "item-31")).toBe(true);
    expect(steerPage2.hasEarlierUserMessage).toBeUndefined();
  });

  it("defers completed full folded turns under mode=turn while keeping mode=work legacy behavior", () => {
    const workItem = (index: number) => {
      const base = makeRow(index);
      return {
        ...base,
        item: {
          ...base.item,
          runId: RUN,
          runStatus: "completed",
        },
      };
    };
    const userMsg = (index: number, intent: "turn_start" | "steer", text: string) => {
      const base = makeRow(index);
      return {
        ...base,
        item: {
          ...base.item,
          type: "user_message" as const,
          runId: RUN,
          runStatus: "completed",
          createdBy: "user" as const,
          creationSource: "web" as const,
          inputIntent: intent,
          messageId: MessageId.make(`msg-user-${index}`),
          text,
          attachments: [],
        },
      };
    };
    const assistantMsg = (
      index: number,
      text: string,
      extra: { readonly phase?: "commentary" | "final_answer" } = {},
    ) => {
      const base = makeRow(index);
      return {
        ...base,
        item: {
          ...base.item,
          type: "assistant_message" as const,
          runId: RUN,
          runStatus: "completed",
          messageId: MessageId.make(`msg-assistant-${index}`),
          text,
          streaming: false,
          ...extra,
        },
      };
    };
    const subagentRow = (index: number, status: "completed" | "running") => {
      const base = makeRow(index);
      return {
        ...base,
        item: {
          ...base.item,
          type: "subagent" as const,
          runId: RUN,
          runStatus: "completed",
          status,
          subagentId: NodeId.make(`subagent-${index}`),
        },
      };
    };
    const checkpointRow = (index: number) => {
      const base = makeRow(index);
      return {
        ...base,
        item: {
          ...base.item,
          type: "checkpoint" as const,
          runId: RUN,
          runStatus: "completed",
        },
      };
    };

    const timeline = [
      userMsg(0, "turn_start", "Implement the refactor"),
      assistantMsg(1, "Pre-anchor narration before any tool runs"),
      ...Array.from({ length: 80 }, (_, offset) => workItem(2 + offset)),
      assistantMsg(82, "Intermediate progress update 1"),
      subagentRow(83, "completed"),
      checkpointRow(84),
      ...Array.from({ length: 80 }, (_, offset) => workItem(85 + offset)),
      assistantMsg(
        165,
        "Completed the initial refactor across all shared adapters and verified that legacy snapshot contracts keep their exact response shapes before moving on.",
      ),
      userMsg(166, "steer", "Also check edge case B"),
      assistantMsg(167, "Explicit final answer mid-run", { phase: "final_answer" }),
      assistantMsg(168, "Intermediate progress update 2 after steer"),
      ...Array.from({ length: 155 }, (_, offset) => workItem(169 + offset)),
      assistantMsg(
        324,
        "Final summary with full verification details across server, contracts, client-runtime, web, and mobile surfaces after verifying edge case B and checking all backward compatibility paths.",
      ),
    ];

    // Legacy deferWork=1 (`mode: "work"`) keeps every assistant_message, subagent, and checkpoint.
    const legacy = deferWorkHistoryRows(timeline, undefined, undefined, "work");
    const legacyIds = new Set(legacy.map((row) => String(row.sourceItemId)));
    expect(legacyIds.has("item-82")).toBe(true);
    expect(legacyIds.has("item-83")).toBe(true);
    expect(legacyIds.has("item-84")).toBe(true);
    expect(legacyIds.has("item-168")).toBe(true);
    const legacyAnchors = legacy.filter((row) => row.item.deferredWork !== undefined);
    expect(legacyAnchors).toHaveLength(2);
    for (const anchor of legacyAnchors) {
      expect(decodeThreadHistoryCursor(anchor.item.deferredWork!.cursor).dt).toBeUndefined();
      expect(anchor.item.deferredWork!.deferredTurn).toBeUndefined();
    }

    // Opt-in deferWork=1&deferTurns=1 (`mode: "turn"`) defers intermediate replies, completed subagents, and checkpoints.
    const folded = deferWorkHistoryRows(timeline, undefined, undefined, "turn");
    const foldedIds = new Set(folded.map((row) => String(row.sourceItemId)));
    // Pre-anchor narration, pre-steer retained reply, steer, phase=final_answer, and terminal reply stay visible.
    expect(foldedIds.has("item-0")).toBe(true);
    expect(foldedIds.has("item-1")).toBe(true);
    expect(foldedIds.has("item-2")).toBe(true);
    expect(foldedIds.has("item-165")).toBe(true);
    expect(foldedIds.has("item-166")).toBe(true);
    expect(foldedIds.has("item-167")).toBe(true);
    expect(foldedIds.has("item-169")).toBe(true);
    expect(foldedIds.has("item-324")).toBe(true);
    // Intermediate progress updates, completed subagent, and mid-turn checkpoint are deferred.
    expect(foldedIds.has("item-82")).toBe(false);
    expect(foldedIds.has("item-83")).toBe(false);
    expect(foldedIds.has("item-84")).toBe(false);
    // item-168 precedes the post-steer work anchor (item-169), so it is not deferred across an earlier boundary.
    expect(foldedIds.has("item-168")).toBe(true);

    const firstAnchor = folded.find((row) => row.sourceItemId === "item-2")!;
    expect(firstAnchor.item.deferredWork).toBeDefined();
    expect(firstAnchor.item.deferredWork!.deferredTurn).toBe(true);
    expect(decodeThreadHistoryCursor(firstAnchor.item.deferredWork!.cursor).dt).toBe(true);
    expect(firstAnchor.item.deferredWork!.itemCount).toBe(163);

    // Search/anchor jump retains a deferred assistant message by either item ID or messageId.
    const retainedByMessage = deferWorkHistoryRows(timeline, undefined, "msg-assistant-82", "turn");
    expect(retainedByMessage.some((row) => row.sourceItemId === "item-82")).toBe(true);

    // Multi-page view=work expansion restores every deferred item (work + assistant + subagent + checkpoint)
    // and keeps dt=true across intermediate pages.
    const expanded: Array<string> = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = firstAnchor.item.deferredWork!.cursor;
    let pages = 0;
    while (cursor !== null) {
      expect(seenCursors.has(cursor)).toBe(false);
      seenCursors.add(cursor);
      pages += 1;
      const page: SelectTimelinePageResult<(typeof timeline)[number]> = selectDeferredWorkPage({
        items: timeline,
        cursor,
        throughEntryId: firstAnchor.sourceItemId,
        snapshotSequence: 9,
      });
      expanded.unshift(...page.items.map((row) => String(row.sourceItemId)));
      if (page.nextCursor !== null) {
        expect(decodeThreadHistoryCursor(page.nextCursor).dt).toBe(true);
      }
      cursor = page.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(expanded).toHaveLength(163);
    expect(expanded).toContain("item-2");
    expect(expanded).toContain("item-82");
    expect(expanded).toContain("item-83");
    expect(expanded).toContain("item-84");
    expect(expanded).not.toContain("item-165");
    expect(expanded).not.toContain("item-324");

    // Any live subagent in the run keeps settled sibling subagents in that run visible too.
    // Without the running sibling, item-83 was deferred (asserted above as foldedIds.has("item-83") === false).
    const runningSibling = {
      ...subagentRow(84, "running"),
      sourceItemId: TurnItemId.make("item-83b"),
      item: {
        ...subagentRow(84, "running").item,
        id: TurnItemId.make("item-83b"),
        subagentId: "sub-83b",
      },
    };
    const withLiveSubagent = [...timeline.slice(0, 84), runningSibling, ...timeline.slice(84)];
    const liveSubagentFolded = deferWorkHistoryRows(withLiveSubagent, undefined, undefined, "turn");
    expect(liveSubagentFolded.some((row) => row.sourceItemId === "item-83")).toBe(true);
    expect(liveSubagentFolded.some((row) => row.sourceItemId === "item-83b")).toBe(true);
    expect(liveSubagentFolded.some((row) => row.sourceItemId === "item-82")).toBe(false);

    // A running turn never defers anything under mode=turn.
    const runningTurn = timeline.map((row) => ({
      ...row,
      item: { ...row.item, runStatus: "running" },
    }));
    expect(deferWorkHistoryRows(runningTurn, undefined, undefined, "turn")).toHaveLength(
      runningTurn.length,
    );
  });

  it("retains zen steer answers, ignores non-work fold blockers, and marks deferredTurn only for user-visible turn rows", () => {
    const baseRow = (ordinal: number) => {
      const base = makeRow(ordinal);
      return {
        ...base,
        item: {
          ...base.item,
          runId: RUN,
          runStatus: "completed",
        },
      };
    };
    const userRow = (ordinal: number, inputIntent: "turn_start" | "steer", messageId: string) => {
      const row = baseRow(ordinal);
      return {
        ...row,
        item: {
          ...row.item,
          type: "user_message" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          inputIntent,
          messageId: MessageId.make(messageId),
          text: messageId,
          attachments: [],
        },
      };
    };
    const assistantRow = (ordinal: number, messageId: string, text: string) => {
      const row = baseRow(ordinal);
      return {
        ...row,
        item: {
          ...row.item,
          type: "assistant_message" as const,
          messageId: MessageId.make(messageId),
          text,
          streaming: false,
        },
      };
    };
    const cmdRow = (ordinal: number, input?: string) => {
      const row = baseRow(ordinal);
      return {
        ...row,
        item: {
          ...row.item,
          type: "command_execution" as const,
          ...(input === undefined ? {} : { input }),
        },
      };
    };
    const typedRow = (
      ordinal: number,
      type: "system_notice" | "todo_list" | "checkpoint" | "proposed_plan",
    ) => {
      const row = baseRow(ordinal);
      return {
        ...row,
        item: {
          ...row.item,
          type,
        },
      };
    };

    // 1. system_notice, todo_list, and workspace-preparation command_execution must not block
    //    selectRetainedTurnFoldAssistantIds from retaining the substantive pre-steer reply, and
    //    a zen steer answer plus its immediately-following confirming reply both stay retained
    //    even when a non-deferred item (e.g. proposed_plan) follows before the terminal reply.
    const parityTimeline = [
      userRow(0, "turn_start", "msg-u0"),
      ...Array.from({ length: 155 }, (_, i) => cmdRow(1 + i)),
      assistantRow(
        156,
        "msg-pre-steer",
        "Finished the full implementation across server, contracts, and client-runtime layers and verified that legacy wire behavior remains completely unchanged.",
      ),
      typedRow(157, "system_notice"),
      typedRow(158, "todo_list"),
      cmdRow(159, "Preparing workspace"),
      userRow(160, "steer", "msg-steer"),
      cmdRow(161),
      assistantRow(162, "msg-zen-steer-answer", "Yes, checking that now."),
      assistantRow(163, "msg-after-steer-answer", "Running the remaining checks."),
      typedRow(164, "proposed_plan"),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(165 + i)),
      assistantRow(245, "msg-mid-deferred", "Still checking intermediate output."),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(246 + i)),
      assistantRow(326, "msg-terminal", "Everything is complete and verified."),
    ];

    const foldedParity = deferWorkHistoryRows(parityTimeline, undefined, undefined, "turn");
    const parityIds = new Set(foldedParity.map((row) => String(row.sourceItemId)));
    // Substantive pre-steer reply survived system_notice / todo_list / workspace preparation.
    expect(parityIds.has("item-156")).toBe(true);
    // Zen steer answer and its confirming reply both stay retained across the proposed_plan.
    expect(parityIds.has("item-162")).toBe(true);
    expect(parityIds.has("item-163")).toBe(true);
    expect(parityIds.has("item-164")).toBe(true);
    // Ordinary non-retained assistant reply later in the post-steer work range is still deferred.
    expect(parityIds.has("item-245")).toBe(false);
    expect(parityIds.has("item-326")).toBe(true);

    // 2. A deferred range that only hides work + mid-turn checkpoints sets cursor.dt=true for
    //    view=work restoration, but omits deferredWork.deferredTurn so hideAll/find/citations do
    //    not trigger unnecessary work loads when no assistant message or subagent was deferred.
    const checkpointOnlyTimeline = [
      userRow(0, "turn_start", "msg-cp-u0"),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(1 + i)),
      typedRow(81, "checkpoint"),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(82 + i)),
      assistantRow(162, "msg-cp-final", "Done."),
    ];
    const foldedCheckpointOnly = deferWorkHistoryRows(
      checkpointOnlyTimeline,
      undefined,
      undefined,
      "turn",
    );
    const cpAnchor = foldedCheckpointOnly.find((row) => row.item.deferredWork !== undefined);
    expect(cpAnchor?.item.deferredWork).toBeDefined();
    expect(decodeThreadHistoryCursor(cpAnchor!.item.deferredWork!.cursor).dt).toBe(true);
    expect(cpAnchor!.item.deferredWork!.deferredTurn).toBeUndefined();

    // 3. When retainEntryId keeps the sole deferred assistant message inline, deferredTurn is omitted.
    const singleReplyTimeline = [
      userRow(0, "turn_start", "msg-sr-u0"),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(1 + i)),
      assistantRow(81, "msg-sr-mid", "Working on it..."),
      ...Array.from({ length: 80 }, (_, i) => cmdRow(82 + i)),
      assistantRow(162, "msg-sr-final", "All finished."),
    ];
    const retainedOnlyReply = deferWorkHistoryRows(
      singleReplyTimeline,
      undefined,
      "msg-sr-mid",
      "turn",
    );
    const retainedAnchor = retainedOnlyReply.find((row) => row.item.deferredWork !== undefined);
    expect(retainedAnchor?.item.deferredWork).toBeDefined();
    expect(retainedAnchor!.item.deferredWork!.deferredTurn).toBeUndefined();
  });

  it("keeps attachment-bearing replies, workflow/latest-run subagents, async replies, and replyless end checkpoints inline", () => {
    const workItem = (index: number) => ({
      ...makeRow(index),
      item: { ...makeRow(index).item, runId: RUN, runStatus: "completed" },
    });
    const userRow = (index: number) => ({
      ...makeRow(index),
      item: {
        ...makeRow(index).item,
        type: "user_message" as const,
        runId: RUN,
        runStatus: "completed",
        createdBy: "user" as const,
        creationSource: "web" as const,
        inputIntent: "turn_start" as const,
        messageId: MessageId.make(`msg-u-${index}`),
        text: "Run task",
        attachments: [],
      },
    });
    const assistantRow = (
      index: number,
      text: string,
      extra?: {
        readonly delivery?: "async";
        readonly hasAttachments?: boolean;
        readonly attachments?: ReadonlyArray<{ readonly id: string }>;
      },
    ) => ({
      ...makeRow(index),
      item: {
        ...makeRow(index).item,
        type: "assistant_message" as const,
        runId: RUN,
        runStatus: "completed",
        messageId: MessageId.make(`msg-a-${index}`),
        text,
        streaming: false,
        ...extra,
      },
    });
    const subagentRow = (index: number, isWorkflowSubagent = false) => ({
      ...makeRow(index),
      item: {
        ...makeRow(index).item,
        type: "subagent" as const,
        runId: RUN,
        runStatus: "completed",
        status: "completed" as const,
        ...(isWorkflowSubagent ? { isWorkflowSubagent: true } : {}),
      },
    });
    const checkpointRow = (index: number) => ({
      ...makeRow(index),
      item: {
        ...makeRow(index).item,
        type: "checkpoint" as const,
        runId: RUN,
        runStatus: "completed",
      },
    });

    // 1. Attachment-bearing intermediate replies (inline attachments or backing-message flag) stay inline.
    const withAttachments = [
      userRow(0),
      ...Array.from({ length: 80 }, (_, i) => workItem(1 + i)),
      assistantRow(81, "Plain progress update"),
      assistantRow(82, "Generated chart", { attachments: [{ id: "att-1" }] }),
      assistantRow(83, "Generated report", { hasAttachments: true }),
      ...Array.from({ length: 80 }, (_, i) => workItem(84 + i)),
      assistantRow(164, "All done."),
    ];
    const foldedAttachments = deferWorkHistoryRows(withAttachments, undefined, undefined, "turn");
    const attachmentIds = new Set(foldedAttachments.map((row) => String(row.sourceItemId)));
    expect(attachmentIds.has("item-81")).toBe(false);
    expect(attachmentIds.has("item-82")).toBe(true);
    expect(attachmentIds.has("item-83")).toBe(true);
    expect(attachmentIds.has("item-164")).toBe(true);

    // 2. Workflow subagents and latest-run subagents stay inline.
    const withSubagents = [
      userRow(0),
      ...Array.from({ length: 80 }, (_, i) => workItem(1 + i)),
      subagentRow(81, false),
      subagentRow(82, true),
      ...Array.from({ length: 80 }, (_, i) => workItem(83 + i)),
      assistantRow(163, "All done."),
    ];
    const olderRunFolded = deferWorkHistoryRows(
      withSubagents,
      undefined,
      undefined,
      "turn",
      RunId.make("run:newer"),
    );
    const olderSubagentIds = new Set(olderRunFolded.map((row) => String(row.sourceItemId)));
    expect(olderSubagentIds.has("item-81")).toBe(false);
    expect(olderSubagentIds.has("item-82")).toBe(true);

    const latestRunFolded = deferWorkHistoryRows(withSubagents, undefined, undefined, "turn", RUN);
    const latestSubagentIds = new Set(latestRunFolded.map((row) => String(row.sourceItemId)));
    expect(latestSubagentIds.has("item-81")).toBe(true);
    expect(latestSubagentIds.has("item-82")).toBe(true);

    // 3. Completed run ending with a checkpoint and no terminal assistant reply keeps the checkpoint inline.
    const noReplyWithEndCheckpoint = [
      userRow(0),
      ...Array.from({ length: 160 }, (_, i) => workItem(1 + i)),
      checkpointRow(161),
    ];
    const foldedNoReply = deferWorkHistoryRows(
      noReplyWithEndCheckpoint,
      undefined,
      undefined,
      "turn",
    );
    expect(foldedNoReply.some((row) => row.sourceItemId === "item-161")).toBe(true);
    const noReplyAnchor = foldedNoReply.find((row) => row.item.deferredWork !== undefined);
    expect(noReplyAnchor?.item.deferredWork).toBeDefined();
    expect(decodeThreadHistoryCursor(noReplyAnchor!.item.deferredWork!.cursor).dt).toBeUndefined();

    // 4. Completed run whose only nonblank assistant message has delivery="async" has no terminal boundary:
    // the async message stays inline, nothing treats it as terminal, and checkpoints before and after it stay inline.
    const onlyAsyncTimeline = [
      userRow(0),
      ...Array.from({ length: 80 }, (_, i) => workItem(1 + i)),
      checkpointRow(81),
      assistantRow(82, ""),
      assistantRow(83, "Mid-turn async notification", { delivery: "async" }),
      ...Array.from({ length: 80 }, (_, i) => workItem(84 + i)),
      checkpointRow(164),
    ];
    const foldedOnlyAsync = deferWorkHistoryRows(onlyAsyncTimeline, undefined, undefined, "turn");
    const onlyAsyncIds = new Set(foldedOnlyAsync.map((row) => String(row.sourceItemId)));
    expect(onlyAsyncIds.has("item-81")).toBe(true);
    expect(onlyAsyncIds.has("item-83")).toBe(true);
    expect(onlyAsyncIds.has("item-164")).toBe(true);

    // 5. Trailing async message after a real terminal reply does not make the real terminal reply deferrable.
    const trailingAsyncTimeline = [
      userRow(0),
      ...Array.from({ length: 80 }, (_, i) => workItem(1 + i)),
      assistantRow(81, "Progress update"),
      checkpointRow(82),
      ...Array.from({ length: 80 }, (_, i) => workItem(83 + i)),
      assistantRow(163, "Real final reply."),
      assistantRow(164, "Late async note.", { delivery: "async" }),
      checkpointRow(165),
    ];
    const foldedTrailingAsync = deferWorkHistoryRows(
      trailingAsyncTimeline,
      undefined,
      undefined,
      "turn",
    );
    const trailingAsyncIds = new Set(foldedTrailingAsync.map((row) => String(row.sourceItemId)));
    expect(trailingAsyncIds.has("item-81")).toBe(false);
    expect(trailingAsyncIds.has("item-82")).toBe(false);
    expect(trailingAsyncIds.has("item-163")).toBe(true);
    expect(trailingAsyncIds.has("item-164")).toBe(true);
    expect(trailingAsyncIds.has("item-165")).toBe(true);
  });

  it("selectTurnFoldCandidateRuns picks only foldable runs reachable by the requested page", () => {
    let ord = 0;
    const makeLightweightUser = (runId: RunId) => {
      const i = ord++;
      return {
        position: i,
        visibility: "local" as const,
        sourceThreadId: THREAD,
        sourceItemId: TurnItemId.make(`item-${i}`),
        item: {
          id: `item-${i}`,
          type: "user_message" as const,
          runId,
          status: "completed" as const,
          ordinal: i,
          runStatus: "completed",
          inputIntent: "turn_start" as const,
          createdBy: "user" as const,
        },
      };
    };
    const makeLightweightWork = (runId: RunId) => {
      const i = ord++;
      return {
        position: i,
        visibility: "local" as const,
        sourceThreadId: THREAD,
        sourceItemId: TurnItemId.make(`item-${i}`),
        item: {
          id: `item-${i}`,
          type: "command_execution" as const,
          runId,
          status: "completed" as const,
          ordinal: i,
          runStatus: "completed",
          persistentOutput: false,
        },
      };
    };
    const makeLightweightAssistant = (runId: RunId) => {
      const i = ord++;
      return {
        position: i,
        visibility: "local" as const,
        sourceThreadId: THREAD,
        sourceItemId: TurnItemId.make(`item-${i}`),
        item: {
          id: `item-${i}`,
          type: "assistant_message" as const,
          runId,
          status: "completed" as const,
          ordinal: i,
          runStatus: "completed",
        },
      };
    };
    const runOlder = RunId.make("run:older-foldable");
    const runInPage = RunId.make("run:in-page-foldable");
    const runReplyOnly = RunId.make("run:reply-only");
    const runLatest = RunId.make("run:latest");
    const rows = [
      makeLightweightUser(runOlder),
      ...Array.from({ length: 160 }, () => makeLightweightWork(runOlder)),
      makeLightweightAssistant(runOlder),
      makeLightweightUser(runInPage),
      ...Array.from({ length: 160 }, () => makeLightweightWork(runInPage)),
      makeLightweightAssistant(runInPage),
      makeLightweightUser(runReplyOnly),
      ...Array.from({ length: 10 }, () => makeLightweightAssistant(runReplyOnly)),
      makeLightweightUser(runLatest),
      makeLightweightAssistant(runLatest),
    ];
    const latestUser = rows.find((row) => row.item.runId === runLatest)!;
    const cursor = encodeThreadHistoryCursor({
      snapshotSequence: 0,
      sourceThreadId: THREAD,
      sourceItemId: latestUser.sourceItemId,
      position: latestUser.position,
      ordinal: latestUser.item.ordinal,
    });
    const selected = selectTurnFoldCandidateRuns({
      items: rows,
      cursor,
      policy: {
        ...OLDER_THREAD_HISTORY_PAGE_POLICY,
        maxUserTurns: 2,
      },
    });
    expect(selected.map((run) => run.runId)).toEqual([runInPage]);
  });

  it("validates v1 history cursors via Effect Schema while keeping cursors without dt valid", () => {
    const legacyCursor = encodeThreadHistoryCursor({
      snapshotSequence: 5,
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-1"),
      position: 0,
      ordinal: 1,
    });
    expect(decodeThreadHistoryCursor(legacyCursor)).toEqual({
      v: 1,
      seq: 5,
      st: THREAD,
      si: "item-1",
      p: 0,
      o: 1,
    });

    const turnCursor = encodeThreadHistoryCursor({
      snapshotSequence: 5,
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-1"),
      position: 0,
      inclusive: true,
      deferredTurn: true,
    });
    expect(decodeThreadHistoryCursor(turnCursor)).toMatchObject({
      v: 1,
      inclusive: true,
      dt: true,
    });

    const encodeRaw = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    for (const invalid of [
      "",
      "a".repeat(5_000),
      "not-json",
      encodeRaw({ v: 2, seq: 1, st: "t", si: "i", p: 0 }),
      encodeRaw({ v: 1, seq: -1, st: "t", si: "i", p: 0 }),
      encodeRaw({ v: 1, seq: 1, st: "", si: "i", p: 0 }),
      encodeRaw({ v: 1, seq: 1, st: "t", si: "i", p: 0, dt: "yes" }),
      encodeRaw({ v: 1, seq: 1, st: "t", si: "i", p: 0, o: -5 }),
    ]) {
      expect(() => decodeThreadHistoryCursor(invalid)).toThrow("Invalid thread history cursor.");
    }
  });
});
