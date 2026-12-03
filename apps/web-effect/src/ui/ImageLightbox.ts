import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ChevronLeft, ChevronRight, X } from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import type { ZoomableImageEvent } from "../lib/markdown/zoomableImage.ts";
import { Root as DialogRoot, events as dialogEvents } from "./Dialog.ts";
import { LucideIcon, type LucideIconNode } from "./Lucide.ts";

// apps/web ExpandedImageDialog + ZoomableImage: the media markdown previews, full screen.

export const LightboxItem = Schema.Struct({
  /** Null when the file could not be loaded. */
  src: Schema.NullOr(Schema.String),
  name: Schema.String,
  kind: Schema.Literals(["image", "video"]),
  /** A web image, which fails as "could not be loaded" rather than as a missing file. */
  remote: Schema.Boolean,
});
export type LightboxItem = typeof LightboxItem.Type;

export const LightboxGallery = Schema.Struct({
  items: Schema.Array(LightboxItem),
  index: Schema.Number,
});
export type LightboxGallery = typeof LightboxGallery.Type;

/**
 * Opens galleries from markdown drawn outside any component's update, such as a mount's image
 * presses. `ImageLightboxRelay`, rendered once, owns the dialog.
 */
export class ImageLightbox extends Context.Service<
  ImageLightbox,
  {
    readonly show: (gallery: LightboxGallery) => Effect.Effect<void>;
    readonly galleries: Stream.Stream<LightboxGallery>;
  }
>()("@t3tools/web-effect/ui/ImageLightbox") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const galleries = yield* Queue.unbounded<LightboxGallery>();
      return ImageLightbox.of({
        show: Effect.fn("ImageLightbox.show")(function* (gallery: LightboxGallery) {
          if (gallery.items.length > 0) yield* Queue.offer(galleries, gallery);
        }),
        galleries: Stream.fromQueue(galleries),
      });
    }),
  );
}

/** Opens the lightbox from a component's update. */
export class ShowLightbox extends Command.Service<ShowLightbox>()("ui/ImageLightbox/Show", {
  args: LightboxGallery.fields,
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const lightbox = yield* ImageLightbox;
      return (gallery) => lightbox.show(gallery).pipe(Effect.as(Component.noop));
    }),
  );
}

/** The zoomable image, drawn by a chunk loaded on the first image shown. */
const ZoomableImage = Mount.makeStream(
  "ZoomableImage",
  {
    args: {
      src: Schema.String,
      name: Schema.String,
      navigable: Schema.Boolean,
      locale: Schema.NullOr(Schema.String),
    },
  },
  (node: HTMLDivElement, args) =>
    Stream.callback<ZoomableImageEvent>((queue) =>
      Effect.acquireRelease(
        Effect.promise(() => import("../lib/markdown/zoomableImage.ts")).pipe(
          Effect.map(({ attachZoomableImage }) =>
            attachZoomableImage(node, args, messagesFor(args.locale ?? undefined), (event) =>
              Queue.offerUnsafe(queue, event),
            ),
          ),
        ),
        (detach) => Effect.sync(detach),
      ),
    ),
);

export const ImageLightboxMessage = UiSchema.TaggedEnum({
  ReceivedGallery: { gallery: LightboxGallery },
  RequestedCloseLightbox: {},
  PressedPreviousMedia: {},
  PressedNextMedia: {},
  FailedMedia: { index: Schema.Number },
});
const Msg = ImageLightboxMessage;

const Model = Schema.Struct({
  open: Schema.Boolean,
  /** Kept after closing, so the dialog's exit still shows the media. */
  gallery: LightboxGallery,
  /** Indexes of the gallery's media that failed to load. */
  failed: Schema.Array(Schema.Number),
});
type Model = typeof Model.Type;

const navigated = (model: Model, direction: -1 | 1): Model => {
  const count = model.gallery.items.length;
  return count <= 1
    ? model
    : {
        ...model,
        gallery: { ...model.gallery, index: (model.gallery.index + direction + count) % count },
      };
};

const relayed = [
  Subscription.make(
    "lightbox",
    Stream.unwrap(ImageLightbox.useSync((service) => service.galleries)).pipe(
      Stream.map((gallery) => Msg.ReceivedGallery({ gallery })),
    ),
  ),
];

const BUTTON =
  "fixed z-20 inline-flex size-9 items-center justify-center rounded-full bg-black/60 text-white outline-none hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-white";

const icon = <M>(h: Html.H<M>, node: LucideIconNode) =>
  LucideIcon(h, node, { size: 20, strokeWidth: 2 });

