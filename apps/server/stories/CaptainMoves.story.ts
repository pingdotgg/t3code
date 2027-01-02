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
  const steerBringsTheNews = [
    Story.when(Thread.queue(captain, "take care of the login thread")),
    Story.call(Provider.steerTurn, {
      threadId: captain,
      text: /assigned these threads[\s\S]*login/,
    }),
  ];
  const stop = [
    Story.when(Thread.stop(captain)),
    Story.call(Provider.interruptTurn, { threadId: captain }),
    Story.succeed(Provider.interruptTurn),
  ];
  const stopped = [Story.emit(Provider.turnInterrupted(captain)), ...reactorRuns];
  const nextMessage = (text: RegExp) => [
    Story.when(Thread.send(captain, "what now?")),
    Story.turnStarts(captain, text),
  ];
  const hearsOfLogin = /^what now\?[\s\S]*assigned these threads[\s\S]*login/;

  it.effect.each([
    {
      stopped: "after the provider took it",
      steps: [Story.succeed(Provider.steerTurn), ...stop, ...stopped],
    },
    {
      stopped: "while the provider was taking it",
      steps: [
        ...stop,
        Story.emit(Provider.steerUpdated(captain, { status: "cancelled" })),
        ...stopped,
        Story.succeed(Provider.steerTurn),
        ...reactorRuns,
      ],
    },
  ])("a move in a message it never read, stopped $stopped, comes with the next", ({ steps }) =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      ...steerBringsTheNews,
      ...steps,
      ...nextMessage(hearsOfLogin),
    ),
  );

  it.effect("a message it never read brings its move again when it is sent again", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      ...steerBringsTheNews,
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(captain, { status: "pending" })),
      ...turnEnds,
      Story.turnStarts(captain, /^take care of the login thread[\s\S]*assigned these threads/),
    ),
  );

  it.effect("a thread it gave back is not assigned again by a message it never read", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      ...steerBringsTheNews,
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.removeFromCaptain(login, { byCaptain: true })),
      ...stop,
      ...stopped,
      ...nextMessage(/^what now\?(?![\s\S]*assigned these threads)/),
    ),
  );

  it.effect("a move it heard of in a turn the user stopped is not repeated", () =>
    story(
      ...idleThread(login),
      ...busyCaptain,
      ...give(login),
      ...turnEnds,
      Story.turnStarts(captain, /assigned these threads[\s\S]*login/),
      ...stop,
      ...stopped,
      ...nextMessage(/^what now\?(?![\s\S]*assigned these threads)/),
    ),
  );
});
