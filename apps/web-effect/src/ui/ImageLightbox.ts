import { AssetResource } from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MarkedText } from "@t3tools/client-runtime/errors";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlKeyboard from "effect/ui/html/HtmlKeyboard";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  isMacPlatform,
  physicalShortcutLetter,
  resolveEventKeys,
} from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import { ChevronLeft, ChevronRight, MessageSquarePlus, Pencil, X } from "lucide";

import { readMediaFile } from "../components/files/imageActions.ts";
import * as MediaReader from "../services/MediaReader.ts";
import { PreviewComposerInbox } from "../components/preview/PreviewComposerInbox.ts";
import type { SessionGrantsResult } from "../components/settings/connections/connectionsData.ts";
import { GetSessionGrants, grantsScope } from "../queries/settings/GetSessionGrants.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as Environments from "../services/Environments.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import type { ZoomableImageEvent } from "../lib/markdown/zoomableImage.ts";
import { Button } from "./Button.ts";
import { Root as DialogRoot } from "./Dialog.ts";
import {
  AnnotationOverlay,
  type DrawEvent,
  DoneButtonRef,
  flattenAnnotatedImage,
  LabelInputRef,
  measureLabelText,
} from "./ImageAnnotationOverlay.ts";
import {
  AnnotationTool,
  DrawnLine,
  erasedIndex,
  ImageSize,
  LABEL_SCREEN_SIZE,
  LabelDraft,
  labelOutline,
  Mark,
  placeLabel,
  Point,
  PRIMARY_COLOR,
  TextLabel,
  TOOL_SHORTCUTS,
} from "./imageAnnotation.ts";
import { LucideIcon, type LucideIconNode } from "./Lucide.ts";

// apps/web ExpandedImageDialog + ZoomableImage: the media markdown previews, full screen.

export const LightboxItem = Schema.Struct({
  /** Null when the file could not be loaded. */
  src: Schema.NullOr(Schema.String),
  name: Schema.String,
  kind: Schema.Literals(["image", "video"]),
  /** A web image, which fails as "could not be loaded" rather than as a missing file. */
  remote: Schema.Boolean,
  /**
   * apps/web's `edit`: the image can be drawn on. Saving publishes the new file on
   * `ImageLightbox.edited` under `key`, for the gallery's owner to store.
   */
  edit: Schema.optionalKey(Schema.Struct({ key: Schema.String, mimeType: Schema.String })),
  /** apps/web's mediaFileName: the name its path or URL gives, which Add to chat files it under. */
  fileName: Schema.optionalKey(Schema.String),
  /**
   * apps/web's MediaActionSource `asset`: Add to chat mints its URL afresh, and host media is read
   * only while the session may read the host's files.
   */
  asset: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, resource: AssetResource }),
  ),
});
export type LightboxItem = typeof LightboxItem.Type;

export const LightboxGallery = Schema.Struct({
  items: Schema.Array(LightboxItem),
  index: Schema.Number,
  /**
   * apps/web's `fromTimeline`: the thread whose timeline showed the media. Its media offer Add to
   * chat while a composer for that thread takes previewed files.
   */
  attachTo: Schema.optionalKey(ThreadId),
});
export type LightboxGallery = typeof LightboxGallery.Type;

/** An image drawn on in the lightbox, flattened into a new file. */
export interface EditedLightboxImage {
  /** The item's `edit.key`. */
  readonly key: string;
  readonly file: File;
}

/**
 * Opens galleries from markdown drawn outside any component's update, such as a mount's image
 * presses. `ImageLightboxRelay`, rendered once, owns the dialog.
 */
export class ImageLightbox extends Context.Service<
  ImageLightbox,
  {
    readonly show: (gallery: LightboxGallery) => Effect.Effect<void>;
    readonly galleries: Stream.Stream<LightboxGallery>;
    /** Publishes a saved drawing to whoever owns the image. */
    readonly saveEdit: (edited: EditedLightboxImage) => Effect.Effect<void>;
    /** Every saved drawing; subscribe and keep the keys you gave your items. */
    readonly edited: Stream.Stream<EditedLightboxImage>;
  }
