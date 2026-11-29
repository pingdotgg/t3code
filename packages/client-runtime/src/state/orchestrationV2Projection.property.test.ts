import { describe, expect, it } from "vite-plus/test";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";

import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function makeEmptyProjection(threadId: ThreadId): OrchestrationV2ThreadProjection {
  const now = "2026-11-28T00:00:00.000Z";
  return {
    thread: {
      id: threadId,
      projectId: "proj-1" as OrchestrationV2ThreadProjection["thread"]["projectId"],
      title: "Property test",
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      activeProviderThreadId: null,
      latestTurn: null,
      lineage: {
        relationshipToParent: "root",
        parentThreadId: null,
        rootThreadId: threadId,
      },
    } as unknown as OrchestrationV2ThreadProjection["thread"],
    runs: [],
    attempts: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    visibleTurnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    subagents: [],
    contextHandoffs: [],
    contextTransfers: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
}

/** Fresh reference projection computed from scratch (no incremental shortcuts). */
function recomputeVisibleTurnItemsFromScratch(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  const localVisible = projection.turnItems
    .filter((item) => isVisible(item))
    .toSorted(
      (left, right) =>
        left.ordinal - right.ordinal || String(left.id).localeCompare(String(right.id)),
    );
  return localVisible.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

describe("orchestrationV2Projection differential property tests", () => {
  it("keeps incremental fold equivalent to fresh projection with unique IDs and monotonic positions", () => {
    const threadId = "thread-prop" as ThreadId;
    const runStatuses: ReadonlyArray<OrchestrationV2Run["status"]> = [
      "queued",
      "running",
      "completed",
      "cancelled",
      "rolled_back",
    ];

    for (let seed = 1; seed <= 60; seed += 1) {
      const rand = makeRng(seed * 7919);
      let projection = makeEmptyProjection(threadId);
      let sequence = 0;

      const runIds: Array<RunId> = [];
      for (let r = 0; r < 6; r += 1) {
        const runId = `run-${r}` as RunId;
        runIds.push(runId);
        const status = runStatuses[Math.floor(rand() * runStatuses.length)]!;
        const startedAt = status === "queued" ? null : rand() < 0.5 ? null : "2026-11-28T00:00:01Z";
        sequence += 1;
        const runEvent = {
          type: "run.updated",
          threadId,
          sequence,
          occurredAt: "2026-11-28T00:00:01.000Z",
          payload: {
            id: runId,
            threadId,
            status,
            startedAt,
            createdAt: "2026-11-28T00:00:00.000Z",
            updatedAt: "2026-11-28T00:00:01.000Z",
          },
        } as unknown as OrchestrationV2DomainEvent;
        projection = applyOrchestrationV2ProjectionEvent(projection, runEvent)!;
      }

      const knownItemIds: Array<TurnItemId> = [];
      let nextOrdinal = 10;

      for (let step = 0; step < 50; step += 1) {
        sequence += 1;
        const roll = rand();

        if (roll < 0.15) {
          // Legal monotonic run lifecycle transitions: queued -> running|cancelled, running -> completed|cancelled|rolled_back
          const runId = runIds[Math.floor(rand() * runIds.length)]!;
          const existingRun = projection.runs.find((r) => r.id === runId)!;
          let nextStatus = existingRun.status;
          let nextStartedAt: OrchestrationV2Run["startedAt"] = existingRun.startedAt ?? null;
          if (existingRun.status === "queued") {
            if (rand() < 0.7) {
              nextStatus = "running";
              nextStartedAt = "2026-11-28T00:00:02Z" as unknown as OrchestrationV2Run["startedAt"];
            } else {
              nextStatus = "cancelled";
              nextStartedAt = null;
            }
          } else if (existingRun.status === "running") {
            const terminals: ReadonlyArray<OrchestrationV2Run["status"]> = [
              "completed",
              "cancelled",
              "rolled_back",
            ];
            nextStatus = terminals[Math.floor(rand() * terminals.length)]!;
          } else if (existingRun.status === "completed") {
            nextStatus = rand() < 0.5 ? "rolled_back" : "completed";
          }
          const ev = {
            type: "run.updated",
            threadId,
            sequence,
            occurredAt: `2026-11-28T00:00:${String(step % 60).padStart(2, "0")}.000Z`,
            payload: {
              id: runId,
              threadId,
              status: nextStatus,
              startedAt: nextStartedAt,
              createdAt: "2026-11-28T00:00:00.000Z",
              updatedAt: "2026-11-28T00:00:02.000Z",
            },
          } as unknown as OrchestrationV2DomainEvent;
          projection = applyOrchestrationV2ProjectionEvent(projection, ev)!;
        } else if (roll < 0.25) {
          // provider-turn.updated preserves prior tokenUsage when omitted
          const turnId = `pt-${Math.floor(rand() * 4)}` as ProviderTurnId;
          const prevTurn = projection.providerTurns.find((t) => t.id === turnId);
          const includeUsage = rand() < 0.5;
          const nextUsage = includeUsage
            ? { inputTokens: step * 10, outputTokens: step * 5 }
            : undefined;
          const ev = {
            type: "provider-turn.updated",
            threadId,
            sequence,
            occurredAt: "2026-11-28T00:00:03.000Z",
            payload: {
              id: turnId,
              threadId,
              ...(nextUsage ? { tokenUsage: nextUsage } : {}),
            },
          } as unknown as OrchestrationV2DomainEvent;
          projection = applyOrchestrationV2ProjectionEvent(projection, ev)!;
          const merged = projection.providerTurns.find((t) => t.id === turnId);
          expect(merged?.tokenUsage).toEqual(nextUsage ?? prevTurn?.tokenUsage);
        } else {
          // turn-item.updated: either update existing, append tail, or insert out-of-order
          const updateExisting = knownItemIds.length > 0 && rand() < 0.35;
          const itemId = updateExisting
            ? knownItemIds[Math.floor(rand() * knownItemIds.length)]!
            : (`item-${seed}-${step}` as TurnItemId);
          if (!updateExisting) knownItemIds.push(itemId);

          const existing = projection.turnItems.find((i) => i.id === itemId);
          const ordinal = updateExisting
            ? rand() < 0.7
              ? existing!.ordinal
              : Math.floor(rand() * 30)
            : rand() < 0.75
              ? (nextOrdinal += 1)
              : Math.floor(rand() * (nextOrdinal + 5));

          const runId = runIds[Math.floor(rand() * runIds.length)]!;
          const isQueuedUser = rand() < 0.25;
          const payload = (isQueuedUser
            ? {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                ordinal,
                type: "user_message",
                inputIntent: "queued_turn",
                messageId: `msg-${itemId}`,
                createdAt: "2026-11-28T00:00:00.000Z",
                updatedAt: `2026-11-28T00:01:${String(step % 60).padStart(2, "0")}.000Z`,
              }
            : {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                ordinal,
                type: "assistant_message",
                messageId: `msg-${itemId}`,
                createdAt: "2026-11-28T00:00:00.000Z",
                updatedAt: `2026-11-28T00:01:${String(step % 60).padStart(2, "0")}.000Z`,
              }) as unknown as OrchestrationV2TurnItem;

          const ev = {
            type: "turn-item.updated",
            threadId,
            sequence,
            occurredAt: "2026-11-28T00:00:04.000Z",
            payload,
          } as unknown as OrchestrationV2DomainEvent;
          projection = applyOrchestrationV2ProjectionEvent(projection, ev)!;
        }

        // Invariant 1: unique turnItem IDs
        const turnItemIds = new Set(projection.turnItems.map((i) => i.id));
        expect(turnItemIds.size).toBe(projection.turnItems.length);

        // Invariant 2: unique visibleTurnItem sourceItemIds & monotonic position === index
        const visibleIds = new Set(projection.visibleTurnItems.map((r) => r.sourceItemId));
        expect(visibleIds.size).toBe(projection.visibleTurnItems.length);
        for (let i = 0; i < projection.visibleTurnItems.length; i += 1) {
          expect(projection.visibleTurnItems[i]!.position).toBe(i);
        }

        // Invariant 3: incremental visibleTurnItems === fresh full projection
        const reference = recomputeVisibleTurnItemsFromScratch(projection);
        expect(projection.visibleTurnItems).toEqual(reference);
      }
    }
  });

  it("matches full visibility predicate for superseded run_interrupt_result items", () => {
    const threadId = "thread-interrupt" as ThreadId;
    const runId = "run-1" as RunId;
    let projection = makeEmptyProjection(threadId);
    projection = {
      ...projection,
      runs: [{ id: runId, threadId, status: "running" } as unknown as OrchestrationV2Run],
      attempts: [
        {
          id: "att-1",
          runId,
          rootNodeId: "node-1",
          status: "superseded",
        } as unknown as OrchestrationV2RunAttempt,
      ],
    };

    const resultEvent = {
      type: "turn-item.updated",
      threadId,
      sequence: 1,
      occurredAt: "2026-11-28T00:00:01.000Z",
      payload: {
        id: "item-res" as TurnItemId,
        threadId,
        runId,
        nodeId: "node-1",
        ordinal: 1,
        type: "run_interrupt_result",
      },
    } as unknown as OrchestrationV2DomainEvent;
    projection = applyOrchestrationV2ProjectionEvent(projection, resultEvent)!;
    expect(projection.visibleTurnItems).toEqual(recomputeVisibleTurnItemsFromScratch(projection));
    expect(projection.visibleTurnItems).toHaveLength(0);
  });
});
