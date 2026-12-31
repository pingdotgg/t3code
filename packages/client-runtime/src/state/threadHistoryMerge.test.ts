import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  resolveThreadHistoryPrefetchDistance,
  THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
  THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS,
  THREAD_HISTORY_SETTLE_TIMEOUT_MS,
  transitionThreadHistoryAutoLoad,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadViewport,
} from "./threadHistoryAutoLoad.ts";
import {
  applyHistoryPageMeta,
  applyHistoryRangeMeta,
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  EMPTY_THREAD_HISTORY_META,
  historyGapSeamsByRow,
  MAX_AUTO_CONTINUE_HISTORY_BYTES,
  MAX_AUTO_CONTINUE_HISTORY_ITEMS,
  MAX_AUTO_CONTINUE_HISTORY_PAGES,
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  mergeRestoredHistoryMessagesIntoProjection,
  nextEarlierHistoryContinuationBudget,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";
import { derivePendingThreadRequests } from "./threadRequests.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

function row(index: number) {
  const id = `item-${index}` as never;
  return {
    position: index,
    visibility: "local",
    sourceThreadId: v2ThreadId,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId: v2ThreadId,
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
      output: `out-${index}`,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  } satisfies OrchestrationV2ProjectedTurnItem;
}

describe("threadHistoryMerge", () => {
  it("keeps each seam at its canonical ordinal when rendered rows fold or disappear", () => {
    const visible = [row(10), row(20), row(30)];
    const history = {
      ...EMPTY_THREAD_HISTORY_META,
      gaps: visible.map(({ sourceItemId, item }) => ({
        seamItemId: sourceItemId,
        cursor: sourceItemId,
        ordinal: item.ordinal,
      })),
    };
    const rows = [
      { id: "earlier", endOrdinal: 5 },
      { id: "folded", endOrdinal: 25 },
    ];
    expect([...historyGapSeamsByRow(history.gaps, rows, (row) => row.endOrdinal)]).toEqual([
      ["folded", ["item-10", "item-20"]],
      [null, ["item-30"]],
    ]);
  });

  it("places out-of-order seams and reads each row's end ordinal once", () => {
    const rows = [
      { id: "a", endOrdinal: 5 },
      { id: "b", endOrdinal: undefined },
      { id: "c", endOrdinal: 25 },
    ];
    const seams = [20, 3, 30, 25].map((ordinal) => ({
      seamItemId: `seam-${ordinal}`,
      ordinal,
    }));
    const read: string[] = [];
    const byRow = historyGapSeamsByRow(seams, rows, (row) => {
      read.push(row.id);
      return row.endOrdinal;
    });
    expect([...byRow]).toEqual([
      ["c", ["seam-20", "seam-25"]],
      ["a", ["seam-3"]],
      [null, ["seam-30"]],
    ]);
    expect(read).toEqual(["c", "b", "a"]);
  });

  it("hides a gap inside one run while that run's fold is collapsed", () => {
    const fold = (expanded: boolean) => [
      { id: "prompt", endOrdinal: 10, run: undefined },
      { id: "fold", endOrdinal: 90, run: expanded ? undefined : "run-1" },
    ];
    const seams = [
      { seamItemId: "in-run", ordinal: 50, runId: "run-1" },
      { seamItemId: "jump", ordinal: 60 },
    ];
    const place = (expanded: boolean) => [
      ...historyGapSeamsByRow(
        seams,
        fold(expanded),
        (row) => row.endOrdinal,
        (row) => row.run,
      ),
    ];
    expect(place(false)).toEqual([["fold", ["jump"]]]);
    expect(place(true)).toEqual([["fold", ["in-run", "jump"]]]);
  });

  it("fills activity around partial messages in canonical order and preserves live edits", () => {
    const initial = { ...v2Projection, turnItems: [row(4).item], visibleTurnItems: [row(4)] };
    const preview = [row(1), row(3)];
    const partial = mergeOlderHistoryIntoProjection(initial, preview);
    const updated = { ...row(1), item: { ...row(1).item, title: "newer live title" } };
    const live = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.map((entry) =>
        entry.sourceItemId === updated.sourceItemId ? updated : entry,
      ),
      turnItems: partial.turnItems.map((item) =>
        item.id === updated.item.id ? updated.item : item,
      ),
    };
    const complete = mergeOlderHistoryIntoProjection(live, [row(0), row(1), row(2), row(3)]);
    expect(complete.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
    ]);
    expect(complete.visibleTurnItems[1]?.item).toBe(updated.item);
    expect(complete.visibleTurnItems.map((entry) => entry.position)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(complete.turnItems.map((item) => item.id)).size).toBe(5);
    const anchorItem = {
      ...updated.item,
      deferredWork: { cursor: "work", itemCount: 4, lastOrdinal: 5 },
    };
    const deferred = {
      ...live,
      turnItems: live.turnItems.map((item) => (item.id === anchorItem.id ? anchorItem : item)),
      visibleTurnItems: live.visibleTurnItems.map((entry) =>
        entry.item.id === anchorItem.id ? { ...entry, item: anchorItem } : entry,
      ),
    };
    const loadedWork = mergeOlderHistoryIntoProjection(deferred, [row(1), row(2), row(3)], {
      anchorId: anchorItem.id,
      nextCursor: null,
    });
    expect(loadedWork.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-1",
      "item-2",
      "item-3",
      "item-4",
    ]);
    expect(loadedWork.visibleTurnItems[0]?.item.title).toBe("newer live title");
    expect(loadedWork.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
    const hidden = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.filter(
        (entry) => entry.sourceItemId !== preview[0]!.sourceItemId,
      ),
    };
    const hiddenComplete = mergeOlderHistoryIntoProjection(hidden, [
      row(0),
      row(1),
      row(2),
      row(3),
    ]);
    expect(hiddenComplete.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-2",
      "item-3",
      "item-4",
    ]);
  });

  it("places pages beside gaps by ordinal and tracks what each leaves unloaded", () => {
    const rows = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, offset) => row(first + offset));
    let projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      turnItems: [],
      visibleTurnItems: rows(90, 99),
    };
    let history: ThreadHistoryMeta = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "before-90",
      hasMoreHistory: true,
    };
    const land = (page: Parameters<typeof applyHistoryRangeMeta>[2], requestCursor: string) => {
      history = applyHistoryRangeMeta(history, projection.visibleTurnItems, page, requestCursor);
      projection = mergeOlderHistoryIntoProjection(projection, page.items, undefined, true);
      return projection.visibleTurnItems.map((entry) => entry.item.ordinal - 1);
    };
    const page = (first: number, last: number, detached?: true) => ({
      items: rows(first, last),
      nextCursor: first === 0 ? null : `before-${first}`,
      hasMoreHistory: first > 0,
      ...(detached ? { detached } : {}),
    });

    // A jump far back: the page around the target, and a gap down to the rows held.
    expect(land(page(10, 19, true), "before-90")).toEqual([
      ...rows(10, 19).map((entry) => entry.position),
      ...rows(90, 99).map((entry) => entry.position),
    ]);
    expect(history).toMatchObject({
      historyCursor: "before-10",
      hasMoreHistory: true,
      gaps: [{ cursor: "before-90", seamItemId: "item-90", afterOrdinal: 20, ordinal: 91 }],
    });

    // A second jump inside that gap splits it in two.
    land(page(50, 59, true), "before-90");
    expect(history.gaps).toEqual([
      { cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 20 },
      { cursor: "before-90", seamItemId: "item-90", afterOrdinal: 60, ordinal: 91 },
    ]);

    // Filling the lower gap moves its seam up, then closes it once a page reaches held rows.
    land(page(70, 89), "before-90");
    expect(history.gaps).toEqual([
      { cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 20 },
      { cursor: "before-70", seamItemId: "item-70", ordinal: 71, afterOrdinal: 60 },
    ]);
    land(page(58, 69), "before-70");
    expect(history.gaps).toEqual([
      { cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 20 },
    ]);

    // A fill that runs past the stretch above it closes that gap and loads on above it.
    const filled = land(page(5, 49), "before-50");
    expect(filled).toEqual(rows(5, 99).map((entry) => entry.position));
    expect(history.gaps).toBeUndefined();
    expect(history).toMatchObject({ historyCursor: "before-5", hasMoreHistory: true });

    // The stop request a page carries from outside its range says nothing of where it starts.
    const request = { ...row(2), item: { ...row(2).item, type: "run_interrupt_request" } };
    projection = { ...projection, visibleTurnItems: rows(90, 99) };
    history = { ...EMPTY_THREAD_HISTORY_META, historyCursor: "before-90", hasMoreHistory: true };
    land({ ...page(40, 49, true), items: [request as never, ...rows(40, 49)] }, "before-90");
    expect(history).toMatchObject({
      historyCursor: "before-40",
      gaps: [{ cursor: "before-90", seamItemId: "item-90", afterOrdinal: 50, ordinal: 91 }],
    });
  });

  it("places a gap's pages in a run fork whose inherited rows share its ordinals", () => {
    const rows = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, offset) => row(first + offset));
    const inherited = (first: number, last: number) =>
      rows(first, last).map((entry) => ({
        ...entry,
        visibility: "inherited" as const,
        sourceThreadId: "fork-source" as never,
      }));
    let projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      turnItems: [],
      visibleTurnItems: [row(0), ...rows(50, 59)],
    };
    let history: ThreadHistoryMeta = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "before-prompt",
      hasMoreHistory: true,
      gaps: [{ cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 1 }],
    };
    const order = () =>
      projection.visibleTurnItems.map((entry) => `${entry.visibility}:${entry.sourceItemId}`);
    const expected = (...parts: ReadonlyArray<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>) =>
      parts.flat().map((entry) => `${entry.visibility}:${entry.sourceItemId}`);

    // The parent's rows load above the prompt, with ordinals inside the gap's range.
    const parent = {
      items: inherited(40, 45),
      nextCursor: "before-parent-40",
      hasMoreHistory: true,
    };
    history = applyHistoryPageMeta(history, parent);
    projection = mergeOlderHistoryIntoProjection(projection, parent.items);

    const land = (page: Parameters<typeof applyHistoryRangeMeta>[2], requestCursor: string) => {
      history = applyHistoryRangeMeta(history, projection.visibleTurnItems, page, requestCursor);
      projection = mergeOlderHistoryIntoProjection(projection, page.items, undefined, true);
    };
    land({ items: rows(20, 49), nextCursor: "before-20", hasMoreHistory: true }, "before-50");
    expect(order()).toEqual(expected(inherited(40, 45), [row(0)], rows(20, 59)));
    expect(history).toMatchObject({
      historyCursor: "before-parent-40",
      hasMoreHistory: true,
      gaps: [{ cursor: "before-20", seamItemId: "item-20", ordinal: 21, afterOrdinal: 1 }],
    });
    const feed = projection.visibleTurnItems.map((entry) => ({
      id: `${entry.visibility}:${entry.sourceItemId}`,
      ordinal: entry.item.ordinal,
    }));
    expect([...historyGapSeamsByRow(history.gaps, feed, (entry) => entry.ordinal)]).toEqual([
      ["local:item-20", ["item-20"]],
    ]);

    // The last page of the gap runs on past the prompt into the parent's rows.
    land(
      {
        items: [...inherited(38, 45), ...rows(0, 19)],
        nextCursor: "before-parent-38",
        hasMoreHistory: true,
      },
      "before-20",
    );
    expect(order()).toEqual(expected(inherited(38, 45), rows(0, 59)));
    expect(history.gaps).toBeUndefined();
    expect(history).toMatchObject({ historyCursor: "before-parent-40", hasMoreHistory: true });
  });

  it("prepends older rows and dedupes by source identity", () => {
    const recent = [row(2), row(3)];
    const projection = {
      ...v2Projection,
      turnItems: recent.map((entry) => entry.item),
      visibleTurnItems: recent.map((entry, position) => ({ ...entry, position })),
    };
    const older = [row(0), row(1), row(2)];
    const merged = mergeOlderHistoryIntoProjection(projection, older);
    expect(merged.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
    ]);
    expect(merged.visibleTurnItems.map((entry) => entry.position)).toEqual([0, 1, 2, 3]);
    expect(merged.turnItems.map((item) => item.id)).toEqual([
      "item-2",
      "item-3",
      "item-0",
      "item-1",
    ]);
  });

  it("adds older subagent records and keeps the newer record of one already held", () => {
    const subagent = (id: string, model: string) =>
      ({ id, model, status: "completed" }) as unknown as OrchestrationV2Subagent;
    const live = subagent("agent-live", "claude-sonnet-live");
    const projection = { ...v2Projection, subagents: [live] };
    const merged = mergeOlderSubagentsIntoProjection(projection, [
      subagent("agent-old", "claude-haiku-4-5-20251001"),
      subagent("agent-live", "claude-sonnet-stale"),
    ]);
    expect(merged.subagents.map((agent) => [agent.id, agent.model])).toEqual([
      ["agent-old", "claude-haiku-4-5-20251001"],
      ["agent-live", "claude-sonnet-live"],
    ]);
    expect(mergeOlderSubagentsIntoProjection(projection, undefined)).toBe(projection);
  });

  it("fills inherited activity without confusing identical item IDs from different source threads", () => {
    const inherited = (index: number) => ({
      ...row(index),
      visibility: "inherited" as const,
      sourceThreadId: "fork-source" as never,
    });
    const local = row(1);
    const preview = { ...inherited(1), item: { ...row(1).item, title: "newer inherited title" } };
    const projection = {
      ...v2Projection,
      turnItems: [local.item],
      visibleTurnItems: [preview, local],
    };
    const merged = mergeOlderHistoryIntoProjection(projection, [inherited(0), inherited(1)]);
    expect(
      merged.visibleTurnItems.map((entry) => [entry.sourceThreadId, entry.sourceItemId]),
    ).toEqual([
      ["fork-source", "item-0"],
      ["fork-source", "item-1"],
      [v2ThreadId, "item-1"],
    ]);
    expect(merged.visibleTurnItems[1]?.item).toBe(preview.item);
    expect(merged.turnItems).toEqual([local.item]);
    expect(mergeOlderHistoryIntoProjection(merged, [inherited(0), inherited(1)])).toBe(merged);
  });

  it("retains merged older rows when a live turn-item update arrives", () => {
    const recent = [row(2), row(3)];
    const projection = {
      ...v2Projection,
      turnItems: recent.map((entry) => entry.item),
      visibleTurnItems: recent.map((entry, position) => ({ ...entry, position })),
    };
    const merged = mergeOlderHistoryIntoProjection(projection, [row(0), row(1)]);
    const liveItem = {
      ...row(3).item,
      output: "streamed",
    };
    const next = applyOrchestrationV2ProjectionEvent(merged, {
      id: "event-live-item" as never,
      type: "turn-item.updated",
      threadId: v2ThreadId,
      occurredAt: NOW,
      payload: liveItem,
    } as never);
    expect(next?.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
    ]);
    expect(next?.visibleTurnItems[3]?.item).toEqual(liveItem);
  });

  // regression: #25806 a pending question card retained outside the window shows when paged in
  it.each(["completed", "rolled_back"] as const)(
    "keeps a pending question actionable when paging a %s run",
    (status) => {
      const recent = row(5);
      const runId = "question-run" as never;
      const nodeId = "question-node" as never;
      const card = {
        id: "item-question" as never,
        type: "user_input_request" as const,
        threadId: v2ThreadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        requestId: "request-question" as never,
        responseMode: "message" as const,
        questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
        startedAt: NOW,
        completedAt: null,
        updatedAt: NOW,
      };
      const coldOpen = {
        ...v2Projection,
        runs: [
          {
            id: runId,
            threadId: v2ThreadId,
            ordinal: 1,
            providerInstanceId: v2Projection.thread.providerInstanceId,
            modelSelection: v2Projection.thread.modelSelection,
            providerThreadId: null,
            userMessageId: "question-message" as never,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: NOW,
            checkpointId: null,
            contextHandoffId: null,
          },
        ],
        runtimeRequests: [
          {
            id: card.requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: NOW,
            resolvedAt: null,
          },
        ],
        turnItems: [card, recent.item],
        visibleTurnItems: [{ ...recent, position: 0 }],
      };

      // A row of the run that was never in the window, such as one paged in after a rollback.
      const ran = { ...row(1), item: { ...row(1).item, runId } };
      const merged = mergeOlderHistoryIntoProjection(coldOpen, [
        { ...row(0), position: 0 },
        ran,
        {
          position: 1,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: card.id,
          item: card,
        },
      ]);

      expect(merged.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual(
        status === "rolled_back"
          ? ["item-0", "item-5"]
          : ["item-0", "item-1", "item-question", "item-5"],
      );
      expect(merged.turnItems).toContain(card);
      const pending = derivePendingThreadRequests(merged).userInputs;
      expect(pending).toEqual(derivePendingThreadRequests(coldOpen).userInputs);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        requestId: card.requestId,
        dismissible: true,
        questions: card.questions.map((question) => ({ ...question, multiSelect: false })),
      });
    },
  );

  it("keeps paging across notifications and agent turns when hasEarlierUserMessage is set, within per-click bounds", () => {
    const notification = {
      ...row(1),
      item: {
        ...row(1).item,
        type: "notification" as const,
        source: { kind: "monitor" as const },
        outcome: "completed" as const,
        summary: "Checks finished",
      },
    };
    const next = nextEarlierHistoryContinuationBudget(
      {
        items: [notification],
        hasMoreHistory: true,
        hasEarlierUserMessage: true,
      },
      EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
    );
    expect(next).toEqual({
      pages: 1,
      items: 1,
      bytes: JSON.stringify([notification]).length,
    });
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
          hasEarlierUserMessage: true,
        },
        { pages: MAX_AUTO_CONTINUE_HISTORY_PAGES - 2, items: 1, bytes: 1 },
      ),
    ).not.toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
          hasEarlierUserMessage: true,
        },
        { pages: MAX_AUTO_CONTINUE_HISTORY_PAGES - 1, items: 1, bytes: 1 },
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
          hasEarlierUserMessage: true,
        },
        { pages: 1, items: MAX_AUTO_CONTINUE_HISTORY_ITEMS - 2, bytes: 1 },
      ),
    ).not.toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
          hasEarlierUserMessage: true,
        },
        { pages: 1, items: MAX_AUTO_CONTINUE_HISTORY_ITEMS - 1, bytes: 1 },
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
          hasEarlierUserMessage: true,
        },
        { pages: 1, items: 1, bytes: MAX_AUTO_CONTINUE_HISTORY_BYTES - 1 },
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [notification],
          hasMoreHistory: true,
        },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [row(1)],
          hasMoreHistory: true,
        },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).not.toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [row(1)],
          hasMoreHistory: true,
          detached: true,
          hasEarlierUserMessage: true,
        },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        {
          items: [row(1)],
          hasMoreHistory: false,
          hasEarlierUserMessage: true,
        },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
  });

  it("restores pruned backing messages from history pages without clobbering retained pending-task or workflow references", () => {
    const bgRunId = "run-bg-task" as never;
    const activeRunId = "run-active" as never;
    const promptId = "msg-prompt" as never;
    const bgAssistantId = "msg-bg-assistant" as never;
    const delegatedId = "msg-delegated" as never;
    const early1Id = "msg-early-1" as never;
    const early2Id = "msg-early-2" as never;
    const latestAssistantId = "msg-latest" as never;
    const t0 = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
    const t2 = DateTime.makeUnsafe("2026-06-20T00:00:02.000Z");
    const t3 = DateTime.makeUnsafe("2026-06-20T00:00:03.000Z");
    const t4 = DateTime.makeUnsafe("2026-06-20T00:00:04.000Z");
    const t5 = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");

    const retainedMessages = [
      {
        id: promptId,
        threadId: v2ThreadId,
        runId: bgRunId,
        nodeId: null,
        role: "user" as const,
        text: "Start background task",
        attachments: [],
        streaming: false,
        workflowScript: true,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: t0,
        updatedAt: t0,
      },
      {
        id: bgAssistantId,
        threadId: v2ThreadId,
        runId: bgRunId,
        nodeId: null,
        role: "assistant" as const,
        text: "Running bg_task_1",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: delegatedId,
        threadId: v2ThreadId,
        runId: activeRunId,
        nodeId: null,
        role: "user" as const,
        text: "Subagent done",
        attachments: [],
        streaming: false,
        delegatedCompletion: { parentRunId: bgRunId, generation: 1, taskIds: ["task-1" as never] },
        createdBy: "system" as const,
        creationSource: "server" as const,
        createdAt: t2,
        updatedAt: t2,
      },
      {
        id: latestAssistantId,
        threadId: v2ThreadId,
        runId: activeRunId,
        nodeId: null,
        role: "assistant" as const,
        text: "Latest progress",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: t5,
        updatedAt: t5,
      },
    ];
    const recentRow = row(10);
    const coldSnapshot: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        {
          id: bgRunId,
          threadId: v2ThreadId,
          ordinal: 1,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          modelSelection: v2Projection.thread.modelSelection,
          providerThreadId: null,
          userMessageId: promptId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: t0,
          startedAt: t0,
          completedAt: t1,
          checkpointId: null,
          contextHandoffId: null,
        },
        {
          id: activeRunId,
          threadId: v2ThreadId,
          ordinal: 2,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          modelSelection: v2Projection.thread.modelSelection,
          providerThreadId: null,
          userMessageId: delegatedId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: t2,
          startedAt: t2,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      providerThreads: [
        {
          id: "pt-active" as never,
          driver: "claudeAgent" as never,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          providerSessionId: null,
          appThreadId: v2ThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [{ kind: "command", taskId: "bg_task_1", runId: bgRunId }],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: t0,
          updatedAt: t5,
        },
      ],
      messages: retainedMessages,
      turnItems: [recentRow.item],
      visibleTurnItems: [{ ...recentRow, position: 0 }],
    };

    const bgCmdRow: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: v2ThreadId,
      sourceItemId: "item-bg-cmd" as never,
      item: {
        id: "item-bg-cmd" as never,
        type: "command_execution",
        threadId: v2ThreadId,
        runId: bgRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: {
          driver: "claudeAgent" as never,
          nativeId: "bg_task_1",
          strength: "strong",
        },
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "tail -f dev.log",
        input: "tail -f dev.log",
        exitCode: 0,
        startedAt: t1,
        completedAt: t1,
        updatedAt: t1,
      },
    };
    const delegatedRow: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: v2ThreadId,
      sourceItemId: "item-delegated" as never,
      item: {
        id: "item-delegated" as never,
        type: "user_message",
        threadId: v2ThreadId,
        runId: activeRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        createdBy: "system",
        creationSource: "server",
        messageId: delegatedId,
        inputIntent: "turn_start",
        text: "Subagent done",
        attachments: [],
        startedAt: t2,
        completedAt: t2,
        updatedAt: t2,
      },
    };
    const earlyAssistantRow = (
      ordinal: number,
      id: typeof early1Id,
      text: string,
      at: DateTime.Utc,
    ): OrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: v2ThreadId,
      sourceItemId: `item-${id}` as never,
      item: {
        id: `item-${id}` as never,
        type: "assistant_message",
        threadId: v2ThreadId,
        runId: activeRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        messageId: id,
        text,
        streaming: false,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      },
    });

    // Work-only page keeps projection.messages referentially identical while preserving bg_task_1 ref.
    const withBgCmd = mergeOlderHistoryIntoProjection(coldSnapshot, [bgCmdRow]);
    expect(withBgCmd.messages).toBe(coldSnapshot.messages);
    expect(mergeRestoredHistoryMessagesIntoProjection(withBgCmd, [bgCmdRow])).toBe(withBgCmd);
    expect(
      withBgCmd.turnItems.find((item) => item.id === bgCmdRow.item.id)?.nativeItemRef?.nativeId,
    ).toBe("bg_task_1");

    // mergeOlderHistoryIntoProjection stays focused on turnItems/visibleTurnItems so real
    // page.messages merges can run before derived fallback restoration from page.items.
    const olderPage = [
      bgCmdRow,
      delegatedRow,
      earlyAssistantRow(3, early1Id, "Early step 1", t3),
      earlyAssistantRow(4, early2Id, "Early step 2", t4),
    ];
    const mergedItems = mergeOlderHistoryIntoProjection(withBgCmd, olderPage);
    expect(mergedItems.messages).toBe(withBgCmd.messages);

    // Simulate a returned authoritative page.messages record for early1Id merged before fallback
    // restoration, proving strict precedence: live messages -> returned records -> inferred fallback.
    const authoritativeEarly1: OrchestrationV2ConversationMessage = {
      id: early1Id,
      threadId: v2ThreadId,
      runId: activeRunId,
      nodeId: null,
      role: "assistant",
      text: "Authoritative early step 1",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: t3,
      updatedAt: t3,
    };
    const withReturnedRecords: OrchestrationV2ThreadProjection = {
      ...mergedItems,
      messages: [
        ...mergedItems.messages.slice(0, 3),
        authoritativeEarly1,
        ...mergedItems.messages.slice(3),
      ],
    };

    const merged = mergeRestoredHistoryMessagesIntoProjection(withReturnedRecords, olderPage);
    expect(merged.messages.map((message) => message.id)).toEqual([
      promptId,
      bgAssistantId,
      delegatedId,
      early1Id,
      early2Id,
      latestAssistantId,
    ]);
    expect(merged.messages.find((m) => m.id === delegatedId)).toBe(retainedMessages[2]);
    expect(merged.messages.find((m) => m.id === promptId)?.workflowScript).toBe(true);
    expect(merged.messages.find((m) => m.id === early1Id)).toBe(authoritativeEarly1);
    expect(merged.messages.find((m) => m.id === early2Id)?.text).toBe("Early step 2");
    expect(merged.providerThreads[0]?.pendingBackgroundTasks).toEqual([
      { kind: "command", taskId: "bg_task_1", runId: bgRunId },
    ]);
    expect(mergeOlderHistoryIntoProjection(merged, olderPage)).toBe(merged);
    expect(mergeRestoredHistoryMessagesIntoProjection(merged, olderPage)).toBe(merged);
  });

  it("skips rolled-back runs and orders restored messages ahead of queued prompts while keeping workflowScript first", () => {
    const makeMessage = (
      id: string,
      role: "user" | "assistant",
      text: string,
      seconds: number,
      runId: string,
    ): OrchestrationV2ConversationMessage => ({
      id: id as never,
      threadId: v2ThreadId,
      runId: runId as never,
      nodeId: `node-${runId}` as never,
      role,
      text,
      attachments: [],
      streaming: false,
      createdBy: role === "user" ? "user" : "agent",
      creationSource: role === "user" ? "web" : "provider",
      createdAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
      updatedAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
    });
    const makeMessageRow = (
      ordinal: number,
      id: string,
      messageId: string,
      role: "user" | "assistant",
      text: string,
      seconds: number,
      runId: string,
      options?: { readonly textOmitted?: true; readonly inherited?: true },
    ): OrchestrationV2ProjectedTurnItem => {
      const at = DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`);
      return {
        position: ordinal,
        visibility: options?.inherited ? "inherited" : "local",
        sourceThreadId: options?.inherited ? ("fork-source" as never) : v2ThreadId,
        sourceItemId: id as never,
        item:
          role === "user"
            ? {
                ...row(ordinal).item,
                id: id as never,
                runId: runId as never,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                inputIntent: "turn_start",
                messageId: messageId as never,
                text,
                ...(options?.textOmitted ? { textOmitted: true as const } : {}),
                attachments: [],
                ordinal,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              }
            : {
                ...row(ordinal).item,
                id: id as never,
                runId: runId as never,
                type: "assistant_message",
                messageId: messageId as never,
                text,
                ...(options?.textOmitted ? { textOmitted: true as const } : {}),
                streaming: false,
                ordinal,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
      };
    };

    const workflowMsg: OrchestrationV2ConversationMessage = {
      ...makeMessage("msg-workflow", "user", "Workflow script", 1, "run-0"),
      workflowScript: true,
    };
    const u1Row = makeMessageRow(10, "item-u1", "msg-u1", "user", "First prompt", 10, "run-1");
    const u1Msg = makeMessage("msg-u1", "user", "First prompt (live)", 10, "run-1");
    const u2Row = makeMessageRow(
      30,
      "item-u2",
      "msg-u2",
      "user",
      "Older detached prompt",
      30,
      "run-2",
    );
    const a2Row = makeMessageRow(
      31,
      "item-a2",
      "msg-a2",
      "assistant",
      "Later assistant from run-2",
      55,
      "run-2",
    );
    const rolledBackRow = makeMessageRow(
      32,
      "item-rb",
      "msg-rb",
      "assistant",
      "Rolled-back output",
      32,
      "run-rolled-back",
    );
    const omittedRow = makeMessageRow(
      33,
      "item-omitted",
      "msg-omitted",
      "assistant",
      "",
      33,
      "run-2",
      { textOmitted: true },
    );
    const inheritedRow = makeMessageRow(
      5,
      "item-inherited",
      "msg-inherited",
      "assistant",
      "From fork parent",
      5,
      "run-parent",
      { inherited: true },
    );
    const queuedMsg = makeMessage("msg-queued", "user", "Queued follow-up", 40, "run-queued");

    const projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        {
          id: "run-rolled-back" as never,
          threadId: v2ThreadId,
          ordinal: 3,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "msg-u2" as never,
          rootNodeId: "node-rb" as never,
          activeAttemptId: null,
          status: "rolled_back",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          checkpointId: null,
          contextHandoffId: null,
        },
        {
          id: "run-queued" as never,
          threadId: v2ThreadId,
          ordinal: 4,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: queuedMsg.id,
          rootNodeId: "node-run-queued" as never,
          activeAttemptId: null,
          status: "queued",
          requestedAt: queuedMsg.createdAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      messages: [workflowMsg, u1Msg, queuedMsg],
      turnItems: [u1Row.item],
      visibleTurnItems: [u1Row],
    };

    expect(
      mergeRestoredHistoryMessagesIntoProjection(projection, [
        rolledBackRow,
        omittedRow,
        inheritedRow,
        u1Row,
      ]),
    ).toBe(projection);

    const page = [inheritedRow, a2Row, rolledBackRow, omittedRow, u2Row, u1Row];
    const withItems = mergeOlderHistoryIntoProjection(projection, page, undefined, true);
    const merged = mergeRestoredHistoryMessagesIntoProjection(withItems, page);
    expect(merged.messages.map((message) => String(message.id))).toEqual([
      "msg-workflow",
      "msg-u1",
      "msg-u2",
      "msg-a2",
      "msg-queued",
    ]);
    expect(merged.messages[1]).toBe(u1Msg);
    expect(merged.messages.findLast((message) => message.role === "user")?.id).toBe(queuedMsg.id);

    // Even when runs[] omits the queued run and timestamps tie, older restored prompts stay ahead.
    const sameTimestampNoRuns: OrchestrationV2ThreadProjection = {
      ...projection,
      runs: [],
      messages: [
        { ...workflowMsg, createdAt: u2Row.item.updatedAt, updatedAt: u2Row.item.updatedAt },
        u1Msg,
        { ...queuedMsg, createdAt: u2Row.item.updatedAt, updatedAt: u2Row.item.updatedAt },
      ],
    };
    const mergedTied = mergeRestoredHistoryMessagesIntoProjection(
      mergeOlderHistoryIntoProjection(sameTimestampNoRuns, [u2Row], undefined, true),
      [u2Row],
    );
    expect(mergedTied.messages.map((message) => String(message.id))).toEqual([
      "msg-workflow",
      "msg-u1",
      "msg-u2",
      "msg-queued",
    ]);
  });

  it("linearly merges 1,000 existing and 1,000 restored messages in exact ordinal order", () => {
    const baseMs = DateTime.toEpochMillis(NOW);
    const makeTimestamp = (offsetMs: number) => DateTime.makeUnsafe(baseMs + offsetMs);
    const runId = "run-large" as never;
    const queuedRunId = "run-queued-large" as never;
    const workflowMsg: OrchestrationV2ConversationMessage = {
      id: "msg-workflow" as never,
      threadId: v2ThreadId,
      runId: "run-wf" as never,
      nodeId: null,
      role: "user",
      text: "Workflow start",
      attachments: [],
      streaming: false,
      workflowScript: true,
      createdBy: "user",
      creationSource: "web",
      createdAt: makeTimestamp(0),
      updatedAt: makeTimestamp(0),
    };
    const queuedMsg: OrchestrationV2ConversationMessage = {
      id: "msg-queued" as never,
      threadId: v2ThreadId,
      runId: queuedRunId,
      nodeId: null,
      role: "user",
      text: "Queued end",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: makeTimestamp(500),
      updatedAt: makeTimestamp(500),
    };

    const existingMessages: OrchestrationV2ConversationMessage[] = [workflowMsg];
    const existingRows: OrchestrationV2ProjectedTurnItem[] = [];
    const olderRows: OrchestrationV2ProjectedTurnItem[] = [];

    for (let ordinal = 1; ordinal <= 2_000; ordinal += 1) {
      const at = makeTimestamp(ordinal * 10);
      const id = `msg-${String(ordinal).padStart(4, "0")}` as never;
      const itemRow: OrchestrationV2ProjectedTurnItem = {
        position: ordinal,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: `item-${ordinal}` as never,
        item: {
          ...row(ordinal).item,
          id: `item-${ordinal}` as never,
          runId,
          type: "assistant_message",
          messageId: id,
          text: `Step ${ordinal}`,
          streaming: false,
          ordinal,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      };
      if (ordinal % 2 === 0) {
        existingRows.push(itemRow);
        existingMessages.push({
          id,
          threadId: v2ThreadId,
          runId,
          nodeId: null,
          role: "assistant",
          text: `Live ${ordinal}`,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: at,
          updatedAt: at,
        });
      } else {
        olderRows.push(itemRow);
      }
    }
    existingMessages.push(queuedMsg);

    // Feed restored rows in reverse order plus duplicates of existing messages to exercise sorting/deduping.
    const pageRows = [...olderRows].reverse().concat(existingRows.slice(0, 50));
    const projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        {
          id: queuedRunId,
          threadId: v2ThreadId,
          ordinal: 2,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          modelSelection: v2Projection.thread.modelSelection,
          providerThreadId: null,
          userMessageId: queuedMsg.id,
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: queuedMsg.createdAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      messages: existingMessages,
      turnItems: existingRows.map((entry) => entry.item),
      visibleTurnItems: existingRows,
    };

    const withItems = mergeOlderHistoryIntoProjection(projection, pageRows, undefined, true);
    const merged = mergeRestoredHistoryMessagesIntoProjection(withItems, pageRows);

    expect(merged.messages).toHaveLength(2_002);
    expect(merged.messages[0]).toBe(workflowMsg);
    expect(merged.messages[2_001]).toBe(queuedMsg);
    for (let ordinal = 1; ordinal <= 2_000; ordinal += 1) {
      const msg = merged.messages[ordinal]!;
      expect(msg.id).toBe(`msg-${String(ordinal).padStart(4, "0")}`);
      if (ordinal % 2 === 0) {
        expect(msg.text).toBe(`Live ${ordinal}`);
        expect(msg).toBe(existingMessages[ordinal / 2]);
      } else {
        expect(msg.text).toBe(`Step ${ordinal}`);
      }
    }
    expect(mergeRestoredHistoryMessagesIntoProjection(merged, pageRows)).toBe(merged);
  });

  it("merges deferred assistant messages in turn-item ordinal order while preserving held records", () => {
    const makeMessage = (
      id: string,
      role: "user" | "assistant",
      text: string,
      seconds: number,
    ): OrchestrationV2ConversationMessage => ({
      id: id as never,
      threadId: v2ThreadId,
      runId: "run-1" as never,
      nodeId: "node-1" as never,
      role,
      text,
      attachments: [],
      streaming: false,
      createdAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
      updatedAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
      createdBy: role === "user" ? "user" : "agent",
      creationSource: "web",
    });
    const makeMessageRow = (
      ordinal: number,
      id: string,
      messageId: string,
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: v2ThreadId,
      sourceItemId: id as never,
      item:
        role === "user"
          ? {
              ...row(ordinal).item,
              id: id as never,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              messageId: messageId as never,
              text,
              attachments: [],
              ordinal,
            }
          : {
              ...row(ordinal).item,
              id: id as never,
              type: "assistant_message",
              messageId: messageId as never,
              text,
              streaming: false,
              ordinal,
            },
    });

    const userRow = makeMessageRow(1, "item-user", "msg-user", "user", "Do the refactor");
    const anchorBase = row(1);
    const anchorRow: OrchestrationV2ProjectedTurnItem = {
      ...anchorBase,
      sourceItemId: "item-work-1" as never,
      item: {
        ...anchorBase.item,
        id: "item-work-1" as never,
        ordinal: 2,
        deferredWork: { cursor: "work-v2", itemCount: 3, lastOrdinal: 4, deferredTurn: true },
      },
    };
    const midAssistantRow = makeMessageRow(
      3,
      "item-mid-1",
      "msg-mid-1",
      "assistant",
      "Checking files...",
    );
    const midAssistantRow2 = makeMessageRow(
      4,
      "item-mid-2",
      "msg-mid-2",
      "assistant",
      "Running checks...",
    );
    const finalAssistantRow = makeMessageRow(
      5,
      "item-final",
      "msg-final",
      "assistant",
      "All done.",
    );

    const userMsg = makeMessage("msg-user", "user", "Do the refactor", 1);
    const finalMsg = makeMessage("msg-final", "assistant", "All done (held).", 5);
    const midMsg1 = makeMessage("msg-mid-1", "assistant", "Checking files...", 3);
    const midMsg2 = makeMessage("msg-mid-2", "assistant", "Running checks...", 4);

    const initial: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      messages: [userMsg, finalMsg],
      turnItems: [userRow.item, anchorRow.item, finalAssistantRow.item],
      visibleTurnItems: [userRow, anchorRow, finalAssistantRow],
    };

    expect(mergeOlderMessagesIntoProjection(initial, undefined)).toBe(initial);
    expect(mergeOlderMessagesIntoProjection(initial, [])).toBe(initial);
    expect(mergeOlderMessagesIntoProjection(initial, [finalMsg])).toBe(initial);

    // A downgraded server's non-deferred work page must not clear a deferred-turn anchor
    // (whether marked via deferredWork.deferredTurn or a checkpoint-only cursor with dt=true).
    expect(
      mergeOlderHistoryIntoProjection(initial, [anchorRow], {
        anchorId: anchorRow.sourceItemId,
        nextCursor: null,
      }),
    ).toBe(initial);
    const dtCursorOnlyAnchor: OrchestrationV2ProjectedTurnItem = {
      ...anchorRow,
      item: {
        ...anchorRow.item,
        deferredWork: {
          cursor: Buffer.from(JSON.stringify({ v: 1, dt: true }), "utf8").toString("base64url"),
          itemCount: 3,
          lastOrdinal: 4,
        },
      },
    };
    const dtCursorOnlyInitial: OrchestrationV2ThreadProjection = {
      ...initial,
      turnItems: [userRow.item, dtCursorOnlyAnchor.item, finalAssistantRow.item],
      visibleTurnItems: [userRow, dtCursorOnlyAnchor, finalAssistantRow],
    };
    expect(
      mergeOlderHistoryIntoProjection(dtCursorOnlyInitial, [dtCursorOnlyAnchor], {
        anchorId: dtCursorOnlyAnchor.sourceItemId,
        nextCursor: null,
      }),
    ).toBe(dtCursorOnlyInitial);

    const expandedItems = mergeOlderHistoryIntoProjection(
      initial,
      [anchorRow, midAssistantRow, midAssistantRow2],
      { anchorId: anchorRow.sourceItemId, nextCursor: null, deferredTurn: true },
    );
    const expanded = mergeOlderMessagesIntoProjection(expandedItems, [
      midMsg2,
      makeMessage("msg-final", "assistant", "Stale duplicate", 5),
      midMsg1,
      midMsg1,
    ]);

    expect(expanded.messages.map((message) => String(message.id))).toEqual([
      "msg-user",
      "msg-mid-1",
      "msg-mid-2",
      "msg-final",
    ]);
    expect(expanded.messages[3]?.text).toBe("All done (held).");
    expect(expanded.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual([
      "item-user",
      "item-work-1",
      "item-mid-1",
      "item-mid-2",
      "item-final",
    ]);
    expect(expanded.visibleTurnItems[1]?.item.deferredWork).toBeUndefined();

    // Messages from a rolled-back run are dropped if a history page raced with rollback.
    const rolledBackProjection: OrchestrationV2ThreadProjection = {
      ...initial,
      runs: [
        {
          id: "run-rolled-back" as never,
          threadId: v2ThreadId,
          ordinal: 2,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "msg-user" as never,
          rootNodeId: "node-rb" as never,
          activeAttemptId: null,
          status: "rolled_back",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
    };
    const rolledBackMsg: OrchestrationV2ConversationMessage = {
      ...makeMessage("msg-rolled-back", "assistant", "Should stay hidden", 6),
      runId: "run-rolled-back" as never,
    };
    const afterRollbackMerge = mergeOlderMessagesIntoProjection(rolledBackProjection, [
      rolledBackMsg,
    ]);
    expect(afterRollbackMerge).toBe(rolledBackProjection);
    expect(afterRollbackMerge.messages.some((message) => message.id === rolledBackMsg.id)).toBe(
      false,
    );
  });

  it("places older detached-page prompts before a held queued prompt with no visible row", () => {
    const makeMessage = (
      id: string,
      text: string,
      seconds: number,
      runId: string,
    ): OrchestrationV2ConversationMessage => ({
      id: id as never,
      threadId: v2ThreadId,
      runId: runId as never,
      nodeId: `node-${runId}` as never,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
      updatedAt: DateTime.makeUnsafe(`2026-06-20T00:00:${String(seconds).padStart(2, "0")}.000Z`),
      createdBy: "user",
      creationSource: "web",
    });
    const makeUserRow = (
      ordinal: number,
      id: string,
      messageId: string,
      text: string,
      runId: string,
    ): OrchestrationV2ProjectedTurnItem => ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: v2ThreadId,
      sourceItemId: id as never,
      item: {
        ...row(ordinal).item,
        id: id as never,
        runId: runId as never,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        messageId: messageId as never,
        text,
        attachments: [],
        ordinal,
      },
    });

    const workflowMsg: OrchestrationV2ConversationMessage = {
      ...makeMessage("msg-workflow", "Workflow script", 1, "run-0"),
      workflowScript: true,
    };
    const u1Row = makeUserRow(10, "item-u1", "msg-u1", "First prompt", "run-1");
    const u1Msg = makeMessage("msg-u1", "First prompt", 10, "run-1");
    const u2Row = makeUserRow(30, "item-u2", "msg-u2", "Older detached prompt", "run-2");
    const u2Msg = makeMessage("msg-u2", "Older detached prompt", 30, "run-2");
    const queuedMsg = makeMessage("msg-queued", "Queued follow-up", 50, "run-queued");

    const holdingQueued: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        {
          id: "run-queued" as never,
          threadId: v2ThreadId,
          ordinal: 4,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: queuedMsg.id,
          rootNodeId: "node-run-queued" as never,
          activeAttemptId: null,
          status: "queued",
          requestedAt: queuedMsg.createdAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      messages: [workflowMsg, u1Msg, queuedMsg],
      turnItems: [u1Row.item],
      visibleTurnItems: [u1Row],
    };

    const withDetachedRow = mergeOlderHistoryIntoProjection(
      holdingQueued,
      [u2Row],
      undefined,
      true,
    );
    const merged = mergeOlderMessagesIntoProjection(withDetachedRow, [u2Msg]);

    expect(merged.messages.map((message) => String(message.id))).toEqual([
      "msg-workflow",
      "msg-u1",
      "msg-u2",
      "msg-queued",
    ]);
    expect(merged.messages.findLast((message) => message.role === "user")?.id).toBe(queuedMsg.id);

    // Even when runs[] omits the queued run and timestamps tie, the older prompt stays before Q
    // while an opening workflowScript message without an ordinal stays first on a timestamp tie.
    const sameTimestampNoRuns: OrchestrationV2ThreadProjection = {
      ...holdingQueued,
      runs: [],
      messages: [
        { ...workflowMsg, createdAt: u2Msg.createdAt, updatedAt: u2Msg.createdAt },
        u1Msg,
        { ...queuedMsg, createdAt: u2Msg.createdAt, updatedAt: u2Msg.createdAt },
      ],
    };
    const mergedTied = mergeOlderMessagesIntoProjection(
      mergeOlderHistoryIntoProjection(sameTimestampNoRuns, [u2Row], undefined, true),
      [u2Msg],
    );
    expect(mergedTied.messages.map((message) => String(message.id))).toEqual([
      "msg-workflow",
      "msg-u1",
      "msg-u2",
      "msg-queued",
    ]);
  });
});

describe("threadHistoryAutoLoad", () => {
  const viewport = (
    overrides: Partial<ThreadHistoryAutoLoadViewport> = {},
  ): ThreadHistoryAutoLoadViewport => ({
    scrollOffset: 2_400,
    viewportSize: 800,
    contentSize: 3_200,
    timestampMs: 1_000,
    suppressed: false,
    ...overrides,
  });

  const boundary = (
    overrides: Partial<ThreadHistoryAutoLoadBoundary> = {},
  ): ThreadHistoryAutoLoadBoundary => ({
    hasMoreHistory: true,
    loading: false,
    error: null,
    leadingItemId: "item-100",
    gaps: [],
    ...overrides,
  });

  it("never triggers on initial open, suppressed restore, or a small nudge near the bottom, then prefetches on deeper upward scroll", () => {
    let state: ThreadHistoryAutoLoadState = INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE;
    const settled = transitionThreadHistoryAutoLoad(state, {
      type: "sync",
      viewport: viewport({
        scrollOffset: 1_928,
        viewportSize: 748,
        contentSize: 2_676,
        suppressed: true,
      }),
      boundary: boundary(),
    });
    expect(settled.effect).toBeNull();
    state = settled.state;

    const afterUnsuppress = transitionThreadHistoryAutoLoad(state, {
      type: "sync",
      viewport: viewport({
        scrollOffset: 1_928,
        viewportSize: 748,
        contentSize: 2_676,
        timestampMs: 1_050,
      }),
      boundary: boundary(),
    });
    expect(afterUnsuppress.effect).toBeNull();
    state = afterUnsuppress.state;

    const scrollingDown = transitionThreadHistoryAutoLoad(state, {
      type: "scroll",
      viewport: viewport({
        scrollOffset: 1_928,
        viewportSize: 748,
        contentSize: 2_676,
        timestampMs: 1_100,
      }),
      boundary: boundary(),
    });
    expect(scrollingDown.effect).toBeNull();
    state = scrollingDown.state;

    // A small 60px upward nudge near the bottom of a 10-turn thread must not prefetch.
    const smallNudge = transitionThreadHistoryAutoLoad(state, {
      type: "scroll",
      viewport: viewport({
        scrollOffset: 1_868,
        viewportSize: 748,
        contentSize: 2_676,
        timestampMs: 1_200,
      }),
      boundary: boundary(),
    });
    expect(smallNudge.effect).toBeNull();
    expect(smallNudge.state.phase).toBe("idle");
    state = smallNudge.state;

    // Continuing upward into the prefetch threshold triggers a top load.
    const scrollingUp = transitionThreadHistoryAutoLoad(state, {
      type: "scroll",
      viewport: viewport({
        scrollOffset: 900,
        viewportSize: 748,
        contentSize: 2_676,
        timestampMs: 1_700,
      }),
      boundary: boundary(),
    });
    expect(scrollingUp.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(scrollingUp.state.phase).toBe("requesting");
  });

  it("scales base lookahead to short scroll ranges and expands during fast upward flings", () => {
    expect(resolveThreadHistoryPrefetchDistance(800, 0)).toBe(1_000);
    expect(resolveThreadHistoryPrefetchDistance(748, 0, 1_928)).toBe(935);
    expect(resolveThreadHistoryPrefetchDistance(748, 0, 600)).toBe(390);
    expect(resolveThreadHistoryPrefetchDistance(800, 3_000)).toBe(2_400);

    // Slow upward scroll at 1700px stays outside the 1000px base threshold.
    const slowBase = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_800, contentSize: 4_400, timestampMs: 1_000 }),
      boundary: boundary(),
    }).state;
    const slowUp = transitionThreadHistoryAutoLoad(slowBase, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_700, contentSize: 4_400, timestampMs: 1_350 }),
      boundary: boundary(),
    });
    expect(slowUp.effect).toBeNull();

    // Fast upward fling (~5000 px/s) expands lookahead and triggers earlier than the 1000px base.
    const fastBase = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 2_200, contentSize: 4_400, timestampMs: 1_000 }),
      boundary: boundary(),
    }).state;
    const fastUp = transitionThreadHistoryAutoLoad(fastBase, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_700, contentSize: 4_400, timestampMs: 1_100 }),
      boundary: boundary(),
    });
    expect(fastUp.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(fastUp.state.phase).toBe("requesting");
  });

  it("loads top history on explicit intent-up when already resting at offset 0", () => {
    const result = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 600 }),
      boundary: boundary(),
    });
    expect(result.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(result.state.phase).toBe("requesting");
  });

  it("ignores maintainVisibleContentPosition prepend shifts so they do not trigger downward gap loads", () => {
    const gaps = [{ seamItemId: "gap-below", offset: 8_300 }];
    let state = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_000, contentSize: 4_000, timestampMs: 1_000 }),
      boundary: boundary({ hasMoreHistory: false, gaps }),
    }).state;

    // Prepending 6000px shifts both contentSize and scrollOffset by +6000px; viewport ends at
    // 7800px so the gap at 8300px sits inside the 1000px lookahead if misread as downward scroll.
    const anchored = transitionThreadHistoryAutoLoad(state, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 7_000, contentSize: 10_000, timestampMs: 1_050 }),
      boundary: boundary({ hasMoreHistory: false, leadingItemId: "item-40", gaps }),
    });
    expect(anchored.effect).toBeNull();
    expect(anchored.state.phase).toBe("idle");
  });

  it("loads detached gaps in scroll direction and never lets a visible gap below viewportTop starve top", () => {
    const gaps = [{ seamItemId: "gap-middle", offset: 3_000 }];
    let downState = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 400, contentSize: 8_000, timestampMs: 1_000 }),
      boundary: boundary({ hasMoreHistory: false, gaps }),
    }).state;
    const approachFromAbove = transitionThreadHistoryAutoLoad(downState, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 800, contentSize: 8_000, timestampMs: 1_050 }),
      boundary: boundary({ hasMoreHistory: false, gaps }),
    });
    expect(approachFromAbove.effect).toEqual({
      type: "load",
      target: { kind: "gap", seamItemId: "gap-middle" },
    });

    let upState = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 5_200, contentSize: 8_000, timestampMs: 1_000 }),
      boundary: boundary({ hasMoreHistory: true, gaps }),
    }).state;
    const approachFromBelow = transitionThreadHistoryAutoLoad(upState, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 4_800, contentSize: 8_000, timestampMs: 1_050 }),
      boundary: boundary({ hasMoreHistory: true, gaps }),
    });
    expect(approachFromBelow.effect).toEqual({
      type: "load",
      target: { kind: "gap", seamItemId: "gap-middle" },
    });

    // Fast jump that crosses past a gap in a single scroll event still loads the crossed gap,
    // and unmeasured non-finite gap offsets are ignored safely.
    let crossedState = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 200, contentSize: 8_000, timestampMs: 1_000 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [
          { seamItemId: "gap-unmeasured", offset: Number.NaN },
          { seamItemId: "gap-middle", offset: 3_000 },
        ],
      }),
    }).state;
    const crossedDown = transitionThreadHistoryAutoLoad(crossedState, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 4_500, contentSize: 8_000, timestampMs: 1_050 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [
          { seamItemId: "gap-unmeasured", offset: Number.NaN },
          { seamItemId: "gap-middle", offset: 3_000 },
        ],
      }),
    });
    expect(crossedDown.effect).toEqual({
      type: "load",
      target: { kind: "gap", seamItemId: "gap-middle" },
    });

    // Scrolling up near the top with a visible gap below viewportTop must load top, not the lower gap.
    const nearTop = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 260, contentSize: 4_000, timestampMs: 1_000 }),
      boundary: boundary({
        hasMoreHistory: true,
        gaps: [{ seamItemId: "gap-visible-below-top", offset: 500 }],
      }),
    }).state;
    const upNearTop = transitionThreadHistoryAutoLoad(nearTop, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 180, contentSize: 4_000, timestampMs: 1_080 }),
      boundary: boundary({
        hasMoreHistory: true,
        gaps: [{ seamItemId: "gap-visible-below-top", offset: 500 }],
      }),
    });
    expect(upNearTop.effect).toEqual({ type: "load", target: { kind: "top" } });
  });

  it("waits for layout settle before continuing multi-page gaps and bounds consecutive auto-loads", () => {
    const expectedAutoLoadLimit = 4;
    expect(THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS).toBe(expectedAutoLoadLimit);
    let state = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_200, contentSize: 6_000, timestampMs: 1_000 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [{ seamItemId: "gap-1", offset: 2_500 }],
      }),
    }).state;

    const first = transitionThreadHistoryAutoLoad(state, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_050 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [{ seamItemId: "gap-1", offset: 2_500 }],
      }),
    });
    expect(first.effect).toEqual({ type: "load", target: { kind: "gap", seamItemId: "gap-1" } });
    expect(first.state.phase).toBe("requesting");
    state = first.state;

    for (let step = 2; step <= expectedAutoLoadLimit + 1; step += 1) {
      const prevGap = `gap-${step - 1}`;
      const nextGap = `gap-${step}`;
      const inFlight = transitionThreadHistoryAutoLoad(state, {
        type: "sync",
        viewport: viewport({ scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_100 + step }),
        boundary: boundary({
          hasMoreHistory: false,
          loading: true,
          gaps: [{ seamItemId: prevGap, offset: 2_500 }],
        }),
      });
      expect(inFlight.state.phase).toBe("loading");
      state = inFlight.state;

      const done = transitionThreadHistoryAutoLoad(state, {
        type: "sync",
        viewport: viewport({ scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_200 + step }),
        boundary: boundary({
          hasMoreHistory: false,
          loading: false,
          gaps: [{ seamItemId: nextGap, offset: 2_500 }],
        }),
      });
      expect(done.effect).toBeNull();
      expect(done.state.phase).toBe("settling");

      const settled = transitionThreadHistoryAutoLoad(done.state, {
        type: "layout-settled",
        viewport: viewport({
          scrollOffset: 1_400,
          contentSize: 6_000 + step * 1_000,
          timestampMs: 1_250 + step,
        }),
        boundary: boundary({
          hasMoreHistory: false,
          loading: false,
          gaps: [{ seamItemId: nextGap, offset: 2_500 }],
        }),
      });
      if (step <= expectedAutoLoadLimit) {
        expect(settled.effect).toEqual({
          type: "load",
          target: { kind: "gap", seamItemId: nextGap },
        });
        expect(settled.state.phase).toBe("requesting");
      } else {
        expect(settled.effect).toBeNull();
        expect(settled.state.phase).toBe("idle");
      }
      state = settled.state;
    }
  });

  it("cancels automatic continuation on user scroll reversal without treating prepend anchoring as a reversal", () => {
    // Reversal during requesting cancels continuation once the page settles.
    const startUp = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 1_000 }),
      boundary: boundary({ leadingItemId: "item-100" }),
    });
    expect(startUp.state.phase).toBe("requesting");

    // Live replies appended at the bottom leave leadingItemId unchanged and must not complete requesting.
    const bottomAppendWhileRequesting = transitionThreadHistoryAutoLoad(startUp.state, {
      type: "sync",
      viewport: viewport({ scrollOffset: 0, contentSize: 2_400, timestampMs: 1_020 }),
      boundary: boundary({ leadingItemId: "item-100" }),
    });
    expect(bottomAppendWhileRequesting.state.phase).toBe("requesting");

    const reversedWhileRequesting = transitionThreadHistoryAutoLoad(
      bottomAppendWhileRequesting.state,
      {
        type: "scroll",
        viewport: viewport({ scrollOffset: 120, contentSize: 2_400, timestampMs: 1_050 }),
        boundary: boundary({ leadingItemId: "item-100" }),
      },
    );
    expect(reversedWhileRequesting.state.phase).toBe("requesting");
    const loadingAfterReverse = transitionThreadHistoryAutoLoad(reversedWhileRequesting.state, {
      type: "sync",
      viewport: viewport({ scrollOffset: 120, contentSize: 2_400, timestampMs: 1_080 }),
      boundary: boundary({ loading: true, leadingItemId: "item-100" }),
    });
    expect(loadingAfterReverse.state.phase).toBe("loading");
    const settlingAfterReverse = transitionThreadHistoryAutoLoad(loadingAfterReverse.state, {
      type: "sync",
      viewport: viewport({ scrollOffset: 120, contentSize: 2_400, timestampMs: 1_120 }),
      boundary: boundary({ loading: false, leadingItemId: "item-80" }),
    });
    expect(settlingAfterReverse.state.phase).toBe("settling");
    const settledAfterReverse = transitionThreadHistoryAutoLoad(settlingAfterReverse.state, {
      type: "layout-settled",
      viewport: viewport({ scrollOffset: 120, contentSize: 2_600, timestampMs: 1_160 }),
      boundary: boundary({ loading: false, leadingItemId: "item-80" }),
    });
    expect(settledAfterReverse.effect).toBeNull();
    expect(settledAfterReverse.state.phase).toBe("idle");

    // Reversal during loading and settling also cancels continuation.
    for (const reversePhase of ["loading", "settling"] as const) {
      let state = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
        type: "intent-up",
        viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 2_000 }),
        boundary: boundary({ leadingItemId: "item-100" }),
      }).state;
      state = transitionThreadHistoryAutoLoad(state, {
        type: "sync",
        viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 2_020 }),
        boundary: boundary({ loading: true, leadingItemId: "item-100" }),
      }).state;
      if (reversePhase === "loading") {
        state = transitionThreadHistoryAutoLoad(state, {
          type: "scroll",
          viewport: viewport({ scrollOffset: 90, contentSize: 2_000, timestampMs: 2_050 }),
          boundary: boundary({ loading: true, leadingItemId: "item-100" }),
        }).state;
      }
      state = transitionThreadHistoryAutoLoad(state, {
        type: "sync",
        viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 2_080 }),
        boundary: boundary({ loading: false, leadingItemId: "item-80" }),
      }).state;
      expect(state.phase).toBe("settling");
      if (reversePhase === "settling") {
        state = transitionThreadHistoryAutoLoad(state, {
          type: "scroll",
          viewport: viewport({ scrollOffset: 90, contentSize: 2_000, timestampMs: 2_100 }),
          boundary: boundary({ loading: false, leadingItemId: "item-80" }),
        }).state;
      }
      const settled = transitionThreadHistoryAutoLoad(state, {
        type: "layout-settled",
        viewport: viewport({ scrollOffset: 90, contentSize: 2_200, timestampMs: 2_140 }),
        boundary: boundary({ loading: false, leadingItemId: "item-80" }),
      });
      expect(settled.effect).toBeNull();
      expect(settled.state.phase).toBe("idle");
    }

    // intent-up during a downward gap load cancels downward continuation.
    let downState = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_200, contentSize: 6_000, timestampMs: 3_000 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [{ seamItemId: "gap-1", offset: 2_500 }],
      }),
    }).state;
    downState = transitionThreadHistoryAutoLoad(downState, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 1_400, contentSize: 6_000, timestampMs: 3_050 }),
      boundary: boundary({
        hasMoreHistory: false,
        gaps: [{ seamItemId: "gap-1", offset: 2_500 }],
      }),
    }).state;
    downState = transitionThreadHistoryAutoLoad(downState, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 6_000, timestampMs: 3_080 }),
      boundary: boundary({
        hasMoreHistory: false,
        loading: true,
        gaps: [{ seamItemId: "gap-1", offset: 2_500 }],
      }),
    }).state;
    downState = transitionThreadHistoryAutoLoad(downState, {
      type: "sync",
      viewport: viewport({ scrollOffset: 1_400, contentSize: 6_000, timestampMs: 3_120 }),
      boundary: boundary({
        hasMoreHistory: false,
        loading: false,
        gaps: [{ seamItemId: "gap-2", offset: 2_500 }],
      }),
    }).state;
    const downSettled = transitionThreadHistoryAutoLoad(downState, {
      type: "layout-settled",
      viewport: viewport({ scrollOffset: 1_400, contentSize: 6_400, timestampMs: 3_160 }),
      boundary: boundary({
        hasMoreHistory: false,
        loading: false,
        gaps: [{ seamItemId: "gap-2", offset: 2_500 }],
      }),
    });
    expect(downSettled.effect).toBeNull();
    expect(downSettled.state.phase).toBe("idle");

    // MVCP prepend shift (+200px offset and +200px contentSize) during settling is NOT a reversal.
    let mvcpState = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 4_000 }),
      boundary: boundary({ leadingItemId: "item-100" }),
    }).state;
    mvcpState = transitionThreadHistoryAutoLoad(mvcpState, {
      type: "sync",
      viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 4_020 }),
      boundary: boundary({ loading: true, leadingItemId: "item-100" }),
    }).state;
    mvcpState = transitionThreadHistoryAutoLoad(mvcpState, {
      type: "sync",
      viewport: viewport({ scrollOffset: 0, contentSize: 2_000, timestampMs: 4_060 }),
      boundary: boundary({ loading: false, leadingItemId: "item-80" }),
    }).state;
    expect(mvcpState.phase).toBe("settling");
    mvcpState = transitionThreadHistoryAutoLoad(mvcpState, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 200, contentSize: 2_200, timestampMs: 4_080 }),
      boundary: boundary({ loading: false, leadingItemId: "item-80" }),
    }).state;
    const mvcpSettled = transitionThreadHistoryAutoLoad(mvcpState, {
      type: "layout-settled",
      viewport: viewport({ scrollOffset: 200, contentSize: 2_200, timestampMs: 4_100 }),
      boundary: boundary({ loading: false, leadingItemId: "item-80" }),
    });
    expect(mvcpSettled.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(mvcpSettled.state.phase).toBe("requesting");
  });

  it("recovers from settling after the settle timeout and clears lastScroll when layout-settled arrives while suppressed", () => {
    const enterSettling = (timestampMs: number) => {
      const requesting = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
        type: "intent-up",
        viewport: viewport({ scrollOffset: 0, contentSize: 1_200, timestampMs }),
        boundary: boundary({ leadingItemId: "item-100" }),
      });
      const settling = transitionThreadHistoryAutoLoad(requesting.state, {
        type: "sync",
        viewport: viewport({ scrollOffset: 0, contentSize: 1_200, timestampMs: timestampMs + 50 }),
        boundary: boundary({ loading: false, leadingItemId: "item-80" }),
      });
      expect(settling.state.phase).toBe("settling");
      return settling.state;
    };

    const settlingState = enterSettling(1_000);
    const timedOutSync = transitionThreadHistoryAutoLoad(settlingState, {
      type: "sync",
      viewport: viewport({
        scrollOffset: 0,
        contentSize: 1_200,
        timestampMs: 1_050 + THREAD_HISTORY_SETTLE_TIMEOUT_MS,
      }),
      boundary: boundary({ leadingItemId: "item-80" }),
    });
    expect(timedOutSync.effect).toBeNull();
    expect(timedOutSync.state.phase).toBe("idle");

    const timedOutIntent = transitionThreadHistoryAutoLoad(settlingState, {
      type: "intent-up",
      viewport: viewport({
        scrollOffset: 0,
        contentSize: 1_200,
        timestampMs: 1_050 + THREAD_HISTORY_SETTLE_TIMEOUT_MS,
      }),
      boundary: boundary({ leadingItemId: "item-80" }),
    });
    expect(timedOutIntent.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(timedOutIntent.state.phase).toBe("requesting");

    // layout-settled arriving while suppressed must drop lastScroll rather than keep a stale baseline.
    const suppressedSettled = transitionThreadHistoryAutoLoad(settlingState, {
      type: "layout-settled",
      viewport: viewport({
        scrollOffset: 2_400,
        contentSize: 3_200,
        timestampMs: 1_100,
        suppressed: true,
      }),
      boundary: boundary({ leadingItemId: "item-80" }),
    });
    expect(suppressedSettled.effect).toBeNull();
    expect(suppressedSettled.state).toEqual({ phase: "idle", lastScroll: null });
  });

  it("pauses on error, clears when error resolves, and recovers if a load never starts", () => {
    const started = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 600, timestampMs: 1_000 }),
      boundary: boundary(),
    });
    expect(started.state.phase).toBe("requesting");

    const errored = transitionThreadHistoryAutoLoad(started.state, {
      type: "sync",
      viewport: viewport({ scrollOffset: 0, contentSize: 600, timestampMs: 1_100 }),
      boundary: boundary({ error: "Network offline" }),
    });
    expect(errored.state.phase).toBe("paused-error");

    const blocked = transitionThreadHistoryAutoLoad(errored.state, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 600, timestampMs: 1_200 }),
      boundary: boundary({ error: "Network offline" }),
    });
    expect(blocked.effect).toBeNull();
    expect(blocked.state.phase).toBe("paused-error");

    const cleared = transitionThreadHistoryAutoLoad(blocked.state, {
      type: "sync",
      viewport: viewport({ scrollOffset: 0, contentSize: 600, timestampMs: 1_300 }),
      boundary: boundary({ error: null }),
    });
    expect(cleared.state.phase).toBe("idle");

    const stuck = transitionThreadHistoryAutoLoad(cleared.state, {
      type: "intent-up",
      viewport: viewport({ scrollOffset: 0, contentSize: 600, timestampMs: 1_400 }),
      boundary: boundary(),
    });
    expect(stuck.state.phase).toBe("requesting");

    const timedOut = transitionThreadHistoryAutoLoad(stuck.state, {
      type: "sync",
      viewport: viewport({
        scrollOffset: 0,
        contentSize: 600,
        timestampMs: 1_400 + THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
      }),
      boundary: boundary(),
    });
    expect(timedOut.state.phase).toBe("idle");
    const recoveredOnIntent = transitionThreadHistoryAutoLoad(stuck.state, {
      type: "intent-up",
      viewport: viewport({
        scrollOffset: 0,
        contentSize: 600,
        timestampMs: 1_400 + THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
      }),
      boundary: boundary(),
    });
    expect(recoveredOnIntent.effect).toEqual({ type: "load", target: { kind: "top" } });
    expect(transitionThreadHistoryAutoLoad(stuck.state, { type: "reset" }).state).toEqual(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
    );
  });

  it("drops stale scroll baseline across suppressed restores and manual content resizes", () => {
    const preRestore = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 2_400, contentSize: 3_200, timestampMs: 1_000 }),
      boundary: boundary(),
    }).state;
    const suppressed = transitionThreadHistoryAutoLoad(preRestore, {
      type: "sync",
      viewport: viewport({
        scrollOffset: 2_400,
        contentSize: 3_200,
        timestampMs: 1_050,
        suppressed: true,
      }),
      boundary: boundary(),
    }).state;
    expect(suppressed).toEqual({ phase: "idle", lastScroll: null });
    // After restore lands near top without emitting a scroll event, scrolling down must not
    // compare against the pre-restore 2400px offset and trigger a top load.
    const postRestore = transitionThreadHistoryAutoLoad(suppressed, {
      type: "sync",
      viewport: viewport({ scrollOffset: 100, contentSize: 3_200, timestampMs: 1_100 }),
      boundary: boundary(),
    }).state;
    const scrollDownAfterRestore = transitionThreadHistoryAutoLoad(postRestore, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 200, contentSize: 3_200, timestampMs: 1_150 }),
      boundary: boundary(),
    });
    expect(scrollDownAfterRestore.effect).toBeNull();

    // If a manual load grows contentSize during sync before scroll anchoring runs, the next
    // anchored scroll re-seeds lastScroll rather than reading a phantom downward jump into 8300px.
    const gaps = [{ seamItemId: "gap-below", offset: 8_300 }];
    const beforeManualSync = transitionThreadHistoryAutoLoad(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      {
        type: "scroll",
        viewport: viewport({ scrollOffset: 1_000, contentSize: 4_000, timestampMs: 2_000 }),
        boundary: boundary({ hasMoreHistory: false, gaps }),
      },
    ).state;
    const afterManualSync = transitionThreadHistoryAutoLoad(beforeManualSync, {
      type: "sync",
      viewport: viewport({ scrollOffset: 1_000, contentSize: 10_000, timestampMs: 2_050 }),
      boundary: boundary({ hasMoreHistory: false, leadingItemId: "item-40", gaps }),
    }).state;
    expect(afterManualSync).toEqual({ phase: "idle", lastScroll: null });
    const anchoredScroll = transitionThreadHistoryAutoLoad(afterManualSync, {
      type: "scroll",
      viewport: viewport({ scrollOffset: 7_000, contentSize: 10_000, timestampMs: 2_100 }),
      boundary: boundary({ hasMoreHistory: false, leadingItemId: "item-40", gaps }),
    });
    expect(anchoredScroll.effect).toBeNull();
  });

  it("ignores iOS top and bottom rubber-band overscroll rebound", () => {
    // Bottom overscroll rebound (maxScroll + 60 -> maxScroll) must not trigger an upward top load.
    const bottomOverscrolled = transitionThreadHistoryAutoLoad(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      {
        type: "scroll",
        viewport: viewport({
          scrollOffset: 460,
          viewportSize: 800,
          contentSize: 1_200,
          timestampMs: 1_000,
        }),
        boundary: boundary({ hasMoreHistory: true }),
      },
    ).state;
    const bottomRebound = transitionThreadHistoryAutoLoad(bottomOverscrolled, {
      type: "scroll",
      viewport: viewport({
        scrollOffset: 400,
        viewportSize: 800,
        contentSize: 1_200,
        timestampMs: 1_080,
      }),
      boundary: boundary({ hasMoreHistory: true }),
    });
    expect(bottomRebound.effect).toBeNull();

    // Top overscroll rebound (-40 -> 0) during an active upward load must not cancel continuation
    // or register as downward scrolling toward a gap below.
    const topPull = transitionThreadHistoryAutoLoad(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, {
      type: "intent-up",
      viewport: viewport({
        scrollOffset: -40,
        viewportSize: 800,
        contentSize: 4_000,
        timestampMs: 2_000,
      }),
      boundary: boundary({ hasMoreHistory: true }),
    });
    expect(topPull.effect).toEqual({ type: "load", target: { kind: "top" } });
    const topRebound = transitionThreadHistoryAutoLoad(topPull.state, {
      type: "scroll",
      viewport: viewport({
        scrollOffset: 0,
        viewportSize: 800,
        contentSize: 4_000,
        timestampMs: 2_060,
      }),
      boundary: boundary({ hasMoreHistory: true, loading: true }),
    });
    expect(topRebound.state.phase).toBe("loading");
    if (topRebound.state.phase === "loading") {
      expect(topRebound.state.continueDirection).toBe("up");
    }
  });
});
