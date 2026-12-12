import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({ name: "steering-stop-regressions" });

  it.effect("a linked agent's queued command only holds back its own auto sends", () => {
    const target = Thread.ref("target");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const sender = {
      environmentId: EnvironmentId.make("one"),
      threadId: Thread.ref("sender"),
      title: "Sender",
    };
    const send = (text: string, linkedSender = sender) =>
      Story.when(Thread.send(target, text, { ...agent, linkedSender }));
    return story(
      Story.runningTurn(target, "first"),
      send("/context"),
      send("same sender", { ...sender, title: "Renamed" }),
      Story.runs(target, ["running", "queued", "queued"]),

      send("other thread", { ...sender, threadId: Thread.ref("other") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other thread$/ }),
      Story.succeed(Provider.steerTurn),
      send("other environment", { ...sender, environmentId: EnvironmentId.make("two") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other environment$/ }),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.send(target, "/help", agent)),
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),
    );
  });

  it.effect("[PR #16926] refuses a steer after Stop so a stopped run is never resurrected", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); steering the stopped run must be refused.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #52085] refuses an agent steer into a turn waiting on a live user question",
    () => {
      const t1 = Thread.ref("no-agent-steer-on-question");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),

        Story.when(
          Thread.steer(t1, "agent nudge", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.rejected("OrchestratorSteerBlockedByQuestionError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#32891] starts a restart_active as a fresh run when the target turn finishes before interrupt",
    () => {
      const t1 = Thread.ref("restart-missed-turn");
      return story(
        Story.runningTurn(t1, "first"),

        // Turn 1 finishes right as restart_active is dispatched targeting run 1.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.restart(t1, "fresh replacement")),

        Story.turnStarts(t1, "fresh replacement"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "[PR #16926] queues a plain send behind a stopped queue and releases the hold without dropping items",
    () => {
      const t1 = Thread.ref("plain-send-releases-stopped-queue");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-first")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // Plain user send runs immediately, releases the hold, and held-first runs right after.
        Story.when(Thread.send(t1, "second-after-stop")),
        Story.turnStarts(t1, "second-after-stop"),
        Story.runs(t1, ["interrupted", "queued", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-first"),
        Story.runs(t1, ["interrupted", "completed", "running"]),
      );
    },
  );

  it.effect(
    "[#54519] delivers unread pending steers to a same-provider restart without requeuing follow-up turns",
    () => {
      const target = Thread.ref("restart-unread-steers");
      const sender = Thread.ref("restart-unread-steers-sender");
      const agent = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: sender,
      } as const;
      return story(
        Story.runningTurn(target, "initial"),

        Story.when(Thread.steer(target, "First unread update", agent)),
        Story.call(Provider.steerTurn, { threadId: target, text: /First unread update$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),

        Story.when(Thread.steer(target, "Second unread update", agent)),
        Story.call(Provider.steerTurn, { threadId: target, text: /Second unread update$/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),

        Story.when(Thread.restart(target, "Restart and address both updates", agent)),
        Story.turnInterrupts(target),
        Story.turnStarts(
          target,
          /First unread update[\s\S]*Second unread update[\s\S]*Restart and address both updates$/,
        ),
        Story.projection(target, ({ turnItems }) => {
          const steers = turnItems.filter(
            (item) =>
              item.type === "user_message" &&
              (item.text === "First unread update" || item.text === "Second unread update"),
          );
          assert.lengthOf(steers, 2);
          for (const steer of steers) {
            assert.equal(steer.status, "completed");
          }
        }),

        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["completed"]),

        // A later auto send from the same sender starts immediately instead of queuing behind phantom follow-ups.
        Story.when(
          Thread.send(target, "Third update after completion", {
            ...agent,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(target, /Third update after completion$/),
        Story.runs(target, ["completed", "running"]),
      );
    },
  );

  it.effect.each(["refusedBeforePrompt", "promptDropped"] as const)(
    "[#54519] preserves unread pending steers when a same-provider restart hits %s",
    (failureMode) => {
      const target = Thread.ref(`restart-unread-preserve-${failureMode}`);
      return story(
        Story.runningTurn(target, "initial"),

        Story.when(Thread.steer(target, "Must not be lost")),
        Story.call(Provider.steerTurn, { threadId: target, text: "Must not be lost" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),

        Story.when(Thread.restart(target, "Restart attempt")),
        Story.turnInterrupts(target),
        Story.call(Provider.startTurn, {
          threadId: target,
          text: /Must not be lost[\s\S]*Restart attempt$/,
        }),
        ...(failureMode === "refusedBeforePrompt"
          ? [
              Story.fail(
                Provider.startTurn,
                Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
              ),
              Story.runs(target, ["failed", "queued:held"]),
              Story.projection(target, ({ messages, runs }) => {
                const requeued = messages.find((message) => message.id === runs[1]?.userMessageId);
                assert.equal(requeued?.text, "Must not be lost");
              }),
            ]
          : [
              Story.succeed(Provider.startTurn),
              Story.emit(Provider.turnRunning(target)),
              Story.emit(Provider.turnInterrupted(target, { promptDropped: true })),
              Story.turnStarts(target, /Restart attempt[\s\S]*User message:\nMust not be lost$/),
              Story.runs(target, ["interrupted", "running"]),
            ]),
      );
    },
  );
});
