import { describe, expect, it } from "@effect/vitest";
import { SlackError } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  SlackEventSource,
  SlackGateway,
  type SlackReadTool,
  type SlackSseFrame,
  type SlackStreamCursor,
} from "./SlackGateway.ts";
import { run, type SlackLiveSignal } from "./SlackLiveEvents.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const MAX_WINDOW = 259_200_000;

type ConnectInput = Parameters<SlackEventSource["Service"]["connect"]>[0];

interface FakeConnection {
  readonly input: ConnectInput;
  readonly frames: Queue.Queue<SlackSseFrame, SlackError | Cause.Done>;
}

const unavailable = new SlackError({ reason: "unavailable", message: "upstream down" });

const withWarningCapture = (warnings: Array<unknown>) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );

const snapshot = (id?: string): SlackSseFrame => ({
  _tag: "Event",
  event: "snapshot",
  data: JSON.stringify({ user_id: "U0000000001", team_id: "T0000000001" }),
  id,
});

const trigger = (eventId: string, id?: string): SlackSseFrame => ({
  _tag: "Event",
  event: "trigger",
  data: JSON.stringify({
    type: "trigger",
    state: { event_id: eventId, kind: "message", channel: "C0000000001", ts: "10.000001" },
  }),
  id,
});

const keepalive: SlackSseFrame = { _tag: "Keepalive" };

const start = Effect.fnUntraced(function* (options: {
  readonly cursor: SlackStreamCursor | undefined;
  readonly catchUpOnFirstConnect?: boolean;
  readonly ticketErrors?: Readonly<Record<number, SlackError>>;
  readonly jitter?: number;
}) {
  yield* TestClock.setTime(NOW);
  const ticketCallTimes: Array<number> = [];
  const connections = yield* Queue.unbounded<FakeConnection>();
  const signals = yield* Queue.unbounded<SlackLiveSignal, Cause.Done>();

  const ticket = Effect.fnUntraced(function* () {
    ticketCallTimes.push(yield* Clock.currentTimeMillis);
    const call = ticketCallTimes.length;
    const error = options.ticketErrors?.[call];
    if (error !== undefined) return yield* error;
    return {
      ticket: `ticket-${call}`,
      stream_url: "https://stream.example.com/live",
      user_id: "U0000000001",
    };
  });
  const gateway = SlackGateway.of({
    call: ((tool: SlackReadTool) =>
      tool === "slack_stream_ticket"
        ? ticket()
        : Effect.die(`unexpected tool ${tool}`)) as SlackGateway["Service"]["call"],
  });
  const source = SlackEventSource.of({
    connect: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const frames = yield* Queue.unbounded<SlackSseFrame, SlackError | Cause.Done>();
          yield* Queue.offer(connections, { input, frames });
          return Stream.fromQueue(frames);
        }),
      ),
  });

  yield* run(options.cursor, {
    catchUpOnFirstConnect: options.catchUpOnFirstConnect === true,
  }).pipe(
    Stream.runIntoQueue(signals),
    Effect.provideService(SlackGateway, gateway),
    Effect.provideService(SlackEventSource, source),
    Effect.provideService(Random.Random, {
      nextIntUnsafe: () => 0,
      nextDoubleUnsafe: () => options.jitter ?? 0,
    }),
    Effect.forkScoped,
  );

  const takeUntilSettled = Effect.fnUntraced(function* () {
    const taken: Array<SlackLiveSignal> = [];
    while (true) {
      const signal = yield* Queue.take(signals);
      taken.push(signal);
      if (signal._tag === "Reconnecting" || signal._tag === "Stopped") return taken;
    }
  });

  return {
    ticketCallTimes,
    nextConnection: Queue.take(connections),
    nextSignal: Queue.take(signals),
    signalsEnded: Effect.flip(Queue.take(signals)),
    takeUntilSettled,
    play: (
      connection: FakeConnection,
      frames: ReadonlyArray<SlackSseFrame>,
      ending: SlackError | "end" | "open" = "end",
    ) =>
      Effect.gen(function* () {
        yield* Queue.offerAll(connection.frames, frames);
        if (ending === "end") yield* Queue.end(connection.frames);
        else if (ending !== "open") yield* Queue.fail(connection.frames, ending);
      }),
  };
});

