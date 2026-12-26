import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ImageContextRecord } from "@t3tools/contracts/composerContext";
import {
  type SnapShotSource,
  SnapShotSource as SnapShotSourceSchema,
} from "@t3tools/contracts/chatAttachment";
import {
  errorI18nMessage,
  MarkedText,
  resolveMarkedText,
  translatableError,
} from "@t3tools/client-runtime/errors";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Check, Copy, Image as ImageIcon, Text as TextIcon } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { readMediaBlob } from "../../lib/mediaContent.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, Popover } from "../../ui/index.ts";
import { closedTooltip, OpenTooltip, type Tips, WithTooltip } from "../panel/chrome.ts";
import { focusedClipboard } from "../../lib/ownerWindow.ts";

// apps/web's SnapShotAttachmentDetails: a sent Snap Shot capture's app and window over its image,
// with its accessibility data and a copy in a popover.

/** apps/web's snapShotAccessibilityDetails: the element tree as JSON, else the flat text. */
export function snapShotAccessibilityText(source: SnapShotSource): string | null {
  if (source.accessibility?.format === "element-tree") {
    return JSON.stringify(source.accessibility, null, 2);
  }
  const text =
    source.accessibility?.format === "flat-text"
      ? source.accessibility.text.trim()
      : source.accessibleText?.trim();
  return text ? text : null;
}

const includesAccessibility = (source: SnapShotSource) =>
  Boolean(source.accessibility || source.accessibleText?.trim());

