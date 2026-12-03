import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import * as Schema from "effect/Schema";
import { RotateCw, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon } from "../../ui/index.ts";
import { SurfaceFailure } from "./previewShared.ts";

// apps/web's WorkspaceVideoPreview and WorkspaceAudioPreview: a file that fails to play says so
// and plays again on retry, which reloads its element.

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
        model.failed
          ? h.span
              .attr("role", "alert")
              .class(
                "flex aspect-video max-h-full w-full max-w-5xl flex-col items-center justify-center gap-3 rounded-lg border border-border/40 bg-muted/40 p-4 text-center text-sm text-muted-foreground",
              )
              .children(
                h.span
                  .class("inline-flex items-center gap-1.5")
                  .children(
                    LucideIcon(h, TriangleAlert, { size: 14 }).attr("class", "size-3.5 shrink-0"),
                    `${m(msg("Video unavailable"))} · ${props.name}`,
                  ),
                Button(h, {
                  size: "sm",
                  variant: "secondary",
                  onPress: MediaFileMessage.PressedRetryMedia(),
                }).children(LucideIcon(h, RotateCw, { size: 16 }), m(msg("Retry video"))),
              )
          : h.video
              .key(`video:${model.attempt}`)
              .attr("src", props.url)
              .attr("controls", "")
              .attr("playsinline", "")
              .attr("preload", "metadata")
              .attr("aria-label", props.name)
              .class("aspect-auto max-h-full w-auto max-w-full")
              .on("error", MediaFileMessage.FailedMedia()),
      );
  },
});