const recent: SlackStreamCursor = { lastEventId: undefined, lastFrameAt: NOW };

const delayOf = (signal: SlackLiveSignal | undefined) =>
  Effect.map(Clock.currentTimeMillis, (now) =>
    signal?._tag === "Reconnecting" ? signal.retryAt - now : Number.NaN,
  );

describe("SlackLiveEvents.run", () => {
  it.effect("requests a fresh ticket for every connection and hands each its own", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const first = yield* loop.nextConnection;
      yield* loop.play(first, [snapshot()]);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      const second = yield* loop.nextConnection;

      expect(loop.ticketCallTimes).toHaveLength(2);
      expect(Redacted.value(first.input.ticket)).toBe("ticket-1");
      expect(Redacted.value(second.input.ticket)).toBe("ticket-2");
      expect(first.input.streamUrl).toBe("https://stream.example.com/live");
    }),
  );

  it.effect("emits Connected from the snapshot", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      yield* loop.play(yield* loop.nextConnection, [snapshot()]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.filter((signal) => signal._tag === "Connected")).toEqual([
        { _tag: "Connected", userId: "U0000000001", teamId: "T0000000001" },
      ]);
    }),
  );

  it.effect("emits a repeated event_id once, within a connection and across a reconnect", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      yield* loop.play(yield* loop.nextConnection, [
        snapshot(),
        trigger("Ev1"),
        trigger("Ev1"),
        trigger("Ev2"),
      ]);
      const first = yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      yield* loop.play(yield* loop.nextConnection, [trigger("Ev1"), trigger("Ev3")]);
      const second = yield* loop.takeUntilSettled();

      expect(
        [...first, ...second].flatMap((signal) =>
          signal._tag === "Trigger" ? [signal.trigger.state.event_id] : [],
        ),
      ).toEqual(["Ev1", "Ev2", "Ev3"]);
    }),
  );

  it.effect("remembers only the last 1000 event ids", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const fill = Array.from({ length: 1_000 }, (_, index) => trigger(`e${index}`));
      yield* loop.play(yield* loop.nextConnection, [
        ...fill,
        trigger("e0"),
        trigger("e1000"),
        trigger("e0"),
      ]);
      const ids = (yield* loop.takeUntilSettled()).flatMap((signal) =>
        signal._tag === "Trigger" ? [signal.trigger.state.event_id] : [],
      );
      expect(ids).toHaveLength(1_002);
      expect(ids.slice(-2)).toEqual(["e1000", "e0"]);
    }),
  );

  it.effect("skips events it cannot decode and keeps reading", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      yield* loop.play(yield* loop.nextConnection, [
        { _tag: "Event", event: "snapshot", data: "{}", id: undefined },
        { _tag: "Event", event: "trigger", data: "not json", id: undefined },
        { _tag: "Event", event: "trigger", data: '{"type":"trigger"}', id: undefined },
        trigger("Ev1"),
      ]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.filter((signal) => signal._tag === "Connected")).toEqual([]);
      expect(
        signals.flatMap((signal) =>
          signal._tag === "Trigger" ? [signal.trigger.state.event_id] : [],
        ),
      ).toEqual(["Ev1"]);
    }),
  );

  it.effect("resumes from the last id the stream gave, counting id-only frames", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const first = yield* loop.nextConnection;
      expect(first.input.lastEventId).toBeUndefined();
      yield* loop.play(first, [snapshot("1"), trigger("Ev1", "2"), { _tag: "Id", id: "3" }]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.filter((signal) => signal._tag === "Cursor").at(-1)).toEqual({
        _tag: "Cursor",
        cursor: { lastEventId: "3", lastFrameAt: NOW },
      });
      yield* TestClock.adjust(2_000);
      expect((yield* loop.nextConnection).input.lastEventId).toBe("3");
    }),
  );

  it.effect.each([
    ["an hour old", HOUR],
    ["half an hour old", HOUR / 2],
  ] as const)("resumes a stored cursor %s with its id and no CatchUp", ([, age]) =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: { lastEventId: "41", lastFrameAt: NOW - age } });
      const connection = yield* loop.nextConnection;
      expect(connection.input.lastEventId).toBe("41");
      yield* loop.play(connection, [keepalive]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.map((signal) => signal._tag)).toEqual(["Cursor", "Reconnecting"]);
    }),
  );

  it.effect.each([
    ["no cursor", undefined, NOW - MAX_WINDOW],
    ["a cursor one millisecond past the hour", NOW - HOUR - 1, NOW - HOUR - 1],
    ["a cursor two hours old", NOW - 2 * HOUR, NOW - 2 * HOUR],
    ["a cursor four days old", NOW - 4 * 24 * HOUR, NOW - MAX_WINDOW],
  ] as const)("catches up once and connects without Last-Event-ID for %s", ([, at, since]) =>
    Effect.gen(function* () {
      const loop = yield* start({
        cursor: at === undefined ? undefined : { lastEventId: "41", lastFrameAt: at },
      });
      const connection = yield* loop.nextConnection;
      expect(connection.input.lastEventId).toBeUndefined();
      yield* loop.play(connection, [keepalive]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals[0]).toEqual({ _tag: "CatchUp", since });
      expect(signals.filter((signal) => signal._tag === "CatchUp")).toHaveLength(1);
    }),
  );

  it.effect("catches up from a five-minute-old cursor when asked to on the first connect", () =>
    Effect.gen(function* () {
      const since = NOW - 5 * 60_000;
      const loop = yield* start({
        cursor: { lastEventId: "41", lastFrameAt: since },
        catchUpOnFirstConnect: true,
      });
      const connection = yield* loop.nextConnection;
      expect(connection.input.lastEventId).toBeUndefined();
      yield* loop.play(connection, [keepalive]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals[0]).toEqual({ _tag: "CatchUp", since });
      expect(signals.filter((signal) => signal._tag === "CatchUp")).toHaveLength(1);
    }),
  );

  it.effect("keeps asking for the catch-up until a ticket succeeds, then resumes normally", () =>
    Effect.gen(function* () {
      const since = NOW - 5 * 60_000;
      const loop = yield* start({
        cursor: { lastEventId: "41", lastFrameAt: since },
        catchUpOnFirstConnect: true,
        ticketErrors: { 1: unavailable },
      });
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      const second = yield* loop.nextConnection;
      expect(second.input.lastEventId).toBeUndefined();
      yield* loop.play(second, [{ _tag: "Id", id: "7" }]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals[0]).toEqual({ _tag: "CatchUp", since });

      yield* TestClock.adjust(10_000);
      const third = yield* loop.nextConnection;
      expect(third.input.lastEventId).toBe("7");
      yield* loop.play(third, [keepalive]);
      expect(
        (yield* loop.takeUntilSettled()).filter((signal) => signal._tag === "CatchUp"),
      ).toEqual([]);
    }),
  );

  it.effect("catches up once, with the first frame of the first connection that delivers one", () =>
    Effect.gen(function* () {
      const since = NOW - 2 * HOUR;
      const loop = yield* start({ cursor: { lastEventId: "41", lastFrameAt: since } });
      yield* loop.play(yield* loop.nextConnection, []);
      const failed = yield* loop.takeUntilSettled();
      expect(failed.map((signal) => signal._tag)).toEqual(["Reconnecting"]);

      yield* TestClock.adjust(2_000);
      const second = yield* loop.nextConnection;
      expect(second.input.lastEventId).toBeUndefined();
      yield* loop.play(second, [keepalive]);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.map((signal) => signal._tag)).toEqual(["CatchUp", "Cursor", "Reconnecting"]);
      expect(signals[0]).toEqual({ _tag: "CatchUp", since });
    }),
  );

  it.effect("catches up again when a wait between attempts exceeds the hour", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      yield* loop.play(yield* loop.nextConnection, [
        { _tag: "Id", id: "5" },
        { _tag: "Retry", millis: HOUR + 100_000 },
      ]);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(HOUR + 100_000);
      const connection = yield* loop.nextConnection;
      expect(connection.input.lastEventId).toBeUndefined();
      yield* loop.play(connection, [keepalive]);
      expect(yield* loop.nextSignal).toEqual({ _tag: "CatchUp", since: NOW });
    }),
  );

  it.effect("waits the retry duration after a dropped stream before asking for a ticket", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      yield* loop.play(yield* loop.nextConnection, [{ _tag: "Retry", millis: 5_000 }, snapshot()]);
      const signals = yield* loop.takeUntilSettled();
      expect(yield* delayOf(signals.at(-1))).toBe(5_000);
      expect(signals.at(-1)).toMatchObject({ _tag: "Reconnecting", error: undefined });

      yield* TestClock.adjust(4_999);
      expect(loop.ticketCallTimes).toHaveLength(1);
      yield* TestClock.adjust(1);
      yield* loop.nextConnection;
      expect(loop.ticketCallTimes).toEqual([NOW, NOW + 5_000]);
    }),
  );

  it.effect("backs off exponentially while connects fail, capped at five minutes", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const expected = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000];
      const delays: Array<number> = [];
      for (const delay of expected) {
        yield* loop.play(yield* loop.nextConnection, [], unavailable);
        const signals = yield* loop.takeUntilSettled();
        expect(signals.at(-1)).toMatchObject({
          _tag: "Reconnecting",
          error: { reason: "unavailable" },
        });
        delays.push(yield* delayOf(signals.at(-1)));
        const calls = loop.ticketCallTimes.length;
        yield* TestClock.adjust(delay - 1);
        expect(loop.ticketCallTimes).toHaveLength(calls);
        yield* TestClock.adjust(1);
      }
      expect(delays).toEqual(expected);
      yield* loop.play(yield* loop.nextConnection, [], unavailable);
      expect(yield* delayOf((yield* loop.takeUntilSettled()).at(-1))).toBe(300_000);
    }),
  );

  it.effect("resets the backoff once a connection reaches its snapshot", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const delays: Array<number> = [];
      for (const frames of [[], [], [snapshot()], []]) {
        yield* loop.play(
          yield* loop.nextConnection,
          frames,
          frames.length === 0 ? unavailable : "end",
        );
        const delay = yield* delayOf((yield* loop.takeUntilSettled()).at(-1));
        delays.push(delay);
        yield* TestClock.adjust(delay);
      }
      expect(delays).toEqual([2_000, 4_000, 2_000, 2_000]);
    }),
  );

  it.effect("adds at most a fifth of the delay as jitter", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent, jitter: 0.5 });
      yield* loop.play(yield* loop.nextConnection, [], unavailable);
      expect(yield* delayOf((yield* loop.takeUntilSettled()).at(-1))).toBe(2_200);
    }),
  );

  it.effect("reconnects with a fresh ticket when the stream rejects the ticket", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: recent });
      const rejected = new SlackError({ reason: "unauthenticated", message: "401" });
      yield* loop.play(yield* loop.nextConnection, [], rejected);
      const signals = yield* loop.takeUntilSettled();
      expect(signals.at(-1)).toMatchObject({
        _tag: "Reconnecting",
        error: { reason: "unauthenticated" },
      });
      yield* TestClock.adjust(2_000);
      expect(Redacted.value((yield* loop.nextConnection).input.ticket)).toBe("ticket-2");
    }),
  );

  it.effect("waits the rate limit's retry-after before the next ticket request", () =>
    Effect.gen(function* () {
      const limited = new SlackError({
        reason: "rate-limited",
        message: "slow down",
        retryAfterSeconds: 30,
      });
      const loop = yield* start({ cursor: recent, ticketErrors: { 1: limited } });
      const signal = yield* loop.nextSignal;
      expect(signal).toMatchObject({ _tag: "Reconnecting", error: { reason: "rate-limited" } });
      expect(yield* delayOf(signal)).toBe(30_000);
      yield* TestClock.adjust(29_999);
      expect(loop.ticketCallTimes).toHaveLength(1);
      yield* TestClock.adjust(1);
      yield* loop.nextConnection;
      expect(loop.ticketCallTimes).toEqual([NOW, NOW + 30_000]);
    }),
  );

  it.effect.each([86_400, 9_007_199_254_740_991])(
    "caps a ticket retry-after of %s seconds at the reconnect ceiling",
    (retryAfterSeconds) =>
      Effect.gen(function* () {
        const limited = new SlackError({
          reason: "rate-limited",
          message: "slow down",
          retryAfterSeconds,
        });
        const loop = yield* start({ cursor: recent, ticketErrors: { 1: limited } });
        const signal = yield* loop.nextSignal;
        expect(signal).toMatchObject({ _tag: "Reconnecting", retryAt: NOW + 300_000 });
        yield* TestClock.adjust(299_999);
        expect(loop.ticketCallTimes).toHaveLength(1);
        yield* TestClock.adjust(1);
        yield* loop.nextConnection;
        expect(loop.ticketCallTimes).toEqual([NOW, NOW + 300_000]);
      }),
  );

  it.effect.each([
    ["missing-tool", "missing-tool"],
    ["unauthenticated", "unauthenticated"],
    ["not-found", "no-slack"],
  ] as const)("stops when the ticket call fails %s", ([errorReason, stopReason]) =>
    Effect.gen(function* () {
      const error = new SlackError({ reason: errorReason, message: "ticket refused" });
      const loop = yield* start({ cursor: undefined, ticketErrors: { 1: error } });
      expect(yield* loop.nextSignal).toEqual({ _tag: "Stopped", reason: stopReason, error });
      expect((yield* loop.signalsEnded)._tag).toBe("Done");
      expect(loop.ticketCallTimes).toHaveLength(1);
    }),
  );

  it.effect.each(["unavailable", "failed", "missing-scope"] as const)(
    "retries with backoff when the ticket call fails %s",
    (reason) =>
      Effect.gen(function* () {
        const error = new SlackError({ reason, message: "ticket failed" });
        const loop = yield* start({ cursor: recent, ticketErrors: { 1: error, 2: error } });
        const first = yield* loop.nextSignal;
        expect(first).toEqual({ _tag: "Reconnecting", retryAt: NOW + 2_000, error });
        yield* TestClock.adjust(2_000);
        expect(yield* delayOf(yield* loop.nextSignal)).toBe(4_000);
        yield* TestClock.adjust(4_000);
        yield* loop.nextConnection;
        expect(loop.ticketCallTimes).toHaveLength(3);
      }),
  );

  it.effect("emits Cursor on an id change, otherwise at most once a minute", () =>
    Effect.gen(function* () {
      const loop = yield* start({ cursor: { lastEventId: "1", lastFrameAt: NOW } });
      const connection = yield* loop.nextConnection;
      yield* loop.play(connection, [keepalive], "open");
      expect(yield* loop.nextSignal).toEqual({
        _tag: "Cursor",
        cursor: { lastEventId: "1", lastFrameAt: NOW },
      });
      yield* TestClock.adjust(59_999);
      yield* loop.play(connection, [keepalive, { _tag: "Id", id: "2" }], "open");
      expect(yield* loop.nextSignal).toEqual({
        _tag: "Cursor",
        cursor: { lastEventId: "2", lastFrameAt: NOW + 59_999 },
      });
      yield* TestClock.adjust(60_000);
      yield* loop.play(connection, [keepalive], "open");
      expect(yield* loop.nextSignal).toEqual({
        _tag: "Cursor",
        cursor: { lastEventId: "2", lastFrameAt: NOW + 119_999 },
      });
    }),
  );

  it.effect("warns once per distinct failure with only sanitized fields", () => {
    const warnings: Array<unknown> = [];
    const leaky = new SlackError({
      reason: "unavailable",
      message: "upstream down",
      cause: new Error("GET https://stream.example.com/live failed"),
    });
    return Effect.gen(function* () {
      const loop = yield* start({
        cursor: recent,
        ticketErrors: { 1: unavailable, 2: unavailable },
      });
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(4_000);
      yield* loop.play(yield* loop.nextConnection, [snapshot()], unavailable);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      yield* loop.play(yield* loop.nextConnection, [snapshot()], leaky);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      yield* loop.play(yield* loop.nextConnection, [], leaky);
      yield* loop.takeUntilSettled();
      yield* TestClock.adjust(2_000);
      yield* loop.play(yield* loop.nextConnection, [], leaky);
      yield* loop.takeUntilSettled();

      expect(warnings.map((message) => (Array.isArray(message) ? message[1] : message))).toEqual([
        { stage: "ticket", reason: "unavailable", delayMs: 2_000 },
        { stage: "stream", reason: "unavailable", delayMs: 2_000 },
        { stage: "stream", reason: "unavailable", delayMs: 2_000 },
        { stage: "connect", reason: "unavailable", delayMs: 2_000 },
      ]);
      const logged = JSON.stringify(warnings);
      for (const secret of ["ticket-", "stream.example.com", "upstream down"]) {
        expect(logged).not.toContain(secret);
      }
    }).pipe(Effect.provide(withWarningCapture(warnings)));
  });
});
