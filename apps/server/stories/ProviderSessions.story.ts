import { assert, describe, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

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

  it.effect("[#70639] a refused session-scoped write leaves another thread's turn running", () => {
    const story = Story.make({
      name: "session-refused-write",
      providers: {
        codex: {
          driver: "codex",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: true } },
        },
      },
    });
    const a = Thread.ref("refused-write-a");
    const b = Thread.ref("refused-write-b");
    return story(
      Story.runningTurn(a, "work in A"),
      Story.runningTurn(b, "work in B"),
      Story.failWrites("refused"),
      Story.emit({
        _tag: "ProviderEventBuilder",
        label: "a command found running after a reconnect",
        threadId: a,
        build: (turn) =>
          Effect.map(DateTime.now, (now) => ({
            events: [
              {
                type: "turn_item.updated" as const,
                driver: turn.driver,
                sessionScoped: true as const,
                turnItem: {
                  id: TurnItemId.make("shell"),
                  threadId: turn.threadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: turn.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "running" as const,
                  title: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  type: "command_execution" as const,
                  input: "npm run dev",
                },
              },
            ],
          })),
      }),
      Story.failWrites(false),
      Story.advance("1 minute"),
      Story.runs(a, ["failed"]),
      Story.runs(b, ["running"]),
    );
  });
});
