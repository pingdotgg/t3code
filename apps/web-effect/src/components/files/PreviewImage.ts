import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Maximize, Minus, Plus, Scan } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ShowLightbox } from "../../ui/ImageLightbox.ts";
import { LucideIcon, type LucideIconNode, Menu, Toast } from "../../ui/index.ts";
import {
  CopyFile,
  CopyFileOutcome,
  copyFileOutcomeToast,
  type CopyFileSource,
  copyFileStartedToast,
} from "../../lib/copyFile.ts";
import { DesktopCopyFile, isElectron } from "../../lib/desktop.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";
import { CopyText } from "../panel/clipboard.ts";
import { closedTooltip, IconButton, IconToggle, OpenTooltip, type Tips } from "../panel/chrome.ts";
import {
  canCopyImage,
  CopyImage,
  ImageActionFailure,
  imageActionFailureText,
  SaveImage,
} from "./imageActions.ts";
import { DecodeImageFallback, decodableImageKind } from "./imageDecode.ts";
import { PreviewFailure, previewFailureText, SurfaceFailure } from "./previewShared.ts";
import { cancelDetachedImages } from "../../lib/cancelDetachedImages.ts";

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
  | { readonly _tag: "natural"; readonly size: Size }
  | { readonly _tag: "pinch"; readonly factor: number };

/**
 * Reports the pane's size as it resizes, the image's natural size once it loads, and trackpad
 * pinches. The computed size keeps a fractional pane's fraction, which clientWidth rounds up.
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
          // A pinch arrives as a ctrl wheel (Chromium, Electron) or as gesture events with a
          // cumulative scale (Safari). Without these the browser zooms the whole app instead.
          const ready = () => (node.querySelector("img")?.naturalWidth ?? 0) > 0;
          const pinch = (factor: number) => Queue.offerUnsafe(queue, { _tag: "pinch", factor });
          let gestureScale = 1;
          const wheel = (event: WheelEvent) => {
            if (!event.ctrlKey || !ready()) return;
            event.preventDefault();
            pinch(Math.exp(-Math.max(-25, Math.min(25, event.deltaY)) / 100));
          };
          const gesture = (event: Event) => {
            if (!ready()) return;
            event.preventDefault();
            const next = "scale" in event ? event.scale : undefined;
            if (typeof next !== "number" || !Number.isFinite(next) || next <= 0) return;
            if (event.type === "gesturechange") pinch(next / gestureScale);
            gestureScale = next;
          };
          viewport();
          const image = node.querySelector("img");
          if (image?.complete) natural(image);
          // `load` does not bubble, so the pane hears its image's in the capture phase.
          node.addEventListener("load", loaded, true);
          node.addEventListener("wheel", wheel, { passive: false });
          node.addEventListener("gesturestart", gesture, { passive: false });
          node.addEventListener("gesturechange", gesture, { passive: false });
          const observer = new ResizeObserver(viewport);
          observer.observe(node);
          return () => {
            observer.disconnect();
            node.removeEventListener("load", loaded, true);
            node.removeEventListener("wheel", wheel);
            node.removeEventListener("gesturestart", gesture);
            node.removeEventListener("gesturechange", gesture);
            cancelDetachedImages(node);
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
  FailedDecodeImage: { failure: PreviewFailure },
  PressedZoomOut: {},
  PressedZoomIn: {},
  PinchedImage: { factor: Schema.Number },
  PressedFit: {},
  PressedActualSize: {},
  PressedImage: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  OpenedImageMenu: { x: Schema.Number, y: Schema.Number },
  DismissedImageMenu: {},
  PickedImageMenuItem: { value: Schema.NullOr(Schema.String) },
  SucceededImageAction: {},
  SettledCopyFile: { outcome: CopyFileOutcome },
  FailedImageAction: {
    action: Schema.Literals(["save", "copy-image"]),
    failure: ImageActionFailure,
  },
});
export type PreviewImageMessage = typeof PreviewImageMessage.Type;
const Msg = PreviewImageMessage;

const PreviewImageModel = Schema.Struct({
  natural: Schema.NullOr(Size),
  viewport: Size,
  /** Null fits the image to the pane. */
  zoom: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
  /** Why a HEIC or TIFF image the browser could not draw did not decode either. */
  decodeFailure: Schema.NullOr(PreviewFailure),
  tooltip: OpenTooltip,
  /** apps/web's MediaActions menu, where the image was right-clicked. */
  menu: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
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

const zoomed = (model: PreviewImageModel, factor: number) => {
  const from = scaleOf(model);
  // Fit can be below the manual minimum. Zooming out must not enlarge the image or leave fit.
  if (factor === 1 || (factor < 1 && from <= MIN_ZOOM)) return model.zoom;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, from * factor));
};

