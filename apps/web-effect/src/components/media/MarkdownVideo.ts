import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { DEFAULT_LOCALE, messagesFor } from "../../i18n/messages.ts";
import {
  MARKDOWN_VIDEO_TAG,
  MintFailure,
  missingFileAccessDetail,
} from "../../lib/markdown/images.ts";
import { authoredMediaSize } from "../../lib/markdown/mediaSize.ts";
import { MediaVideoPlayer } from "./MediaVideoPlayer.ts";

// apps/web ChatMarkdownVideo: a video in chat markdown. The markdown is DOM that @pierre/words
// draws, which no view owns, so the player is published as a web component the renderer writes
// as `<t3-markdown-video>`. A shadow root with slots (as Pierre's diffs) would put the markdown
// out of reach of the page's CSS, its dark variant, thread find and selection copy.

const Flag = Schema.Literals(["true", "false"]);

export const MarkdownVideoProps = Schema.Struct({
  /** The playable URL; empty while the owner mints it. */
  src: Schema.String,
  label: Schema.String,
  originalUrl: Schema.String,
  /** The owner could not mint a URL; Retry asks it again. */
  unavailable: Flag,
  /** Why it could not; a connection without file access can't be retried. */
  reason: MintFailure,
  /** The `<img width height>` the markdown wrote, as apps/web's authoredImageSizeStyle reads them. */
  width: Schema.String,
  height: Schema.String,
  locale: Schema.String,
});

export const MarkdownVideoEvents = UiSchema.TaggedEnum({
  RequestedRetry: {},
});

const MarkdownVideoMessage = UiSchema.TaggedEnum({ PressedRetry: {} });

export const MarkdownVideo = Html.component({
  name: "MarkdownVideo",
  props: MarkdownVideoProps,
  model: Schema.Null,
  message: MarkdownVideoMessage,
  events: MarkdownVideoEvents,
  restore: false,
}).make({
  init: () => null,
  update: {
    PressedRetry: ($) => $.emit(MarkdownVideoEvents.RequestedRetry()),
  },
  view: (h) => {
    const props = h.props;
    const locale = props.locale || DEFAULT_LOCALE;
    const missingFileAccess = props.reason === "missing-file-access";
    const size = authoredMediaSize(props.width, props.height);
    return I18n(h, {
      key: "i18n",
      props: { locale },
      view: () =>
        MediaVideoPlayer(h, {
          key: "player",
          props: {
            src: props.src === "" ? null : props.src,
            label: props.label,
            sourceFailed: props.unavailable === "true",
            // Re-signing cannot grant the file access this connection lacks.
            retryable: props.unavailable === "true" && !missingFileAccess,
            ...(missingFileAccess
              ? { unavailableDetail: missingFileAccessDetail(messagesFor(locale)) }
              : {}),
            ...(size === null ? {} : { style: size }),
            ...(props.originalUrl ? { originalUrl: props.originalUrl } : {}),
            className: "inline-block! w-full max-w-[min(100%,30rem)]",
            videoClassName:
              "max-h-[30rem] max-w-[min(100%,30rem)] rounded-lg border border-border/40",
          },
          onEmit: () => MarkdownVideoMessage.PressedRetry(),
        }),
    });
  },
});

/** Defines `<t3-markdown-video>` for the app's lifetime; the entry module launches it once. */
export const MarkdownVideoElement = BrowserHost.defineElement(MARKDOWN_VIDEO_TAG, MarkdownVideo, {
  props: {
    src: "",
    label: "",
    originalUrl: "",
    unavailable: "false",
    reason: "",
    width: "",
    height: "",
    locale: "",
  },
  attributes: {
    src: Schema.String,
    label: Schema.String,
    originalUrl: Schema.String,
    unavailable: Flag,
    reason: MintFailure,
    width: Schema.String,
    height: Schema.String,
    locale: Schema.String,
  },
});