>()("@t3tools/web-effect/ui/ImageLightbox") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const galleries = yield* Queue.unbounded<LightboxGallery>();
      const edits = yield* PubSub.unbounded<EditedLightboxImage>();
      return ImageLightbox.of({
        show: Effect.fn("ImageLightbox.show")(function* (gallery: LightboxGallery) {
          if (gallery.items.length > 0) yield* Queue.offer(galleries, gallery);
        }),
        galleries: Stream.fromQueue(galleries),
        saveEdit: Effect.fn("ImageLightbox.saveEdit")(function* (edited: EditedLightboxImage) {
          yield* PubSub.publish(edits, edited);
        }),
        edited: Stream.fromPubSub(edits),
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
  /** `escape` when it was the Escape key or Android's Back, which a drawing takes first. */
  RequestedCloseLightbox: { escape: Schema.Boolean, closeButton: Schema.Boolean },
  PressedPreviousMedia: {},
  PressedNextMedia: {},
  FailedMedia: { index: Schema.Number },
  PressedDrawOnImage: {},
  MeasuredDrawing: { size: ImageSize },
  StartedStroke: {},
  DrewLine: { line: DrawnLine },
  EndedStroke: {},
  PressedEraser: { point: Point, arrowId: Schema.NullOr(Schema.Number) },
  PressedTextAt: { point: Point, scale: Schema.Number, color: Schema.String },
  ChangedLabel: { input: Schema.String },
  PlacedLabel: { input: Schema.String, mark: Schema.NullOr(TextLabel) },
  SubmittedLabel: {},
  PickedTool: { tool: AnnotationTool },
  PickedColor: { color: Schema.String },
  RecoloredDrawing: { swatch: Schema.String, color: Schema.String },
  PressedUndo: {},
  PressedDone: {},
  SavedDrawing: {
    index: Schema.Number,
    src: Schema.String,
    name: Schema.String,
    mimeType: Schema.String,
  },
  FailedDrawing: {},
  ChangedAttachable: { attachable: Schema.Boolean },
  PressedAddToChat: {},
  FinishedAddToChat: { index: Schema.Number },
});
type ImageLightboxMessage = typeof ImageLightboxMessage.Type;
const Msg = ImageLightboxMessage;

/** apps/web ImageAnnotationOverlay's state, while an image is drawn on. */
const Drawing = Schema.Struct({
  tool: AnnotationTool,
  color: Schema.String,
  marks: Schema.Array(Mark),
  history: Schema.Array(Schema.Array(Mark)),
  label: Schema.NullOr(LabelDraft),
  size: Schema.NullOr(ImageSize),
  /** A stroke is under the pointer. */
  stroking: Schema.Boolean,
  saving: Schema.Boolean,
  failed: Schema.Boolean,
  nextId: Schema.Number,
});
type Drawing = typeof Drawing.Type;

const Model = Schema.Struct({
  open: Schema.Boolean,
  /** Kept after closing, so the dialog's exit still shows the media. */
  gallery: LightboxGallery,
  /** Indexes of the gallery's media that failed to load. */
  failed: Schema.Array(Schema.Number),
  drawing: Schema.NullOr(Drawing),
  /** Saved drawings by gallery index, shown here without reopening the preview, as apps/web. */
  edited: Schema.Record(
    Schema.String,
    Schema.Struct({ src: Schema.String, name: Schema.String, mimeType: Schema.String }),
  ),
  /** A composer for the gallery's `attachTo` thread takes previewed files. */
  attachable: Schema.Boolean,
  /** Gallery indexes whose media Add to chat is reading; another picture stays addable. */
  attaching: Schema.Array(Schema.Number),
});
type Model = typeof Model.Type;

const NEW_DRAWING: Drawing = {
  tool: "draw",
  color: PRIMARY_COLOR,
  marks: [],
  history: [],
  label: null,
  size: null,
  stroking: false,
  saving: false,
  failed: false,
  nextId: 0,
};

/** Unsaved work a press elsewhere must not throw away. */
const drawingDirty = (drawing: Drawing) =>
  drawing.marks.length > 0 || drawing.stroking || drawing.label?.mark != null;

