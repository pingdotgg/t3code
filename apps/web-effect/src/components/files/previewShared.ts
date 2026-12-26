import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Effect from "effect/Effect";
import { readFilePreviewSize } from "@t3tools/client-runtime/file-preview";
import * as Html from "effect/ui/html/Html";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ZIP_ERROR_MESSAGES } from "@t3tools/client-runtime/zip/error-messages";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { DEFAULT_LOCALE, localeOf, messagesFor } from "../../i18n/messages.ts";
import { Button, Input, Spinner } from "../../ui/index.ts";

// apps/web's preview chrome and failure text, shared by the worker-backed previews. The workers
// themselves are apps/web's (`apps/web/src/components/files/*.worker.ts`), loaded by URL so their
// engines stay one copy and out of this app's boot bundle.

/** A failure a preview worker reports: a code translated here, or a library's own text. */
export const PreviewFailure = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.String),
  /** A file too large to preview: its size, when the download said. */
  sizeBytes: Schema.optional(Schema.Number),
});

/** apps/web's previewDownloadFailure: a download past the preview's limit, which can load anyway. */
export const isDownloadTooLarge = (failure: PreviewFailure) =>
  failure.code === "document-too-large";
export type PreviewFailure = typeof PreviewFailure.Type;

const PREVIEW_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  ...ZIP_ERROR_MESSAGES,
  "file-load-failed": msg("The file could not be loaded. Close it and try again."),
  "file-unavailable": msg("The file is unavailable."),
  "document-unavailable": msg("This file is unavailable."),
  "document-unavailable-or-too-large": msg("This file is unavailable or too large to preview."),
  "document-too-large": msg("This file is too large to preview."),
  "preview-failed": msg("Could not preview this file."),
  "read-failed": msg("Could not read this file."),
  "parse-failed": msg("Could not parse this file."),
  "tar-numeric-format": msg("This TAR uses an unsupported numeric format."),
  "tar-header-damaged": msg("The TAR header is damaged."),
  "archive-entry-damaged": msg("An archive entry is too large or damaged."),
  "archive-metadata-too-large": msg("Archive metadata is too large."),
  "tar-metadata-damaged": msg("The TAR metadata is damaged."),
  "archive-empty": msg("This archive has no readable entries."),
  "archive-entry-unavailable": msg("This archive entry is unavailable."),
  "archive-entry-too-large": msg("Entry previews are limited to 10 MB."),
  "disk-image-damaged": msg("This disk image is damaged."),
  "disk-image-unsupported": msg("Previews support disk images with an HFS+ volume."),
  "disk-image-apfs": msg("This disk image uses APFS, which cannot be previewed yet."),
  "disk-image-encrypted": msg("This disk image is encrypted."),
  "disk-image-too-large": msg("Listing this disk image needs more than 128 MB of data."),
  "disk-image-too-many-entries": msg("This disk image contains more than 100,000 entries."),
  "disk-image-compression-unsupported": msg(
    "This disk image uses a compression format that cannot be previewed. Zlib and ADC images are supported.",
  ),
  "disk-image-entry-compressed": msg("This file is stored compressed and cannot be previewed."),
  "table-unavailable": msg("This table is unavailable."),
  "database-too-many-tables": msg("Database previews are limited to 100 tables."),
  "text-too-large": msg("Text previews support files up to 256 MB."),
  "text-binary": msg("This file contains binary data."),
  "text-not-utf8": msg("This file is not UTF-8 text. Open it in another app to view its contents."),
  "text-line-too-long": msg("A line or record exceeds the 1 MB preview limit."),
  "text-too-many-rows": msg("Text previews support up to 5 million rows."),
  "text-download-incomplete": msg("The file download was incomplete. Close it and try again."),
  "text-copy-before-loaded": msg("Wait for the file to finish loading before copying."),
  "sheet-unavailable": msg("This sheet is unavailable."),
  "xml-invalid": msg("This document contains invalid or unsupported XML."),
  "xml-too-deep": msg("This document is nested too deeply to preview."),
  "xml-too-much-content": msg("This document has too much content to preview."),
  "rendered-too-large": msg("The rendered document is too large to preview."),
  "repeated-content-invalid": msg("This document contains invalid repeated content."),
  "odf-no-content": msg("This OpenDocument file has no readable content."),
  "ods-sheet-count": msg("This workbook has no sheets or too many sheets to preview."),
  "ods-cell-too-large": msg("A spreadsheet cell is too large to preview."),
  "ods-too-much-text": msg("This spreadsheet has too much text to preview."),
  "odf-page-count": msg("This document has no pages or too many pages to preview."),
  "epub-no-package": msg("This EPUB has no readable package."),
  "epub-chapter-count": msg("This EPUB has no chapters or too many chapters to preview."),
  "epub-no-chapters": msg("This EPUB has no readable chapters or image pages."),
  "notebook-cell-too-large": msg("A notebook cell is too large to preview."),
  "notebook-too-large": msg("Notebook preview limited to files under 8 MB."),
  "notebook-unsupported": msg("Preview supports version 4 notebooks with up to 500 cells."),
  "notebook-too-many-outputs": msg("A notebook cell has too many outputs to preview."),
  "rtf-too-large": msg("Rich text preview limited to files under 8 MB."),
  "rtf-invalid": msg("This is not a valid rich text document."),
  "rtf-too-many-pages": msg("Rich text preview limited to 500 pages."),
  "rtf-too-much-content": msg("This rich text document has too much content to preview."),
  "rtf-too-deep": msg("This rich text document is nested too deeply."),
  "rtf-damaged": msg("This rich text document is damaged."),
  "rtf-byte-escape": msg("Invalid rich text byte escape."),
  "rtf-binary-data": msg("Invalid rich text binary data."),
  "rtf-code-page": msg("This rich text code page is not supported."),
  "office-xml-declarations": msg("This document contains unsupported XML declarations."),
  "word-xml-nesting": msg("This Word document has excessive XML nesting."),
  "word-section-markup": msg("This Word document has too much section markup."),
  "word-limited-section-markup": msg(
    "Preview limited: this Word document has too much section markup.",
  ),
  "word-no-body": msg("This Word document has no readable body."),
  "word-limited-aliased-part": msg(
    "Preview limited: this Word document has an aliased document part.",
  ),
  "word-limited-relationship": msg(
    "Preview limited: this Word document has an unsupported document relationship.",
  ),
  "word-limited-xml-nesting": msg("Preview limited: this Word document has excessive XML nesting."),
  "word-limited-archive-paths": msg(
    "Preview limited: this Word document has unsupported archive paths.",
  ),
  "word-limited-auxiliary-markup": msg(
    "Preview limited: this Word document has too much auxiliary markup.",
  ),
  "word-limited-expanded-markup": msg(
    "Preview limited: this Word document has too much expanded markup.",
  ),
  "word-fonts-unprepared": msg("The document's fonts could not be prepared"),
  "word-no-pages": msg("The document produced no pages"),
  "workbook-cell-coordinates": msg("This workbook contains invalid cell coordinates."),
  "workbook-dimensions": msg("This workbook contains invalid worksheet dimensions."),
  "workbook-xml-nesting": msg("This workbook contains excessive XML nesting."),
  "workbook-structure": msg("This workbook contains invalid worksheet structure."),
  "workbook-row-coordinates": msg("This workbook contains invalid row coordinates."),
  "workbook-too-many-rows": msg("This workbook exceeds the preview limit: 250,000 rows."),
  "workbook-inconsistent-rows": msg("This workbook contains inconsistent cell rows."),
  "workbook-too-many-cells": msg(
    "This workbook exceeds the preview limit: 2 million cells or 8 million grid positions.",
  ),
  "workbook-cell-metadata": msg("This workbook contains invalid cell metadata."),
  "workbook-no-data": msg("This workbook has no worksheet data."),
  "workbook-duplicate-styles": msg("This workbook contains duplicate stylesheet blocks."),
  "workbook-sheet-count": msg("This workbook has invalid or too many sheets."),
  "workbook-missing-sheet": msg("This workbook has a missing worksheet."),
  "office-too-large-expanded": msg("The expanded document is too large to preview safely."),
  "office-decryption-limit": msg("This document requires too much work to decrypt in the preview."),
  "office-invalid": msg("This file is damaged or is not a valid Office document."),
  "epub-drm": msg("This ebook requires a reader that supports its DRM."),
  "office-too-many-entries": msg("This file contains too many archive entries to preview."),
  "office-not-open-xml": msg("This is not a valid Office Open XML file."),
  "office-timeout": msg("This document took too long to preview. Open it in another app."),
  "office-viewer": msg("Could not load the Office viewer. Close the file and try again."),
  "openxml-viewer": msg("Could not load the Office viewer."),
  "office-engine-stopped": msg("The Office engine stopped"),
  "office-engine-unreadable": msg("The Office engine sent an unreadable reply"),
  "presentation-no-worker-fonts": msg("This browser has no fonts in workers"),
  "tiff-metadata-invalid": msg("Invalid TIFF metadata."),
  "tiff-metadata-truncated": msg("This TIFF has too much or truncated metadata."),
  "tiff-metadata-type": msg("Unsupported TIFF metadata type."),
  "tiff-metadata-pointer": msg("Invalid TIFF metadata pointer."),
  "image-too-large": msg("Image previews are limited to 32 megapixels and 16,384 pixels per side."),
  "image-metadata-too-large": msg("This image has too much metadata."),
  "heif-metadata-invalid": msg("Invalid HEIF metadata."),
  "heif-dimensions-invalid": msg("Invalid HEIF dimensions."),
  "heif-no-dimensions": msg("This HEIF image has no readable dimensions."),
  "tiff-strip-invalid-or-oversized": msg("Invalid or oversized TIFF strip."),
  "tiff-lzw-invalid": msg("Invalid TIFF LZW dictionary."),
  "tiff-strip-truncated": msg("Truncated TIFF strip."),
  "tiff-strip-layout": msg("Unsupported TIFF strip layout."),
  "tiff-strip-invalid": msg("Invalid TIFF strip."),
  "tiff-strip-oversized": msg("Oversized TIFF strip."),
  "tiff-compression": msg("This TIFF compression is not supported."),
  "tiff-data-too-large": msg("This TIFF has too much image data."),
  "tiff-no-image": msg("This TIFF has no readable image."),
  "tiff-orientation": msg("This TIFF orientation is not supported."),
  "tiff-color-format": msg("This TIFF color format is not supported."),
  "image-decoding-unavailable": msg("Image decoding is unavailable."),
  "image-decode-failed": msg("Could not decode this image."),
  "image-decode-timeout": msg("This image took too long to decode."),
};

