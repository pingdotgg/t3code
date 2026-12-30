import { it } from "@effect/vitest";
import { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import { makeReplyVoice } from "./TandemReplyVoice.ts";
import type * as TandemVoice from "./TandemVoice.ts";

const piece = (n: number) => ({ pcm: Int16Array.from([n]), rate: 24_000 });

const setup = (
  speaker: TandemVoice.ReplySpeaker | null,
  kokoro: (text: string) => Stream.Stream<TandemVoice.KokoroAudio, SpeechSynthesisError>,
) =>
  Effect.gen(function* () {
    const played: Array<{ sample: number; first: boolean }> = [];
    const spoken: Array<string> = [];
    const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
    const reply = yield* makeReplyVoice({
      speaker: () => Effect.succeed(speaker),
      kokoro: (text) => kokoro(text),
      play: (pcm, _rate, first) => Effect.sync(() => void played.push({ sample: pcm[0]!, first })),
      speak: (text) => Effect.sync(() => void spoken.push(text)),
    }).pipe(Effect.provide(TandemTelemetry.layerTest(events)));
    return { reply, played, spoken, events };
  });

it.effect("stays silent when nobody should read the reply", () =>
  Effect.gen(function* () {
    const { reply, played, spoken } = yield* setup(null, () => Stream.empty);
    expect(yield* reply.say("Hi.", false)).toEqual({ spoken: false });
    expect([played, spoken]).toEqual([[], []]);
  }),
);

it.effect("hands Apple the whole reply", () =>
  Effect.gen(function* () {
    const { reply, spoken, events } = yield* setup({ engine: "apple" }, () => Stream.empty);
    expect(yield* reply.say("Which calendar?", true)).toEqual({ spoken: true });
    expect(spoken).toEqual(["Which calendar?"]);
    expect(events).toEqual([
      { event: "tandem.reply", properties: { engine: "apple", outcome: "spoken" } },
    ]);
  }),
);

it.effect("plays Kokoro piece by piece, the first one cutting off what was playing", () =>
  Effect.gen(function* () {
    const { reply, played } = yield* setup({ engine: "kokoro", voice: "af_heart", speed: 1 }, () =>
      Stream.make(piece(1), piece(2), piece(3)),
    );
    const result = yield* reply.say("One. Two. Three.", false);
    expect(result.spoken).toBe(true);
    expect(typeof result.firstSoundMs).toBe("number");
    yield* reply.idle;
    expect(played).toEqual([
      { sample: 1, first: true },
      { sample: 2, first: false },
      { sample: 3, first: false },
    ]);
  }),
);

it.effect("a new reply stops the rest of the one before", () =>
  Effect.gen(function* () {
    const gate = yield* Queue.unbounded<TandemVoice.KokoroAudio>();
    const { reply, played } = yield* setup(
      { engine: "kokoro", voice: "af_heart", speed: 1 },
      (text) =>
        text === "old"
          ? Stream.make(piece(1)).pipe(Stream.concat(Stream.fromQueue(gate)))
          : Stream.make(piece(9)),
    );
    yield* reply.say("old", false);
    yield* reply.say("new", false);
    yield* Queue.offer(gate, piece(2));
    yield* reply.idle;
    expect(played).toEqual([
      { sample: 1, first: true },
      { sample: 9, first: true },
    ]);
  }),
);

it.effect("reports nothing spoken when Kokoro fails before its first sound", () =>
  Effect.gen(function* () {
    const { reply, played, events } = yield* setup(
      { engine: "kokoro", voice: "af_heart", speed: 1 },
      () => Stream.fail(new SpeechSynthesisError({ provider: "local", reason: "unavailable" })),
    );
    expect(yield* reply.say("Hi.", false)).toEqual({ spoken: false });
    expect(played).toEqual([]);
    expect(events).toEqual([
      { event: "tandem.reply", properties: { engine: "kokoro", outcome: "failed" } },
    ]);
  }),
);

it.effect("Stop at any moment of a reply's start still ends it", () =>
  Effect.gen(function* () {
    for (let steps = 0; steps < 30; steps++) {
      const { reply } = yield* setup({ engine: "kokoro", voice: "af_heart", speed: 1 }, () =>
        Stream.make(piece(1)),
      );
      const saying = yield* Effect.forkChild(reply.say("Hi.", false));
      for (let step = 0; step < steps; step++) yield* Effect.yieldNow;
      yield* reply.stop;
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
      expect(saying.pollUnsafe(), `Stop after ${steps} steps`).toBeDefined();
    }
  }),
);
