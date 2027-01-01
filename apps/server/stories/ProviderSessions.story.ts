import { assert, describe, it } from "@effect/vitest";
import { RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const queuedCommands = (threadId: ThreadId) =>
  Array.from({ length: 5 }, (_, index) =>
    Provider.commandItem(threadId, {
      id: `command-${index}`,
      command: "true",
      status: "completed",
    }),
  );

describe("Spec: Provider Sessions", () => {
  it.effect("resumes a thread natively again after its next turn start fails", () => {
    const story = Story.make({
      name: "session-resume-after-start-failure",
      providers: {
        codex: { driver: "codex", scriptResumeThread: true },
      },
    });
    const t1 = Thread.ref("resume-after-start-fail");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(Provider.turnCompleted(t1)),

      // Second turn fails to start without closing the session; third turn must resume natively again.
      Story.when(Thread.send(t1, "second")),
      Story.call(Provider.startTurn, { threadId: t1, text: "second" }),
      Story.fail(Provider.startTurn, Provider.startError("transient start failure")),
      Story.runs(t1, ["completed", "failed"]),

      Story.when(Thread.send(t1, "third")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.succeed(Provider.resumeThread),
      Story.call(Provider.startTurn, { threadId: t1, text: /third/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "failed", "completed"]),
    );
  });

  it.effect("fails a turn whose provider retry stalls past 15 minutes plus retry delay", () => {
    const story = Story.make({ name: "session-retry-stall" });
    const t1 = Thread.ref("retry-stall");
    const t2 = Thread.ref("retry-stall-other");
    const failure = makeProviderFailure({
      message: "Rate limit exceeded",
      code: "rate_limited",
      class: "usage_limit",
      retryable: true,
    });
    const retry = { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 };
    return story(
      Story.runningTurn(t1, "first"),
      Story.runningTurn(t2, "sibling"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "retry-1",
          type: "error",
          status: "running",
          failure,
          retry,
        }),
      ),

      // 15 minutes is still within the 15m + 60s stall window.
      Story.advance("15 minutes"),
      // Activity on t1 proves the provider is alive and resets the stall window.
      Story.emit(
        Provider.turnItem(t1, {
          id: "compaction-1",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "running",
        }),
      ),
      Story.advance("1 minute"),
      // Activity on another thread does not reset t1's stall window.
      Story.emit(
        Provider.turnItem(t2, {
          id: "compaction-other",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "running",
        }),
      ),
      Story.advance("15 minutes"),
      // Crossing 15m + 60s triggers the watchdog interrupt and fails the stalled turn.
      Story.advance("1 minute"),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(
        Provider.turnItem(t1, {
          id: "retry-1",
          type: "error",
          status: "interrupted",
          failure,
          retry,
        }),
      ),
      Story.emit(Provider.noWait(Provider.turnInterrupted(t1))),
      Story.emit(Provider.turnCompleted(t2)),

      Story.runs(t1, ["failed"]),
      Story.runs(t2, ["completed"]),
      Story.projection(t1, (p) => {
        const errorItem = p.turnItems.find((item) => item.type === "error");
        assert.isDefined(errorItem);
        assert.equal(errorItem.status, "failed");
        assert.equal(errorItem.failure.code, "rate_limited");
        assert.equal(errorItem.failure.retryable, false);
        assert.deepEqual(errorItem.retry, retry);
      }),
    );
  });

  it.effect("[#70645] cancels an approval still queued when its session closes", () => {
    const story = Story.make({ name: "session-close-queued-approval" });
    const t1 = Thread.ref("close-queued-approval");
    return story(
      Story.runningTurn(t1, "build"),
      Story.releaseBehindWrites(
        "close",
        Provider.turnRunning(t1),
        ...queuedCommands(t1),
        Provider.turnItem(t1, {
          id: "approval-card",
          type: "approval_request",
          status: "waiting",
          requestId: RuntimeRequestId.make("approval"),
          requestKind: "command",
          prompt: "rm -rf build",
        }),
        Provider.approvalRequest(t1, { id: "approval" }),
      ),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["failed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.runtimeRequests.map((request) => [request.status, request.responseCapability.type]),
          [["cancelled", "not_resumable"]],
        );
        assert.equal(p.turnItems.find((item) => item.id === "approval-card")?.status, "cancelled");
      }),
    );
  });

  it.effect("[#70645] ends a command still queued when Force stop releases its session", () => {
    const story = Story.make({ name: "session-force-stop-queued-command" });
    const t1 = Thread.ref("force-stop-queued-command");
    return story(
      Story.runningTurn(t1, "build"),
      Story.releaseBehindWrites(
        "force stop",
        Provider.turnRunning(t1),
        ...queuedCommands(t1),
        Provider.commandItem(t1, { id: "last-command", command: "sleep 600" }),
      ),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(p.turnItems.find((item) => item.id === "last-command")?.status, "interrupted");
      }),
    );
  });
});
