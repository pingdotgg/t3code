import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Pause, Play, TriangleAlert, X } from "lucide";

import { DEFAULT_LOCALE, messagesFor } from "../../i18n/messages.ts";
import { cancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";
import { LucideIcon } from "../../ui/index.ts";
import { cachedVoicePeaks, VOICE_WAVEFORM_BARS, voicePeaks } from "../composer/voiceRawAudio.ts";
import { readPreviewBytes } from "../files/previewWorker.ts";
import { ObserveInView } from "./MarkdownAudio.ts";

// apps/web's InlineAudioPreview with `voiceDuration`: a recorded voice note plays in place with
// its waveform and the time left. It loads nothing until it scrolls into view; a host that mints
// URLs hears `RequestedVoiceSource` then. The prompt editor's chips are DOM-built, so it is also
// the `<t3-voice-note>` element.

export const VOICE_NOTE_TAG = "t3-voice-note";

/**
 * apps/web streams longer notes from the server instead of reading them whole for their waveform;
 * a staged file is already here, so it is read at any length.
 */
const PEAKS_MAX_SECONDS = 60;
const PEAKS_MAX_BYTES = 44 + PEAKS_MAX_SECONDS * 32_000;

const audioTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

const finite = (value: number) => (Number.isFinite(value) ? value : 0);

type VoiceReport =
  | { readonly _tag: "ready"; readonly duration: number | null }
  | { readonly _tag: "time"; readonly elapsed: number }
  | { readonly _tag: "playing"; readonly playing: boolean }
  | { readonly _tag: "peaks"; readonly peaks: ReadonlyArray<number> }
  | { readonly _tag: "error" };

/**
 * The hidden `<audio>`: plays, pauses and seeks as the Model asks, reports what the element does,
 * and reads the note's waveform from its bytes unless this page recorded it.
 */
export const DriveVoiceNote = Mount.makeStream(
  "DriveVoiceNote",
  {
    args: {
      name: Schema.String,
      seconds: Schema.Number,
      playing: Schema.Boolean,
      seekTo: Schema.Number,
      seeks: Schema.Number,
    },
  },
  (audio: HTMLAudioElement, initial, changes) =>
    Stream.callback<VoiceReport>((queue) => {
      const report = (event: VoiceReport) => Queue.offerUnsafe(queue, event);
      let seen = initial.seeks;
      const listeners: ReadonlyArray<readonly [string, () => void]> = [
        ["loadedmetadata", () => report({ _tag: "ready", duration: finite(audio.duration) })],
        ["loadeddata", () => report({ _tag: "ready", duration: null })],
        ["canplay", () => report({ _tag: "ready", duration: null })],
        ["durationchange", () => report({ _tag: "ready", duration: finite(audio.duration) })],
        ["timeupdate", () => report({ _tag: "time", elapsed: audio.currentTime })],
        ["play", () => report({ _tag: "playing", playing: true })],
        ["pause", () => report({ _tag: "playing", playing: false })],
        ["ended", () => report({ _tag: "playing", playing: false })],
        ["error", () => report({ _tag: "error" })],
      ];
      const cached = cachedVoicePeaks(initial.name);
      const local = audio.src.startsWith("blob:") || audio.src.startsWith("data:");
      // Peaks are read from WAV samples; a compressed M4A recording just plays.
      const compressed = initial.name.endsWith(".m4a");
      const peaks =
        cached !== undefined
          ? Effect.sync(() => report({ _tag: "peaks", peaks: cached }))
          : compressed || (!local && initial.seconds > PEAKS_MAX_SECONDS)
            ? Effect.void
            : readPreviewBytes(audio.src, local ? Number.MAX_SAFE_INTEGER : PEAKS_MAX_BYTES).pipe(
                Effect.map((bytes) => voicePeaks(new Uint8Array(bytes))),
                Effect.orElseSucceed((): ReadonlyArray<number> => []),
                Effect.flatMap((peaks) => Effect.sync(() => report({ _tag: "peaks", peaks }))),
                Effect.scoped,
                Effect.provide(FetchHttpClient.layer),
              );
      return Effect.acquireRelease(
        Effect.sync(() => {
          for (const [name, listener] of listeners) audio.addEventListener(name, listener);
        }),
        () =>
          Effect.sync(() => {
            for (const [name, listener] of listeners) audio.removeEventListener(name, listener);
            audio.pause();
            cancelDetachedMedia(audio);
          }),
      ).pipe(
        Effect.andThen(
          Effect.all(
            [
              peaks,
              Stream.runForEach(changes, ({ playing, seekTo, seeks }) =>
                Effect.sync(() => {
                  if (seeks !== seen) {
                    seen = seeks;
                    audio.currentTime = seekTo;
                  }
                  if (!playing) {
                    if (!audio.paused) audio.pause();
                    return;
                  }
                  if (!audio.paused) return;
                  audio.play().catch((error: unknown) => {
                    report(
                      error instanceof DOMException && error.name === "AbortError"
                        ? { _tag: "playing", playing: false }
                        : { _tag: "error" },
                    );
                  });
                }),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          ),
        ),
        Effect.andThen(Effect.never),
      );
    }),
);

const Flag = Schema.Literals(["true", "false"]);

export const VoiceNoteProps = Schema.Struct({
  /** The playable URL: a staged recording's at once, a sent one's once its host minted it. */
  src: Schema.String,
  name: Schema.String,
  /** The length the WAV's size says, shown until the element reports its own. */
  seconds: Schema.Number,
  /** `bubble` is a message holding only audio; `draft` a composer note, which can be discarded. */
  variant: Schema.Literals(["chip", "bubble", "draft"]),
  /** Its host opens it in the file preview, as apps/web's `onOpen`. */
  openable: Flag,
  /** Its URL could not be minted. */
  unavailable: Flag,
  locale: Schema.String,
});
export type VoiceNoteProps = typeof VoiceNoteProps.Type;

export const VoiceNoteEvents = UiSchema.TaggedEnum({
  /** The note came into view: a host without a URL yet mints one. */
  RequestedVoiceSource: {},
  RequestedVoiceOpen: {},
  RequestedVoiceRemove: {},
});

const VoiceNoteMessage = UiSchema.TaggedEnum({
  CameIntoView: {},
  PressedPlay: {},
  PressedTime: {},
  PressedDiscard: {},
  SeekedPlayback: { position: Schema.Number },
  ReportedReady: { duration: Schema.NullOr(Schema.Number) },
  AdvancedTime: { elapsed: Schema.Number },
  ChangedPlaying: { playing: Schema.Boolean },
  ReadPeaks: { peaks: Schema.Array(Schema.Number) },
  FailedAudio: { src: Schema.String },
});

const initialPlayback = {
  /** The URL that is playing, kept while it plays when the host renews the note's link. */
  playingSrc: null as string | null,
  ready: false,
  playing: false,
  wantsPlaying: false,
  duration: 0,
  elapsed: 0,
};

const isFailed = (props: VoiceNoteProps, model: { readonly failedSrc: string | null }) =>
  props.unavailable === "true" || (props.src !== "" && model.failedSrc === props.src);

export const VoiceNote = Html.component({
  name: "VoiceNote",
  props: VoiceNoteProps,
  model: Schema.Struct({
    visible: Schema.Boolean,
    failedSrc: Schema.NullOr(Schema.String),
    playingSrc: Schema.NullOr(Schema.String),
    ready: Schema.Boolean,
    playing: Schema.Boolean,
    wantsPlaying: Schema.Boolean,
    duration: Schema.Number,
    elapsed: Schema.Number,
    peaks: Schema.NullOr(Schema.Array(Schema.Number)),
    seekTo: Schema.Number,
    seeks: Schema.Number,
    attempt: Schema.Number,
  }),
  message: VoiceNoteMessage,
  events: VoiceNoteEvents,
  restore: false,
}).make({
  init: () => ({
    visible: false,
    failedSrc: null,
    peaks: null,
    seekTo: 0,
    seeks: 0,
    attempt: 0,
    ...initialPlayback,
  }),
  update: {
    CameIntoView: ($) =>
      $.model.visible
        ? $
        : $.evolve({ visible: true }).emit(VoiceNoteEvents.RequestedVoiceSource()),
    // apps/web: a failed note's control opens the file when it can, else retries.
    PressedPlay: ($) => {
      if (isFailed($.props, $.model)) {
        return $.props.openable === "true"
          ? $.emit(VoiceNoteEvents.RequestedVoiceOpen())
          : $.evolve({ failedSrc: null, attempt: (attempt) => attempt + 1, ...initialPlayback });
      }
      if (!$.model.ready) return $;
      return $.model.playing
        ? $.evolve({ wantsPlaying: false })
        : $.evolve({ wantsPlaying: true, playingSrc: $.props.src });
    },
    PressedTime: ($) =>
      $.props.openable === "true"
        ? $.evolve({ wantsPlaying: false }).emit(VoiceNoteEvents.RequestedVoiceOpen())
        : isFailed($.props, $.model)
          ? $.evolve({ failedSrc: null, attempt: (attempt) => attempt + 1, ...initialPlayback })
          : $,
    PressedDiscard: ($) =>
      $.evolve({ wantsPlaying: false }).emit(VoiceNoteEvents.RequestedVoiceRemove()),
    SeekedPlayback: ($, { position }) =>
      $.evolve({ seekTo: position, seeks: (seeks) => seeks + 1, elapsed: position }),
    ReportedReady: ($, { duration }) =>
      $.evolve({
        ready: true,
        duration: (current) => (duration === null || duration === 0 ? current : duration),
      }),
    AdvancedTime: ($, { elapsed }) => $.evolve({ elapsed }),
    ChangedPlaying: ($, { playing }) =>
      $.evolve({
        playing,
        wantsPlaying: playing,
        playingSrc: playing ? ($.model.playingSrc ?? $.props.src) : null,
      }),
    ReadPeaks: ($, { peaks }) => $.evolve({ peaks }),
    FailedAudio: ($, { src }) => $.evolve({ failedSrc: src, ...initialPlayback }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(props.locale || DEFAULT_LOCALE);
    const failed = isFailed(props, model);
    const playable = model.playingSrc ?? props.src;
    const src = model.visible && playable !== "" ? playable : null;
    const loading = !failed && !model.ready;
    const total = model.duration || props.seconds;
    const position = model.elapsed >= total && !model.playing ? 0 : model.elapsed;
    const openable = props.openable === "true";
    const canPressTime = openable || failed;
    const bubble = props.variant === "bubble";
    const draft = props.variant === "draft";
    const bars = model.peaks;
    return h.span
      .attr("dir", "ltr")
      .attr("data-voice-note", "")
      .class(
        "inline-flex max-w-full items-center gap-2.5 rounded-full align-middle font-medium select-none",
        bubble
          ? "w-60 bg-message-action py-2 pr-4 pl-2 text-message-action-foreground"
          : draft
            ? "mx-1 w-60 bg-info/10 py-1 pr-1.5 pl-1 text-info-foreground"
            : "w-full min-w-48 max-w-72",
      )
      .onMount(ObserveInView({}).pipe(Mount.map(() => VoiceNoteMessage.CameIntoView())))
      .children(
        src !== null && !failed
          ? h.audio
              .key(`audio:${model.attempt}`)
              .attr("hidden", "")
              .attr("preload", "metadata")
              .attr("src", src)
              .attr("aria-label", props.name)
              .onMount(
                DriveVoiceNote({
                  name: props.name,
                  seconds: props.seconds,
                  playing: model.wantsPlaying,
                  seekTo: model.seekTo,
                  seeks: model.seeks,
                }).pipe(
                  Mount.map((report) => {
                    switch (report._tag) {
                      case "ready":
                        return VoiceNoteMessage.ReportedReady({ duration: report.duration });
                      case "time":
                        return VoiceNoteMessage.AdvancedTime({ elapsed: report.elapsed });
                      case "playing":
                        return VoiceNoteMessage.ChangedPlaying({ playing: report.playing });
                      case "peaks":
                        return VoiceNoteMessage.ReadPeaks({ peaks: report.peaks });
                      case "error":
                        return VoiceNoteMessage.FailedAudio({ src });
                    }
                  }),
                ),
              )
          : null,
        h.button
          .attr("type", "button")
          .attr("disabled", loading ? "" : undefined)
          .attr(
            "aria-label",
            failed
              ? m(msg("Audio unavailable. Open the file or retry playback."))
              : model.playing
                ? m(msg("Pause recording"))
                : m(msg("Play recording")),
          )
          .class(
            "flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-transform active:scale-90 disabled:cursor-default",
            bubble
              ? "bg-message-action-foreground text-message-action"
              : "bg-message-action text-message-action-foreground",
          )
          .on("click", VoiceNoteMessage.PressedPlay())
          .children(
            h.span
              .class(
                "flex [&_svg]:size-4",
                failed ? "" : "[&_svg]:fill-current",
                !model.playing && !failed ? "ml-0.5" : "",
              )
              .children(
                LucideIcon(h, failed ? TriangleAlert : model.playing ? Pause : Play, { size: 16 }),
              ),
          ),
        h.span
          .class(
            "relative flex h-8 min-w-0 flex-1 items-center justify-between rounded-sm has-focus-visible:outline-2",
          )
          .children(
            Array.from({ length: VOICE_WAVEFORM_BARS }, (_, bar) =>
              h.span
                .key(`bar:${bar}`)
                .attr("aria-hidden", "true")
                .attr("data-voice-bar", "")
                .class("w-[2%] max-w-[3px] rounded-full bg-current")
                .style({
                  height: `${3 + (bars?.[bar] ?? 0) * 23}px`,
                  opacity:
                    position === 0 || bar / VOICE_WAVEFORM_BARS < position / total ? "1" : "0.36",
                }),
            ),
            h.input
              .attr("type", "range")
              .attr("aria-label", m(msg("Recording playback position")))
              .attr("min", "0")
              .attr("max", String(total))
              .attr("step", "0.01")
              .attr("disabled", model.ready ? undefined : "")
              .value(String(position))
              .class("absolute inset-0 m-0 w-full cursor-pointer opacity-0")
              .on("input", ({ value }) =>
                VoiceNoteMessage.SeekedPlayback({ position: Number(value) }),
              )
              // The range's own arrow step is a hundredth of a second; apps/web steps 5 seconds,
              // from the shown position, so a finished recording steps from its start.
              .on(
                "keydown",
                ({ key, alt, ctrl, meta, shift }) => {
                  if (alt || ctrl || meta || shift) return undefined;
                  const delta = key === "ArrowRight" ? 5 : key === "ArrowLeft" ? -5 : 0;
                  return delta === 0
                    ? undefined
                    : VoiceNoteMessage.SeekedPlayback({
                        position: Math.max(0, Math.min(total, position + delta)),
                      });
                },
                { preventDefault: true },
              ),
          ),
        h.button
          .attr("type", "button")
          .attr("disabled", canPressTime ? undefined : "")
          .attr("aria-label", m(msg("Audio preview")))
          .class("shrink-0 cursor-pointer rounded-sm text-xs tabular-nums disabled:cursor-default")
          .on("click", VoiceNoteMessage.PressedTime())
          .children(
            failed ? m(msg("Unavailable")) : audioTime(Math.max(1, Math.round(total - position))),
          ),
        draft &&
          h.button
            .attr("type", "button")
            .attr("aria-label", m(msg("Discard recording")))
            .class(
              "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-info/15",
            )
            .on("click", VoiceNoteMessage.PressedDiscard())
            .children(LucideIcon(h, X, { size: 16 })),
      );
  },
});

/** Defines `<t3-voice-note>` for the app's lifetime; the entry module launches it once. */
export const VoiceNoteElement = BrowserHost.defineElement(VOICE_NOTE_TAG, VoiceNote, {
  props: {
    src: "",
    name: "",
    seconds: 0,
    variant: "chip",
    openable: "false",
    unavailable: "false",
    locale: "",
  },
  attributes: {
    src: Schema.String,
    name: Schema.String,
    seconds: Schema.NumberFromString,
    variant: Schema.Literals(["chip", "bubble", "draft"]),
    openable: Flag,
    unavailable: Flag,
    locale: Schema.String,
  },
});
