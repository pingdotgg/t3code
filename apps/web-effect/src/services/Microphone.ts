import type { VoiceMicrophoneEntry } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type BrowserMicrophone, preferredMicrophoneId } from "../domain/composer/microphones.ts";

export class MicrophoneError extends Schema.TaggedError<MicrophoneError>()("MicrophoneError", {
  /** `microphone`: the browser gave no audio input; `record`: the audio graph failed. */
  stage: Schema.Literals(["microphone", "record"]),
  cause: Schema.Defect(),
}) {}

export interface MicrophoneRecording {
  readonly stop: Effect.Effect<void>;
}

/** This device's audio inputs, and recording from the first connected one in a saved order. */
export class Microphone extends Context.Service<
  Microphone,
  {
    /** The connected inputs; labels and ids stay empty until the browser grants the mic. */
    readonly devices: Effect.Effect<ReadonlyArray<BrowserMicrophone>>;
    /** Fires when an input is plugged in or removed. */
    readonly changes: Stream.Stream<void>;
    /** Records until `stop`, handing each processed buffer to `onSamples` (mono, within ±1). */
    readonly record: (
      order: ReadonlyArray<VoiceMicrophoneEntry>,
      onSamples: (samples: Float32Array, sampleRate: number) => void,
    ) => Effect.Effect<MicrophoneRecording, MicrophoneError>;
  }
>()("@t3tools/web-effect/services/Microphone") {}

const mediaDevices = () => (typeof navigator === "undefined" ? undefined : navigator.mediaDevices);

const inputs = (devices: ReadonlyArray<MediaDeviceInfo>): ReadonlyArray<BrowserMicrophone> =>
  devices
    .filter((device) => device.kind === "audioinput")
    .map((device) => ({ deviceId: device.deviceId, label: device.label }));

/** The browser's media devices and Web Audio. */
export const layerBrowser = Layer.succeed(
  Microphone,
  Microphone.of({
    devices: Effect.suspend(() => {
      const devices = mediaDevices();
      if (!devices?.enumerateDevices) return Effect.succeed([]);
      return Effect.tryPromise({
        try: () => devices.enumerateDevices(),
        catch: () => "unavailable" as const,
      }).pipe(
        Effect.map(inputs),
        Effect.orElseSucceed(() => []),
      );
    }),
    changes: Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const devices = mediaDevices();
          const listener = () => Queue.offerUnsafe(queue, undefined);
          devices?.addEventListener?.("devicechange", listener);
          return () => devices?.removeEventListener?.("devicechange", listener);
        }),
        (remove) => Effect.sync(remove),
      ),
    ),
    record: Effect.fn("Microphone.record")(function* (order, onSamples) {
      const stream = yield* Effect.tryPromise({
        try: async () => {
          // Rejects where the browser has no media devices, such as plain HTTP.
          const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
          const deviceId = preferredMicrophoneId(order, inputs(devices));
          return navigator.mediaDevices.getUserMedia({
            audio: deviceId
              ? { channelCount: 1, deviceId: { exact: deviceId } }
              : { channelCount: 1 },
          });
        },
        catch: (cause) => new MicrophoneError({ stage: "microphone", cause }),
      });
      return yield* Effect.try({
        try: (): MicrophoneRecording => {
          const context = new AudioContext({ sampleRate: 16_000 });
          // Small buffers keep the level meter close to the voice.
          const processor = context.createScriptProcessor(1024, 1, 1);
          processor.onaudioprocess = (event) =>
            // The browser's resampler can overshoot ±1, which the server rejects (apps/web).
            onSamples(
              event.inputBuffer
                .getChannelData(0)
                .map((sample) => Math.max(-1, Math.min(1, sample))),
              context.sampleRate,
            );
          context.createMediaStreamSource(stream).connect(processor);
          processor.connect(context.destination);
          return {
            stop: Effect.sync(() => {
              processor.disconnect();
              for (const track of stream.getTracks()) track.stop();
              context.close().catch(() => undefined);
            }),
          };
        },
        catch: (cause) => new MicrophoneError({ stage: "record", cause }),
      });
    }),
  }),
);
