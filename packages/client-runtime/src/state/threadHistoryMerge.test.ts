import {
  NodeId,
  ProviderDriverKind,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyHistoryRangeMeta,
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  EMPTY_THREAD_HISTORY_META,
  historyGapSeamsByRow,
  MAX_AUTO_CONTINUE_HISTORY_BYTES,
  MAX_AUTO_CONTINUE_HISTORY_ITEMS,
  MAX_AUTO_CONTINUE_HISTORY_PAGES,
  mergeOlderHistoryIntoProjection,
  mergeOlderSubagentsIntoProjection,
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

  it("keeps an active delegated subagent card when older history pages in", () => {
    const runId = "run-delegated-retained" as never;
    const subagentId = NodeId.make("node-delegated-retained");
    const staleDelegatedItem: Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }> = {
      id: TurnItemId.make("item-delegated-retained"),
      threadId: v2ThreadId,
      runId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Pre-handoff worker",
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
      type: "subagent",
      subagentId,
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: "codex" as never,
      childThreadId: "thread-child-retained" as never,
      prompt: "Audit changes",
      progress: "Initial",
      result: null,
    };
    const freshDelegatedItem = { ...staleDelegatedItem, progress: "Running tests" };
    const merged = mergeOlderHistoryIntoProjection(
      { ...v2Projection, turnItems: [freshDelegatedItem], visibleTurnItems: [] },
      [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: staleDelegatedItem.id,
          item: staleDelegatedItem,
        },
      ],
    );
    expect(merged.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual([
      "item-delegated-retained",
    ]);
    expect(merged.visibleTurnItems[0]?.item).toEqual(freshDelegatedItem);
  });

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
});