/** apps/web's readMediaPng: the image as PNG, which every clipboard accepts. */
async function readPng(url: string): Promise<Blob> {
  const blob = await readMediaBlob(url);
  if (blob.type.split(";", 1)[0] === "image/png") return blob;
  const objectUrl = URL.createObjectURL(blob);
  const image = new Image();
  image.src = objectUrl;
  try {
    await image.decode().catch(() => {
      throw translatableError(
        msg("The browser could not decode this image for copying. Try saving it instead."),
      );
    });
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width <= 0 || height <= 0 || width * height > 64_000_000) {
      throw translatableError(
        msg("This image is too large or has no usable dimensions. Try saving it instead."),
      );
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw translatableError(msg("Image copying is unavailable in this browser."));
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(translatableError(msg("The image could not be converted to PNG."))),
        "image/png",
      ),
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** apps/web's copySnapshot: the image, its reference as text, and the record for a T3 paste. */
async function writeSnapShot(url: string, text: string, fragment: string) {
  if (!focusedClipboard()?.write || typeof ClipboardItem === "undefined") {
    throw translatableError(msg("Snapshot copying requires a secure browser connection."));
  }
  const formats = {
    // Passed as a promise so the write starts within the click, before the image is read.
    "image/png": readPng(url),
    "text/plain": new Blob([text], { type: "text/plain" }),
    "text/html": new Blob([encodeComposerContextClipboardHtml(text, fragment)], {
      type: "text/html",
    }),
  };
  try {
    await focusedClipboard().write([
      new ClipboardItem({
        ...formats,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: new Blob([fragment], {
          type: COMPOSER_CONTEXT_CLIPBOARD_MIME,
        }),
      }),
    ]);
  } catch {
    // HTML carries the same snapshot metadata when custom clipboard formats are unsupported.
    await focusedClipboard().write([new ClipboardItem(formats)]);
  }
}

export const SnapShotDetailsProps = Schema.Struct({
  source: SnapShotSourceSchema,
  /** The shown image's URL, which a copy reads. */
  url: Schema.String,
  /** The image's context record; without one the snapshot can no longer be copied. */
  record: Schema.NullOr(ImageContextRecord),
  environmentId: EnvironmentId,
  /** The sent message the copy names as its source; a draft tile names its thread instead. */
  messageId: Schema.optional(Schema.String),
  threadId: Schema.optional(ThreadId),
});
export type SnapShotDetailsProps = typeof SnapShotDetailsProps.Type;

const SnapShotDetailsMessage = UiSchema.TaggedEnum({
  ToggledContents: { open: Schema.Boolean },
  PressedCopy: {},
  SettledCopy: { error: Schema.NullOr(MarkedText) },
  ElapsedCopied: {},
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
type SnapShotDetailsMessage = typeof SnapShotDetailsMessage.Type;

const CopySnapShot = Command.make(
  "t3/thread/CopySnapShot",
  { args: { url: Schema.String, text: Schema.String, fragment: Schema.String } },
  ({ url, text, fragment }) =>
    Effect.tryPromise({
      try: () => writeSnapShot(url, text, fragment),
      catch: (cause): MarkedText =>
        errorI18nMessage(cause) ??
        (cause instanceof Error && cause.message ? [cause.message] : [msg("Please try again.")]),
    }).pipe(
      Effect.match({
        onSuccess: () => SnapShotDetailsMessage.SettledCopy({ error: null }),
        onFailure: (error) => SnapShotDetailsMessage.SettledCopy({ error }),
      }),
    ),
);

// apps/web's ANCHORED_COPY_TOAST_TIMEOUT_MS.
const WaitBeforeCopyReset = Command.make("t3/thread/WaitBeforeSnapShotCopyReset", {}, () =>
  Effect.sleep("1 second").pipe(Effect.as(SnapShotDetailsMessage.ElapsedCopied())),
);

export const SnapShotDetails = Html.component({
  name: "SnapShotDetails",
  props: SnapShotDetailsProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    copied: Schema.Boolean,
    /** Why the last copy failed; apps/web shows it in a toast at the copy button. */
    copyError: Schema.NullOr(MarkedText),
    tooltip: OpenTooltip,
  }),
  message: SnapShotDetailsMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ open: false, copied: false, copyError: null, tooltip: null }),
  update: {
    ToggledContents: ($, { open }) => $.evolve({ open, tooltip: null, copyError: null }),
    PressedCopy: ($) => {
      const { record, source, url, environmentId, messageId, threadId } = $.props;
      if (record === null) {
        return $.evolve({ copyError: [msg("Snapshot is no longer available.")] });
      }
      const fragment = encodeComposerContextFragment({
        version: 1,
        source: {
          environmentId,
          ...(threadId === undefined ? {} : { threadId }),
          ...(messageId === undefined ? {} : { messageId: MessageId.make(messageId) }),
        },
        records: [{ ...record, source }],
      });
      if (fragment === null) {
        return $.evolve({ copyError: [msg("The snapshot is too large to copy.")] });
      }
      return $.evolve({ copyError: null }).run(
        CopySnapShot.make({ url, text: formatComposerContextReference(record), fragment }),
      );
    },
    SettledCopy: ($, { error }) =>
      error === null
        ? $.evolve({ copied: true }).run(WaitBeforeCopyReset.make({}))
        : $.evolve({ copyError: error }),
    ElapsedCopied: ($) => $.evolve({ copied: false }),
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { source } = h.props;
    const tips: Tips<SnapShotDetailsMessage> = {
      openId: model.tooltip,
      onOpen: (id) => SnapShotDetailsMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => SnapShotDetailsMessage.RequestedCloseTooltip({ id }),
    };
    const accessible = includesAccessibility(source);
    const details = snapShotAccessibilityText(source);
    const tooltip = accessible ? m(msg("Accessibility data")) : m(msg("No accessibility data"));
    const note = (text: string) =>
      h.div
        .class(
          "rounded-md border border-border/70 bg-muted/45 p-2.5 text-xs leading-4 text-muted-foreground",
        )
        .children(text);
    const copyLabel = m(msg("Copy snapshot"));

    const contents = Popover.Root(h, {
      key: "contents",
      props: { open: model.open, side: "top", align: "center" },
      onEmit: Popover.events(h, {
        onOpen: () => SnapShotDetailsMessage.ToggledContents({ open: true }),
        onClose: () => SnapShotDetailsMessage.ToggledContents({ open: false }),
      }),
      view: (popover) =>
        h.span.class("contents").children(
          WithTooltip(h, tips, {
            id: "contents",
            label: tooltip,
            trigger: (tip) =>
              Button(h, {
                variant: "media-ghost",
                size: "icon-micro",
                element: tip.trigger(popover.trigger({ element: h.button })),
              })
                .attr(
                  "aria-label",
                  accessible ? m(msg("View accessibility data")) : m(msg("No accessibility data")),
                )
                .class("pointer-events-auto bg-black/70 text-white/65")
                .children(
                  LucideIcon(h, accessible ? TextIcon : ImageIcon, { size: 12 }).attr(
                    "class",
                    "pointer-events-none size-3",
                  ),
                ),
          }),
          popover.mounted &&
            Popover.Content(h, popover, {
              popupClass: "w-80",
              children: [
                h.div.class("max-h-[min(28rem,70vh)] space-y-2 overflow-y-auto").children(
                  h.div.class("flex items-center justify-between gap-2").children(
                    Popover.Title(h, popover).children(m(msg("Accessibility data"))),
                    h.div.class("-my-1.5").children(
                      WithTooltip(h, tips, {
                        id: "copy",
                        label: copyLabel,
                        trigger: (tip) =>
                          Button(h, {
                            variant: "ghost-muted",
                            size: "xs",
                            onPress: SnapShotDetailsMessage.PressedCopy(),
                            disabled: model.copied,
                            element: tip.trigger(h.button),
                          })
                            .attr("aria-label", model.copied ? m(msg("Copied")) : copyLabel)
                            .children(
                              model.copied
                                ? LucideIcon(h, Check, { size: 12 }).attr(
                                    "class",
                                    "size-3 text-primary",
                                  )
                                : LucideIcon(h, Copy, { size: 12 }).attr("class", "size-3"),
                            ),
                      }),
                    ),
                  ),
                  model.copyError !== null &&
                    h.p
                      .attr("role", "alert")
                      .class("text-xs text-destructive")
                      .children(
                        `${m(msg("Failed to copy"))}. ${resolveMarkedText(model.copyError, m)}`,
                      ),
                  details !== null
                    ? h.pre
                        .attr("tabindex", "0")
                        .class(
                          "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-muted/45 p-2.5 font-mono text-2xs leading-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                        )
                        .children(details)
                    : accessible
                      ? note(
                          m(
                            msg(
                              "Structured accessibility elements were included, but they have no readable names or values.",
                            ),
                          ),
                        )
                      : note(
                          m(
                            msg(
                              "The app or capture backend did not provide verified accessibility data.",
                            ),
                          ),
                        ),
                ),
              ],
            }),
        ),
    });

    return h.div
      .attr("data-thread-find-ignore", "")
      .class(
        "pointer-events-none absolute inset-x-0 bottom-0 flex min-w-0 items-center gap-1.5 bg-linear-to-t from-black/85 via-black/55 to-transparent px-2.5 pt-6 pb-2",
      )
      .children(
        source.appIconDataUrl
          ? h.img
              .attr("src", source.appIconDataUrl)
              .attr("alt", "")
              .class("size-7 shrink-0 rounded-md")
          : h.div
              .class(
                "flex size-7 shrink-0 items-center justify-center rounded-md bg-white/20 text-3xs font-medium text-white uppercase",
              )
              .children(source.appName.slice(0, 1)),
        h.div.class("min-w-0 flex-1").children(
          h.div
            .class("flex min-w-0 items-center gap-1.5 text-2xs font-medium leading-3.5 text-white")
            .children(h.span.class("truncate").children(source.appName), contents),
          h.div
            .attr("dir", "auto")
            .class("truncate text-3xs leading-3.5 text-white/70")
            .children(source.windowTitle || m(msg("Captured window"))),
        ),
      );
  },
});
