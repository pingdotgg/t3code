import { expect, it } from "@effect/vitest";
import { TandemSurfaceRequest } from "@t3tools/contracts/tandemSurface";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { MacHelper } from "./DesktopControl.ts";
import type * as TandemLocalHearing from "./TandemLocalHearing.ts";
import * as TandemSurface from "./TandemSurface.ts";

const decodeRequest = Schema.decodeSync(Schema.fromJsonString(TandemSurfaceRequest));

/** A helper that names every call it gets, and the desktop app's end of the pipes. */
const setup = Effect.gen(function* () {
  const helperCalls: Array<string> = [];
  const gone = yield* Queue.unbounded<void>();
  const said = (name: string) => () => Effect.sync(() => void helperCalls.push(name));
  /** It answers nothing while it runs a batch. */
  const busy = { now: false };
  // Only what the surface touches.
  const helper = {
    exits: Stream.never,
    gone: Stream.fromQueue(gone),
    stops: Stream.never,
    prompts: Stream.never,
    stop: said("stop")(),
    voice: () => Effect.suspend(() => (busy.now ? Effect.never : said("voice")())),
    status: () => Effect.suspend(() => (busy.now ? Effect.never : said("status")())),
    play: said("play"),
    openLauncher: said("launcher")(),
    act: () => Effect.sync(() => (helperCalls.push("act"), { results: [] })),
  } as unknown as MacHelper["Service"];
  const fromApp = yield* Queue.unbounded<string>();
  const toApp = yield* Queue.unbounded<TandemSurfaceRequest>();
  /** The speech model, by what became of it. */
  const model: Array<string> = [];
  const ears: TandemLocalHearing.Ears = {
    ready: Effect.succeed(true),
    open: Effect.acquireRelease(
      Effect.sync(() => {
        model.push("loaded");
        return {
          vadPath: undefined,
          model: {
            backend: "test",
            begin: async () => {},
            feed: async () => ({ revision: 1, text: { committed: "Open", tentative: "" } }),
            finish: async () => "Open Mail.",
            reset: async () => {},
          },
        };
      }),
      () => Effect.sync(() => void model.push("gone")),
    ),
  };
  const surface = yield* TandemSurface.fromLines(Stream.fromQueue(fromApp), (line) =>
    Queue.offer(toApp, decodeRequest(line)),
  );
  const say = (line: object) => Queue.offer(fromApp, JSON.stringify(line));
  const app = {
    say,
    /** Answers the next request and returns what it asked. */
    next: Effect.gen(function* () {
      const { id, request } = yield* Queue.take(toApp);
      yield* say({ id, ok: true });
      return request;
    }),
    asked: Queue.size(toApp),
  };
  return {
    busy,
    helperCalls,
    gone,
    app,
    toApp,
    tandem: yield* TandemSurface.drawnBy(helper, surface, ears),
    model,
  };
});

it.effect("the desktop app gets the pill only while the live session is on", () =>
  Effect.gen(function* () {
    const { helperCalls, gone, app, tandem } = yield* setup;
    const pointer = [{ kind: "click", at: { x: 1, y: 1 } }] as never;
    yield* tandem.voice(false, false, "apple", false);
    yield* tandem.status(true, "Reading");
    yield* tandem.act(pointer, 1);
    yield* tandem.openLauncher;
    expect(helperCalls).toEqual(["voice", "status", "act", "launcher"]);
    expect(yield* app.asked).toBe(0);

    const on = yield* Effect.forkChild(tandem.voice(false, false, "apple", true));
    expect(yield* app.next).toEqual({ op: "voice", session: true });
    yield* Fiber.join(on);

    // The agent's clicks land under the pill, which takes the user's again afterwards.
    helperCalls.length = 0;
    const acting = yield* Effect.forkChild(tandem.act(pointer, 1));
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: true });
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: false });
    yield* Fiber.join(acting);
    expect(helperCalls).toEqual(["act"]);

    // So do its keys, when the user is typing to Tandem.
    const typing = yield* Effect.forkChild(
      tandem.act([{ kind: "type", text: "yes" }, ...pointer] as never, 1),
    );
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: true });
    expect(yield* app.next).toEqual({ op: "keyboard-passthrough", on: true });
    // The keyboard first: a click has already moved it.
    expect(yield* app.next).toEqual({ op: "keyboard-passthrough", on: false });
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: false });
    yield* Fiber.join(typing);

    // However the helper ended, the server knows nothing of the app's call or cards any more.
    yield* Queue.offer(gone, undefined);
    expect(yield* app.next).toEqual({ op: "helper-gone" });
    const stopping = yield* Effect.forkChild(tandem.stop);
    expect(yield* app.next).toEqual({ op: "voice", session: false });
    yield* Fiber.join(stopping);
    yield* Queue.offer(gone, undefined);
    yield* Effect.yieldNow;
    expect(yield* app.asked).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("each reply goes to the request it answers, around what the user does", () =>
  Effect.gen(function* () {
    const { app, toApp, tandem } = yield* setup;
    const prompt = yield* tandem.prompts.pipe(Stream.runHead, Effect.forkChild);
    const first = yield* Effect.forkChild(Effect.flip(tandem.cards.clear("a")));
    const second = yield* Effect.forkChild(tandem.cards.clear("b"));
    const [a, b] = [yield* Queue.take(toApp), yield* Queue.take(toApp)];
    yield* app.say({ id: b.id, ok: true });
    yield* app.say({ event: "prompt", text: "Open my calendar", generation: 1 });
    yield* app.say({ id: a.id, ok: false, error: "Tandem's live session is off." });
    yield* Fiber.join(second);
    expect((yield* Fiber.join(first)).message).toContain("live session is off");
    expect(yield* Fiber.join(prompt)).toMatchObject({
      value: { kind: "prompt", text: "Open my calendar", generation: 1 },
    });
  }).pipe(Effect.scoped),
);

