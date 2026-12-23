import {
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { recordUserWait, resolveLiveWork, workedMs } from "./userWait.ts";

const runId = RunId.make("run");
const iso = (second: number) => DateTime.formatIso(DateTime.makeUnsafe(second * 1000));

function waitsOf(
  requests: ReadonlyArray<{
    from: number;
    to: number | null;
    runId?: RunId;
    responseMode?: "message";
  }>,
) {
  const waits: Parameters<typeof recordUserWait>[0] = new Map();
  for (const [index, request] of requests.entries()) {
    const completedAt = request.to === null ? null : DateTime.makeUnsafe(request.to * 1000);
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`request-${index}`),
      threadId: ThreadId.make("thread"),
      runId: request.runId ?? runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index,
      status: completedAt === null ? "waiting" : "completed",
      title: null,
      startedAt: DateTime.makeUnsafe(request.from * 1000),
      completedAt,
      updatedAt: DateTime.makeUnsafe((request.to ?? request.from) * 1000),
      type: "user_input_request",
      requestId: RuntimeRequestId.make(`request-${index}`),
      questions: [],
      ...(request.responseMode ? { responseMode: request.responseMode } : {}),
    };
    recordUserWait(waits, item);
  }
  return waits;
}

it("counts overlapping requests once and only within the run", () => {
  const waits = waitsOf([
    { from: 30, to: 40 },
    { from: 10, to: 20 },
    { from: 15, to: 25 },
    { from: 32, to: 35 },
    { from: 95, to: 120 },
  ]);
  expect(workedMs(iso(0), iso(100), waits.get(runId))).toBe(70_000);
});

it("keeps timing past a question answered by message", () => {
  const waits = waitsOf([{ from: 2, to: null, responseMode: "message" }]);
  expect(resolveLiveWork(iso(0), runId, waits)).toEqual({
    startedAt: iso(0),
    waitingOnUser: false,
  });
});

it("takes the waits of the run a wake continues out of its timer, but none before it", () => {
  const waits = waitsOf([
    { from: 1, to: 8 },
    { from: 20, to: 80 },
  ]);
  expect(resolveLiveWork(iso(10), RunId.make("wake"), waits)).toEqual({
    startedAt: iso(70),
    waitingOnUser: false,
  });
});
