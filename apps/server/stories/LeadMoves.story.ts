import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread, type Steps } from "../testkit/story/Story.ts";

describe("Spec: what a working lead hears of moved threads", () => {
  const make = Story.make({
    name: "lead-moves",
    settings: { leadsEnabled: true },
    leadReactor: true,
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
  const lead = Thread.ref("lead");
  const login = Thread.ref("login");
  const docs = Thread.ref("docs");
  const payments = Thread.ref("payments");

  const sent = (id: string, text: string) =>
    Provider.turnItem(lead, {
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
  const busyLead = [
    Story.when(Thread.create(lead, { lead: true })),
    Story.when(Thread.send(lead, "ship the release")),
    Story.turnStarts(lead),
    Story.emit(sent("ready", "On it.")),
  ];
  const give = (thread: ThreadId) => [
    Story.when(Thread.moveToLead(thread, lead)),
    Story.advance("3 seconds"),
    ...reactorRuns,
  ];
  const turnEnds = [Story.emit(Provider.turnCompleted(lead)), ...reactorRuns];
  const turnsStarted = (expected: number) => [
    Story.projection(lead, ({ runs }) =>
      assert.strictEqual(
        runs.filter((run) => run.status !== "queued" && run.status !== "cancelled").length,
        expected,
      ),
    ),
    // A dropped wake must not hide the lead's answer.
    Story.shell(lead, ({ status }) => assert.strictEqual(status, "completed")),
  ];

  it.effect("one turn tells it about threads given one after the other", () =>
    story(
      ...[login, docs, payments].flatMap(idleThread),
      ...busyLead,
      ...[login, docs, payments].flatMap(give),
      ...turnEnds,
      Story.turnStarts(lead, /assigned these threads[\s\S]*login[\s\S]*docs[\s\S]*payments/),
      Story.emit(sent("told", "I have all three.")),
      ...turnEnds,
      ...turnsStarted(2),
    ),
  );

  it.effect("an undone move starts no turn", () =>
    story(
      ...idleThread(login),
      ...busyLead,
      ...give(login),
      Story.when(Thread.removeFromLead(login)),
      Story.advance("3 seconds"),
      ...reactorRuns,
      ...turnEnds,
      ...turnsStarted(1),
    ),
  );

  it.effect("a move the user's own message already brought starts no turn", () =>
    story(
      ...idleThread(login),
      ...busyLead,
      ...give(login),
      Story.when(Thread.queue(lead, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: lead,
        text: /^take care of the login thread[\s\S]*assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(lead, { status: "completed" })),
      Story.emit(sent("told", "I have it.")),
      ...turnEnds,
      ...turnsStarted(1),
    ),
  );

  it.effect("a thread given while it reads about another gets its own turn", () =>
    story(
      ...[login, docs].flatMap(idleThread),
      ...busyLead,
      ...give(login),
      ...turnEnds,
      Story.turnStarts(lead, /assigned these threads[\s\S]*login/),
      ...give(docs),
      Story.emit(sent("one", "I have the login thread.")),
      ...turnEnds,
      Story.turnStarts(lead, /assigned these threads[\s\S]*docs/),
      Story.emit(sent("two", "And the docs.")),
      ...turnEnds,
      ...turnsStarted(3),
    ),
  );

  it.effect("undoing the last of two moves still tells an idle lead about the first", () =>
    story(
      ...[login, docs].flatMap(idleThread),
      ...busyLead,
      ...turnEnds,
      Story.advance("10 seconds"),
      Story.when(Thread.moveToLead(login, lead)),
      Story.advance("600 millis"),
      Story.when(Thread.moveToLead(docs, lead)),
      // The first move's own wake left it to the second.
      Story.advance("600 millis"),
      ...reactorRuns,
      ...turnsStarted(1),
      Story.when(Thread.removeFromLead(docs)),
      Story.advance("3 seconds"),
      ...reactorRuns,
      Story.turnStarts(lead, /assigned these threads(?![\s\S]*docs)[\s\S]*login/),
    ),
  );

  it.effect("a lead stopped before it read about a move hears of it with its next message", () =>
    story(
      ...idleThread(login),
      ...busyLead,
      ...give(login),
      Story.when(Thread.steer(lead, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: lead,
        text: /assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(lead, { status: "pending" })),
      Story.when(Thread.stop(lead)),
      Story.call(Provider.interruptTurn, { threadId: lead }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(lead)),
      Story.advance("10 seconds"),
      ...reactorRuns,
      Story.when(Thread.send(lead, "are you there?")),
      Story.turnStarts(lead, /are you there[\s\S]*assigned these threads[\s\S]*login/),
    ),
  );

  it.effect("a lead made one again hears nothing of threads that left with the role", () =>
    story(
      ...idleThread(login),
      ...busyLead,
      // The message goes out before the move wakes the lead by itself.
      Story.when(Thread.moveToLead(login, lead)),
      Story.when(Thread.steer(lead, "take care of the login thread")),
      Story.call(Provider.steerTurn, {
        threadId: lead,
        text: /assigned these threads[\s\S]*login/,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(lead, { status: "pending" })),
      Story.when(Thread.stop(lead)),
      Story.call(Provider.interruptTurn, { threadId: lead }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(lead)),
      Story.advance("10 seconds"),
      ...reactorRuns,
      Story.when(Thread.lead(lead, false)),
      Story.call(Provider.unloadThread, { threadId: lead }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.lead(lead, true)),
      Story.when(Thread.send(lead, "are you there?")),
      Story.turnStarts(lead, /are you there(?![\s\S]*assigned these threads)/),
    ),
  );
});