const PreviewImageProps = Schema.Struct({
  src: Schema.String,
  name: Schema.String,
  /** The image's host path and workspace, for the menu's Copy full / relative path. */
  path: Schema.optional(Schema.String),
  workspaceRoot: Schema.optional(Schema.String),
  /** The image's machine, for desktop's Copy file. */
  environmentId: Schema.optional(Schema.String),
});
type PreviewImageProps = typeof PreviewImageProps.Type;

const IMAGE_ACTION_TOAST = "preview-image-action";

const imageFileName = (props: PreviewImageProps) =>
  (props.path ?? props.name).split(/[\\/]/).at(-1) || props.name;

/** What desktop fetches to copy: a web URL as is, else the workspace file the image shows. */
const copyFileSource = (props: PreviewImageProps): CopyFileSource | null => {
  if (/^https?:/i.test(props.src)) {
    return { _tag: "Url", url: props.src, path: props.path ?? null, name: imageFileName(props) };
  }
  const relativePath =
    props.path === undefined
      ? undefined
      : mediaFileReference(props.path, props.workspaceRoot).relativePath;
  return relativePath === undefined || props.workspaceRoot === undefined
    ? null
    : { _tag: "Workspace", cwd: props.workspaceRoot, path: relativePath };
};

/** apps/web's MediaActions items for a workspace image. */
const imageMenuItems = (
  props: PreviewImageProps,
  canCopyFiles: boolean,
  m: M,
): Array<ContextMenuItem> => {
  const reference =
    props.path === undefined ? null : mediaFileReference(props.path, props.workspaceRoot);
  return [
    ...(reference === null ? [] : [{ id: "copy-full-path", label: m(msg("Copy full path")) }]),
    ...(reference?.relativePath
      ? [{ id: "copy-relative-path", label: m(msg("Copy relative path")) }]
      : []),
    { id: "save", label: m(msg("Save image")) },
    { id: "copy-image", label: m(msg("Copy image")), disabled: !canCopyImage() },
    ...(canCopyFiles && copyFileSource(props) !== null
      ? [{ id: "copy-file", label: m(msg("Copy file")) }]
      : []),
  ];
};

