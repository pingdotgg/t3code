import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";

const { layerAll } = makePersistenceLayers();

it.layer(layerAll)("turn item positions", (it) => {
  it.effect("positions a notification recorded without a run after the latest run", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-recorded-notification");
      const runId = RunId.make("run:foundation-recorded-notification");
      const item = (id: string, itemRunId: RunId | null) => ({
        id: TurnItemId.make(`turn-item:foundation-recorded-notification:${id}`),
        threadId,
        runId: itemRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const itemEvent = (payload: OrchestrationV2TurnItem) =>
        turnItemUpdatedEvent(`event:${payload.id}`, payload);
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:foundation-recorded-notification:thread",
            makeThread(threadId, now),
          ),
          runEvent(
            "event:foundation-recorded-notification:run",
            "run.created",
            makeRun(threadId, runId, now),
          ),
          itemEvent({ ...item("reply", runId), type: "system_notice", message: "Run output" }),
        ],
      });
      yield* eventSink.write({
        events: [
          itemEvent({
            ...item("card", null),
            type: "notification",
            source: { kind: "task_agent_run", tasks: [] },
            outcome: "completed",
            summary: "1 task done",
          }),
          // Other items without a run stay history from before the first run.
          itemEvent({ ...item("imported", null), type: "system_notice", message: "Imported" }),
        ],
      });
      const ordinals = Object.fromEntries(
        (yield* projectionStore.getThreadProjection(threadId)).turnItems.map((turnItem) => [
          turnItem.id.split(":").at(-1),
          turnItem.ordinal,
        ]),
      );
      assert.isAbove(ordinals.card!, ordinals.reply!);
      assert.isAbove(ordinals.reply!, 1_000_000);
      assert.isBelow(ordinals.imported!, 1_000_000);
    }),
  );
});
