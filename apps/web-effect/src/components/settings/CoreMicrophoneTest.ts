import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MICROPHONE_PERMISSION_ERROR } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Settings } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { CoreIcon } from "./CoreSettingsIcons.ts";
import { resolveCopy } from "./CoreSettingsForm.ts";

// apps/web's MicrophoneTest: records ten seconds and plays them back in the browser. The audio
// never leaves this device, so a silent result points at the microphone, not transcription.

const LOOPBACK_SECONDS = 10;

const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

type CaptureEvent =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Level"; readonly level: number; readonly elapsed: number }
  | { readonly _tag: "Recorded"; readonly url: string; readonly duration: number }
  | { readonly _tag: "Failed"; readonly message: string };

class MediaError extends Schema.TaggedError<MediaError>()("MediaError", {
  domName: Schema.String,
  /** What the browser said, shown as apps/web shows a thrown Error's message. */
  detail: Schema.NullOr(Schema.String),
}) {}

const toMediaError = (cause: unknown) =>
  new MediaError({
    domName:
      typeof cause === "object" &&
      cause !== null &&
      "name" in cause &&
      typeof cause.name === "string"
        ? cause.name
        : "",
    detail: cause instanceof Error ? (errorDisplayMessage(cause) ?? cause.message) : null,
  });

const getUserMedia = (audio: MediaTrackConstraints | true) =>
  Effect.tryPromise({
    try: () => navigator.mediaDevices.getUserMedia({ audio }),
    catch: toMediaError,
  });

// A remembered microphone that is gone falls back to the system default.
const openMicrophone = (microphoneId: string) =>
  microphoneId
    ? getUserMedia({ deviceId: { exact: microphoneId } }).pipe(
        Effect.catchIf(
          ({ domName }) => domName === "OverconstrainedError" || domName === "NotFoundError",
          () => getUserMedia(true),
        ),
      )
    : getUserMedia(true);

const captureFailure = ({ domName, detail }: MediaError): string =>
  domName === "NotAllowedError"
    ? MICROPHONE_PERMISSION_ERROR
    : domName === "NotFoundError"
      ? msg("No microphone found.")
      : (detail ?? msg("Could not access the microphone."));

const stopTracks = (stream: MediaStream) =>
  Effect.sync(() => stream.getTracks().forEach((track) => track.stop()));

/**
 * Opens the microphone while mounted, meters it, and records until the time runs out or
 * `stopping` turns on. Unmounting releases the microphone, which is how cancel works.
 */
const RecordMicrophone = Mount.makeStream(
  "RecordMicrophone",
  { args: { microphoneId: Schema.String, stopping: Schema.Boolean } },
  (_node: HTMLElement, { microphoneId }, changes) =>
    Stream.callback<CaptureEvent>((queue) =>
      Effect.gen(function* () {
        const emit = (event: CaptureEvent) => Queue.offerUnsafe(queue, event);
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          emit({
            _tag: "Failed",
            message: msg(
              "Microphone testing is unavailable in this browser. Use HTTPS or the desktop app.",
            ),
          });
          return;
        }
        const opened = yield* Effect.result(
          Effect.acquireRelease(openMicrophone(microphoneId), stopTracks),
        );
        if (opened._tag === "Failure") {
          emit({ _tag: "Failed", message: captureFailure(opened.failure) });
          return;
        }
        const stream = opened.success;
        const audio = yield* Effect.acquireRelease(
          Effect.sync(() => new AudioContext()),
          (context) => Effect.promise(() => context.close().catch(() => undefined)),
        );
        const recorder = yield* Effect.acquireRelease(
          Effect.sync(() => new MediaRecorder(stream)),
          (active) => Effect.sync(() => active.state !== "inactive" && active.stop()),
        );
        const stopRecorder = Effect.sync(() => recorder.state !== "inactive" && recorder.stop());
        const startedAt = performance.now();
        const chunks: Blob[] = [];
        let disconnected = false;
        // The MediaRecorder bridge: its DOM events become capture events.
        recorder.addEventListener("dataavailable", ({ data }) => {
          if (data.size) chunks.push(data);
        });
        recorder.addEventListener("stop", () => {
          stream.getTracks().forEach((track) => track.stop());
          const blob = new Blob(chunks, { type: recorder.mimeType });
          // A disconnect already said why nothing was recorded.
          if (!blob.size && disconnected) return;
          emit(
            blob.size
              ? {
                  _tag: "Recorded",
                  url: URL.createObjectURL(blob),
                  duration: (performance.now() - startedAt) / 1_000,
                }
              : { _tag: "Failed", message: msg("No audio was recorded. Try again.") },
          );
        });
        recorder.addEventListener("error", () => {
          stream.getTracks().forEach((track) => track.stop());
          emit({ _tag: "Failed", message: msg("Could not record microphone audio. Try again.") });
        });
        for (const track of stream.getAudioTracks()) {
          track.addEventListener(
            "ended",
            () => {
              disconnected = true;
              emit({ _tag: "Failed", message: msg("The microphone disconnected.") });
              if (recorder.state !== "inactive") recorder.stop();
            },
            { once: true },
          );
        }
        const analyser = audio.createAnalyser();
        analyser.fftSize = 512;
        audio.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        const measure = Effect.sync(() => {
          if (recorder.state !== "recording") return;
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const sample of samples) sum += sample * sample;
          emit({
            _tag: "Level",
            level: Math.min(1, Math.sqrt(sum / samples.length) * 4),
            elapsed: Math.min(
              LOOPBACK_SECONDS,
              Math.floor((performance.now() - startedAt) / 1_000),
            ),
          });
        });
        recorder.start();
        emit({ _tag: "Started" });
        yield* Effect.forkScoped(measure.pipe(Effect.delay("100 millis"), Effect.forever));
        yield* Effect.forkScoped(stopRecorder.pipe(Effect.delay(`${LOOPBACK_SECONDS} seconds`)));
        yield* changes.pipe(
          Stream.filter(({ stopping }) => stopping),
          Stream.take(1),
          Stream.runForEach(() => stopRecorder),
        );
      }),
    ),
);

