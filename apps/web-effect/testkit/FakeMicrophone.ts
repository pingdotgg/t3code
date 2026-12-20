import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { BrowserMicrophone } from "../src/domain/composer/microphones.ts";
import { Microphone, MicrophoneError } from "../src/services/Microphone.ts";

const SAMPLE_RATE = 16_000;

/** Drives the app's `Microphone`: which inputs exist, opens that fail, what a recording hears. */
export class FakeMicrophone extends Context.Service<
  FakeMicrophone,
  {
    /** Fails the next recording's open, as a browser does (`NotFoundError`, `NotAllowedError`). */
    readonly failNextOpen: (name: string) => void;
    /** Replaces the connected inputs and fires a device change. */
    readonly setDevices: (devices: ReadonlyArray<BrowserMicrophone>) => Effect.Effect<void>;
    /** Delivers `samples` to every recording open now. */
    readonly say: (samples: Float32Array) => void;
    /** How many recordings opened, stopped or not. */
    readonly opened: () => number;
  }
>()("@t3tools/web-effect/testkit/FakeMicrophone") {}

/** A microphone with one input that hears nothing until a test says something. */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    let devices: ReadonlyArray<BrowserMicrophone> = [{ deviceId: "mic-1", label: "Microphone" }];
    let nextFailure: string | null = null;
    const listeners = new Set<(samples: Float32Array, sampleRate: number) => void>();
    let opened = 0;
    const microphone = Microphone.of({
      devices: Effect.sync(() => devices),
      changes: Stream.fromPubSub(changes),
      record: (_order, onSamples) =>
        Effect.suspend(() => {
          const failure = nextFailure;
          nextFailure = null;
          if (failure !== null) {
            return Effect.fail(
              new MicrophoneError({
                stage: "microphone",
                cause: Object.assign(new Error(failure), { name: failure }),
              }),
            );
          }
          opened += 1;
          listeners.add(onSamples);
          return Effect.succeed({ stop: Effect.sync(() => void listeners.delete(onSamples)) });
        }),
    });
    const control = FakeMicrophone.of({
      failNextOpen: (name) => {
        nextFailure = name;
      },
      setDevices: (next) =>
        Effect.suspend(() => {
          devices = next;
          return PubSub.publish(changes, undefined);
        }),
      say: (samples) => {
        for (const listener of listeners) listener(samples, SAMPLE_RATE);
      },
      opened: () => opened,
    });
    return Context.make(Microphone, microphone).pipe(Context.add(FakeMicrophone, control));
  }),
);