/** The shown item, with any drawing saved over it. */
const shownItem = (model: Model): LightboxItem | undefined => {
  const item = model.gallery.items[model.gallery.index];
  const edited = model.edited[String(model.gallery.index)];
  return item === undefined || edited === undefined
    ? item
    : {
        ...item,
        src: edited.src,
        name: edited.name,
        ...(item.edit ? { edit: { ...item.edit, mimeType: edited.mimeType } } : {}),
      };
};

/** apps/web finishLabel: a typed label becomes a mark. */
const finishLabel = (drawing: Drawing): Drawing => {
  const mark = drawing.label?.mark;
  if (drawing.label === null) return drawing;
  if (mark == null) return { ...drawing, label: null };
  return {
    ...drawing,
    label: null,
    marks: [...drawing.marks, mark],
    history: [...drawing.history, drawing.marks],
    nextId: drawing.nextId + 1,
  };
};

const commitMarks = (drawing: Drawing, marks: ReadonlyArray<Mark>): Drawing => ({
  ...drawing,
  marks,
  history: [...drawing.history, drawing.marks],
});

const PlaceLabel = Command.make(
  "ui/ImageLightboxPlaceLabel",
  { args: { draft: LabelDraft, input: Schema.String, size: ImageSize, id: Schema.Number } },
  ({ draft, input, size, id }) =>
    Effect.sync(() =>
      Msg.PlacedLabel({ input, mark: placeLabel(draft, input, size, id, measureLabelText) }),
    ),
);

export class SaveDrawing extends Command.Service<SaveDrawing>()("ui/ImageLightboxSaveDrawing", {
  args: {
    index: Schema.Number,
    key: Schema.String,
    src: Schema.String,
    name: Schema.String,
    mimeType: Schema.String,
    marks: Schema.Array(Mark),
    size: ImageSize,
  },
  success: ImageLightboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const lightbox = yield* ImageLightbox;
      return ({ index, key, src, name, mimeType, marks, size }) =>
        Effect.tryPromise({
          try: () => flattenAnnotatedImage({ src, name, mimeType }, marks, size),
          catch: () => null,
        }).pipe(
          Effect.orElseSucceed(() => null),
          Effect.flatMap((file): Effect.Effect<ImageLightboxMessage> =>
            file === null
              ? Effect.succeed(Msg.FailedDrawing())
              : lightbox.saveEdit({ key, file }).pipe(
                  Effect.as(
                    Msg.SavedDrawing({
                      index,
                      src: URL.createObjectURL(file),
                      name: file.name,
                      mimeType: file.type,
                    }),
                  ),
                ),
          ),
        );
    }),
  );
}

const RevokeEditedUrls = Command.make(
  "ui/ImageLightboxRevokeEditedUrls",
  { args: { urls: Schema.Array(Schema.String) } },
  ({ urls }) =>
    Effect.sync(() => {
      for (const url of urls) URL.revokeObjectURL(url);
      return Component.noop;
    }),
);

/** apps/web's host media: a workspace or media file, read through the host's file access. */
const hostEnvironmentOf = (item: LightboxItem | undefined) =>
  item?.asset !== undefined &&
  (item.asset.resource._tag === "workspace-file" || item.asset.resource._tag === "media-file")
    ? item.asset.environmentId
    : null;

/** apps/web's useMediaActions actionUrl: a fresh asset URL, else the shown one. */
const mediaActionUrl = Effect.fn("ImageLightbox.mediaActionUrl")(function* (item: LightboxItem) {
  const host = hostEnvironmentOf(item);
  const assertCanRead =
    host === null
      ? Effect.void
      : Environments.Environments.use((environments) => environments.sessionGrants(host)).pipe(
          Effect.orElseSucceed(() => null),
          Effect.flatMap((grants) =>
            grantsScope(
              grants === null ? null : { ...grants, failed: false },
              AuthFilesystemReadScope,
            )
              ? Effect.void
              : Effect.fail<MarkedText>([msg("This connection cannot read host files.")]),
          ),
        );
  yield* assertCanRead;
  const asset = item.asset;
  if (asset === undefined) {
    return item.src === null
      ? yield* Effect.fail<MarkedText>([
          msg("This media is unavailable. Try reopening the preview."),
        ])
      : item.src;
  }
  const url = yield* ThreadApi.ThreadApi.use((api) => api.assetUrl(asset.resource)).pipe(
    EnvironmentServices.inEnvironment(asset.environmentId),
    Effect.mapError((): MarkedText => [msg("Reconnect to this environment and try again.")]),
  );
  yield* assertCanRead;
  return url;
});