/** apps/web's `previewFailureText`: a worker's code in the reader's language, else its text. */
export const previewFailureText = (m: Messages, failure: PreviewFailure): string => {
  const message = failure.code === undefined ? undefined : PREVIEW_FAILURE_MESSAGES[failure.code];
  return message === undefined ? failure.message : m(message);
};

/** A thrown worker error (`PreviewError`/`ZipError` carry a `code`) as preview text. */
export const previewErrorText = (m: Messages, cause: unknown, fallback: string): string => {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = cause.code;
    const message = typeof code === "string" ? PREVIEW_FAILURE_MESSAGES[code] : undefined;
    if (message !== undefined) return m(message);
  }
  return cause instanceof Error && cause.message.length > 0 ? cause.message : fallback;
};

/** apps/web's `FileSurfaceNotice`: a one-line caveat above a preview. */
export const SurfaceNotice = <M>(h: Html.H<M>, text: string) =>
  h.div
    .attr("role", "status")
    .class(
      "shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground",
    )
    .children(text);

/** apps/web's `FileSurfaceLoading`. */
export const SurfaceLoading = <M>(h: Html.H<M>, m: Messages) =>
  h.div
    .attr("role", "status")
    .attr("aria-label", m(msg("Loading file")))
    .class("flex min-h-0 flex-1 items-center justify-center text-muted-foreground")
    .children(Spinner(h, { size: 20, resolve: m }));

