import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Maximize, Minus, Plus, Scan } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ShowLightbox } from "../../ui/ImageLightbox.ts";
import { LucideIcon, type LucideIconNode } from "../../ui/index.ts";
import { closedTooltip, IconButton, IconToggle, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { SurfaceFailure } from "./previewShared.ts";

// apps/web's PreviewImageContent: the image fitted to the pane, with its size, zoom from 5 % to
// 800 %, Fit and Actual size, and a press that opens it full screen.

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
const PADDING = 32;

const Size = Schema.Struct({ width: Schema.Number, height: Schema.Number });
type Size = typeof Size.Type;

type ImageEvent =
  | { readonly _tag: "viewport"; readonly size: Size }
  | { readonly _tag: "natural"; readonly size: Size };

/**
 * Reports the pane's size as it resizes, and the image's natural size once it loads. The
 * computed size keeps a fractional pane's fraction, which clientWidth rounds up.
 */
const MeasureImagePane = Mount.makeStream(
  "MeasureImagePane",
  { args: { src: Schema.String } },
  (node: HTMLDivElement) =>
    Stream.callback<ImageEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const viewport = () => {
            const style = getComputedStyle(node);
            Queue.offerUnsafe(queue, {
              _tag: "viewport",
              size: {
                width: Math.floor(Number.parseFloat(style.width) || 0),
                height: Math.floor(Number.parseFloat(style.height) || 0),
              },
            });
          };
          const natural = (image: HTMLImageElement) => {
            if (image.naturalWidth > 0) {
              Queue.offerUnsafe(queue, {
                _tag: "natural",
                size: { width: image.naturalWidth, height: image.naturalHeight },
              });
            }
          };
          const loaded = (event: Event) => {
            if (event.target instanceof HTMLImageElement) natural(event.target);
          };
          viewport();
          const image = node.querySelector("img");
          if (image?.complete) natural(image);
          // `load` does not bubble, so the pane hears its image's in the capture phase.
          node.addEventListener("load", loaded, true);
          const observer = new ResizeObserver(viewport);
          observer.observe(node);
          return () => {
            observer.disconnect();
            node.removeEventListener("load", loaded, true);
          };
        }),
        (stop) => Effect.sync(stop),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

export const PreviewImageMessage = UiSchema.TaggedEnum({
  MeasuredViewport: { size: Size },
  LoadedImage: { size: Size },
  FailedImage: {},
  PressedZoomOut: {},
  PressedZoomIn: {},
  PressedFit: {},
  PressedActualSize: {},
  PressedImage: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type PreviewImageMessage = typeof PreviewImageMessage.Type;
const Msg = PreviewImageMessage;

const PreviewImageModel = Schema.Struct({
  natural: Schema.NullOr(Size),
  viewport: Size,
  /** Null fits the image to the pane. */
  zoom: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
  tooltip: OpenTooltip,
});
type PreviewImageModel = typeof PreviewImageModel.Type;

const fitOf = (model: PreviewImageModel) =>
  model.natural === null
    ? 1
    : Math.min(
        1,
        Math.max(1, model.viewport.width - PADDING) / model.natural.width,
        Math.max(1, model.viewport.height - PADDING) / model.natural.height,
      );

const scaleOf = (model: PreviewImageModel) => model.zoom ?? fitOf(model);

const zoomed = (model: PreviewImageModel, factor: number) =>
  Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scaleOf(model) * factor));