/** apps/web's onAttachPreviewFile: the shown media read into the thread's draft. */
export class AttachLightboxMedia extends Command.Service<AttachLightboxMedia>()(
  "ui/ImageLightboxAttachMedia",
  {
    args: { threadId: ThreadId, item: LightboxItem, index: Schema.Number },
    success: ImageLightboxMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        | Environments.Environments
        | EnvironmentServices.EnvironmentServices
        | ThreadApi.ThreadApi
        | MediaReader.MediaReader
      >();
      return ({ threadId, item, index }) =>
        Effect.gen(function* () {
          const inbox = yield* PreviewComposerInbox;
          yield* inbox.attachPreviewFile(
            threadId,
            mediaActionUrl(item).pipe(
              Effect.flatMap((src) =>
                readMediaFile({
                  src,
                  name: item.fileName || item.name || item.kind,
                  kind: item.kind,
                }),
              ),
              Effect.provideContext(context),
            ),
          );
          return Msg.FinishedAddToChat({ index });
        });
    }),
  );
}

const DrawButtonRef = Html.ref("ImageLightboxDrawButton", "button");
const silent = () => Component.noop;

/** apps/web's canReadMedia: host media only while the session may read the host's files. */
const canReadHostMedia = (
  model: Model,
  grants: AsyncResult.AsyncResult<SessionGrantsResult, unknown>,
) =>
  hostEnvironmentOf(shownItem(model)) === null ||
  grantsScope(Option.getOrNull(AsyncResult.value(grants)), AuthFilesystemReadScope);

/**
 * apps/web's Add to chat disabled state: no media to read, a failed image, a drawing, no host
 * file access, or a read underway.
 */
const attachEnabled = (model: Model, canRead: boolean) => {
  const item = shownItem(model);
  return (
    item !== undefined &&
    (item.src !== null || item.asset !== undefined) &&
    (item.kind === "video" || !model.failed.includes(model.gallery.index)) &&
    model.drawing === null &&
    canRead &&
    !model.attaching.includes(model.gallery.index)
  );
};

/** apps/web navigateImage: a drawing with marks holds the image; a clean one is left. */
const navigated = (model: Model, direction: -1 | 1): Model => {
  const count = model.gallery.items.length;
  if (count <= 1 || (model.drawing !== null && drawingDirty(model.drawing))) return model;
  return {
    ...model,
    drawing: null,
    gallery: { ...model.gallery, index: (model.gallery.index + direction + count) % count },
  };
};

const attachTarget = (threadId: ThreadId) =>
  Subscription.make("attach-target", threadId, (id) =>
    Stream.unwrap(
      Effect.map(PreviewComposerInbox, (inbox) =>
        inbox
          .acceptingPreviewFiles(id)
          .pipe(Stream.map((attachable) => Msg.ChangedAttachable({ attachable }))),
      ),
    ),
  );

const relayed = Subscription.make(
  "lightbox",
  Stream.unwrap(ImageLightbox.useSync((service) => service.galleries)).pipe(
    Stream.map((gallery) => Msg.ReceivedGallery({ gallery })),
  ),
);

const MAC = isMacPlatform(typeof navigator === "undefined" ? "" : navigator.platform);

// apps/web's drawing keys: a tool's letter, with no modifier. CapsLock types the capital letter
// without Shift.
export const DRAWING_SHORTCUTS = Object.entries(TOOL_SHORTCUTS).flatMap(([key, tool]) =>
  [key, key.toUpperCase()].map((typed) => ({
    key: typed,
    shift: false,
    message: Msg.PickedTool({ tool }),
    whileModal: true,
  })),
);
const drawingShortcut = HtmlKeyboard.shortcuts(DRAWING_SHORTCUTS);

/**
 * A drawing key's message: a tool's letter, or Command/Ctrl+Z to undo with no other modifier,
 * each with its physical key standing in on a non-Latin layout, as apps/web reads them.
 */
