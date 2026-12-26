import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { loneVideoFrame } from "@t3tools/client-runtime/lone-video-frame";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

import * as ThreadApi from "../../services/ThreadApi.ts";
import { storedJson } from "../../lib/storage.ts";
import { Skeleton } from "../../ui/index.ts";
import { ImageRef } from "../../domain/thread/timeline.ts";
import { attachmentUrl, ExpandImages, guestAttachmentUrl } from "./attachmentCommands.ts";
import { SnapShotDetails } from "./SnapShotDetails.ts";
import { DecodeImageFallback, decodableImageKind } from "../files/imageDecode.ts";
import { VoiceNote } from "../media/VoiceNote.ts";
import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";

const NaturalSize = Schema.Struct({ width: Schema.Number, height: Schema.Number });

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
const LONE_IMAGE_MIN_SIDE_PX = 24;

/** apps/web's lone image frame: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: typeof NaturalSize.Type) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** apps/web's lone video frame; the minimum matches the 32px play button. */
const LONE_VIDEO_LIMITS = { maxWidth: 320, maxHeight: 240, minSide: 32 };
const MAX_STORED_VIDEO_SIZES = 200;
const VideoSide = Schema.Finite.check(Schema.isGreaterThan(0));
// apps/web's key and format: attachments carry no dimensions, so a size measured earlier keeps the
// row from jumping when it loads again.
const StoredVideoSizes = storedJson(
  "t3code.messageVideoSizes",
  Schema.Array(Schema.Struct({ id: Schema.String, width: VideoSide, height: VideoSide })),
);

const storedVideoSize = (id: string) =>
  StoredVideoSizes.readOr([]).find((entry) => entry.id === id);

const saveVideoSize = (id: string, size: typeof NaturalSize.Type) => {
  const stored = StoredVideoSizes.readOr([]);
  const known = stored.find((entry) => entry.id === id);
  return StoredVideoSizes.save(
    [{ id, ...size }, ...stored.filter((entry) => entry !== known)].slice(
      0,
      MAX_STORED_VIDEO_SIZES,
    ),
  );
};

/**
 * Reports the image's or video's natural size once it loads; `load` and `loadedmetadata` do not
 * bubble, so this captures them.
 */
const MeasureNaturalSize = Mount.makeStream(
  "MeasureAttachmentNaturalSize",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<typeof NaturalSize.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const measure = (media: Element | null) => {
            if (media instanceof HTMLVideoElement) {
              if (media.videoWidth > 0 && media.videoHeight > 0) {
                Queue.offerUnsafe(queue, { width: media.videoWidth, height: media.videoHeight });
              }
              return;
            }
            if (!(media instanceof HTMLImageElement) || !media.complete) return;
            if (media.naturalWidth <= 0 || media.naturalHeight <= 0) return;
            Queue.offerUnsafe(queue, { width: media.naturalWidth, height: media.naturalHeight });
          };
          const loaded = (event: Event) => measure(event.target as Element | null);
          node.addEventListener("load", loaded, true);
          node.addEventListener("loadedmetadata", loaded, true);
          measure(node instanceof HTMLVideoElement ? node : node.querySelector("img"));
          return loaded;
        }),
        (loaded) =>
          Effect.sync(() => {
            node.removeEventListener("load", loaded, true);
            node.removeEventListener("loadedmetadata", loaded, true);
          }),
      ),
    ),
);

const AttachmentImageMessage = UiSchema.TaggedEnum({
  SucceededResolveImage: { url: Schema.String },
  MeasuredImage: { size: NaturalSize },
  FailedResolveImage: {},
  Pressed: {},
  RequestedVoiceOpen: {},
  RequestedVoiceRemove: {},
});

export const AttachmentImageEvents = UiSchema.TaggedEnum({
  /** A voice note's time was pressed: its message opens the file preview. */
  RequestedOpen: {},
  /** A queued message's voice note was discarded. */
  RequestedRemove: {},
});

class ResolveImage extends Command.Service<ResolveImage>()("t3/thread/ResolveImage", {
  args: { attachmentId: Schema.String, name: Schema.String },
  success: AttachmentImageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (attachment) =>
        attachmentUrl(api, attachment, null, "inline").pipe(
          Effect.match({
            onSuccess: (url) => AttachmentImageMessage.SucceededResolveImage({ url }),
            onFailure: () => AttachmentImageMessage.FailedResolveImage(),
          }),
        );
    }),
  );
}

/**
 * A sent image, video or audio file, loaded through a short-lived asset URL. An image opens the
 * lightbox over `gallery`, the message's other images, as apps/web's does.
 */