/**
 * apps/web's FilePreviewDownloadSize: a download that reported no size is asked for it with a
 * HEAD request, so Load anyway says how much it fetches without downloading the file.
 */
export const ShowDownloadSize = Mount.make(
  "ShowDownloadSize",
  { args: { src: Schema.String, locale: Schema.String } },
  (node: HTMLElement, { src, locale }) =>
    Effect.gen(function* () {
      const size = yield* Effect.promise((signal) => readFilePreviewSize(src, signal));
      if (size !== undefined && size > 0) {
        node.textContent = formatAttachmentSize(size, messagesFor(locale), locale);
        node.hidden = false;
      }
      return Component.noop;
    }),
);

/** apps/web's `FileSurfaceFailure`. */
export const SurfaceFailure = <M>(
  h: Html.H<M>,
  m: Messages,
  message: string,
  onRetry?: M,
  /**
   * apps/web's Load anyway, for a file past the preview's download limit, with its size. A
   * download that reported none is asked for it by `src`.
   */
  loadAnyway?: {
    readonly onPress: M;
    readonly sizeBytes: number | undefined;
    readonly src?: string | undefined;
  },
) => {
  const action = loadAnyway?.onPress ?? onRetry;
  const size = loadAnyway?.sizeBytes ?? 0;
  const lookup = size > 0 ? undefined : loadAnyway?.src;
  return h.div
    .attr("role", "alert")
    .class(
      "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed",
    )
    .children(
      h.div.class("space-y-1").children(
        h.p.class("text-destructive").children(message),
        size > 0
          ? h.p
              .class("text-muted-foreground tabular-nums")
              .children(formatAttachmentSize(size, m, localeOf(m)))
          : lookup === undefined
            ? null
            : h.p
                .key(lookup)
                .attr("hidden", "")
                .class("text-muted-foreground tabular-nums")
                .onMount(ShowDownloadSize({ src: lookup, locale: localeOf(m) ?? DEFAULT_LOCALE })),
      ),
      action === undefined
        ? null
        : Button(h, { variant: "outline", size: "xs", onPress: action }).children(
            loadAnyway === undefined ? m(msg("Try again")) : m(msg("Load anyway")),
          ),
    );
};