export const drawingKeyOf = (press: Parameters<typeof drawingShortcut>[0]) => {
  const mod = MAC ? press.meta && !press.ctrl : press.ctrl && !press.meta;
  if (
    mod &&
    !press.alt &&
    !press.shift &&
    !press.editable &&
    resolveEventKeys({
      key: press.key,
      code: press.code,
      metaKey: press.meta,
      ctrlKey: press.ctrl,
      shiftKey: press.shift,
      altKey: press.alt,
    }).has("z")
  ) {
    return Msg.PressedUndo();
  }
  // apps/web's surfaceShortcutKey: a tool's letter on a non-Latin layout is its physical key.
  const letter = press.altGraph ? undefined : physicalShortcutLetter(press.key, press.code);
  return drawingShortcut(letter === undefined ? press : { ...press, key: letter });
};
const drawingKeys = HtmlSubscription.onDocument("keydown", drawingKeyOf, { preventDefault: true });

const drawEventMessage = (event: DrawEvent) => {
  switch (event._tag) {
    case "Measured":
      return Msg.MeasuredDrawing({ size: event.size });
    case "Started":
      return Msg.StartedStroke();
    case "Drew":
      return Msg.DrewLine({ line: event.line });
    case "Ended":
      return Msg.EndedStroke();
    case "Erased":
      return Msg.PressedEraser({ point: event.point, arrowId: event.arrowId });
    case "PressedText":
      return Msg.PressedTextAt({ point: event.point, scale: event.scale, color: event.color });
    case "Recolored":
      return Msg.RecoloredDrawing({ swatch: event.swatch, color: event.color });
  }
};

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
  queries: {
    /** apps/web's environmentSession for the shown host media's file access. */
    hostGrants: {
      query: GetSessionGrants,
      args: ({ model }) => ({ environmentId: hostEnvironmentOf(shownItem(model)) }),
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => ({
      open: false,
      gallery: { items: [], index: 0 },
      failed: [],
      drawing: null,
      edited: {},
      attachable: false,
      attaching: [],
    }),
    update: {
      ReceivedGallery: ($, { gallery }) => {
        const urls = Object.values($.model.edited).map((edited) => edited.src);
        const next = $.set({
          open: true,
          gallery: {
            items: gallery.items,
            index: Math.min(Math.max(0, gallery.index), gallery.items.length - 1),
            ...(gallery.attachTo === undefined ? {} : { attachTo: gallery.attachTo }),
          },
          failed: [],
          drawing: null,
          edited: {},
          attachable: false,
          attaching: [],
        });
        return urls.length === 0 ? next : next.run(RevokeEditedUrls.make({ urls }));
      },
      // apps/web: while drawing, Escape cancels the label or the drawing, the close button cancels
      // the drawing, and nothing else closes the preview.
      RequestedCloseLightbox: ($, { escape, closeButton }) => {
        const drawing = $.model.drawing;
        if (drawing === null) return $.evolve({ open: false });
        if (escape && drawing.label !== null) {
          return $.evolve({ drawing: { ...drawing, label: null } }).run(
            HtmlCommand.focus(DoneButtonRef, silent),
          );
        }
        return (escape || closeButton) && !drawing.saving
          ? $.evolve({ drawing: null }).run(HtmlCommand.focus(DrawButtonRef, silent))
          : $.model;
      },
      PressedPreviousMedia: ($) => navigated($.model, -1),
      PressedNextMedia: ($) => navigated($.model, 1),
      FailedMedia: ($, { index }) =>
        $.model.failed.includes(index)
          ? $.model
          : $.evolve({
              failed: (failed) => [...failed, index],
              drawing: (drawing) => (index === $.model.gallery.index ? null : drawing),
            }),
      PressedDrawOnImage: ($) => {
        const drawing = $.model.drawing;
        if (drawing === null) {
          return $.evolve({ drawing: NEW_DRAWING }).run(HtmlCommand.focus(DoneButtonRef, silent));
        }
        return drawing.saving ? $.model : $.evolve({ drawing: null });
      },
      MeasuredDrawing: ($, { size }) =>
        $.model.drawing === null ? $.model : $.evolve({ drawing: { ...$.model.drawing, size } }),
      StartedStroke: ($) =>
        $.model.drawing === null
          ? $.model
          : $.evolve({ drawing: { ...$.model.drawing, stroking: true } }).run(
              HtmlCommand.focus(DoneButtonRef, silent),
            ),
      EndedStroke: ($) =>
        $.model.drawing === null
          ? $.model
          : $.evolve({ drawing: { ...$.model.drawing, stroking: false } }),
      DrewLine: ($, { line }) => {
        const drawing = $.model.drawing;
        if (drawing === null) return $.model;
        const id = drawing.nextId + 1;
        return $.evolve({
          drawing: {
            ...commitMarks(drawing, [...drawing.marks, { ...line, id }]),
            stroking: false,
            nextId: id,
          },
        });
      },
      PressedEraser: ($, { point, arrowId }) => {
        const drawing = $.model.drawing;
        if (drawing === null || drawing.saving) return $.model;
        const index = erasedIndex(drawing.marks, point, arrowId);
        const step = $.run(HtmlCommand.focus(DoneButtonRef, silent));
        return index < 0
          ? step
          : step.evolve({
              drawing: commitMarks(
                drawing,
                drawing.marks.filter((_, candidate) => candidate !== index),
              ),
            });
      },
      PressedTextAt: ($, { point, scale, color }) => {
        const drawing = $.model.drawing;
        if (drawing === null || drawing.saving) return $.model;
        return $.evolve({
          drawing: {
            ...finishLabel(drawing),
            label: {
              anchor: point,
              color,
              outline: labelOutline(drawing.color),
              size: LABEL_SCREEN_SIZE * scale,
              input: "",
              mark: null,
            },
          },
        }).run(HtmlCommand.focus(LabelInputRef, silent));
      },
      ChangedLabel: ($, { input }) => {
        const drawing = $.model.drawing;
        const label = drawing?.label ?? null;
        if (drawing == null || label === null || drawing.size === null) return $.model;
        return $.evolve({ drawing: { ...drawing, label: { ...label, input } } }).run(
          PlaceLabel.make({ draft: label, input, size: drawing.size, id: drawing.nextId + 1 }),
        );
      },
      PlacedLabel: ($, { input, mark }) => {
        const drawing = $.model.drawing;
        const label = drawing?.label ?? null;
        return drawing == null || label === null || label.input !== input
          ? $.model
          : $.evolve({ drawing: { ...drawing, label: { ...label, mark } } });
      },
      SubmittedLabel: ($) =>
        $.model.drawing === null
          ? $.model
          : $.evolve({ drawing: finishLabel($.model.drawing) }).run(
              HtmlCommand.focus(DoneButtonRef, silent),
            ),
      PickedTool: ($, { tool }) =>
        $.model.drawing === null
          ? $.model
          : $.evolve({ drawing: { ...finishLabel($.model.drawing), tool } }),
      PickedColor: ($, { color }) => {
        const drawing = $.model.drawing;
        return drawing === null
          ? $.model
          : $.evolve({
              drawing: {
                ...drawing,
                color,
                tool: drawing.tool === "erase" ? "draw" : drawing.tool,
              },
            });
      },
      RecoloredDrawing: ($, { swatch, color }) => {
        const drawing = $.model.drawing;
        const label = drawing?.label ?? null;
        if (drawing == null || label === null) return $.model;
        const colors = { color, outline: labelOutline(swatch) };
        return $.evolve({
          drawing: {
            ...drawing,
            label: {
              ...label,
              ...colors,
              mark: label.mark === null ? null : { ...label.mark, ...colors },
            },
          },
        });
      },
      PressedUndo: ($) => {
        const drawing = $.model.drawing;
        if (drawing === null) return $.model;
        if (drawing.label !== null) return $.evolve({ drawing: { ...drawing, label: null } });
        const previous = drawing.history.at(-1);
        return previous === undefined || drawing.saving
          ? $.model
          : $.evolve({
              drawing: { ...drawing, marks: previous, history: drawing.history.slice(0, -1) },
            });
      },
      PressedDone: ($) => {
        const current = $.model.drawing;
        const item = shownItem($.model);
        if (current === null || current.saving || current.stroking) return $.model;
        const drawing = finishLabel(current);
        if (drawing.marks.length === 0) {
          return $.evolve({ drawing: null }).run(HtmlCommand.focus(DrawButtonRef, silent));
        }
        if (item?.edit === undefined || item.src === null || drawing.size === null) {
          return $.evolve({ drawing });
        }
        return $.evolve({ drawing: { ...drawing, saving: true, failed: false } }).run(
          SaveDrawing.make({
            index: $.model.gallery.index,
            key: item.edit.key,
            src: item.src,
            name: item.name,
            mimeType: item.edit.mimeType,
            marks: drawing.marks,
            size: drawing.size,
          }),
        );
      },
      SavedDrawing: ($, { index, src, name, mimeType }) =>
        $.evolve({
          drawing: null,
          edited: (edited) => ({ ...edited, [String(index)]: { src, name, mimeType } }),
        }).run(HtmlCommand.focus(DrawButtonRef, silent)),
      FailedDrawing: ($) =>
        $.model.drawing === null
          ? $.model
          : $.evolve({ drawing: { ...$.model.drawing, saving: false, failed: true } }),
      ChangedAttachable: ($, { attachable }) => $.evolve({ attachable }),
      PressedAddToChat: ($) => {
        const threadId = $.model.gallery.attachTo;
        const item = shownItem($.model);
        if (
          threadId === undefined ||
          item === undefined ||
          !attachEnabled($.model, canReadHostMedia($.model, $.queries.hostGrants))
        ) {
          return $.model;
        }
        const index = $.model.gallery.index;
        return $.evolve({ attaching: (attaching) => [...attaching, index] }).run(
          AttachLightboxMedia.make({ threadId, item, index }),
        );
      },
      FinishedAddToChat: ($, { index }) =>
        $.evolve({ attaching: (attaching) => attaching.filter((entry) => entry !== index) }),
    },
    subscriptions: ({ model }) => [
      relayed,
      model.drawing !== null && drawingKeys,
      model.open && model.gallery.attachTo !== undefined && attachTarget(model.gallery.attachTo),
    ],
    view: (h, model) => {
      const locale = h.reads.i18n.locale;
      const m = messagesFor(locale);
      const { items, index } = model.gallery;
      const item = shownItem(model);
      const drawing = model.drawing;
      const gallery = items.length > 1;
      const failed = item === undefined || item.src === null || model.failed.includes(index);
      const zoomable = !failed && item.kind === "image";
      const video = item?.kind === "video";
      const closeLabel =
        drawing !== null
          ? m(msg("Cancel drawing"))
          : video
            ? m(msg("Close video preview"))
            : m(msg("Close image preview"));
      const dirty = drawing !== null && drawingDirty(drawing);
      const drawLabel = m(msg("Draw on image"));
      const attachLabel = m(msg("Add to chat"));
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
            : drawing !== null
              ? h.div
                  .key("drawing")
                  .class("relative min-w-0")
                  .children(
                    h.img
                      .attr("src", item.src)
                      .attr("alt", item.name)
                      .attr("draggable", "false")
                      .class(
                        "block max-h-[min(86vh,calc(100vh-160px))] max-w-[92vw] select-none rounded-lg bg-background shadow-2xl ring-1 ring-border/70 sm:max-w-[calc(92vw-96px)]",
                      ),
                    ...AnnotationOverlay(h, {
                      src: item.src,
                      name: item.name,
                      m,
                      state: {
                        tool: drawing.tool,
                        color: drawing.color,
                        marks: drawing.marks,
                        canUndo: drawing.history.length > 0,
                        label: drawing.label,
                        size: drawing.size,
                        saving: drawing.saving,
                        failed: drawing.failed,
                      },
                      on: {
                        drew: drawEventMessage,
                        pickedTool: (tool) => Msg.PickedTool({ tool }),
                        pickedColor: (color) => Msg.PickedColor({ color }),
                        changedLabel: (input) => Msg.ChangedLabel({ input }),
                        submittedLabel: () => Msg.SubmittedLabel(),
                        pressedUndo: () => Msg.PressedUndo(),
                        pressedDone: () => Msg.PressedDone(),
                      },
                    }),
                  )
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
        onEmit: (event) =>
          event._tag === "RequestedClose"
            ? Msg.RequestedCloseLightbox({
                // Android's Back leaves a label or a drawing first, as Escape does.
                escape: event.reason === "escape-key" || event.reason === "close-watcher",
                closeButton: event.reason === "close-press",
              })
            : undefined,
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
                          video
                            ? m(msg("Expanded video preview"))
                            : m(msg("Expanded image preview")),
                        ),
                      // apps/web: while drawing, the header hides and only Cancel drawing shows.
                      drawing !== null &&
                        h.div.class("absolute end-0 top-0 z-20").children(
                          Button(h, {
                            size: "icon",
                            variant: "media-action",
                            element: dialog.initialFocus(dialog.close(h.button)),
                          })
                            .attr("aria-label", closeLabel)
                            .attr("title", closeLabel)
                            .children(icon(h, X)),
                        ),
                      // apps/web: the name and the image's actions sit above it, beside Close.
                      h.div
                        .attr("data-lightbox-header", "")
                        .class(
                          "mb-2 flex w-full min-w-[min(14rem,92vw)] items-center gap-2 contain-inline-size",
                          drawing !== null && "invisible",
                        )
                        .children(
                          h.span
                            .attr("dir", "auto")
                            .attr("aria-live", "polite")
                            .attr("aria-atomic", "true")
                            .class("mr-auto truncate text-sm font-medium text-white/90")
                            .children(
                              item === undefined
                                ? ""
                                : gallery
                                  ? `${item.name} (${index + 1}/${items.length})`
                                  : item.name,
                            ),
                          model.attachable &&
                            Button(h, {
                              size: "icon",
                              variant: "media-action",
                              onPress: Msg.PressedAddToChat(),
                              // apps/web keeps it focusable, so its tooltip still shows.
                              disabled: !attachEnabled(
                                model,
                                canReadHostMedia(model, h.queries.hostGrants),
                              ),
                              focusableWhenDisabled: true,
                            })
                              .attr("aria-label", attachLabel)
                              .attr("title", attachLabel)
                              .children(LucideIcon(h, MessageSquarePlus, { size: 16 })),
                          item?.edit !== undefined &&
                            !video &&
                            Button(h, {
                              size: "icon",
                              variant: "media-action",
                              disabled: failed,
                              onPress: Msg.PressedDrawOnImage(),
                            })
                              .ref(DrawButtonRef)
                              .attr("aria-label", drawLabel)
                              .attr("title", drawLabel)
                              .children(LucideIcon(h, Pencil, { size: 16 })),
                          drawing === null &&
                            Button(h, {
                              size: "icon",
                              variant: "media-action",
                              element: dialog.initialFocus(dialog.close(h.button)),
                            })
                              .attr("aria-label", closeLabel)
                              .attr("title", closeLabel)
                              .children(icon(h, X)),
                        ),
                      h.div.key(`${index}:${item?.src ?? ""}:${failed}`).children(media),
                      gallery &&
                        h.button
                          .attr("type", "button")
                          .attr("aria-label", m(msg("Previous media")))
                          .attr("title", m(msg("Previous media")))
                          .attr("disabled", dirty ? "" : undefined)
                          .class(BUTTON, "start-4 top-1/2 -translate-y-1/2")
                          .on("click", Msg.PressedPreviousMedia())
                          .children(icon(h, ChevronLeft)),
                      gallery &&
                        h.button
                          .attr("type", "button")
                          .attr("aria-label", m(msg("Next media")))
                          .attr("title", m(msg("Next media")))
                          .attr("disabled", dirty ? "" : undefined)
                          .class(BUTTON, "end-4 top-1/2 -translate-y-1/2")
                          .on("click", Msg.PressedNextMedia())
                          .children(icon(h, ChevronRight)),
                    ),
                ),
            ),
          ),
      });
    },
  })
  .pipe(
    Component.provide(SaveDrawing.layer),
    Component.provide(AttachLightboxMedia.layer),
    Component.provide(GetSessionGrants.layer),
  );
