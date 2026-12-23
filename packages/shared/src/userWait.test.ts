import {
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  keepLaterWorkStart,
  recordUserWait,
  runWaitsOnUser,
  settleUserWait,
  workedMs,
} from "./userWait.ts";

const runId = RunId.make("run");
const at = (second: number) => DateTime.makeUnsafe(second * 1000);
const iso = (second: number) => DateTime.formatIso(at(second));
const run = {
  id: runId,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: null,
} as OrchestrationV2Run;

function request(
  id: string,
  from: number,
  to: number | null,
  responseMode?: "message",
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: to === null ? "waiting" : "completed",
    title: null,
    startedAt: at(from),
    completedAt: to === null ? null : at(to),
    updatedAt: at(to ?? from),
    type: "user_input_request",
    requestId: RuntimeRequestId.make(id),
    questions: [],
    ...(responseMode ? { responseMode } : {}),
  };
}

function waitsOf(requests: ReadonlyArray<OrchestrationV2TurnItem>) {
  const waits: Parameters<typeof recordUserWait>[0] = new Map();
  for (const item of requests) recordUserWait(waits, item);
  return waits;
}

it("counts overlapping requests once and only within the run", () => {
  const waits = waitsOf([
    request("a", 30, 40),
    request("b", 10, 20),
    request("c", 15, 25),
    request("d", 32, 35),
    request("e", 95, 120),
  ]);
  expect(workedMs(iso(0), iso(100), waits.get(runId))).toBe(70_000);
});

it("does not wait on a question answered by message", () => {
  expect(runWaitsOnUser(waitsOf([request("a", 2, null)]), runId)).toBe(true);
  expect(runWaitsOnUser(waitsOf([request("a", 2, null, "message")]), runId)).toBe(false);
});

it("moves the work start past nested requests by the time either was open, once", () => {
  const outer = request("outer", 0, null);
  const inner = request("inner", 5, null);
  const answeredInner = request("inner", 5, 10);
  const afterInner = settleUserWait(run, [outer, inner], answeredInner);
  expect(afterInner.workStartedAt).toEqual(at(5));

  const answeredOuter = request("outer", 0, 20);
  const afterBoth = settleUserWait(afterInner, [outer, answeredInner], answeredOuter);
  expect(afterBoth.workStartedAt).toEqual(at(20));
  // Adapters report a request the server already closed once more.
  expect(settleUserWait(afterBoth, [answeredOuter, answeredInner], answeredOuter)).toBe(afterBoth);
  expect(keepLaterWorkStart(afterBoth, run).workStartedAt).toEqual(at(20));
});