/** Shows the `ImageLightbox` galleries. Render it once, near the root. */
export const ImageLightboxRelay = Html.component({
  name: "ImageLightboxRelay",
  model: Model,
  message: ImageLightboxMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ open: false, gallery: { items: [], index: 0 }, failed: [] }),
  update: {
    ReceivedGallery: ($, { gallery }) =>
      $.set({
        open: true,
        gallery: {
          items: gallery.items,
          index: Math.min(Math.max(0, gallery.index), gallery.items.length - 1),
        },
        failed: [],
      }),
    RequestedCloseLightbox: ($) => $.evolve({ open: false }),
    PressedPreviousMedia: ($) => navigated($.model, -1),
    PressedNextMedia: ($) => navigated($.model, 1),
    FailedMedia: ($, { index }) =>
      $.model.failed.includes(index)
        ? $.model
        : $.evolve({ failed: (failed) => [...failed, index] }),
  },
  subscriptions: () => relayed,
  view: (h, model) => {
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    const { items, index } = model.gallery;
    const item = items[index];
    const gallery = items.length > 1;
    const failed = item === undefined || item.src === null || model.failed.includes(index);
    const zoomable = !failed && item.kind === "image";
    const video = item?.kind === "video";
    const closeLabel = video ? m(msg("Close video preview")) : m(msg("Close image preview"));
    const media =
      item === undefined || item.src === null || failed
        ? h.div
            .attr("role", "alert")
            .class(
              "flex h-48 w-[min(92vw,32rem)] flex-col items-center justify-center gap-3 rounded-lg border border-border/70 bg-black p-6 text-center text-sm text-white shadow-2xl",
            )
            .children(
              h.p.children(
                item?.remote === true
                  ? m(msg("This image could not be loaded."))
                  : m(msg("Image unavailable. The file may have been moved or deleted.")),
              ),
            )
        : video
          ? h.video
              .attr("src", item.src)
              .attr("controls", "")
              .attr("autoplay", "")
              .attr("preload", "metadata")
              .attr("aria-label", item.name)
              .class("max-h-[86vh] max-w-[92vw] rounded-lg border border-border/70 shadow-2xl")
              .on("error", () => Msg.FailedMedia({ index }))
              // Arrow keys seek the video rather than turn the gallery.
              .on("keydown", () => undefined)
          : h.div.class("min-w-0").onMount(
              ZoomableImage({
                src: item.src,
                name: item.name,
                navigable: gallery,
                locale: locale ?? null,
              }).pipe(
                Mount.map((event) =>
                  event._tag === "failed"
                    ? Msg.FailedMedia({ index })
                    : event.direction === -1
                      ? Msg.PressedPreviousMedia()
                      : Msg.PressedNextMedia(),
                ),
              ),
            );
    return DialogRoot(h, {
      props: { open: model.open },
      onEmit: dialogEvents(h, { onClose: () => Msg.RequestedCloseLightbox() }),
      view: (dialog) =>
        h.div.class("contents").children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("fixed inset-0 bg-black/80")),
            dialog
              .viewport(h.div.class("fixed inset-0 flex items-center justify-center text-white"))
              .children(
                dialog
                  .popup(
                    h.div.class(
                      "relative isolate z-10 flex max-h-full max-w-[92vw] flex-col items-center outline-none",
                    ),
                  )
                  // A shown image handles its own arrows, as panning comes first.
                  .on(
                    "keydown",
                    ({ key }) =>
                      !gallery || zoomable
                        ? undefined
                        : key === "ArrowLeft"
                          ? Msg.PressedPreviousMedia()
                          : key === "ArrowRight"
                            ? Msg.PressedNextMedia()
                            : undefined,
                    { preventDefault: true },
                  )
                  .children(
                    dialog
                      .title(h.h2)
                      .class("sr-only")
                      .children(
                        video ? m(msg("Expanded video preview")) : m(msg("Expanded image preview")),
                      ),
                    dialog
                      .initialFocus(dialog.close(h.button))
                      .attr("aria-label", closeLabel)
                      .attr("title", closeLabel)
                      .class(BUTTON, "end-4 top-4")
                      .children(icon(h, X)),
                    h.div.key(`${index}:${item?.src ?? ""}:${failed}`).children(media),
                    h.span
                      .attr("aria-live", "polite")
                      .attr("aria-atomic", "true")
                      .class("mt-2 block max-w-[92vw] truncate text-center text-xs text-white/80")
                      .children(
                        item === undefined
                          ? ""
                          : gallery
                            ? `${item.name} (${index + 1}/${items.length})`
                            : item.name,
                      ),
                    gallery &&
                      h.button
                        .attr("type", "button")
                        .attr("aria-label", m(msg("Previous media")))
                        .attr("title", m(msg("Previous media")))
                        .class(BUTTON, "start-4 top-1/2 -translate-y-1/2")
                        .on("click", Msg.PressedPreviousMedia())
                        .children(icon(h, ChevronLeft)),
                    gallery &&
                      h.button
                        .attr("type", "button")
                        .attr("aria-label", m(msg("Next media")))
                        .attr("title", m(msg("Next media")))
                        .class(BUTTON, "end-4 top-1/2 -translate-y-1/2")
                        .on("click", Msg.PressedNextMedia())
                        .children(icon(h, ChevronRight)),
                  ),
              ),
          ),
        ),
    });
  },
});
