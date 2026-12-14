import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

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

  it.effect(
    "[#52327] a thread started while an outdated shared session runs a turn opens a fresh session",
    () => {
      const story = Story.make({
        name: "session-update-while-busy",
        providers: { codex: { driver: "codex", scriptOpenSession: true } },
      });
      const busy = Thread.ref("update-while-busy-a");
      const started = Thread.ref("update-while-busy-b");
      return story(
        Story.when(Thread.create(busy)),
        Story.when(Thread.send(busy, "long turn")),
        Story.call(Provider.openSession, { threadId: busy }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(busy, "long turn"),

        // The update replaces the install under the running turn.
        Story.updateProvider("codex"),

        // A new thread must not join the runtime that still runs from the replaced files.
        Story.when(Thread.create(started)),
        Story.when(Thread.send(started, "tool call")),
        Story.call(Provider.openSession, { threadId: started }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(started, "tool call"),
        Story.emit(Provider.turnCompleted(started)),

        // The old runtime keeps the running turn until it ends.
        Story.emit(Provider.turnCompleted(busy)),
        Story.runs(busy, ["completed"]),
        Story.runs(started, ["completed"]),
        Story.projection(started, (projection) => {
          // The pre-update shared session id; the new thread's session carries the update count.
          assert.isFalse(
            projection.providerThreads.some(
              (thread) =>
                thread.providerSessionId === "provider-session:provider-instance:codex:shared",
            ),
          );
        }),

        // The busy thread's next turn reopens its own session on the new install.
        Story.when(Thread.send(busy, "next turn")),
        Story.call(Provider.openSession, { threadId: busy }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(busy, "next turn"),
        Story.emit(Provider.turnCompleted(busy)),
        Story.runs(busy, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[#52327] an outdated session waits for a delegated child's delivery, then archives it before reopening",
    () => {
      const story = Story.make({
        name: "session-update-keeps-undelivered-child",
        providers: { codex: { driver: "codex", scriptOpenSession: true } },
      });
      const parent = Thread.ref("update-undelivered-parent");
      const child = Thread.ref("update-undelivered-child");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "delegate a review")),
        Story.call(Provider.openSession, { threadId: parent }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),

        // The update lands while the child still runs on the old install.
        Story.updateProvider("codex"),

        // The completion wake opens the session while the child's result awaits delivery, so
        // the runtime stays: retiring it now would drop the child's pending archive.
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FOUND_BUG_42/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) =>
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered"),
        ),

        // Once delivered, the next open archives the child, as an idle release does, and only then
        // retires the session and reopens it from the new install.
        Story.when(Thread.send(parent, "next")),
        Story.call(Provider.unloadThread, { threadId: child, archive: true }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.openSession, { threadId: parent }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(parent, "next"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed", "completed"]),
      );
    },
  );
});
