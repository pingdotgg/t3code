import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "./story/Story.ts";

describe("Regressions: Settling a Thread With an Open Question or Approval", () => {
  const story = Story.make({ name: "thread-settle-open-question" });

  it.effect.each(["command", "user_input"] as const)(
    "stops a live turn waiting on a %s request and settles once the interrupt confirms",
    (kind) => {
      const t1 = Thread.ref(`settle-open-${kind}`);
      const requestId = `req-${kind}`;
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(
          kind === "command"
            ? Provider.approvalRequest(t1, { id: requestId })
            : Provider.userInputRequest(t1, { id: requestId, responseMode: "live" }),
        ),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isTrue(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        }),

        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(
            p.runtimeRequests.find((request) => request.id === requestId)?.status,
            "cancelled",
          );
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
        }),
      );
    },
  );

  it.effect("settles when the provider confirms the interrupt before interruptTurn returns", () => {
    const t1 = Thread.ref("settle-fast-interrupt");
    const requestId = "req-fast";
    return story(
      Story.runningTurn(t1, "ask user"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.projection(t1, (p) => {
        assert.equal(p.thread.settledOverride, "settled");
        assert.isNotNull(p.thread.settledAt);
      }),
      Story.succeed(Provider.interruptTurn),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.equal(p.thread.settledOverride, "settled");
        assert.isNotNull(p.thread.settledAt);
      }),
    );
  });

  it.effect("settles when an unconfirmed interrupt times out after 2 seconds", () => {
    const t1 = Thread.ref("settle-timeout-interrupt");
    const requestId = "req-timeout";
    return story(
      Story.runningTurn(t1, "ask user"),
      Story.emit(Provider.userInputRequest(t1, { id: requestId, responseMode: "live" })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("2 seconds"),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.isNotNull(p.thread.settledAt);
      }),
    );
  });

  it.effect("refuses without stopping the turn when a user message is already queued", () => {
    const t1 = Thread.ref("settle-queued-refused");
    const requestId = "req-queued";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),
      Story.when(Thread.queue(t1, "later")),

      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),

      Story.runs(t1, ["running", "queued"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
      }),
    );
  });

  it.effect("never interrupts a turn for an agent's own guarded settle", () => {
    const t1 = Thread.ref("settle-agent-self-guard");
    const requestId = "req-agent-self";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.userInputRequest(t1, { id: requestId, responseMode: "live" })),

      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 0 })),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),

      Story.runs(t1, ["running"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
      }),
    );
  });

  it.effect("skips the follow-up settle if another run arrives before the interrupt ends", () => {
    const t1 = Thread.ref("settle-raced-by-queue");
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: "req-raced" })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(Thread.queue(t1, "keep working")),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "keep working"),

      Story.runs(t1, ["interrupted", "running"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("cancels a retained blocking request when settling an idle thread", () => {
    const t1 = Thread.ref("settle-idle-retained");
    const requestId = "req-retained";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),
      Story.emit(Provider.turnCompleted(t1, { retainRequests: [requestId] })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.isNotNull(p.thread.settledAt);
      }),
    );
  });
});