export const AttachmentImage = Html.component({
  name: "AttachmentImage",
  props: Schema.Struct({
    ...ImageRef.fields,
    guestShareId: Schema.NullOr(GuestShareId),
    media: Schema.optional(Schema.Literals(["image", "video", "audio"])),
    /**
     * `contain` keeps an image's own shape in a 12rem tall frame; `lone` is a message's only image
     * or video, whose frame takes its shape once it loads; `cover` fills a tile; `snap-shot` is a
     * standalone capture at its own shape, at most 12rem tall. Unset is a thumbnail.
     */
    fit: Schema.optional(Schema.Literals(["contain", "lone", "cover", "snap-shot"])),
    /** Where a sent capture came from, which its details overlay copies with it. */
    sentIn: Schema.optional(
      Schema.Struct({ environmentId: EnvironmentId, messageId: Schema.String }),
    ),
    gallery: Schema.optional(Schema.Array(ImageRef)),
    /** The lightbox's `attachTo`: shown from this thread's timeline. */
    attachTo: Schema.optional(ThreadId),
    /** A recorded voice note's length: it plays as apps/web's voice note, `bubble` alone. */
    voice: Schema.optional(
      Schema.Struct({
        seconds: Schema.Number,
        variant: Schema.Literals(["chip", "bubble", "draft"]),
      }),
    ),
  }),
  model: Schema.Struct({
    url: Schema.NullOr(Schema.String),
    failed: Schema.Boolean,
    /** A `lone` image's or video's natural size, once it loaded. */
    natural: Schema.optional(NaturalSize),
  }),
  message: AttachmentImageMessage,
  events: AttachmentImageEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ($) => {
      const natural =
        $.props.media === "video" && $.props.fit === "lone"
          ? storedVideoSize($.props.attachmentId)
          : undefined;
      const seed =
        natural === undefined ? {} : { natural: { width: natural.width, height: natural.height } };
      return $.props.guestShareId !== null
        ? $.set({
            url: guestAttachmentUrl($.props.guestShareId, $.props.attachmentId),
            failed: false,
            ...seed,
          })
        : $.set({ url: null, failed: false, ...seed }).run(
            ResolveImage.make({ attachmentId: $.props.attachmentId, name: $.props.name }),
          );
    },
    update: {
      SucceededResolveImage: ($, { url }) => $.evolve({ url }),
      MeasuredImage: ($, { size }) => {
        if ($.props.media !== "video") {
          return $.model.natural === undefined ? $.evolve({ natural: size }) : $.model;
        }
        const known = $.model.natural;
        return known?.width === size.width && known.height === size.height
          ? $.model
          : $.evolve({ natural: size }).run(saveVideoSize($.props.attachmentId, size));
      },
      FailedResolveImage: ($) => $.evolve({ url: null, failed: true }),
      RequestedVoiceOpen: ($) => $.emit(AttachmentImageEvents.RequestedOpen()),
      RequestedVoiceRemove: ($) => $.emit(AttachmentImageEvents.RequestedRemove()),
      Pressed: ($) => {
        const gallery = $.props.gallery ?? [$.props];
        return $.run(
          ExpandImages.make({
            images: gallery,
            index: Math.max(
              0,
              gallery.findIndex((image) => image.attachmentId === $.props.attachmentId),
            ),
            guestShareId: $.props.guestShareId,
            ...($.props.attachTo === undefined ? {} : { attachTo: $.props.attachTo }),
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { name, media = "image", fit, voice } = h.props;
      if (media === "audio" && voice !== undefined) {
        return VoiceNote(h, {
          key: "voice",
          props: {
            src: model.url ?? "",
            name,
            seconds: voice.seconds,
            variant: voice.variant,
            openable: "true",
            unavailable: model.failed ? "true" : "false",
            locale: h.reads.i18n.locale,
          },
          onEmit: (event) =>
            event._tag === "RequestedVoiceOpen"
              ? AttachmentImageMessage.RequestedVoiceOpen()
              : event._tag === "RequestedVoiceRemove"
                ? AttachmentImageMessage.RequestedVoiceRemove()
                : undefined,
        });
      }
      if (model.url === null) {
        return model.failed
          ? h.span
              .class(
                "flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground/70",
                fit === undefined ? "rounded-lg border border-border" : "size-full",
              )
              .children(h.span.class("truncate").children(name))
          : Skeleton(h, { shape: "card" }).class(
              fit === undefined
                ? "h-16 w-24"
                : fit === "contain" || fit === "lone" || fit === "snap-shot"
                  ? "h-48 w-64 max-w-full"
                  : "size-full",
            );
      }
      if (media === "video") {
        const frame =
          fit === "lone" && model.natural !== undefined
            ? loneVideoFrame(model.natural, LONE_VIDEO_LIMITS)
            : null;
        return h.video
          .attr("src", model.url)
          .attr("controls", "")
          .attr("preload", "metadata")
          .attr("aria-label", name)
          .class(
            frame === null
              ? `block aspect-[4/3] bg-black ${fit === "lone" ? "w-80 max-w-full" : "w-full"}`
              : "block max-w-full bg-transparent object-scale-down",
          )
          .style(
            frame === null
              ? {}
              : {
                  width: `${frame.width}px`,
                  aspectRatio: `${frame.width} / ${frame.height}`,
                  minWidth: `${LONE_VIDEO_LIMITS.minSide}px`,
                  minHeight: `${LONE_VIDEO_LIMITS.minSide}px`,
                },
          )
          .pipe((video) =>
            fit === "lone"
              ? video.onMount(
                  MeasureNaturalSize({}).pipe(
                    Mount.map((size) => AttachmentImageMessage.MeasuredImage({ size })),
                  ),
                )
              : video,
          );
      }
      if (media === "audio") {
        return h.div
          .class("flex min-w-0 flex-col gap-1")
          .children(
            h.span.class("truncate text-xs text-muted-foreground").children(name),
            h.audio
              .onMount(CancelDetachedMedia({}))
              .attr("src", model.url)
              .attr("controls", "")
              .attr("preload", "metadata")
              .attr("aria-label", name)
              .class("w-64 max-w-full"),
          );
      }
      const { snapShot, sentIn } = h.props;
      const decodable = decodableImageKind(name);
      const url = model.url;
      // Attachments carry no dimensions, so the frame keeps its 192px reservation until the image
      // loads. Most screenshots fill that height; only a short image that loads on screen shrinks it.
      const frame =
        fit === "lone" && model.natural !== undefined ? loneImageFrameSize(model.natural) : null;
      const preview = h.button
        .attr("type", "button")
        .attr("aria-label", m(msg`Preview ${{ label: name }}`))
        .class(
          "block cursor-zoom-in",
          fit === undefined ? "overflow-hidden rounded-lg border border-border" : "h-full w-full",
        )
        .on("click", AttachmentImageMessage.Pressed())
        .pipe((button) =>
          fit === "lone" && model.natural === undefined
            ? button.onMount(
                MeasureNaturalSize({}).pipe(
                  Mount.map((size) => AttachmentImageMessage.MeasuredImage({ size })),
                ),
              )
            : button,
        )
        .children(
          h.img
            .attr("src", model.url)
            .attr("alt", name)
            .attr("loading", "lazy")
            .attr("decoding", "async")
            .class(
              fit === "lone" && frame !== null
                ? "block h-auto max-w-full object-contain"
                : fit === "contain" || fit === "lone"
                  ? "block h-48 w-auto min-w-24 max-w-full object-contain"
                  : fit === "snap-shot"
                    ? "block h-auto max-h-48 w-auto min-w-24 max-w-full object-contain"
                    : fit === "cover"
                      ? "block size-full object-cover"
                      : "max-h-40 max-w-56 object-cover",
            )
            .style(
              frame === null
                ? {}
                : {
                    width: `${frame.width}px`,
                    // A narrower column shrinks the frame through its aspect ratio.
                    aspectRatio: `${frame.width} / ${frame.height}`,
                    minHeight: `${Math.min(LONE_IMAGE_MIN_SIDE_PX, frame.height)}px`,
                  },
            )
            // apps/web's AttachmentImage: HEIC and TIFF decode once the browser fails to draw them.
            .pipe((img) =>
              decodable === null
                ? img
                : img.onMount(
                    DecodeImageFallback({ src: url, kind: decodable }).pipe(
                      Mount.map(() => AttachmentImageMessage.FailedResolveImage()),
                    ),
                  ),
            ),
        );
      // apps/web draws a capture's details once its image has a URL.
      return snapShot === undefined || sentIn === undefined
        ? preview
        : h.span.class("contents").children(
            preview,
            SnapShotDetails(h, {
              key: "snap-shot",
              props: {
                source: snapShot.source,
                url: model.url,
                record: snapShot.record,
                environmentId: sentIn.environmentId,
                messageId: sentIn.messageId,
              },
            }),
          );
    },
  })
  .pipe(Component.provide([ResolveImage.layer, ExpandImages.layer]));
