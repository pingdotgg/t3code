import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import {
  type BrowserMicrophone,
  preferredMicrophoneId,
} from "../src/domain/composer/microphones.ts";
import {
  Microphone,
  MicrophoneError,
  type MicrophoneInterruption,
} from "../src/services/Microphone.ts";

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
    /** Fails every recording open now on its own, as an unplugged mic or stopped audio does. */
    readonly interrupt: (interruption: MicrophoneInterruption) => void;
    /** How many recordings opened, stopped or not. */
    readonly opened: () => number;
    /** Holds the next recording's stop, as a slow audio read, until the returned effect runs. */
    readonly holdNextStop: () => Effect.Effect<void>;
    /** The input each recording opened, as the browser picks it from the saved order; null is the default input. */
    readonly openedDevices: () => ReadonlyArray<string | null>;
  }
>()("@t3tools/web-effect/testkit/FakeMicrophone") {}

/** A microphone with one input that hears nothing until a test says something. */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    let devices: ReadonlyArray<BrowserMicrophone> = [{ deviceId: "mic-1", label: "Microphone" }];
    let nextFailure: string | null = null;
    const listeners = new Set<(samples: Float32Array, sampleRate: number) => void>();
    const interruptions = new Set<(interruption: MicrophoneInterruption) => void>();
    let opened = 0;
    let heldStop: Deferred.Deferred<void> | null = null;
    const openedDevices: Array<string | null> = [];
    const microphone = Microphone.of({
      devices: Effect.sync(() => devices),
      changes: Stream.fromPubSub(changes),
      record: (order, onSamples, onInterrupted) =>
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
          openedDevices.push(preferredMicrophoneId(order, devices) || null);
          listeners.add(onSamples);
          interruptions.add(onInterrupted);
          return Effect.succeed({
            stop: Effect.suspend(() => {
              const held = heldStop;
              heldStop = null;
              return held === null ? Effect.void : Deferred.await(held);
            }).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  listeners.delete(onSamples);
                  interruptions.delete(onInterrupted);
                }),
              ),
            ),
          });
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
      interrupt: (interruption) => {
        for (const listener of interruptions) listener(interruption);
      },
      opened: () => opened,
      holdNextStop: () => {
        const held = Deferred.makeUnsafe<void>();
        heldStop = held;
        return Deferred.succeed(held, undefined).pipe(Effect.asVoid);
      },
      openedDevices: () => openedDevices,
    });
    return Context.make(Microphone, microphone).pipe(Context.add(FakeMicrophone, control));
  }),
);