it.effect("a batch holds up nothing about the microphone", () =>
  Effect.gen(function* () {
    const { app, tandem, busy } = yield* setup;
    const on = yield* Effect.forkChild(tandem.voice(false, true, "apple", true));
    yield* app.next;
    yield* Fiber.join(on);

    busy.now = true;
    const status = yield* Effect.forkChild(tandem.status(true, "Reading"));
    expect(yield* app.next).toEqual({ op: "status", working: true, text: "Reading" });
    yield* Fiber.join(status);
    const line = yield* Effect.forkChild(tandem.call({ microphone: "off" }));
    expect(yield* app.next).toEqual({ op: "call", line: { microphone: "off" } });
    yield* Fiber.join(line);
    yield* Effect.forkChild(tandem.voice(false, false, "apple", false));
    expect(yield* app.next).toEqual({ op: "voice", session: false });
  }).pipe(Effect.scoped),
);

it.effect("what the call hears is the pill's words, and replies play where the microphone is", () =>
  Effect.gen(function* () {
    const { app, tandem } = yield* setup;
    const on = yield* Effect.forkChild(tandem.voice(false, true, "apple", true));
    yield* app.next;
    yield* Fiber.join(on);

    const heard = yield* tandem.prompts.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    const call = { callId: "c", rev: 3, settled: 1, audioMs: 900 };
    yield* app.say({ event: "transcript", id: "c:1", text: "Open", quietMs: 300, call });
    yield* app.say({
      event: "utterance",
      id: "c:1",
      text: "Open Mail",
      quietMs: 1_000,
      otherAccount: true,
      call: { ...call, rev: 4 },
    });
    expect(yield* Fiber.join(heard)).toMatchObject([
      { kind: "transcript", id: "c:1", text: "Open", quietMs: 300, call },
      {
        kind: "utterance",
        id: "c:1",
        rev: 4,
        final: true,
        text: "Open Mail",
        quietMs: 1_000,
        otherAccount: true,
      },
    ]);

    const playing = yield* Effect.forkChild(tandem.play(new Int16Array([1, -2]), 24_000, true, 7));
    expect(yield* app.next).toEqual({
      op: "play",
      pcm: new Uint8Array([1, 0, 254, 255]),
      rate: 24_000,
      first: true,
      turn: 7,
    });
    yield* Fiber.join(playing);
  }).pipe(Effect.scoped),
);

it.effect("the speech model is there only while the live session is on and someone speaks", () =>
  Effect.gen(function* () {
    const { app, tandem, model } = yield* setup;
    const sound = { event: "local-audio", stream: 1, pcm: "AAA=" };
    yield* app.say(sound);
    const on = yield* Effect.forkChild(tandem.voice(false, true, "apple", true));
    expect(yield* app.next).toEqual({ op: "voice", session: true });
    yield* Fiber.join(on);
    yield* app.say({ event: "listening", state: "listening" });
    expect(yield* app.next).toEqual({ op: "local-hearing", ready: true });
    expect(model).toEqual([]);
    yield* app.say(sound);
    expect(yield* app.next).toMatchObject({ op: "local-words", text: "Open", done: false });
    yield* app.say({ event: "local-end", stream: 1, finish: true });
    expect(yield* app.next).toMatchObject({ op: "local-words", text: "Open Mail.", done: true });

    // The app's own words come back as the pill's.
    const heard = yield* tandem.prompts.pipe(Stream.runHead, Effect.forkChild);
    yield* Effect.yieldNow;
    yield* app.say({ event: "utterance", id: "pc:1", text: "Open Mail.", quietMs: 700 });
    expect(yield* Fiber.join(heard)).toMatchObject({
      value: { kind: "utterance", id: "pc:1", final: true, quietMs: 700, call: undefined },
    });

    const off = yield* Effect.forkChild(tandem.voice(false, true, "apple", false));
    expect(yield* app.next).toEqual({ op: "voice", session: false });
    yield* Fiber.join(off);
    expect(model).toEqual(["loaded", "gone"]);
    yield* app.say({ ...sound, stream: 2 });
    yield* Effect.yieldNow;
    expect(model).toHaveLength(2);
  }).pipe(Effect.scoped),
);
