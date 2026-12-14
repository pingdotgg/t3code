import {
  MessageId,
  NodeId,
  ProviderDriverKind,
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
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  selectDeferredWorkPage,
  selectHistoryPageFromCursor,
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
  it("keeps a long turn's prompt out when it cannot share the budget with the newest row", () => {
    const inRun = (row: OrchestrationV2ProjectedTurnItem, text?: string) =>
      ({
        ...row,
        item: {
          ...row.item,
          runId: RUN,
          ...(text === undefined
            ? {}
            : {
                type: "assistant_message",
                messageId: MessageId.make(`reply-${row.item.ordinal}`),
                text,
                streaming: false,
              }),
        },
      }) as OrchestrationV2ProjectedTurnItem;
    const prompt = inRun(makeTurnStart(0, "user"));
    const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxEncodedBytes: 64_000 };
    const open = (newestBytes: number) =>
      buildBoundedThreadProjection({
        projection: makeProjection([
          inRun(makeRow(5), "Step 5"),
          inRun(makeRow(6), "y".repeat(newestBytes)),
        ]),
        snapshotSequence: 9,
        policy,
        detachedPrompt: { item: prompt.item, hasEarlier: false },
      });
    const opening = (bounded: ReturnType<typeof open>) =>
      bounded.projection.visibleTurnItems[0]?.sourceItemId;

    expect(opening(open(100))).toBe(prompt.sourceItemId);
    const crowded = open(policy.maxEncodedBytes);
    expect(opening(crowded)).not.toBe(prompt.sourceItemId);
    expect(crowded.historyGapCursor).toBeUndefined();
  });

  it("defers completed work above 150 items and keeps conversation and persistent rows", () => {
    const work = Array.from({ length: 151 }, (_, index) => {
      const row = makeRow(index);
      return { ...row, item: { ...row.item, runId: RUN, runStatus: "completed" } };
    });
    expect(deferWorkHistoryRows(work.slice(0, 150))).toHaveLength(150);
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

    const items = humanTurn(THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 100);
    const recent = selectRecentTimelineWindow({ items, snapshotSequence: 1 });
    expect(recent.items).toHaveLength(THREAD_HISTORY_PAGE_POLICY.maxItems);
    const loaded = [...recent.items];
    let cursor = recent.nextCursor;
    for (let pages = 0; cursor !== null; pages += 1) {
      expect(pages).toBeLessThan(items.length);
      const page = selectHistoryPageFromCursor({ items, cursor, snapshotSequence: 1 });
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(
        page.items[0]?.item.type === "user_message"
          ? THREAD_HISTORY_PAGE_POLICY.maxTurnItems
          : THREAD_HISTORY_PAGE_POLICY.maxItems,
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

  it("prunes off-window completed assistant messages from running turns only when opted in", () => {
    const settledWakeRunId = RunId.make("run-settled-wake");
    const activeRunId = RunId.make("run-running");
    const queuedRunId = RunId.make("run-queued");
    const visibleAssistantId = MessageId.make("msg-visible");
    const streamingAssistantId = MessageId.make("msg-streaming");
    const latestAssistantId = MessageId.make("msg-latest");
    const activeUserId = MessageId.make("msg-active-user");
    const steerUserId = MessageId.make("msg-steer-user");
    const queuedUserId = MessageId.make("msg-queued-user");
    const deliveredWakeId = MessageId.make("msg-delivered-wake");
    const activeWakeId = MessageId.make("msg-active-wake");
    const scriptId = MessageId.make("msg-workflow-script");

    const rows: OrchestrationV2ProjectedTurnItem[] = [
      ...Array.from({ length: 10 }, (_, index) => makeRow(index)),
      {
        position: 10,
        visibility: "local",
        sourceThreadId: THREAD,
        sourceItemId: TurnItemId.make("item-visible-assistant"),
        item: {
          id: TurnItemId.make("item-visible-assistant"),
          threadId: THREAD,
          runId: activeRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 11,
          status: "completed",
          title: null,
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
          type: "assistant_message",
          messageId: visibleAssistantId,
          text: "Visible prose",
          streaming: false,
        },
      },
    ];
    let messageOrder = 0;
    const message = (
      id: MessageId,
      role: "user" | "assistant",
      runId: RunId | null,
      extra?: Record<string, unknown>,
    ) => {
      const at = DateTime.add(NOW, { seconds: (messageOrder += 1) });
      return {
        id,
        threadId: THREAD,
        runId,
        nodeId: null,
        role,
        text: `body:${id}`,
        attachments: [],
        streaming: false,
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        createdAt: at,
        updatedAt: at,
        ...extra,
      };
    };

    const offWindowIds = Array.from({ length: 20 }, (_, index) =>
      MessageId.make(`msg-off-window-${index}`),
    );
    const base = makeProjection(rows);
    const full = {
      ...base,
      runs: [
        { id: settledWakeRunId, ordinal: 1, status: "completed", userMessageId: deliveredWakeId },
        { id: activeRunId, ordinal: 2, status: "running", userMessageId: activeUserId },
        { id: queuedRunId, ordinal: 3, status: "queued", userMessageId: queuedUserId },
      ],
      messages: [
        message(deliveredWakeId, "user", settledWakeRunId, {
          delegatedCompletion: { parentRunId: settledWakeRunId, generation: 1, taskIds: [NODE] },
        }),
        message(activeUserId, "user", activeRunId),
        ...offWindowIds.map((id) => message(id, "assistant", activeRunId)),
        message(steerUserId, "user", activeRunId),
        message(visibleAssistantId, "assistant", activeRunId),
        message(streamingAssistantId, "assistant", activeRunId, { streaming: true }),
        message(activeWakeId, "user", activeRunId, {
          delegatedCompletion: { parentRunId: activeRunId, generation: 1, taskIds: [NODE] },
        }),
        message(scriptId, "user", null, { workflowScript: true }),
        message(latestAssistantId, "assistant", activeRunId),
        message(queuedUserId, "user", queuedRunId),
      ],
    } as unknown as typeof base;

    const policy = { maxItems: 2, maxEncodedBytes: 10_000_000 };
    const legacy = buildBoundedThreadProjection({ projection: full, snapshotSequence: 9, policy });
    expect(legacy.projection.messages).toHaveLength(full.messages.length);

    const pruned = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 9,
      policy,
      pruneOffWindowMessages: true,
    });
    expect(pruned.projection.messages.map((entry) => entry.id)).toEqual([
      activeUserId,
      steerUserId,
      visibleAssistantId,
      streamingAssistantId,
      activeWakeId,
      scriptId,
      latestAssistantId,
      queuedUserId,
    ]);
  });

  it("retains pending background task, checkpoint, handoff, and open-request references when pruning", () => {
    const settledBgRunId = RunId.make("run-bg-task");
    const settledCheckpointRunId = RunId.make("run-checkpoint");
    const activeRunId = RunId.make("run-active");
    const bgUserId = MessageId.make("msg-bg-user");
    const bgOlderAssistantId = MessageId.make("msg-bg-older-assistant");
    const bgLatestAssistantId = MessageId.make("msg-bg-latest-assistant");
    const cpUserId = MessageId.make("msg-cp-user");
    const cpLatestAssistantId = MessageId.make("msg-cp-latest-assistant");
    const activeUserId = MessageId.make("msg-active-user");
    const activeDeliveryId = MessageId.make("msg-active-delivery");
    const handoffSummaryId = MessageId.make("msg-handoff-summary");
    const activeOffWindowId = MessageId.make("msg-active-off-window");
    const activeLatestAssistantId = MessageId.make("msg-active-latest");
    const pendingRequestId = RuntimeRequestId.make("req-pending-input");

    const bgCommandRow: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-bg-cmd"),
      item: {
        id: TurnItemId.make("item-bg-cmd"),
        threadId: THREAD,
        runId: settledBgRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "bg_task_1",
          strength: "strong",
        },
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "tail -f server.log",
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
        type: "command_execution",
        input: "tail -f server.log",
        exitCode: 0,
      },
    };
    const pendingQuestionRow: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-pending-question"),
      item: {
        id: TurnItemId.make("item-pending-question"),
        threadId: THREAD,
        runId: activeRunId,
        nodeId: NODE,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: NOW,
        completedAt: null,
        updatedAt: NOW,
        type: "user_input_request",
        requestId: pendingRequestId,
        responseMode: "message",
        questions: [{ id: "q1", header: "Check", question: "Proceed?", options: [] }],
      },
    };
    const rows: OrchestrationV2ProjectedTurnItem[] = [
      bgCommandRow,
      pendingQuestionRow,
      ...Array.from({ length: 10 }, (_, index) => makeRow(index + 3)),
    ];
    let messageOrder = 0;
    const message = (
      id: MessageId,
      role: "user" | "assistant",
      runId: RunId | null,
      extra?: Record<string, unknown>,
    ) => {
      const at = DateTime.add(NOW, { seconds: (messageOrder += 1) });
      return {
        id,
        threadId: THREAD,
        runId,
        nodeId: null,
        role,
        text: `body:${id}`,
        attachments: [],
        streaming: false,
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        createdAt: at,
        updatedAt: at,
        ...extra,
      };
    };

    const base = makeProjection(rows);
    const full = {
      ...base,
      runs: [
        { id: settledBgRunId, ordinal: 1, status: "completed", userMessageId: bgUserId },
        { id: settledCheckpointRunId, ordinal: 2, status: "completed", userMessageId: cpUserId },
        {
          id: activeRunId,
          ordinal: 3,
          status: "running",
          userMessageId: activeUserId,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: activeDeliveryId, taskIds: [NODE] },
          },
        },
      ],
      providerThreads: [
        {
          id: "pt-active",
          pendingBackgroundTasks: [{ kind: "command", taskId: "bg_task_1", runId: settledBgRunId }],
        },
      ],
      checkpoints: [
        {
          id: "cp-settled",
          runId: settledCheckpointRunId,
          appRunOrdinal: 2,
          status: "ready",
          files: [],
        },
      ],
      contextHandoffs: [
        {
          id: "handoff-ready",
          status: "ready",
          summaryMessageId: handoffSummaryId,
          summaryText: "",
        },
      ],
      runtimeRequests: [{ id: pendingRequestId, status: "pending", kind: "user_input" }],
      messages: [
        message(bgUserId, "user", settledBgRunId),
        message(bgOlderAssistantId, "assistant", settledBgRunId),
        message(bgLatestAssistantId, "assistant", settledBgRunId),
        message(cpUserId, "user", settledCheckpointRunId),
        message(cpLatestAssistantId, "assistant", settledCheckpointRunId),
        message(handoffSummaryId, "assistant", null),
        message(activeUserId, "user", activeRunId),
        message(activeDeliveryId, "user", null),
        message(activeOffWindowId, "assistant", activeRunId),
        message(activeLatestAssistantId, "assistant", activeRunId),
      ],
    } as unknown as typeof base;

    const pruned = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 12,
      policy: { maxItems: 3, maxEncodedBytes: 10_000_000 },
      pruneOffWindowMessages: true,
    });
    expect(pruned.projection.messages.map((entry) => entry.id)).toEqual([
      bgUserId,
      bgLatestAssistantId,
      cpUserId,
      cpLatestAssistantId,
      handoffSummaryId,
      activeUserId,
      activeDeliveryId,
      activeLatestAssistantId,
    ]);
    expect(pruned.projection.turnItems.some((item) => item.id === pendingQuestionRow.item.id)).toBe(
      true,
    );
  });

  it("retains the latest assistant message by createdAt even when sorted before an older streaming message", () => {
    const activeRunId = RunId.make("run-active-order");
    const cpRunId = RunId.make("run-cp-tie");
    const activeUserId = MessageId.make("msg-active-user");
    const cpUserId = MessageId.make("msg-cp-user");
    const newerCompletedId = MessageId.make("msg-completed-newer");
    const olderStreamingId = MessageId.make("msg-streaming-older");
    const tieWinnerId = MessageId.make("msg-tie-z");
    const tieLoserId = MessageId.make("msg-tie-a");

    const trimmedAssistantRow: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: THREAD,
      sourceItemId: TurnItemId.make("item-trimmed-assistant"),
      item: {
        id: TurnItemId.make("item-trimmed-assistant"),
        threadId: THREAD,
        runId: activeRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: DateTime.add(NOW, { seconds: 20 }),
        completedAt: DateTime.add(NOW, { seconds: 20 }),
        updatedAt: DateTime.add(NOW, { seconds: 20 }),
        type: "assistant_message",
        messageId: newerCompletedId,
        text: "Newer completed reply",
        streaming: false,
      },
    };
    const rows: OrchestrationV2ProjectedTurnItem[] = [
      trimmedAssistantRow,
      ...Array.from({ length: 6 }, (_, index) => makeRow(index + 2)),
    ];
    const message = (
      id: MessageId,
      role: "user" | "assistant",
      runId: RunId,
      createdAt: DateTime.Utc,
      streaming = false,
    ) => ({
      id,
      threadId: THREAD,
      runId,
      nodeId: null,
      role,
      text: `body:${id}`,
      attachments: [],
      streaming,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: role === "user" ? "web" : "provider",
      createdAt,
      updatedAt: createdAt,
    });

    const base = makeProjection(rows);
    const full = {
      ...base,
      runs: [
        { id: cpRunId, ordinal: 1, status: "completed", userMessageId: cpUserId },
        { id: activeRunId, ordinal: 2, status: "running", userMessageId: activeUserId },
      ],
      checkpoints: [{ id: "cp-tie", runId: cpRunId, appRunOrdinal: 1, status: "ready", files: [] }],
      // Mirrors ProjectionStore.sortMessagesByTurnItemOrder: newerCompletedId (has turn item)
      // comes before olderStreamingId (no turn item), and tieWinnerId comes before tieLoserId.
      messages: [
        message(cpUserId, "user", cpRunId, DateTime.add(NOW, { seconds: 1 })),
        message(activeUserId, "user", activeRunId, DateTime.add(NOW, { seconds: 2 })),
        message(newerCompletedId, "assistant", activeRunId, DateTime.add(NOW, { seconds: 20 })),
        message(
          olderStreamingId,
          "assistant",
          activeRunId,
          DateTime.add(NOW, { seconds: 10 }),
          true,
        ),
        message(tieWinnerId, "assistant", cpRunId, DateTime.add(NOW, { seconds: 5 })),
        message(tieLoserId, "assistant", cpRunId, DateTime.add(NOW, { seconds: 5 })),
      ],
    } as unknown as typeof base;

    const bounded = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 7,
      policy: { maxItems: 3, maxEncodedBytes: 10_000_000 },
      pruneOffWindowMessages: true,
    });
    expect(
      bounded.projection.turnItems.some(
        (item) => "messageId" in item && item.messageId === newerCompletedId,
      ),
    ).toBe(false);
    expect(bounded.projection.messages.map((entry) => entry.id)).toEqual([
      cpUserId,
      activeUserId,
      newerCompletedId,
      olderStreamingId,
      tieWinnerId,
    ]);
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
    const olderAnchor = olderRunFolded.find((row) => row.item.deferredWork !== undefined)!;
    expect(decodeThreadHistoryCursor(olderAnchor.item.deferredWork!.cursor).ds).toBe(true);
    // Expanding an issued ds=true cursor preserves the deferred subagent even across pages.
    const olderExpanded: string[] = [];
    let olderCursor: string | null = olderAnchor.item.deferredWork!.cursor;
    while (olderCursor !== null) {
      const page: SelectTimelinePageResult<(typeof withSubagents)[number]> = selectDeferredWorkPage(
        {
          items: withSubagents,
          cursor: olderCursor,
          throughEntryId: olderAnchor.sourceItemId,
          snapshotSequence: 10,
        },
      );
      olderExpanded.unshift(...page.items.map((row) => String(row.sourceItemId)));
      if (page.nextCursor !== null) {
        expect(decodeThreadHistoryCursor(page.nextCursor).ds).toBe(true);
      }
      olderCursor = page.nextCursor;
    }
    expect(olderExpanded).toHaveLength(olderAnchor.item.deferredWork!.itemCount);
    expect(olderExpanded).toContain("item-81");
    expect(olderExpanded).not.toContain("item-82");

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
        ...THREAD_HISTORY_PAGE_POLICY,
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

  it("rejects dt=true deferred-turn expansion when the anchor row is missing from the slice", () => {
    const workRow = (index: number) => {
      const base = makeRow(index);
      return {
        ...base,
        item: { ...base.item, runId: RUN, runStatus: "completed" as const },
      };
    };
    const anchor = workRow(0);
    const tailChunk = [workRow(50), workRow(51), workRow(52)];
    const turnCursor = encodeThreadHistoryCursor({
      snapshotSequence: 9,
      sourceThreadId: THREAD,
      sourceItemId: tailChunk[2]!.sourceItemId,
      position: 52,
      inclusive: true,
      deferredTurn: true,
    });
    expect(() =>
      selectDeferredWorkPage({
        items: tailChunk,
        cursor: turnCursor,
        throughEntryId: anchor.sourceItemId,
        snapshotSequence: 9,
      }),
    ).toThrow("Invalid thread history cursor.");
  });
});