export const PreviewImageNoDeps = Html.component({
  name: "PreviewImage",
  props: Schema.Struct({ src: Schema.String, name: Schema.String }),
  model: PreviewImageModel,
  message: PreviewImageMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({
    natural: null,
    viewport: { width: 0, height: 0 },
    zoom: null,
    failed: false,
    tooltip: null,
  }),
  update: {
    MeasuredViewport: ($, { size }) => $.evolve({ viewport: size }),
    LoadedImage: ($, { size }) => $.evolve({ natural: size }),
    FailedImage: ($) => $.evolve({ failed: true }),
    PressedZoomOut: ($) => $.evolve({ zoom: zoomed($.model, 1 / ZOOM_STEP) }),
    PressedZoomIn: ($) => $.evolve({ zoom: zoomed($.model, ZOOM_STEP) }),
    PressedFit: ($) => $.evolve({ zoom: null }),
    PressedActualSize: ($) => $.evolve({ zoom: 1 }),
    PressedImage: ($) =>
      $.run(
        ShowLightbox.make({
          items: [{ src: $.props.src, name: $.props.name, kind: "image", remote: false }],
          index: 0,
        }),
      ),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    if (model.failed) return SurfaceFailure(h, m, m(msg("Unable to load image.")));
    const tips: Tips<PreviewImageMessage> = {
      openId: model.tooltip,
      onOpen: (id) => Msg.RequestedOpenTooltip({ id }),
      onClose: (id) => Msg.RequestedCloseTooltip({ id }),
    };
    const icon = (node: LucideIconNode) =>
      LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5");
    const natural = model.natural;
    const scale = scaleOf(model);
    const format = new Intl.NumberFormat(locale);
    return h.div.class("flex min-h-0 flex-1 flex-col overflow-hidden").children(
      h.div
        .class(
          "flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground",
        )
        .children(
          h.span
            .class("tabular-nums")
            .children(
              natural === null
                ? m(msg("Loading image…"))
                : `${format.format(natural.width)} × ${format.format(natural.height)}`,
            ),
          h.div.class("flex items-center gap-1").children(
            IconButton(h, tips, {
              id: "zoom-out",
              label: m(msg("Zoom out")),
              disabled: natural === null || scale <= MIN_ZOOM,
              onPress: Msg.PressedZoomOut(),
              children: icon(Minus),
            }),
            h.span
              .class("min-w-10 text-center tabular-nums")
              .children(`${Math.round(scale * 100)}%`),
            IconButton(h, tips, {
              id: "zoom-in",
              label: m(msg("Zoom in")),
              disabled: natural === null || scale >= MAX_ZOOM,
              onPress: Msg.PressedZoomIn(),
              children: icon(Plus),
            }),
            IconToggle(h, tips, {
              id: "fit",
              label: m(msg("Fit image")),
              pressed: model.zoom === null,
              onToggle: Msg.PressedFit(),
              children: icon(Scan),
            }),
            IconToggle(h, tips, {
              id: "actual",
              label: m(msg("Actual image size")),
              pressed: model.zoom === 1,
              onToggle: Msg.PressedActualSize(),
              children: icon(Maximize),
            }),
          ),
        ),
      h.div
        .key(`pane:${props.src}`)
        .class("min-h-0 flex-1 overflow-auto")
        .onMount(
          MeasureImagePane({ src: props.src }).pipe(
            Mount.map((event: ImageEvent) =>
              event._tag === "viewport"
                ? Msg.MeasuredViewport({ size: event.size })
                : Msg.LoadedImage({ size: event.size }),
            ),
          ),
        )
        .children(
          h.div
            .class("flex min-h-full min-w-full items-center justify-center p-4")
            .style(
              natural === null
                ? {}
                : {
                    width: `${natural.width * scale + PADDING}px`,
                    height: `${natural.height * scale + PADDING}px`,
                  },
            )
            .children(
              h.button
                .attr("type", "button")
                .attr("aria-label", m(msg`Zoom ${{ name: props.name }}`))
                .class("shrink-0 cursor-zoom-in")
                .on("click", Msg.PressedImage())
                .children(
                  h.img
                    .attr("src", props.src)
                    .attr("alt", props.name)
                    .class("block max-w-none")
                    // A cached image has its natural size before its load event, so it stays
                    // 0x0 until the fit scale is known instead of painting at full size.
                    .style(
                      natural === null
                        ? { width: "0px", height: "0px" }
                        : {
                            width: `${natural.width * scale}px`,
                            height: `${natural.height * scale}px`,
                          },
                    )
                    .on("error", Msg.FailedImage()),
                ),
            ),
        ),
    );
  },
});

export const PreviewImage = PreviewImageNoDeps.pipe(Component.provide(ShowLightbox.layer));