/** apps/web's Office "No preview for this file" state. */
export const NoPreview = <M>(h: Html.H<M>, m: Messages, error: string) =>
  h.div
    .attr("role", "alert")
    .class("flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center")
    .children(
      h.p.class("text-sm font-medium").children(m(msg("No preview for this file"))),
      h.p
        .class("max-w-sm text-xs leading-relaxed text-muted-foreground")
        .children(m(msg`${{ error }} Save it or open it in another app.`)),
    );

/** apps/web's AttachmentFilePreview for a file it cannot show; the header's Save file saves it. */
export const UnsupportedFile = <M>(h: Html.H<M>, m: Messages, path: string) => {
  const basename = path.split(/[\\/]/).at(-1) ?? "";
  const dot = basename.lastIndexOf(".");
  const extension = dot > 0 && dot < basename.length - 1 ? basename.slice(dot + 1) : null;
  return h.div
    .class("flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center")
    .children(
      h.p.class("text-sm font-medium").children(m(msg("No preview for this file"))),
      h.p
        .class("max-w-sm text-xs leading-relaxed text-muted-foreground")
        .children(
          extension === null
            ? m(msg("Save it to open in an app that supports this format."))
            : m(msg`Save it to open in an app that supports ${{ extension }} files.`),
        ),
    );
};

const PasswordPromptMessage = UiSchema.TaggedEnum({
  UpdatedPassword: { value: Schema.String },
  SubmittedPassword: {},
});

export const PasswordPromptEvents = UiSchema.TaggedEnum({
  Unlocked: { password: Schema.String },
});

/** apps/web's `FilePasswordPrompt`: the field clears on each attempt. */
export const PasswordPrompt = Html.component({
  name: "FilePasswordPrompt",
  props: Schema.Struct({ incorrect: Schema.Boolean }),
  model: Schema.Struct({ password: Schema.String }),
  message: PasswordPromptMessage,
  events: PasswordPromptEvents,
  reads: { i18n: I18n },
}).make({
  init: ($) => $.set({ password: "" }),
  update: {
    UpdatedPassword: ($, { value }) => $.evolve({ password: value }),
    SubmittedPassword: ($) =>
      $.model.password.length === 0
        ? $
        : $.evolve({ password: "" }).emit(
            PasswordPromptEvents.Unlocked({ password: $.model.password }),
          ),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const incorrect = h.props.incorrect;
    return h.form
      .class("flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4")
      .on("submit", () => PasswordPromptMessage.SubmittedPassword(), { preventDefault: true })
      .children(
        h.p
          .attr("id", "file-password-status")
          .attr("role", incorrect ? "alert" : "status")
          .class("text-sm")
          .children(
            incorrect
              ? m(msg("Incorrect password. Try again."))
              : m(msg("This file requires a password.")),
          ),
        h.div.class("flex w-full max-w-xs gap-2").children(
          h.div.class("min-w-0 flex-1").children(
            Input(h, {
              value: model.password,
              onUpdate: (value) => PasswordPromptMessage.UpdatedPassword({ value }),
            })
              .attr("type", "password")
              .attr("aria-label", m(msg("File password")))
              .attr("aria-describedby", "file-password-status")
              .attr("autocomplete", "off")
              .attr("required", ""),
          ),
          Button(h, { type: "submit" }).children(m(msg("Unlock"))),
        ),
      );
  },
});