const Phase = Schema.Literals(["idle", "starting", "recording", "ready"]);

export const MicrophoneTestProps = Schema.Struct({ microphoneId: Schema.String });

export const MicrophoneTestMessage = UiSchema.TaggedEnum({
  PressedRecord: {},
  PressedStop: {},
  PressedCancel: {},
  StartedCapture: {},
  MeasuredLevel: { level: Schema.Number, elapsed: Schema.Number },
  RecordedClip: { url: Schema.String, duration: Schema.Number },
  FailedCapture: { message: Schema.String },
  PressedPlay: {},
  ChangedPlayback: { playing: Schema.Boolean },
  MovedPlayback: { position: Schema.Number },
  /** The user dragged the playback position. */
  SeekedPlayback: { position: Schema.Number },
  FailedPlayback: {},
});

export type MicrophoneTestMessage = typeof MicrophoneTestMessage.Type;

export const MicrophoneTestEvents = UiSchema.TaggedEnum({ GrantedMicrophone: {} });

const Model = Schema.Struct({
  phase: Phase,
  error: Schema.NullOr(Schema.String),
  level: Schema.Number,
  elapsed: Schema.Number,
  /** The user asked to stop recording early. */
  stopping: Schema.Boolean,
  recording: Schema.NullOr(Schema.Struct({ url: Schema.String, duration: Schema.Number })),
  playing: Schema.Boolean,
  position: Schema.Number,
  playbackFailed: Schema.Boolean,
  /** Whether the user wants the recording playing; the element follows it and reports back. */
  wantsPlaying: Schema.Boolean,
  /** Counts the user's seeks; each new one moves the element to `position`. */
  seeks: Schema.Number,
});

/**
 * Plays or pauses the recording to match `playing` and reports what the element does. The
 * recording's object URL lives as long as its element, so unmounting it revokes the URL.
 */
const DrivePlayback = Mount.makeStream(
  "DrivePlayback",
  {
    args: {
      url: Schema.String,
      playing: Schema.Boolean,
      position: Schema.Number,
      seeks: Schema.Number,
    },
  },
  (node: HTMLAudioElement, { url, seeks }, changes) =>
    Stream.mergeAll(
      [
        changes.pipe(
          Stream.filter((next) => next.seeks !== seeks),
          Stream.changesWith((a, b) => a.seeks === b.seeks),
          Stream.mapEffect(({ position }) =>
            Effect.sync(() => {
              node.currentTime = position;
            }),
          ),
          Stream.drain,
        ),
        changes.pipe(
          Stream.map(({ playing }) => playing),
          Stream.changes,
          Stream.mapEffect((playing) => {
            if (!playing) {
              return Effect.sync(() => {
                if (!node.paused) node.pause();
                return null;
              });
            }
            if (!node.paused) return Effect.succeed(null);
            if (node.ended) node.currentTime = 0;
            return Effect.tryPromise({ try: () => node.play(), catch: toMediaError }).pipe(
              Effect.match({
                onSuccess: () => null,
                onFailure: () => MicrophoneTestMessage.FailedPlayback(),
              }),
            );
          }),
          Stream.filter((message) => message !== null),
        ),
        Stream.callback<MicrophoneTestMessage>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const on = (name: string, message: () => MicrophoneTestMessage) => {
                const listener = () => Queue.offerUnsafe(queue, message());
                node.addEventListener(name, listener);
                return () => node.removeEventListener(name, listener);
              };
              return [
                on("play", () => MicrophoneTestMessage.ChangedPlayback({ playing: true })),
                on("pause", () => MicrophoneTestMessage.ChangedPlayback({ playing: false })),
                on("ended", () => MicrophoneTestMessage.ChangedPlayback({ playing: false })),
                on("timeupdate", () =>
                  MicrophoneTestMessage.MovedPlayback({ position: node.currentTime }),
                ),
                on("error", () => MicrophoneTestMessage.FailedPlayback()),
              ];
            }),
            (removers) =>
              Effect.sync(() => {
                removers.forEach((remove) => remove());
                URL.revokeObjectURL(url);
              }),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    ),
);

