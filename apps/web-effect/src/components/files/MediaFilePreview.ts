import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer.ts";
import { SurfaceFailure } from "./previewShared.ts";
import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";

// apps/web's WorkspaceVideoPreview (its MediaVideoPlayer) and WorkspaceAudioPreview: a file that
// fails to play says so and plays again on retry, which reloads its element.

const MediaFileMessage = UiSchema.TaggedEnum({
  FailedMedia: {},
  PressedRetryMedia: {},
});

export const MediaFilePreview = Html.component({
  name: "MediaFilePreview",
  props: Schema.Struct({
    url: Schema.String,
    name: Schema.String,
    kind: Schema.Literals(["video", "audio"]),
  }),
  model: Schema.Struct({ failed: Schema.Boolean, attempt: Schema.Number }),
  message: MediaFileMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ failed: false, attempt: 0 }),
  update: {
    FailedMedia: ($) => $.evolve({ failed: true }),
    PressedRetryMedia: ($) => $.evolve({ failed: false, attempt: (attempt) => attempt + 1 }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    if (props.kind === "audio") {
      return model.failed
        ? SurfaceFailure(
            h,
            m,
            m(msg("Unable to load audio.")),
            MediaFileMessage.PressedRetryMedia(),
          )
        : h.div
            .class("flex min-h-0 flex-1 items-center justify-center bg-background p-4")
            .children(
              h.audio
                .key(`audio:${model.attempt}`)
                .onMount(CancelDetachedMedia({}))
                .attr("src", props.url)
                .attr("controls", "")
                .attr("aria-label", props.name)
                .class("w-full max-w-md")
                .on("error", MediaFileMessage.FailedMedia()),
            );
    }
    return h.div
      .class("flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4")
      .children(
        MediaVideoPlayer(h, {
          key: "video",
          props: {
            src: props.url,
            label: props.name,
            preload: "metadata",
            className: "flex h-full min-h-0 w-full max-w-5xl items-center justify-center",
            videoClassName: "aspect-auto max-h-full w-auto max-w-full",
          },
        }),
      );
  },
});
