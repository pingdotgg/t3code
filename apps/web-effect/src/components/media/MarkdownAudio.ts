import { Mount, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { LoaderCircle, Pause, Play, TriangleAlert } from "lucide";

import { DEFAULT_LOCALE, messagesFor } from "../../i18n/messages.ts";
import { MARKDOWN_AUDIO_TAG } from "../../lib/markdown/images.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { LucideIcon } from "../../ui/index.ts";
import { mergeClasses } from "../../ui/internal.ts";

// apps/web InlineAudioPreview and its compact AudioChip: audio in chat markdown is a file chip
// that plays in place. It loads nothing until it scrolls into view; a host file then asks its
// message (`RequestedAudioSource`) for a minted URL. Hosted like `MarkdownVideo`, as a web
// component the DOM-built markdown writes as `<t3-markdown-audio>`.

// apps/web's ContextChip (kind "file"), ContextChipAction and ContextChipLabel.
const CHIP =
  "inline-flex max-w-full items-center gap-[0.2em] font-medium leading-[normal] text-(--context-chip-ink) [--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))] [--document-icon-stroke:var(--context-chip-ink)] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center [button&,a&,[data-popup-open]&]:cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm disabled:cursor-default [--context-chip-accent:var(--context-chip-file)]";
const CHIP_INVALID =
  "data-[state=invalid]:[--context-chip-accent:var(--context-chip-invalid,var(--destructive-foreground))] data-[state=invalid]:[--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))]";
const CHIP_ACTION =
  "ml-[0.17em] inline-flex size-[1em] shrink-0 cursor-pointer items-center justify-center rounded-sm text-current transition-colors hover:bg-(--context-chip-accent,var(--color-foreground))/17 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none [&_svg]:size-[0.85em]";
const CHIP_LABEL =
  "block min-w-0 self-baseline overflow-x-clip text-ellipsis whitespace-nowrap underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none [:is(button:enabled,a):hover>&]:decoration-current";

/** apps/web middleTruncateAttachmentName. */
export function middleTruncateName(name: string, maxCharacters = 36): string {
  const characters = Array.from(name);
  if (characters.length <= maxCharacters) return name;
  const available = maxCharacters - 1;
  const suffixLength = Math.min(available - 1, available >= 18 ? 14 : Math.ceil(available / 2));
  const prefixLength = available - suffixLength;
  const suffix = suffixLength === 0 ? "" : characters.slice(-suffixLength).join("");
  return `${characters.slice(0, prefixLength).join("")}…${suffix}`;
}

const audioTime = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

const finite = (value: number) => (Number.isFinite(value) ? value : 0);

/** Reports once, when the chip comes into view, as apps/web's IntersectionObserver. */
export const ObserveInView = Mount.makeStream("ObserveAudioInView", { args: {} }, (node: Element) =>
  Stream.callback<"visible">((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof IntersectionObserver === "undefined") {
          Queue.offerUnsafe(queue, "visible");
          return null;
        }
        const observer = new IntersectionObserver((entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          observer.disconnect();
          Queue.offerUnsafe(queue, "visible");
        });
        observer.observe(node);
        return observer;
      }),
      (observer) => Effect.sync(() => observer?.disconnect()),
    ).pipe(Effect.andThen(Effect.never)),
  ),
);

type AudioReport =
  | { readonly _tag: "ready"; readonly duration: number | null }
  | { readonly _tag: "duration"; readonly duration: number }
  | { readonly _tag: "time"; readonly elapsed: number }
  | { readonly _tag: "playing"; readonly playing: boolean }
  | { readonly _tag: "error" };

/**
 * The hidden `<audio>`: plays or pauses as `playing` asks, and reports what the element does.
 * apps/web's chip calls play() from its button; here the Model says it and the mount does it.
 */