export const MicrophoneTest = Html.component({
  name: "MicrophoneTest",
  props: MicrophoneTestProps,
  model: Model,
  message: MicrophoneTestMessage,
  events: MicrophoneTestEvents,
  reads: { i18n: I18n },
  restore: (model) => ({
    ...model,
    phase: "idle" as const,
    recording: null,
    playing: false,
    wantsPlaying: false,
    stopping: false,
  }),
}).make({
  init: ($) =>
    $.set({
      phase: "idle",
      error: null,
      level: 0,
      elapsed: 0,
      stopping: false,
      recording: null,
      playing: false,
      position: 0,
      playbackFailed: false,
      wantsPlaying: false,
      seeks: 0,
    }),
  update: {
    PressedRecord: ($) =>
      $.evolve({
        phase: "starting",
        error: null,
        level: 0,
        elapsed: 0,
        recording: null,
        playing: false,
        position: 0,
        playbackFailed: false,
        stopping: false,
        wantsPlaying: false,
      }),
    PressedStop: ($) => $.evolve({ stopping: true }),
    PressedCancel: ($) =>
      $.evolve({
        phase: "idle",
        error: null,
        level: 0,
        recording: null,
        playing: false,
        wantsPlaying: false,
      }),
    StartedCapture: ($) =>
      $.evolve({ phase: "recording" }).emit(MicrophoneTestEvents.GrantedMicrophone()),
    MeasuredLevel: ($, { level, elapsed }) => $.evolve({ level, elapsed }),
    RecordedClip: ($, { url, duration }) =>
      $.evolve({ phase: "ready", level: 0, recording: { url, duration }, position: 0 }),
    FailedCapture: ($, { message }) => $.evolve({ phase: "idle", level: 0, error: message }),
    PressedPlay: ($) => $.evolve({ playbackFailed: false, wantsPlaying: !$.model.playing }),
    // The element pausing or ending by itself is what the user now has, so a press resumes it.
    ChangedPlayback: ($, { playing }) => $.evolve({ playing, wantsPlaying: playing }),
    MovedPlayback: ($, { position }) => $.evolve({ position }),
    SeekedPlayback: ($, { position }) => $.evolve({ position, seeks: $.model.seeks + 1 }),
    FailedPlayback: ($) => $.evolve({ playing: false, wantsPlaying: false, playbackFailed: true }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const capturing = model.phase === "starting" || model.phase === "recording";
    const control = capturing
      ? Button(h, {
          size: "sm",
          variant: "outline",
          disabled: model.phase !== "recording",
          onPress: MicrophoneTestMessage.PressedStop(),
        })
          .attr("aria-label", m(msg("Stop recording")))
          .children(Icons.square(h, 14), m(msg("Stop")))
      : Button(h, {
          size: "sm",
          variant: "outline",
          onPress: MicrophoneTestMessage.PressedRecord(),
        }).children(
          model.phase === "ready" ? Icons.rotateCcw(h, 14) : CoreIcon(h, "mic", 14),
          model.phase === "ready" ? m(msg("Record again")) : m(msg("Record")),
        );
    const recorder = capturing
      ? h.span
          .key("recorder")
          .attr("hidden", "")
          .onMount(
            RecordMicrophone({ microphoneId: h.props.microphoneId, stopping: model.stopping }).pipe(
              Mount.map((event: CaptureEvent) =>
                event._tag === "Started"
                  ? MicrophoneTestMessage.StartedCapture()
                  : event._tag === "Level"
                    ? MicrophoneTestMessage.MeasuredLevel({
                        level: event.level,
                        elapsed: event.elapsed,
                      })
                    : event._tag === "Recorded"
                      ? MicrophoneTestMessage.RecordedClip({
                          url: event.url,
                          duration: event.duration,
                        })
                      : MicrophoneTestMessage.FailedCapture({ message: event.message }),
              ),
            ),
          )
      : null;
    const recording = model.recording;
    const progress =
      recording && recording.duration > 0
        ? Math.min(model.position / recording.duration, 1) * 100
        : 0;
    const panel = model.error
      ? [
          h.p
            .key("error")
            .attr("role", "alert")
            .class("min-w-0 flex-1 text-xs text-destructive")
            .children(resolveCopy(m, model.error)),
        ]
      : model.phase === "starting"
        ? [
            h.span
              .key("starting")
              .attr("role", "status")
              .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
              .children(m(msg("Opening microphone…"))),
          ]
        : model.phase === "recording"
          ? [
              h.span
                .key("dot")
                .attr("aria-hidden", "true")
                .class("size-1.5 shrink-0 rounded-full bg-destructive"),
              h.span
                .key("wave")
                .attr("aria-hidden", "true")
                .class("flex h-4 w-24 min-w-0 items-center gap-0.5")
                .children(
                  [0.55, 0.8, 1, 0.7, 0.9, 0.6, 0.85, 0.5].map((weight, index) =>
                    h.span
                      .key(String(index))
                      .class("w-1 rounded-full bg-foreground/70")
                      .style({
                        height: `${Math.max(12, Math.round(model.level * weight * 100))}%`,
                      }),
                  ),
                ),
              h.span
                .key("time")
                .attr("aria-label", m(msg("Recording time")))
                .class("ms-auto shrink-0 text-xs tabular-nums text-muted-foreground")
                .children(`${formatTime(model.elapsed)} / ${formatTime(LOOPBACK_SECONDS)}`),
              h.meter
                .key("meter")
                .attr("aria-label", m(msg("Microphone input level")))
                .attr("min", "0")
                .attr("max", "1")
                .attr("value", String(model.level))
                .class("sr-only"),
            ]
          : model.phase === "ready" && recording
            ? [
                h.audio
                  .key(recording.url)
                  .attr("src", recording.url)
                  .attr("preload", "metadata")
                  .onMount(
                    DrivePlayback({
                      url: recording.url,
                      playing: model.wantsPlaying,
                      position: model.position,
                      seeks: model.seeks,
                    }),
                  ),
                Button(h, {
                  size: "icon-sm-round",
                  variant: "outline",
                  onPress: MicrophoneTestMessage.PressedPlay(),
                })
                  .key("play")
                  .attr(
                    "aria-label",
                    model.playing ? m(msg("Pause recording")) : m(msg("Play recording")),
                  )
                  .children(model.playing ? CoreIcon(h, "pause", 14) : Icons.play(h, 14)),
                model.playbackFailed
                  ? h.p
                      .key("failed")
                      .attr("role", "alert")
                      .class("min-w-0 flex-1 text-xs text-destructive")
                      .children(m(msg("Could not play this recording. Try recording again.")))
                  : h.input
                      .key("progress")
                      .attr("type", "range")
                      .attr("aria-label", m(msg("Recording playback position")))
                      .attr("min", "0")
                      .attr("max", String(recording.duration))
                      .attr("step", "0.01")
                      .attr("disabled", recording.duration <= 0 ? "" : undefined)
                      .value(String(Math.min(model.position, recording.duration)))
                      .style({
                        background: `linear-gradient(to right, var(--primary) ${progress}%, var(--muted) ${progress}%)`,
                      })
                      .class(
                        "h-1 min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-muted accent-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-slider-thumb]:size-2.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-moz-range-thumb]:size-2.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-primary forced-colors:appearance-auto forced-colors:[&::-webkit-slider-thumb]:appearance-auto",
                      )
                      .on("input", ({ value }) =>
                        MicrophoneTestMessage.SeekedPlayback({ position: Number(value) }),
                      ),
                h.span
                  .key("duration")
                  .class("shrink-0 text-xs tabular-nums text-muted-foreground")
                  .children(
                    `${formatTime(model.position)} / ${formatTime(Math.round(recording.duration))}`,
                  ),
              ]
            : null;
    return Settings.Row(h, {
      id: "microphone-test",
      title: m(msg("Test microphone")),
      description: m(msg("Record ten seconds and play it back. The audio stays on this device.")),
      control,
      children: panel
        ? [
            h.div
              .class(
                "mt-3 mb-2 flex min-h-10 items-center gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 pe-1",
                model.phase === "ready" && !model.error ? "ps-1" : "ps-3",
              )
              .children(
                recorder,
                panel,
                Button(h, {
                  size: "icon-sm",
                  variant: "ghost-muted",
                  onPress: MicrophoneTestMessage.PressedCancel(),
                })
                  .attr(
                    "aria-label",
                    model.phase === "ready"
                      ? m(msg("Discard recording"))
                      : m(msg("Cancel microphone test")),
                  )
                  .children(Icons.x(h, 14)),
              ),
          ]
        : [],
    });
  },
});
