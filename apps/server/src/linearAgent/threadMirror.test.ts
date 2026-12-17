import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";

import { computeThreadMirror, type ThreadSnapshot } from "./threadMirror.ts";

const todo = {
  id: "item-1",
  ordinal: 1,
  type: "todo_list",
  planId: "plan-1",
  steps: [{ id: "a", text: "Read", status: "running" }],
} as unknown as OrchestrationV2TurnItem;

const snapshot = (
  mode: ThreadSnapshot["mode"],
  over: Partial<Pick<ThreadSnapshot, "runs" | "items" | "requests" | "pending">> = {},
): ThreadSnapshot => ({
  threadId: "thread-1",
  mode,
  runs: [],
  items: [todo],
  requests: [],
  pending: [],
  ...over,
});

const run = (id: string, ordinal: number, status: string, started = true) =>
  ({
    id,
    ordinal,
    status,
    startedAt: started ? "2026-01-01T00:00:00.000Z" : null,
  }) as unknown as OrchestrationV2Run;

const answer = (runId: string, text: string) =>
  ({
    id: `msg-${runId}`,
    ordinal: 10,
    type: "assistant_message",
    runId,
    text,
    streaming: false,
  }) as unknown as OrchestrationV2TurnItem;

const providerError = (retry: boolean) =>
  ({
    id: "err-1",
    ordinal: 5,
    type: "error",
    failure: { message: "Overloaded" },
    ...(retry ? { retry: { attempt: 1, maxAttempts: 3, retryDelayMs: 1000 } } : {}),
  }) as unknown as OrchestrationV2TurnItem;

it("a chat mirrors its todos as the plan, a pipeline step does not", () => {
  assert.strictEqual(computeThreadMirror(snapshot("chat"), () => false).ops.length, 1);
  assert.strictEqual(computeThreadMirror(snapshot("step"), () => false).ops.length, 0);
});

describe("which run outcome ends the session", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly activities: ReadonlyArray<readonly [string, string]>;
    readonly states: ReadonlyArray<string>;
  }> = [
    {
      name: "a completed run answers and is done",
      runs: [run("r1", 1, "completed")],
      items: [answer("r1", "Fixed it.")],
      activities: [["response", "Fixed it."]],
      states: ["done"],
    },
    {
      name: "a failed run reports an error",
      runs: [run("r1", 1, "failed")],
      items: [],
      activities: [["error", "The run failed. See the thread in J4 Code for details."]],
      states: ["error"],
    },
    {
      name: "an interrupted run was stopped from J4",
      runs: [run("r1", 1, "interrupted")],
      items: [],
      activities: [["response", "Stopped from J4 Code"]],
      states: ["stopped"],
    },
    {
      name: "an older run answers without ending a session whose next run is active",
      runs: [run("r1", 1, "completed"), run("r2", 2, "running")],
      items: [answer("r1", "First part done.")],
      activities: [["response", "First part done."]],
      states: [],
    },
    {
      name: "a follow-up cancelled before it started leaves the earlier answer to end the session",
      runs: [run("r1", 1, "completed"), run("r2", 2, "cancelled", false)],
      items: [answer("r1", "Fixed it.")],
      activities: [["response", "Fixed it."]],
      states: ["done"],
    },
    {
      name: "a retried provider error is progress, not an ending",
      runs: [run("r1", 1, "running")],
      items: [providerError(true)],
      activities: [["thought", "Retrying after a provider error: Overloaded"]],
      states: [],
    },
    {
      name: "a final provider error is shown, the run status decides the state",
      runs: [run("r1", 1, "running")],
      items: [providerError(false)],
      activities: [["error", "Overloaded"]],
      states: [],
    },
  ];
  it.each(cases)("$name", (testCase) => {
    const { ops } = computeThreadMirror(
      snapshot("chat", { runs: testCase.runs, items: testCase.items }),
      () => false,
    );
    assert.deepStrictEqual(
      ops.flatMap((op) =>
        op.activity === undefined
          ? []
          : [[String(op.activity.content["type"]), String(op.activity.content["body"])]],
      ),
      testCase.activities.map(([type, body]) => [type, body]),
    );
    assert.deepStrictEqual(
      ops.flatMap((op) => (op.state === undefined ? [] : [op.state])),
      [...testCase.states],
    );
  });
});

const userMessage = (id: string, ordinal: number, runId: string, text: string, createdBy: string) =>
  ({
    id,
    ordinal,
    type: "user_message",
    runId,
    text,
    createdBy,
  }) as unknown as OrchestrationV2TurnItem;

const reasoning = (id: string, ordinal: number, runId: string, text: string) =>
  ({
    id,
    ordinal,
    type: "reasoning",
    runId,
    text,
    streaming: false,
  }) as unknown as OrchestrationV2TurnItem;

const answerAt = (id: string, ordinal: number, runId: string, text: string) =>
  ({
    id,
    ordinal,
    type: "assistant_message",
    runId,
    text,
    streaming: false,
  }) as unknown as OrchestrationV2TurnItem;

describe("what a J4 user message adds", () => {
  const messages = [
    userMessage("m-launch", 1, "r1", "Please fix ENG-1", "system"),
    userMessage("m-typed", 2, "r1", "Also check the tests", "user"),
  ];

  it("posts what a person typed with its source, never what came from Linear", () => {
    const { ops } = computeThreadMirror(
      snapshot("chat", { runs: [run("r1", 1, "running")], items: messages }),
      () => false,
    );
    assert.deepStrictEqual(
      ops.map((op) => [op.key, op.activity?.content["body"]]),
      [["item:m-typed", "**From J4 Code:**\n\nAlso check the tests"]],
    );
  });

  it("leaves a pipeline step's messages to the run", () => {
    const { ops } = computeThreadMirror(
      snapshot("step", { runs: [run("r1", 1, "running")], items: messages }),
      () => false,
    );
    assert.deepStrictEqual(ops, []);
  });
});

it("a backfill reads in order: each run's ending follows its own last item, its key last; finished runs' reasoning is skipped", () => {
  const { ops } = computeThreadMirror(
    snapshot("chat", {
      runs: [run("r1", 1, "completed"), run("r2", 2, "failed"), run("r3", 3, "completed")],
      items: [
        userMessage("u1", 1, "r1", "First ask", "user"),
        reasoning("t1", 2, "r1", "Looking"),
        answerAt("a1", 3, "r1", "First answer"),
        userMessage("u2", 4, "r2", "Second ask", "user"),
        reasoning("t2", 5, "r2", "Trying"),
        userMessage("u3", 6, "r3", "Third ask", "user"),
        answerAt("a3", 7, "r3", "Third answer"),
      ],
    }),
    () => false,
  );
  assert.deepStrictEqual(
    ops.map((op) => op.key),
    [
      "item:u1",
      "settle:r1",
      "items:r1",
      "item:u2",
      "runfail:r2",
      "items:r2",
      "item:u3",
      "settle:r3",
      "end:r3",
      "items:r3",
    ],
  );
});

it("an answered request clears before the ending that follows it", () => {
  const { ops } = computeThreadMirror(
    snapshot("chat", {
      runs: [run("r1", 1, "completed")],
      items: [answerAt("a1", 1, "r1", "Done now")],
      requests: [{ id: "req-1", status: "resolved" } as never],
      pending: [{ kind: "approval", requestId: "req-1", threadId: "thread-1", options: [] }],
    }),
    () => false,
  );
  assert.deepStrictEqual(
    ops.map((op) => op.key),
    ["answered:req-1", "settle:r1", "end:r1", "items:r1"],
  );
});
