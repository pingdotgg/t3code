import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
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

  it.effect(
    "[#49823] a settings edit moves new turns off a shared session that is still busy",
    () => {
      let generation: number | undefined;
      const story = Story.make({
        name: "session-shared-settings-edit",
        providers: {
          codex: {
            driver: "codex",
            backgroundTasksEndWithProcess: true,
            sharedSessionGeneration: () => generation,
          },
        },
      });
      const t1 = Thread.ref("settings-edit-busy");
      const t2 = Thread.ref("settings-edit-idle");
      const sessionIs = (threadId: typeof t1, id: string) =>
        Story.projection(threadId, (p) => {
          assert.equal(p.providerThreads[0]?.providerSessionId, id);
        });
      const nextTurn = (threadId: typeof t1, text: string, prompt: string | RegExp = text) => [
        Story.when(Thread.send(threadId, text)),
        // The old session closes the conversation before the new one resumes it.
        Story.call(Provider.unloadThread, { threadId }),
        Story.succeed(Provider.unloadThread),
        Story.call(Provider.startTurn, { threadId, text: prompt }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(threadId)),
      ];
      const old = "provider-session:provider-instance:codex:shared";
      return story(
        Story.runningTurn(t2, "before the edit"),
        Story.emit(
          Provider.backgroundTasks(t2, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.turnCompleted(t2)),
        Story.runningTurn(t1, "long turn"),
        Story.projection(t1, () => {
          generation = 1;
        }),

        // The move ends the background command, so the prompt tells the agent.
        nextTurn(t2, "after the edit", /cancelled before it finished[^]*build[^]*after the edit/),
        sessionIs(t2, `${old}:1`),
        sessionIs(t1, old),
        Story.emit(Provider.turnCompleted(t1)),
        Story.emit(Provider.turnCompleted(t2)),

        nextTurn(t1, "next turn"),
        sessionIs(t1, `${old}:1`),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
        Story.runs(t2, ["completed", "completed"]),
      );
    },
  );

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
});
