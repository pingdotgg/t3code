import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Download, ExternalLink, RotateCw, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LinkButton, LucideIcon } from "../../ui/index.ts";
import { mergeClasses } from "../../ui/internal.ts";
import { MediaSize } from "../../lib/markdown/mediaSize.ts";
import { focusFullscreenVideo } from "@t3tools/shared/videoFullscreenFocus";

// apps/web's MediaVideoPlayer: native controls once the source loads, a placeholder while it is
// minted, and "Video unavailable" with Retry and a link out when it fails. The video loads its
// metadata (and first frame) only once it nears the viewport, and pauses when the page hides.

/** A protocol-relative URL takes the page's protocol, as apps/web's mediaContent does. */
export const resolveProtocolRelativeMediaUrl = (src: string): string => {
  if (!src.startsWith("//")) return src;
  const protocol =
    typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:";
  return `${protocol}${src}`;
};

const isWebUrl = (href: string | undefined) => {
  if (!href) return false;
  try {
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
};

/** apps/web's OpenMediaLink: the original page, the browser's own view, or a blob's download. */
const OpenMediaLink = <Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly originalUrl: string | undefined;
    readonly src: string | null;
    readonly fileName: string;
  },
) => {
  const originalUrl = isWebUrl(options.originalUrl) ? options.originalUrl : undefined;
  const source = originalUrl ?? options.src;
  if (!source) return null;
  const url = resolveProtocolRelativeMediaUrl(source);
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return null;
  }
  if (protocol !== "http:" && protocol !== "https:" && protocol !== "blob:") return null;
  const isBlob = protocol === "blob:";
  return LinkButton(h, {
    href: url,
    size: "sm",
    variant: "secondary",
    external: !isBlob,
  })
    .attr("download", isBlob ? options.fileName || "" : undefined)
    .children(
      LucideIcon(h, isBlob ? Download : ExternalLink, { size: 16 }),
      originalUrl
        ? m(msg("Open original"))
        : isBlob
          ? m(msg("Download video"))
          : m(msg("Open in browser")),
    );
};

const HAVE_CURRENT_DATA = 2;

/** apps/web's prepareVideoFirstFrame: a paused, unplayed video with no frame yet seeks to 0. */
export const showFirstFrame = (
  video: Pick<
    HTMLVideoElement,
    "autoplay" | "currentTime" | "duration" | "paused" | "played" | "readyState" | "seeking" | "src"
  >,
) => {
  if (
    video.autoplay ||
    !video.paused ||
    video.seeking ||
    video.currentTime !== 0 ||
    video.played.length > 0 ||
    video.readyState >= HAVE_CURRENT_DATA ||
    !Number.isFinite(video.duration) ||
    video.duration <= 0
  ) {
    return;
  }
  const fragment = video.src.split("#", 2)[1];
  if (fragment && new URLSearchParams(fragment).has("t")) return;
  try {
    // Seeking to 0 nudges WebKit to decode frame 0 under preload="metadata" without advancing playback.
    video.currentTime = 0;
  } catch {
    // A rejected preview seek must leave the native Play control usable.
  }
};

/**
 * The media element's own behaviour, which no view state can express: the first frame once the
 * metadata arrives, pausing when the page hides (unless the video is fullscreen or
 * picture-in-picture), and reporting once when the video comes within 200 px of the viewport.
 */
