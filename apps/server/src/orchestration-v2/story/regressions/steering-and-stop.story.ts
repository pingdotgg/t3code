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
    "[#54519] a same-provider restart delivers a steer the provider had not read, so it is not sent again",
    () => {
      const t1 = Thread.ref("restart-carries-unread-steer");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "update one")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "update one" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),

        Story.when(Thread.restart(t1, "replacement")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, /update one/),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#54519] a refused restart start leaves the unread steer pending, so it is queued again",
    () => {
      const t1 = Thread.ref("restart-refused-keeps-steer");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "update one")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "update one" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),

        Story.when(Thread.restart(t1, "replacement")),
        Story.turnInterrupts(t1),
        Story.call(Provider.startTurn, { threadId: t1, text: /update one[\s\S]*replacement/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
        ),

        Story.runs(t1, ["failed", "queued:held"]),
        Story.projection(t1, ({ messages, runs }) => {
          const queued = messages.find((message) => message.id === runs[1]?.userMessageId);
          assert.equal(queued?.text, "update one");
        }),
      );
    },
  );

  it.effect(
    "[#54519] a restart whose prompt the provider dropped hands the unread steer to the next restart",
    () => {
      const t1 = Thread.ref("restart-dropped-keeps-steer");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "update one")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "update one" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),

        Story.when(Thread.restart(t1, "replacement")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "update one\n\nreplacement"),

        Story.when(Thread.restart(t1, "second")),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),
        Story.turnStarts(t1, "update one\n\nsecond"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["completed"]),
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
});
