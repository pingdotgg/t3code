import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { readUntoldMoves } from "./captain.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

const captain = ThreadId.make("thread:captain");
const result = TurnItemId.make("turn-item:message:result");
const hostRun = RunId.make("run:host");
const at = DateTime.makeUnsafe("2027-01-01T00:00:00.000Z");

/** A captain whose only move was told by a worker's result that the agent has not read yet. */
const projections = (runStatus: OrchestrationV2Run["status"]) =>
  ({
    getThreadRecords: () =>
      Effect.succeed({
        thread: { captain: { promotedAt: "2026-12-31T00:00:00.000Z" } },
        turnItems: [
          {
            id: TurnItemId.make("turn-item:captain-role:move"),
            type: "system_notice",
            status: "completed",
            startedAt: at,
            captainThread: {
              threadId: ThreadId.make("thread:login"),
              title: "login",
              taken: true,
              told: true,
              toldBy: result,
            },
          },
        ],
      }),
    getTurnItem: () => Effect.succeed({ type: "notification", status: "pending", runId: hostRun }),
    getRun: () => Effect.succeed({ id: hostRun, status: runStatus }),
  }) as unknown as ProjectionStoreV2["Service"];

// The end of a stopped run is handled after Stop returns, so a message sent at once finds the
// dropped result still pending. A story cannot hold that handling back.
it.effect.each([
  { runStatus: "interrupted" as const, untold: 1 },
  { runStatus: "running" as const, untold: 0 },
])("a move in a pending result counts as untold: $untold on a run $runStatus", (row) =>
  Effect.gen(function* () {
    assert.lengthOf(yield* readUntoldMoves(projections(row.runStatus), captain), row.untold);
  }),
);
