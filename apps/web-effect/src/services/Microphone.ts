import type { VoiceMicrophoneEntry } from "@t3tools/contracts/settings";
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

/** apps/web's browserPcmCapture failures mid-recording: the mic went away or the audio stopped. */
export type MicrophoneInterruption = "microphone-disconnected" | "microphone-failed";

/** A track can mute for a moment (a device renegotiating) and recover with the take intact. */
const MUTE_GRACE_MS = 1_000;

// One 16-bit step: the browser's noise suppression fades for seconds after a microphone goes
// silent, so its output is not exactly zero.
const SOUND_THRESHOLD = 1 / 32_768;
const isSound = (sample: number) => Math.abs(sample) >= SOUND_THRESHOLD;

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
    /**
     * Records until `stop`, handing each processed buffer to `onSamples` (mono, within ±1), and
     * telling `onInterrupted` if the recording fails on its own before then.
     */
    readonly record: (
      order: ReadonlyArray<VoiceMicrophoneEntry>,
      onSamples: (samples: Float32Array, sampleRate: number) => void,
      onInterrupted: (interruption: MicrophoneInterruption) => void,
    ) => Effect.Effect<MicrophoneRecording, MicrophoneError>;
  }
>()("@t3tools/web-effect/services/Microphone") {}

const mediaDevices = () => (typeof navigator === "undefined" ? undefined : navigator.mediaDevices);

const inputs = (devices: ReadonlyArray<MediaDeviceInfo>): ReadonlyArray<BrowserMicrophone> =>
  devices
    .filter((device) => device.kind === "audioinput")
    .map((device) => ({ deviceId: device.deviceId, label: device.label }));

/**
 * apps/web's browserPcmCapture: an ended track, a track muted past a grace period that has
 * gone quiet too, or an audio context that leaves "running" fails the recording instead of
 * recording silence. Aborting the returned controller stops watching.
 */
export const watchRecording = (
  stream: Pick<MediaStream, "getTracks">,
  context: Pick<AudioContext, "state" | "addEventListener">,
  /** Whether the input carried sound lately: Windows can flag a microphone that still does. */
  heardSound: () => boolean,
  onInterrupted: (interruption: MicrophoneInterruption) => void,
) => {
  const watch = new AbortController();
  const { signal } = watch;
  let muteTimeout: ReturnType<typeof setTimeout> | undefined;
  const report = (interruption: MicrophoneInterruption) => {
    clearTimeout(muteTimeout);
    muteTimeout = undefined;
    // A lost device can end its track and stop the context together; report only the first.
    if (signal.aborted) return;
    watch.abort();
    onInterrupted(interruption);
  };
  signal.addEventListener("abort", () => clearTimeout(muteTimeout), { once: true });
  const onMuted = () => {
    muteTimeout ??= setTimeout(() => {
      muteTimeout = undefined;
      if (!heardSound()) report("microphone-disconnected");
    }, MUTE_GRACE_MS);
  };
  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => report("microphone-disconnected"), {
      once: true,
      signal,
    });
    // A muted track stays live and usually delivers only silence.
    track.addEventListener("mute", onMuted, { signal });
    track.addEventListener(
      "unmute",
      () => {
        clearTimeout(muteTimeout);
        muteTimeout = undefined;
      },
      { signal },
    );
    // No event fires for a state the track already had when the stream arrived. The recording
    // subscribes to interruptions once it starts, so this waits out the grace period too.
    if (track.readyState === "ended") {
      muteTimeout ??= setTimeout(() => report("microphone-disconnected"), MUTE_GRACE_MS);
    } else if (track.muted) onMuted();
  }
  // A context created suspended resumes on its own; only one that later leaves "running" fails.
  let ran = context.state === "running";
  context.addEventListener(
    "statechange",
    () => {
      if (context.state === "running") ran = true;
      else if (ran) report("microphone-failed");
    },
    { signal },
  );
  return watch;
};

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
    record: Effect.fn("Microphone.record")(function* (order, onSamples, onInterrupted) {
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
          let silentFrames = Infinity;
          processor.onaudioprocess = (event) => {
            const samples = event.inputBuffer.getChannelData(0).slice();
            silentFrames = samples.some(isSound) ? 0 : silentFrames + samples.length;
            onSamples(samples, context.sampleRate);
          };
          context.createMediaStreamSource(stream).connect(processor);
          processor.connect(context.destination);
          const watch = watchRecording(
            stream,
            context,
            () => silentFrames < context.sampleRate / 2,
            onInterrupted,
          );
          return {
            stop: Effect.sync(() => {
              watch.abort();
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
