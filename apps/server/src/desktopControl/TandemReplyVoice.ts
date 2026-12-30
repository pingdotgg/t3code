/**
 * Reads a Tandem reply aloud in the chosen voice. Kokoro's pieces go to the speaker as each is
 * synthesized, so the first sentence plays while the rest are still being made, and a new reply
 * cuts off the old one. In the live session `TandemReplyTurns.ts` has each wait for the last.
 */
import type { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import type { TandemVoicePreviewInput } from "@t3tools/contracts/tandemVoice";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import type * as TandemVoice from "./TandemVoice.ts";

export interface SaidAloud {
  readonly spoken: boolean;
  /** From the request to the first audio handed to the speaker, for Kokoro. */
  readonly firstSoundMs?: number;
}

const SILENT: SaidAloud = { spoken: false };

export const makeReplyVoice = Effect.fn("TandemReplyVoice.make")(function* (sink: {
  readonly speaker: TandemVoice.TandemVoice["Service"]["speaker"];
  readonly kokoro: TandemVoice.TandemVoice["Service"]["kokoro"];
  /** Queues PCM on the speaker; `first` cuts off whatever is playing. */
  readonly play: (
    pcm: Int16Array,
    rate: number,
    first: boolean,
    turn?: number,
  ) => Effect.Effect<void, DesktopControlUnavailableError>;
  /** Apple's voice, which also cuts off whatever is playing. */
  readonly speak: (
    text: string,
    turn?: number,
  ) => Effect.Effect<void, DesktopControlUnavailableError>;
}) {
  const scope = yield* Effect.scope;
  const recordTandem = yield* TandemTelemetry.recorder;
  const playing = yield* Ref.make<Fiber.Fiber<void> | undefined>(undefined);

  const stopPlaying = Ref.getAndSet(playing, undefined).pipe(
    Effect.flatMap((fiber) => (fiber === undefined ? Effect.void : Fiber.interrupt(fiber))),
  );

  const say = Effect.fn("TandemReplyVoice.say")(function* (
    text: string,
    aloud: boolean,
    choice?: TandemVoicePreviewInput,
    /** Names it where it plays, which then says when it is over. */
    turn?: number,
  ): Effect.fn.Return<SaidAloud> {
    const speaker = yield* sink.speaker(aloud, choice);
    if (speaker === null) return SILENT;
    yield* stopPlaying;
    if (speaker.engine === "apple") {
      return yield* sink.speak(text, turn).pipe(
        Effect.as<SaidAloud>({ spoken: true }),
        Effect.orElseSucceed(() => SILENT),
        Effect.tap(({ spoken }) =>
          recordTandem("tandem.reply", { engine: "apple", outcome: spoken ? "spoken" : "failed" }),
        ),
      );
    }
    const began = yield* Clock.currentTimeMillis;
    const firstSound = yield* Deferred.make<number | undefined>();
    let failed = false;
    let first = true;
    const fiber = yield* sink.kokoro(text, speaker.voice, speaker.speed).pipe(
      Stream.runForEach((audio) =>
        sink.play(audio.pcm, audio.rate, first, turn).pipe(
          Effect.andThen(
            first
              ? Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) => Deferred.succeed(firstSound, now - began)),
                )
              : Effect.void,
          ),
          Effect.tap(() => Effect.sync(() => (first = false))),
        ),
      ),
      Effect.tapError(() => Effect.sync(() => (failed = true))),
      Effect.tapError((error) =>
        Effect.logWarning("Tandem could not read a reply with Kokoro.", { error: String(error) }),
      ),
      Effect.ignore,
      Effect.ensuring(Deferred.succeed(firstSound, undefined)),
      // Stopped before its first step, it would never tell of a first sound.
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* Ref.set(playing, fiber);
    const firstSoundMs = yield* Deferred.await(firstSound);
    // Timings only, never what was said.
    yield* Effect.logInfo("tandem.voice.kokoro", {
      characters: text.length,
      voice: speaker.voice,
      firstSoundMs,
    });
    // A reply cut off before its first sound, by the next one, neither played nor failed.
    if (failed || firstSoundMs !== undefined) {
      yield* recordTandem("tandem.reply", {
        engine: "kokoro",
        outcome: firstSoundMs === undefined ? "failed" : "spoken",
        firstSoundMs,
      });
    }
    return firstSoundMs === undefined ? SILENT : { spoken: true, firstSoundMs };
  });

  /** Resolves once the reply playing now has handed all its audio to the speaker. */
  const idle = Ref.get(playing).pipe(
    Effect.flatMap((fiber) => (fiber === undefined ? Effect.void : Fiber.await(fiber))),
    Effect.asVoid,
  );

  return { say, idle, stop: stopPlaying };
});