export const AttachAudio = Mount.makeStream(
  "AttachAudio",
  { args: { playing: Schema.Boolean } },
  (audio: HTMLAudioElement, _initial, changes) =>
    Stream.callback<AudioReport>((queue) => {
      const report = (event: AudioReport) => Queue.offerUnsafe(queue, event);
      const listeners: ReadonlyArray<readonly [string, () => void]> = [
        ["loadedmetadata", () => report({ _tag: "ready", duration: finite(audio.duration) })],
        ["loadeddata", () => report({ _tag: "ready", duration: null })],
        ["canplay", () => report({ _tag: "ready", duration: null })],
        ["durationchange", () => report({ _tag: "duration", duration: finite(audio.duration) })],
        ["timeupdate", () => report({ _tag: "time", elapsed: audio.currentTime })],
        ["play", () => report({ _tag: "playing", playing: true })],
        ["pause", () => report({ _tag: "playing", playing: false })],
        ["ended", () => report({ _tag: "playing", playing: false })],
        ["error", () => report({ _tag: "error" })],
      ];
      return Effect.acquireRelease(
        Effect.sync(() => {
          for (const [name, listener] of listeners) audio.addEventListener(name, listener);
        }),
        () =>
          Effect.sync(() => {
            for (const [name, listener] of listeners) audio.removeEventListener(name, listener);
            audio.pause();
          }),
      ).pipe(
        Effect.andThen(
          Stream.runForEach(changes, ({ playing }) =>
            Effect.sync(() => {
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
        ),
        Effect.andThen(Effect.never),
      );
    }),
);

const Flag = Schema.Literals(["true", "false"]);

export const MarkdownAudioProps = Schema.Struct({
  /** The playable URL: a web file's at once, a host file's once its message minted it. */
  src: Schema.String,
  name: Schema.String,
  /** The host file's URL could not be minted. */
  unavailable: Flag,
  /** A host file the owner can open in Files: the name opens it, as apps/web's `onOpen`. */
  openable: Flag,
  locale: Schema.String,
});

export const MarkdownAudioEvents = UiSchema.TaggedEnum({
  /** The chip came into view: a host file's message mints its URL. */
  RequestedAudioSource: {},
  RequestedAudioOpen: {},
});

const MarkdownAudioMessage = UiSchema.TaggedEnum({
  CameIntoView: {},
  PressedAction: {},
  PressedName: {},
  ReportedReady: { duration: Schema.NullOr(Schema.Number) },
  ChangedDuration: { duration: Schema.Number },
  AdvancedTime: { elapsed: Schema.Number },
  ChangedPlaying: { playing: Schema.Boolean },
  FailedAudio: { src: Schema.String },
});

const initialPlayback = {
  ready: false,
  playing: false,
  wantsPlaying: false,
  duration: 0,
  elapsed: 0,
};

export const MarkdownAudio = Html.component({
  name: "MarkdownAudio",
  props: MarkdownAudioProps,
  model: Schema.Struct({
    visible: Schema.Boolean,
    /** apps/web's failedSrc: the URL that failed to play, until Retry. */
    failedSrc: Schema.NullOr(Schema.String),
    ready: Schema.Boolean,
    playing: Schema.Boolean,
    /** What the action asked of the element; the element's own events settle `playing`. */
    wantsPlaying: Schema.Boolean,
    duration: Schema.Number,
    elapsed: Schema.Number,
    /** Bumped by Retry: a new element loads the same URL again. */
    attempt: Schema.Number,
  }),
  message: MarkdownAudioMessage,
  events: MarkdownAudioEvents,
  restore: false,
}).make({
  init: () => ({ visible: false, failedSrc: null, attempt: 0, ...initialPlayback }),
  update: {
    CameIntoView: ($) =>
      $.model.visible
        ? $
        : $.evolve({ visible: true }).emit(MarkdownAudioEvents.RequestedAudioSource()),
    // apps/web: a failed chip's action opens the file when it can, else retries; a working one
    // plays or pauses.
    PressedAction: ($) => {
      if (isFailed($.props, $.model)) {
        return $.props.openable === "true"
          ? $.emit(MarkdownAudioEvents.RequestedAudioOpen())
          : $.evolve({ failedSrc: null, attempt: (attempt) => attempt + 1, ...initialPlayback });
      }
      return $.model.ready ? $.evolve({ wantsPlaying: !$.model.playing }) : $;
    },
    PressedName: ($) =>
      $.props.openable === "true"
        ? $.emit(MarkdownAudioEvents.RequestedAudioOpen())
        : isFailed($.props, $.model)
          ? $.evolve({ failedSrc: null, attempt: (attempt) => attempt + 1, ...initialPlayback })
          : $,
    ReportedReady: ($, { duration }) =>
      $.evolve({
        ready: true,
        duration: (current) => (duration === null ? current : duration),
      }),
    ChangedDuration: ($, { duration }) => $.evolve({ duration }),
    AdvancedTime: ($, { elapsed }) => $.evolve({ elapsed }),
    ChangedPlaying: ($, { playing }) => $.evolve({ playing, wantsPlaying: playing }),
    FailedAudio: ($, { src }) => $.evolve({ failedSrc: src, ...initialPlayback }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(props.locale || DEFAULT_LOCALE);
    const name = props.name;
    const src = model.visible && props.src !== "" ? props.src : null;
    const failed = isFailed(props, model);
    const openable = props.openable === "true";
    const loading = !failed && !model.ready;
    const canPressName = openable || failed;
    const actionLabel = failed
      ? openable
        ? m(msg`Audio unavailable. Open ${{ name }}`)
        : m(msg`Audio unavailable. Retry ${{ name }}`)
      : loading
        ? m(msg`Loading ${{ name }}`)
        : model.playing
          ? m(msg`Pause ${{ name }}`)
          : m(msg`Play ${{ name }}`);
    const icon =
      loading && src !== null
        ? h.span
            .class("contents")
            .onMount(ObserveVisibleAnimation({}))
            .children(LucideIcon(h, LoaderCircle).attr("class", "motion-safe:visible-animate-spin"))
        : LucideIcon(
            h,
            failed ? TriangleAlert : loading ? LoaderCircle : model.playing ? Pause : Play,
          );
    const label = middleTruncateName(name);
    const progress = model.duration > 0 ? Math.min(100, (model.elapsed / model.duration) * 100) : 0;
    const time = failed
      ? m(msg("Unavailable"))
      : loading
        ? "..."
        : model.duration > 0
          ? model.elapsed > 0 || model.playing
            ? `${audioTime(model.elapsed)} / ${audioTime(model.duration)}`
            : audioTime(model.duration)
          : audioTime(model.elapsed);
    return h.span
      .attr("data-slot", "context-chip")
      .attr("data-state", failed ? "invalid" : undefined)
      .attr("title", failed ? m(msg("Audio unavailable. Open the file or retry playback.")) : name)
      .class(mergeClasses(CHIP, CHIP_INVALID, "relative isolate overflow-hidden"))
      .onMount(ObserveInView({}).pipe(Mount.map(() => MarkdownAudioMessage.CameIntoView())))
      .children(
        h.span
          .attr("aria-hidden", "true")
          .class(
            "pointer-events-none absolute inset-y-0 left-0 -z-10 bg-(--context-chip-accent)/17",
          )
          .style({ width: `${progress}%` }),
        h.button
          .attr("type", "button")
          .attr("data-slot", "context-chip-action")
          .attr("aria-label", actionLabel)
          .attr("disabled", loading ? "" : undefined)
          .class(mergeClasses(CHIP_ACTION, "ml-0 [&_svg]:size-[1em]"))
          .on("click", MarkdownAudioMessage.PressedAction())
          .children(icon),
        h.span
          .attr("data-slot", "context-chip-label")
          .class(mergeClasses(CHIP_LABEL, "max-w-72"))
          .children(
            canPressName
              ? h.button
                  .attr("type", "button")
                  .attr(
                    "aria-label",
                    failed && !openable ? m(msg`Retry ${{ name }}`) : m(msg`Preview ${{ name }}`),
                  )
                  .class(
                    "block max-w-full cursor-pointer truncate rounded-sm text-left focus-visible:outline-2 focus-visible:outline-foreground",
                  )
                  .on("click", MarkdownAudioMessage.PressedName())
                  .children(label)
              : label,
          ),
        h.span
          .attr("dir", "ltr")
          .class("shrink-0 self-baseline text-3xs text-current")
          .children(time),
        src !== null && !failed
          ? h.audio
              .key(`audio:${model.attempt}`)
              .attr("hidden", "")
              .attr("preload", "metadata")
              .attr("src", src)
              .attr("aria-label", name)
              .onMount(
                AttachAudio({ playing: model.wantsPlaying }).pipe(
                  Mount.map((report) => {
                    switch (report._tag) {
                      case "ready":
                        return MarkdownAudioMessage.ReportedReady({
                          duration: report.duration,
                        });
                      case "duration":
                        return MarkdownAudioMessage.ChangedDuration({
                          duration: report.duration,
                        });
                      case "time":
                        return MarkdownAudioMessage.AdvancedTime({ elapsed: report.elapsed });
                      case "playing":
                        return MarkdownAudioMessage.ChangedPlaying({
                          playing: report.playing,
                        });
                      case "error":
                        return MarkdownAudioMessage.FailedAudio({ src });
                    }
                  }),
                ),
              )
          : null,
      );
  },
});

function isFailed(
  props: { readonly src: string; readonly unavailable: "true" | "false" },
  model: { readonly failedSrc: string | null },
) {
  return props.unavailable === "true" || (props.src !== "" && model.failedSrc === props.src);
}

/** Defines `<t3-markdown-audio>` for the app's lifetime; the entry module launches it once. */
export const MarkdownAudioElement = BrowserHost.defineElement(MARKDOWN_AUDIO_TAG, MarkdownAudio, {
  props: { src: "", name: "", unavailable: "false", openable: "false", locale: "" },
  attributes: {
    src: Schema.String,
    name: Schema.String,
    unavailable: Flag,
    openable: Flag,
    locale: Schema.String,
  },
});
