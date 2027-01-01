import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  deriveWorkspaceMutationId,
  makeCheckpointSummariesSelector,
  makePendingRequestsSelector,
  makeQueuedCountSelector,
  makeQueueWorkflowSelector,
  makeQuietVisibleTurnItemsSelector,
  makeRunStopSelector,
  makeThreadOutlineSelector,
  makeThreadStructureSelector,
  makeUsageLimitNoticeRowsSelector,
  makeVisibleTurnItemsSelector,
} from "./threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const ENV_ID = EnvironmentId.make("env-switch-cache");

function stateWith(projection: typeof v2Projection): EnvironmentThreadState {
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(projection),
    sequence: 5,
  };
}

describe("threadDetail warm thread-switch WeakMap caches", () => {
  it("reuses derived structures across fresh selector instances for the same projection", () => {
    const projection = {
      ...v2Projection,
      thread: { ...v2Projection.thread, title: "Switch Cache Thread" },
    };
    const state = stateWith(projection);
    const envThread = { environmentId: ENV_ID, projection };

    const structure1 = makeThreadStructureSelector()(envThread)!;
    const structure2 = makeThreadStructureSelector()(envThread)!;
    expect(structure2.projection).toBe(structure1.projection);

    const outline1 = makeThreadOutlineSelector()(structure1)!;
    const outline2 = makeThreadOutlineSelector()(structure2)!;
    expect(outline2.projection).toBe(outline1.projection);

    const notice1 = makeUsageLimitNoticeRowsSelector()(structure1);
    const notice2 = makeUsageLimitNoticeRowsSelector()(structure2);
    expect(notice2).toBe(notice1);

    const vis1 = makeVisibleTurnItemsSelector()(projection, notice1);
    const vis2 = makeVisibleTurnItemsSelector()(projection, notice2);
    expect(vis2).toBe(vis1);

    const quietVis1 = makeQuietVisibleTurnItemsSelector()(structure1);
    const quietVis2 = makeQuietVisibleTurnItemsSelector()(structure2);
    expect(quietVis2).toBe(quietVis1);

    const wf1 = makeQueueWorkflowSelector()(state, structure1);
    const wf2 = makeQueueWorkflowSelector()(state, structure2);
    expect(wf2).toBe(wf1);

    const stop1 = makeRunStopSelector()(structure1.projection);
    const stop2 = makeRunStopSelector()(structure2.projection);
    expect(stop2).toBe(stop1);

    const qc1 = makeQueuedCountSelector()(state);
    const qc2 = makeQueuedCountSelector()(state);
    expect(qc2).toBe(qc1);

    const cp1 = makeCheckpointSummariesSelector()(structure1.projection);
    const cp2 = makeCheckpointSummariesSelector()(structure2.projection);
    expect(cp2).toBe(cp1);

    const pr1 = makePendingRequestsSelector()(state);
    const pr2 = makePendingRequestsSelector()(state);
    expect(pr2).toBe(pr1);

    expect(deriveWorkspaceMutationId(structure1.projection.visibleTurnItems, null)).toBe(
      deriveWorkspaceMutationId(structure2.projection.visibleTurnItems, null),
    );
  });

  it("does not return stale rows after an intervening cached projection (A -> cached B -> C)", () => {
    const syntheticItem = {
      id: "item-switch-cache-1",
      threadId: v2Projection.thread.id,
      turnId: "turn-switch-cache-1",
      kind: "assistant_text",
      text: "Hello from A/C",
      streaming: false,
      createdAt: v2Projection.thread.createdAt,
      updatedAt: v2Projection.thread.updatedAt,
    } as unknown as (typeof v2Projection.turnItems)[number];
    const sharedVisibleItems = [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2Projection.thread.id,
        sourceItemId: syntheticItem.id,
        item: syntheticItem,
      },
    ];
    const projA = {
      ...v2Projection,
      visibleTurnItems: sharedVisibleItems,
    };
    const projB = {
      ...v2Projection,
      visibleTurnItems: [],
    };
    const projC = {
      ...v2Projection,
      visibleTurnItems: sharedVisibleItems,
    };

    // Pre-populate the WeakMap cache for projB via a separate selector instance.
    const otherSelector = makeVisibleTurnItemsSelector();
    const rowsB = otherSelector(projB, null);
    expect(rowsB).toEqual([]);

    const selector = makeVisibleTurnItemsSelector();
    const rowsA = selector(projA, null);
    expect(rowsA.length).toBeGreaterThan(0);

    // Cache hit on projB must invalidate previousRows on this selector instance.
    expect(selector(projB, null)).toBe(rowsB);

    // Uncached projC projects to the same underlying rows array as projA;
    // must return C's rows rather than stale rowsB.
    const rowsC = selector(projC, null);
    expect(rowsC).toEqual(rowsA);
  });
});
