import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread, type Steps } from "../testkit/story/Story.ts";

describe("Spec: what a working captain hears of moved threads", () => {
  const make = Story.make({
    name: "captain-moves",
    settings: { captainsEnabled: true },
    captainReactor: true,
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });
  /** As on a real machine, every look at the clock is a little later than the one before. */
  const story = (...steps: ReadonlyArray<Steps>) =>
    Effect.clockWith((clock) => {
      let looks = 0;
      const millis = () => clock.currentTimeMillisUnsafe() + ++looks;
      const nanos = () => BigInt(millis()) * 1_000_000n;
      return Effect.provideService(make(...steps), Clock.Clock, {
        ...clock,
        currentTimeMillisUnsafe: millis,
        currentTimeMillis: Effect.sync(millis),
        currentTimeNanosUnsafe: nanos,
        currentTimeNanos: Effect.sync(nanos),
      });
    });
  const captain = Thread.ref("captain");
  const login = Thread.ref("login");
  const docs = Thread.ref("docs");
  const payments = Thread.ref("payments");

  const sent = (id: string, text: string) =>
    Provider.turnItem(captain, {
      type: "dynamic_tool",
      id,
      status: "completed",
      toolName: "mcp__t3-code__message_user",
      input: { message: text },
      output: { sentMessage: text },
    });
  const reactorRuns = [Story.advance("0 seconds"), Story.advance("0 seconds")];
  const idleThread = (thread: ThreadId) => [
    ...Story.runningTurn(thread, `work on ${thread}`),
    Story.emit(Provider.turnCompleted(thread)),
  ];
  const busyCaptain = [
    Story.when(Thread.create(captain, { captain: true })),
    Story.when(Thread.send(captain, "ship the release")),
    Story.turnStarts(captain),
    Story.emit(sent("ready", "On it.")),
  ];
  const give = (thread: ThreadId) => [
    Story.when(Thread.moveToCaptain(thread, captain)),
    Story.advance("3 seconds"),
    ...reactorRuns,
  ];
  const turnEnds = [Story.emit(Provider.turnCompleted(captain)), ...reactorRuns];
  const turnsStarted = (expected: number) => [
    Story.projection(captain, ({ runs }) =>
      assert.strictEqual(
        runs.filter((run) => run.status !== "queued" && run.status !== "cancelled").length,
        expected,
      ),
    ),
    // A dropped wake must not hide the captain's answer.
    Story.shell(captain, ({ status }) => assert.strictEqual(status, "completed")),
  ];

  it.effect("one turn tells it about threads given one after the other", () =>
    story(
      ...[login, docs, payments].flatMap(idleThread),
      ...busyCaptain,
      ...[login, docs, payments].flatMap(give),
      ...turnEnds,
      Story.turnStarts(captain, /assigned these threads[\s\S]*login[\s\S]*docs[\s\S]*payments/),
      Story.emit(sent("told", "I have all three.")),
      ...turnEnds,
      ...turnsStarted(2),
    ),
  );

  it.effect("an undone move starts no turn", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      Story.when(Thread.removeFromCaptain(login)),
      Story.advance("3 seconds"),
      ...reactorRuns,
      ...turnEnds,
      ...turnsStarted(1),
    ),
  );

  it.effect("a move the user's own message already brought starts no turn", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      Story.when(Thread.queue(captain, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: captain,
        text: /^take care of the login thread[\s\S]*assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "completed" })),
      Story.emit(sent("told", "I have it.")),
      ...turnEnds,
      ...turnsStarted(1),
    ),
  );

  it.effect("a thread given while it reads about another gets its own turn", () =>
    story(
      ...[login, docs].flatMap(idleThread),
      ...busyCaptain,
      ...give(login),
      ...turnEnds,
      Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
      ...give(docs),
      Story.emit(sent("one", "I have the login thread.")),
      ...turnEnds,
      Story.turnStarts(captain, /assigned these threads[\s\S]*docs/),
      Story.emit(sent("two", "And the docs.")),
      ...turnEnds,
      ...turnsStarted(3),
    ),
  );

  it.effect("a captain stopped before it read about a move hears of it with its next message", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      Story.when(Thread.steer(captain, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: captain,
        text: /assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
      Story.when(Thread.stop(captain)),
      Story.call(Provider.interruptTurn, { threadId: captain }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(captain)),
      Story.advance("10 seconds"),
      ...reactorRuns,
      Story.when(Thread.send(captain, "are you there?")),
      Story.turnStarts(captain, /are you there[\s\S]*assigned these threads[\s\S]*login/),
    ),
  );

  it.effect(
    "a captain stopped before it read about a move is not woken when a thread leaves it",
    () =>
      story(
        ...idleThread(login),
        ...busyCaptain,
        ...give(login),
        Story.when(Thread.steer(captain, "take care of the login thread")),
        Story.call(Provider.steerTurn, {
          threadId: captain,
          text: /assigned these threads[\s\S]*login/,
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
        Story.when(Thread.stop(captain)),
        Story.call(Provider.interruptTurn, { threadId: captain }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(captain)),
        Story.advance("10 seconds"),
        ...reactorRuns,
        Story.when(Thread.removeFromCaptain(login)),
        Story.advance("3 seconds"),
        ...reactorRuns,
        // The wake of the move itself was queued behind the turn, and Stop holds it.
        Story.runs(captain, ["interrupted", "queued:held"]),
      ),
  );

  it.effect(
    "a captain stopped after it gave a thread back does not hear that it still has it",
    () =>
      story(
        ...idleThread(login),
        ...busyCaptain,
        ...give(login),
        Story.when(Thread.steer(captain, "take care of the login thread")),
        Story.call(Provider.steerTurn, {
          threadId: captain,
          text: /assigned these threads[\s\S]*login/,
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
        Story.when(Thread.removeFromCaptain(login, true)),
        Story.when(Thread.stop(captain)),
        Story.call(Provider.interruptTurn, { threadId: captain }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(captain)),
        Story.advance("10 seconds"),
        ...reactorRuns,
        Story.when(Thread.send(captain, "are you there?")),
        Story.turnStarts(captain, /are you there(?![\s\S]*assigned these threads)/),
      ),
  );

  it.effect(
    "a captain stopped after it gave a thread back does not hear what you wrote in it",
    () =>
      story(
        ...idleThread(login),
        ...busyCaptain,
        ...give(login),
        ...turnEnds,
        Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
        Story.emit(sent("told", "I have it.")),
        Story.when(Thread.send(login, "use passkeys")),
        Story.turnStarts(login),
        Story.when(Thread.steer(captain, "how is it going?")),
        Story.call(Provider.steerTurn, { threadId: captain, text: /use passkeys/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
        Story.when(Thread.removeFromCaptain(login, true)),
        Story.when(Thread.stop(captain)),
        Story.call(Provider.interruptTurn, { threadId: captain }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(captain)),
        Story.advance("10 seconds"),
        ...reactorRuns,
        Story.when(Thread.send(captain, "are you there?")),
        Story.turnStarts(captain, /are you there(?![\s\S]*use passkeys)/),
      ),
  );

  it.effect("a captain hears of a move whose message you removed from the queue unread", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      // The message goes out before the move wakes the captain by itself.
      Story.when(Thread.moveToCaptain(login, captain)),
      Story.when(Thread.steer(captain, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: captain,
        text: /assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
      Story.emit(Provider.turnFailed(captain, { message: "provider disconnected" })),
      Story.advance("10 seconds"),
      ...reactorRuns,
      Story.runs(captain, ["failed", "queued:held"]),
      Story.when(Thread.cancelQueued(captain)),
      Story.when(Thread.send(captain, "are you there?")),
      Story.turnStarts(captain, /are you there[\s\S]*assigned these threads[\s\S]*login/),
    ),
  );

  it.effect(
    "a captain stopped before it read a thread's result still hears it has the thread",
    () =>
      story(
        ...Story.runningTurn(login, "fix the login"),
        ...busyCaptain,
        Story.when(Thread.moveToCaptain(login, captain)),
        // The result arrives first, and takes the move along.
        Story.emit(Provider.turnCompleted(login)),
        Story.call(Provider.steerTurn, {
          threadId: captain,
          text: /assigned these threads[\s\S]*login/,
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
        Story.when(Thread.stop(captain)),
        Story.call(Provider.interruptTurn, { threadId: captain }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(captain)),
        Story.advance("10 seconds"),
        ...reactorRuns,
        Story.when(Thread.send(captain, "are you there?")),
        Story.turnStarts(captain, /are you there[\s\S]*assigned these threads[\s\S]*login/),
      ),
  );

  it.effect("a captain made one again hears nothing of threads that left with the role", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      // The message goes out before the move wakes the captain by itself.
      Story.when(Thread.moveToCaptain(login, captain)),
      Story.when(Thread.steer(captain, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: captain,
        text: /assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
      Story.when(Thread.stop(captain)),
      Story.call(Provider.interruptTurn, { threadId: captain }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(captain)),
      Story.advance("10 seconds"),
      ...reactorRuns,
      Story.when(Thread.captain(captain, false)),
      Story.call(Provider.unloadThread, { threadId: captain }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.captain(captain, true)),
      Story.when(Thread.send(captain, "are you there?")),
      Story.turnStarts(captain, /are you there(?![\s\S]*assigned these threads)/),
    ),
  );

  it.effect("a captain made one again hears of a thread its last role gave back unheard", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      ...turnEnds,
      Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
      Story.emit(sent("told", "I have it.")),
      ...turnEnds,
      // An idle captain is not woken for a thread that left, so this stays unheard.
      Story.when(Thread.removeFromCaptain(login)),
      Story.advance("3 seconds"),
      ...reactorRuns,
      Story.when(Thread.captain(captain, false)),
      Story.call(Provider.unloadThread, { threadId: captain }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.captain(captain, true)),
      ...give(login),
      Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
    ),
  );

  const hearsOfLogin = [
    ...give(login),
    Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
    Story.emit(sent("first", "I have the login thread.")),
    ...turnEnds,
    Story.when(Thread.removeFromCaptain(login)),
  ];

  it.effect("a thread that finished more work before it came back is news", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...turnEnds,
      ...hearsOfLogin,
      Story.when(Thread.send(login, "add a test")),
      Story.turnStarts(login),
      Story.emit(Provider.turnCompleted(login)),
      ...give(login),
      Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
      Story.emit(sent("again", "The login thread has a test now.")),
      ...turnEnds,
      ...turnsStarted(3),
    ),
  );

  it.effect("a thread taken back by mistake comes back without a turn", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...turnEnds,
      ...hearsOfLogin,
      ...give(login),
      ...turnsStarted(2),
    ),
  );
});