export const AttachVideo = Mount.makeStream(
  "AttachVideo",
  { args: { observe: Schema.Boolean } },
  (video: HTMLVideoElement, { observe }) =>
    Stream.callback<"near">((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          // In a thread pop-out, the page that hides is the pop-out's.
          const page = video.ownerDocument;
          const pauseWhenHidden = () => {
            // Native fullscreen and picture-in-picture show this video while its page is hidden.
            const shownOutsidePage =
              page.pictureInPictureElement === video ||
              page.fullscreenElement?.contains(video) === true ||
              ("webkitDisplayingFullscreen" in video && video.webkitDisplayingFullscreen === true);
            if (page.hidden && !shownOutsidePage) video.pause();
          };
          // Chromium's "Back to tab" leaves picture-in-picture just before the tab counts as visible.
          let leaveTimer: ReturnType<typeof setTimeout> | undefined;
          const pauseIfStillHidden = () => {
            clearTimeout(leaveTimer);
            leaveTimer = setTimeout(pauseWhenHidden, 500);
          };
          const firstFrame = () => showFirstFrame(video);
          const onFullscreenChange = () => {
            pauseWhenHidden();
            focusFullscreenVideo(video);
          };
          page.addEventListener("visibilitychange", pauseWhenHidden);
          page.addEventListener("fullscreenchange", onFullscreenChange);
          video.addEventListener("webkitendfullscreen", pauseWhenHidden);
          video.addEventListener("leavepictureinpicture", pauseIfStillHidden);
          video.addEventListener("loadedmetadata", firstFrame);
          let observer: IntersectionObserver | null = null;
          if (observe) {
            if (typeof IntersectionObserver === "undefined") Queue.offerUnsafe(queue, "near");
            else {
              observer = new IntersectionObserver(
                (entries) => {
                  if (!entries.some((entry) => entry.isIntersecting)) return;
                  observer?.disconnect();
                  Queue.offerUnsafe(queue, "near");
                },
                { rootMargin: "200px" },
              );
              observer.observe(video);
            }
          }
          return () => {
            observer?.disconnect();
            page.removeEventListener("visibilitychange", pauseWhenHidden);
            page.removeEventListener("fullscreenchange", onFullscreenChange);
            video.removeEventListener("webkitendfullscreen", pauseWhenHidden);
            video.removeEventListener("leavepictureinpicture", pauseIfStillHidden);
            clearTimeout(leaveTimer);
            video.removeEventListener("loadedmetadata", firstFrame);
            video.pause();
            // Pausing leaves the download open; the release can run before the patch detaches it.
            queueMicrotask(() => {
              if (video.isConnected) return;
              video.removeAttribute("src");
              video.load();
            });
          };
        }),
        (release) => Effect.sync(release),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

export const MediaVideoPlayerProps = Schema.Struct({
  /** The playable URL; null while it is being minted. */
  src: Schema.NullOr(Schema.String),
  label: Schema.String,
  /** Minting the URL failed, so there is nothing to load. */
  sourceFailed: Schema.optional(Schema.Boolean),
  unavailableDetail: Schema.optional(Schema.String),
  /** The page the media came from, offered as "Open original" when it fails. */
  originalUrl: Schema.optional(Schema.String),
  /** `"visible"` loads metadata once near the viewport; `"metadata"` at once. */
  preload: Schema.optional(Schema.Literals(["visible", "metadata"])),
  autoPlay: Schema.optional(Schema.Boolean),
  /** The owner mints a fresh URL on `RequestedRetry`, so Retry shows even without a source. */
  retryable: Schema.optional(Schema.Boolean),
  className: Schema.optional(Schema.String),
  videoClassName: Schema.optional(Schema.String),
  stateClassName: Schema.optional(Schema.String),
  /** apps/web's `style`: an authored size, on the player, the video and its loading frame. */
  style: Schema.optional(MediaSize),
});

export const MediaVideoPlayerMessage = UiSchema.TaggedEnum({
  FailedVideo: { src: Schema.String },
  CameNearViewport: { src: Schema.String },
  PressedRetry: {},
});

export const MediaVideoPlayerEvents = UiSchema.TaggedEnum({
  RequestedRetry: {},
});

export const MediaVideoPlayer = Html.component({
  name: "MediaVideoPlayer",
  props: MediaVideoPlayerProps,
  model: Schema.Struct({
    failedSrc: Schema.NullOr(Schema.String),
    preloadedSrc: Schema.NullOr(Schema.String),
    /** Bumped by Retry: a new element reloads the same URL. */
    attempt: Schema.Number,
  }),
  message: MediaVideoPlayerMessage,
  events: MediaVideoPlayerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ failedSrc: null, preloadedSrc: null, attempt: 0 }),
  update: {
    FailedVideo: ($, { src }) => $.evolve({ failedSrc: src }),
    CameNearViewport: ($, { src }) => $.evolve({ preloadedSrc: src }),
    PressedRetry: ($) =>
      $.evolve({ failedSrc: null, attempt: (attempt) => attempt + 1 }).emit(
        MediaVideoPlayerEvents.RequestedRetry(),
      ),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const src = props.src;
    const failed = src !== null ? model.failedSrc === src : props.sourceFailed === true;
    const body = failed
      ? h.span
          .attr("role", "alert")
          .class(
            mergeClasses(
              "flex aspect-video max-h-full w-full flex-col items-center justify-center gap-3 rounded-lg border border-border/40 bg-muted/40 p-4 text-center text-sm text-muted-foreground",
              props.stateClassName,
            ),
          )
          .children(
            h.span
              .attr("data-thread-find-ignore", "")
              .class("inline-flex items-center gap-1.5")
              .children(
                LucideIcon(h, TriangleAlert, { size: 14 }).attr("class", "size-3.5 shrink-0"),
                [m(msg("Video unavailable")), props.label, props.unavailableDetail]
                  .filter(Boolean)
                  .join(" · "),
              ),
            h.span.class("flex flex-wrap items-center justify-center gap-2").children(
              src !== null || props.retryable === true
                ? Button(h, {
                    size: "sm",
                    variant: "secondary",
                    onPress: MediaVideoPlayerMessage.PressedRetry(),
                  }).children(LucideIcon(h, RotateCw, { size: 16 }), m(msg("Retry video")))
                : null,
              OpenMediaLink(h, m, {
                originalUrl: props.originalUrl,
                src,
                fileName: props.label,
              }),
            ),
          )
      : src !== null
        ? h.video
            .key(`video:${model.attempt}`)
            .attr("src", src)
            .attr("aria-label", props.label || m(msg("Video preview")))
            .attr("autoplay", props.autoPlay === true ? "" : undefined)
            .attr("controls", "")
            .attr("playsinline", "")
            .attr(
              "preload",
              props.preload === "metadata" || model.preloadedSrc === src ? "metadata" : "none",
            )
            .class(
              mergeClasses(
                "aspect-video max-h-full w-full bg-black object-contain",
                props.videoClassName,
              ),
            )
            .style(props.style ?? {})
            .on("error", MediaVideoPlayerMessage.FailedVideo({ src }))
            .onMount(
              AttachVideo({
                observe: props.preload !== "metadata" && model.preloadedSrc !== src,
              }).pipe(Mount.map(() => MediaVideoPlayerMessage.CameNearViewport({ src }))),
            )
        : h.span
            .attr("role", "status")
            .attr("aria-label", m(msg("Loading video")))
            .class(
              mergeClasses(
                "block aspect-video w-full rounded-lg bg-muted/60",
                props.stateClassName,
              ),
            )
            .style(props.style ?? {});
    return h.span
      .class(mergeClasses("relative inline-block align-middle", props.className))
      .style(props.style ?? {})
      .children(body);
  },
});