export const PreviewImageNoDeps = Html.component({
  name: "PreviewImage",
  props: PreviewImageProps,
  model: PreviewImageModel,
  message: PreviewImageMessage,
  reads: { i18n: I18n, canCopyFiles: DesktopCopyFile },
  restore: false,
}).make({
  init: () => ({
    natural: null,
    viewport: { width: 0, height: 0 },
    zoom: null,
    failed: false,
    decodeFailure: null,
    tooltip: null,
    menu: null,
  }),
  update: {
    MeasuredViewport: ($, { size }) => $.evolve({ viewport: size }),
    LoadedImage: ($, { size }) => $.evolve({ natural: size }),
    FailedImage: ($) => $.evolve({ failed: true }),
    FailedDecodeImage: ($, { failure }) => $.evolve({ failed: true, decodeFailure: failure }),
    PressedZoomOut: ($) => $.evolve({ zoom: zoomed($.model, 1 / ZOOM_STEP) }),
    PressedZoomIn: ($) => $.evolve({ zoom: zoomed($.model, ZOOM_STEP) }),
    PinchedImage: ($, { factor }) =>
      $.model.natural === null ? $.model : $.evolve({ zoom: zoomed($.model, factor) }),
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
    OpenedImageMenu: ($, menu) =>
      $.evolve({ menu, tooltip: null }).run(
        ...nativeMenu(
          imageMenuItems($.props, $.reads.canCopyFiles, messagesFor($.reads.i18n.locale)),
          menu,
          (value) => Msg.PickedImageMenuItem({ value }),
        ),
      ),
    DismissedImageMenu: ($) => $.evolve({ menu: null }),
    PickedImageMenuItem: ($, { value }) => {
      const closed = $.evolve({ menu: null });
      const m = messagesFor($.reads.i18n.locale);
      const path = $.props.path;
      const reference = path === undefined ? null : mediaFileReference(path, $.props.workspaceRoot);
      switch (value) {
        case "copy-full-path":
          return reference === null
            ? closed
            : closed.run(
                CopyText.make({ text: formatFilePathForClipboard(reference.path, reference.path) }),
              );
        case "copy-relative-path":
          return reference?.relativePath === undefined
            ? closed
            : closed.run(
                CopyText.make({
                  text: formatFilePathForClipboard(reference.relativePath, reference.path),
                }),
              );
        case "save":
          return closed
            .send(
              Toast.Owner,
              Toast.add({
                id: IMAGE_ACTION_TOAST,
                variant: "loading",
                title: m(msg("Preparing image download…")),
              }),
            )
            .run(
              SaveImage.make({ src: $.props.src, name: imageFileName($.props) }).pipe(
                Command.match({
                  onSuccess: () => Msg.SucceededImageAction(),
                  onFailure: (error) =>
                    Msg.FailedImageAction({ action: "save", failure: error.failure }),
                }),
              ),
            );
        case "copy-image":
          return closed
            .send(
              Toast.Owner,
              Toast.add({
                id: IMAGE_ACTION_TOAST,
                variant: "loading",
                title: m(msg("Copying image…")),
              }),
            )
            .run(
              CopyImage.make({ src: $.props.src }).pipe(
                Command.match({
                  onSuccess: () => Msg.SucceededImageAction(),
                  onFailure: (error) =>
                    Msg.FailedImageAction({ action: "copy-image", failure: error.failure }),
                }),
              ),
            );
        case "copy-file": {
          const source = copyFileSource($.props);
          return source === null
            ? closed
            : closed
                .send(Toast.Owner, copyFileStartedToast(m))
                .run(
                  CopyFile.make({ environmentId: $.props.environmentId ?? null, source }).pipe(
                    Command.map((outcome) => Msg.SettledCopyFile({ outcome })),
                  ),
                );
        }
        default:
          return closed;
      }
    },
    SettledCopyFile: ($, { outcome }) => {
      const toast = copyFileOutcomeToast(messagesFor($.reads.i18n.locale), outcome);
      return toast === null ? $ : $.send(Toast.Owner, toast);
    },
    SucceededImageAction: ($) => $.send(Toast.Owner, Toast.close(IMAGE_ACTION_TOAST)),
    FailedImageAction: ($, { action, failure }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.send(
        Toast.Owner,
        Toast.update(IMAGE_ACTION_TOAST, {
          variant: "error",
          title:
            action === "save" ? m(msg("Could not save image")) : m(msg("Could not copy image")),
          description: imageActionFailureText(failure, m),
        }),
      );
    },
  },
  view: (h, model) => {
    const props = h.props;
    const locale = h.reads.i18n.locale;
    const m = messagesFor(locale);
    if (model.failed) {
      return SurfaceFailure(
        h,
        m,
        model.decodeFailure === null
          ? m(msg("Unable to load image."))
          : previewFailureText(m, model.decodeFailure),
      );
    }
    const decodable = decodableImageKind(props.name);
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
    const menu = model.menu;
    const menuItems = menu === null ? [] : imageMenuItems(props, h.reads.canCopyFiles, m);
    return (
      h.div
        .class("flex min-h-0 flex-1 flex-col overflow-hidden")
        // apps/web's MediaActions: a right-click, or the menu key on the focused image, opens its
        // actions.
        .on("contextmenu", ({ x, y }) => Msg.OpenedImageMenu({ x, y }), { preventDefault: true })
        .children(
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
              h.div.class("flex flex-wrap items-center gap-1").children(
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
                    : event._tag === "natural"
                      ? Msg.LoadedImage({ size: event.size })
                      : Msg.PinchedImage({ factor: event.factor }),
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
                        .pipe((img) =>
                          decodable === null
                            ? img.on("error", Msg.FailedImage())
                            : img.onMount(
                                DecodeImageFallback({ src: props.src, kind: decodable }).pipe(
                                  Mount.map((failure) => Msg.FailedDecodeImage({ failure })),
                                ),
                              ),
                        ),
                    ),
                ),
            ),
          menu !== null && !isElectron
            ? Menu.Root(h, {
                key: "image-menu",
                props: {
                  open: true,
                  items: menuItems.map((item) => ({
                    value: item.id,
                    label: item.label,
                    disabled: item.disabled === true,
                  })),
                  anchor: { x: menu.x, y: menu.y, width: 0, height: 0 },
                  side: "bottom",
                  align: "start",
                },
                onEmit: Menu.events(h, {
                  onClose: () => Msg.DismissedImageMenu(),
                  onPick: (value) => Msg.PickedImageMenuItem({ value }),
                }),
                view: (imageMenu) =>
                  Menu.Popup(h, imageMenu).children(
                    menuItems.map((item) =>
                      Menu.Item(h, imageMenu, { value: item.id }).key(item.id).children(item.label),
                    ),
                  ),
              })
            : null,
        )
    );
  },
});

export const PreviewImage = PreviewImageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ShowLightbox.layer,
      ShowNativeMenu.layer,
      SaveImage.layer,
      CopyImage.layer,
      CopyFile.layer,
    ),
  ),
);
