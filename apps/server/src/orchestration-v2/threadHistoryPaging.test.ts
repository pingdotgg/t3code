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
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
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
      name: "byte budget, which still admits an exact fit",
      items: Array.from({ length: 5 }, (_, index) => makeRow(index)),
      policy: { maxItems: 100, maxEncodedBytes: 20 },
      admitted: 2,
      measured: 3,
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

  it.each([40_000])(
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

      const delegatedCard: OrchestrationV2TurnItem = {
        id: TurnItemId.make("delegated-subagent-card"),
        type: "subagent",
        threadId: THREAD,
        runId: null,
        nodeId: NODE,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: "Pre-handoff worker",
        subagentId: NODE,
        origin: "app_owned",
        driver: "codex" as never,
        providerInstanceId: "codex" as never,
        childThreadId: ThreadId.make("child-delegated"),
        prompt: "p".repeat(questionBytes),
        result: null,
        startedAt: NOW,
        completedAt: null,
        updatedAt: NOW,
      };
      const withDelegated = buildBoundedThreadProjection({
        projection: {
          ...makeProjection(rows),
          turnItems: [delegatedCard, ...rows.map((row) => row.item)],
        },
        snapshotSequence: 9,
        policy,
      });
      expect(withDelegated.projection.turnItems).toContain(delegatedCard);
      expect(
        withDelegated.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === delegatedCard.id,
        ),
      ).toBe(false);
      if (questionBytes < policy.maxEncodedBytes) {
        expect(
          Buffer.byteLength(JSON.stringify(withDelegated.projection), "utf8"),
        ).toBeLessThanOrEqual(policy.maxEncodedBytes);
      } else {
        expect(withDelegated.projection.visibleTurnItems).toHaveLength(1);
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
});
