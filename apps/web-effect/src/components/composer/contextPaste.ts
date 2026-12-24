import { producerIdFromComposerContextId } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  ComposerContextId,
  type ComposerContextRecord,
  type EnvironmentContextRecord,
  type FileContextRecord,
  type ImageContextRecord,
  type KnownComposerContextRecord,
  type PreviewAnnotationContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import { type ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextClipboardHtml,
  decodeComposerContextFragment,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  threadLinkContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { restorePastedMarkdownLinks } from "@t3tools/shared/markdownClipboard";

import type { ThreadMention } from "../../domain/composer/composerSchemas.ts";
import {
  clipboardHtmlImageContent,
  imagesToAttachBesidePastedText,
  shouldHandleComposerAttachmentPaste,
} from "./attachmentFiles.ts";
import {
  previewAnnotationContextRecord,
  previewAnnotationShapeCounts,
} from "../preview/previewAnnotation.ts";
import type { ReviewCommentContext } from "../panel/reviewCommentContext.ts";

const PREVIEW_ANNOTATION_SHAPES_MAX = 500;

/** What a paste brings: its text, and the copied records its chips name, if any. */
export interface PastedComposerClipboard {
  readonly text: string;
  readonly context: ComposerContextClipboardFragment | null;
  /** The text names a chip a T3 copy brought, not only thread links read from it. */
  readonly hasCopiedContext: boolean;
}

/**
 * apps/web's readPastedComposerClipboard: the text, and the records a T3 copy put beside it (as
 * its own format, or inside its HTML) that the text still names. Thread links become thread
 * records too. This machine's thread titles are not read here, so a link keeps its own label.
 */
export function readPastedComposerClipboard(
  data: Pick<DataTransfer, "getData">,
  plainTextOnly: boolean,
): PastedComposerClipboard {
  const plain = data.getData("text/plain").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (plainTextOnly || !plain) return { text: plain, context: null, hasCopiedContext: false };
  const html = data.getData("text/html");
  const text = restorePastedMarkdownLinks(plain, html);
  const copied =
    decodeComposerContextFragment(data.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME)) ??
    decodeComposerContextClipboardHtml(html);
  const threads = threadLinkContextReferences(text, copied?.records ?? [], () => undefined);
  const source =
    copied?.source ??
    (threads.records[0] ? { environmentId: threads.records[0].environmentId } : null);
  if (source === null) return { text, context: null, hasCopiedContext: false };
  const pastedIds = new Set<string>(
    collectComposerContextReferences(threads.text).map((occurrence) => occurrence.contextId),
  );
  const records = new Map<string, ComposerContextRecord>();
  for (const record of [...(copied?.records ?? []), ...threads.records]) {
    if (
      record.kind === "preview-annotation" &&
      !("payload" in record) &&
      pastedIds.has(record.contextId) &&
      record.screenshotContextId
    ) {
      pastedIds.add(record.screenshotContextId);
    }
    records.set(record.contextId, record);
  }
  return {
    text,
    context: {
      version: 1,
      source,
      records: [...records.values()].filter((record) => pastedIds.has(record.contextId)),
    },
    hasCopiedContext: copied?.records.some((record) => pastedIds.has(record.contextId)) ?? false,
  };
}

/** The draft's records and where they were copied, for a copy of their chips. */
export interface CopyContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

/**
 * apps/web's buildContextClipboardFragment: the records the copied text names (an annotation's
 * screenshot with it), for a paste here or in apps/web to bring back. Null when it names none.
 */
export function copiedContextFragment(text: string, copy: CopyContext): string | null {
  if (copy.records.length === 0) return null;
  const wanted = new Set<string>(
    collectComposerContextReferences(text).map((occurrence) => occurrence.contextId),
  );
  if (wanted.size === 0) return null;
  for (const record of copy.records) {
    if (
      record.kind === "preview-annotation" &&
      !("payload" in record) &&
      wanted.has(record.contextId) &&
      record.screenshotContextId
    ) {
      wanted.add(record.screenshotContextId);
    }
  }
  const records = copy.records.filter((record) => wanted.has(record.contextId));
  if (records.length === 0) return null;
  return encodeComposerContextFragment({
    version: 1,
    source: {
      environmentId: copy.environmentId,
      ...(copy.threadId === null ? {} : { threadId: copy.threadId }),
    },
    records,
  });
}

/**
 * apps/web's onComposerPaste: whether the clipboard's files are the paste (`attachFiles`), or
 * which images go beside its text. Word adds a picture of its text and Copy Image adds the image's
 * URL. A T3 copy brings its pictures and files as records, so the clipboard's copies would repeat
 * them, and text that resolved to chips is the message, not a Copy Image URL.
 */
export function planComposerPaste(input: {
  readonly data: Pick<DataTransfer, "getData">;
  readonly files: ReadonlyArray<File>;
  readonly asText: boolean;
  readonly plainTextOnly: boolean;
}): {
  readonly paste: PastedComposerClipboard;
  readonly attachFiles: boolean;
  readonly besideText: ReadonlyArray<File>;
} {
  const { data, files, asText } = input;
  const plainText = data.getData("text/plain");
  const paste = readPastedComposerClipboard(data, input.plainTextOnly);
  const context = paste.context !== null && paste.context.records.length > 0;
  const contextHasFiles =
    paste.context?.records.some((record) => record.kind === "image" || record.kind === "file") ===
    true;
  if (contextHasFiles || files.length === 0) return { paste, attachFiles: false, besideText: [] };
  const htmlImageContent =
    plainText.length > 0 ? clipboardHtmlImageContent(data.getData("text/html")) : "none";
  const attachFiles =
    !context &&
    shouldHandleComposerAttachmentPaste({
      files,
      plainText,
      bypassAutoAttachment: asText,
      htmlIsOnlyImage: htmlImageContent === "only-image",
    });
  return {
    paste,
    attachFiles,
    besideText: attachFiles
      ? []
      : imagesToAttachBesidePastedText({
          files,
          plainText,
          bypassAutoAttachment: asText,
          htmlHasImageAndText:
            htmlImageContent === "image-and-text" || (context && htmlImageContent === "only-image"),
        }),
  };
}

/** apps/web's isSameComposerContextPayload: labels and ids aside, the records say the same. */
export function isSameContextPayload(
  left: ComposerContextRecord,
  right: ComposerContextRecord,
): boolean {
  if (left.kind !== right.kind) return false;
  const sortDeep = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortDeep);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, sortDeep(nested)]),
    );
  };
  const stableKey = ({ label: _label, contextId: _contextId, ...rest }: ComposerContextRecord) =>
    JSON.stringify(sortDeep(rest));
  return stableKey(left) === stableKey(right);
}

const known = (record: ComposerContextRecord): KnownComposerContextRecord | undefined =>
  "payload" in record ? undefined : record;

// apps/web's composerContextImportLookupIds: a record may be named by its kind-scoped id.
const lookupIds = (record: KnownComposerContextRecord): ReadonlyArray<string> => {
  const destination = toKindScopedComposerContextId(
    record.kind,
    producerIdFromComposerContextId(record.kind, record.contextId),
  );
  return destination === record.contextId ? [record.contextId] : [destination, record.contextId];
};

const terminalKey = (record: TerminalContextRecord) =>
  `${record.terminalId}\u0000${record.lineStart}\u0000${record.lineEnd}\u0000${record.text.trim()}`;

/** An image or file the paste brings, to read from where it was copied and attach again. */
export interface PastedAttachmentImport {
  readonly record: ImageContextRecord | FileContextRecord;
  /** The chip the text names it by until it lands. */
  readonly contextId: string;
  /** The pasted annotation whose screenshot it is; it has no chip of its own. */
  readonly annotation: string | null;
}

export interface PastedContextImport {
  readonly text: string;
  readonly annotations: ReadonlyArray<
    PreviewAnnotationContextRecord | TerminalContextRecord | EnvironmentContextRecord
  >;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly threadMentions: ReadonlyArray<ThreadMention>;
  readonly attachments: ReadonlyArray<PastedAttachmentImport>;
}

/**
 * apps/web's importContextRecords and importPastedComposerText: a record the draft holds keeps
 * its chip, one colliding with a different record takes a fresh id from `ids`, and a thread on a
 * machine its agent cannot read stays a link. Images and files are listed to read again.
 */
export function importPastedContext(input: {
  readonly paste: Pick<PastedComposerClipboard, "text" | "context">;
  readonly environmentId: EnvironmentId;
  readonly linked: ReadonlySet<EnvironmentId>;
  /** The records the draft holds now, by chip id. */
  readonly existing: ReadonlyMap<string, ComposerContextRecord>;
  /** Fresh ids, at least one per pasted record. */
  readonly ids: ReadonlyArray<string>;
}): PastedContextImport {
  const { paste, environmentId, linked, existing } = input;
  const fragment = paste.context;
  const empty = {
    annotations: [],
    reviewComments: [],
    threadMentions: [],
    attachments: [],
  } satisfies Omit<PastedContextImport, "text">;
  if (fragment === null || fragment.records.length === 0) return { text: paste.text, ...empty };
  let nextId = 0;
  const freshId = () => input.ids[nextId++] ?? `paste-${nextId}`;
  const rewritten = new Map<string, string>();
  const annotations: Array<
    PreviewAnnotationContextRecord | TerminalContextRecord | EnvironmentContextRecord
  > = [];
  const reviewComments: Array<ReviewCommentContext> = [];
  const threadMentions: Array<ThreadMention> = [];
  const attachments: Array<PastedAttachmentImport> = [];
  const screenshotOwners = new Map<string, string>();
  const skippedScreenshots = new Set<string>();
  // Annotations go first, so their screenshots know the annotation they belong to.
  const ordered = fragment.records.toSorted(
    (left, right) =>
      Number(right.kind === "preview-annotation") - Number(left.kind === "preview-annotation"),
  );
  for (const candidate of ordered) {
    const record = known(candidate);
    if (record === undefined) continue;
    const held = screenshotOwners.has(record.contextId)
      ? undefined
      : lookupIds(record).flatMap((id) => {
          const found = existing.get(id);
          return found === undefined ? [] : [found];
        })[0];
    if (held !== undefined && isSameContextPayload(held, record) && record.kind !== "thread") {
      if (record.kind === "preview-annotation" && record.screenshotContextId) {
        skippedScreenshots.add(record.screenshotContextId);
      }
      continue;
    }
    const conflicts = held !== undefined;
    const ownId = (producer: string) => (conflicts ? freshId() : producer);
    switch (record.kind) {
      case "terminal": {
        // The draft keeps one copy of an excerpt; the chip points at the one it holds.
        const same = [...existing.values(), ...annotations].find(
          (entry): entry is TerminalContextRecord =>
            entry.kind === "terminal" &&
            "terminalId" in entry &&
            terminalKey(entry) === terminalKey(record),
        );
        if (same !== undefined) {
          rewritten.set(record.contextId, same.contextId);
          break;
        }
        const contextId = toKindScopedComposerContextId(
          "terminal",
          ownId(producerIdFromComposerContextId("terminal", record.contextId)),
        );
        annotations.push({ ...record, contextId });
        rewritten.set(record.contextId, contextId);
        break;
      }
      case "review-comment": {
        const id = ownId(producerIdFromComposerContextId("review-comment", record.contextId));
        reviewComments.push({
          id,
          sectionId: record.sectionId,
          sectionTitle: record.sectionTitle,
          filePath: record.filePath,
          startIndex: record.startIndex,
          endIndex: record.endIndex,
          rangeLabel: record.rangeLabel,
          text: record.text,
          diff: record.diff,
          ...(record.fenceLanguage !== undefined ? { fenceLanguage: record.fenceLanguage } : {}),
          ...(record.pullRequest !== undefined ? { pullRequest: record.pullRequest } : {}),
        });
        rewritten.set(record.contextId, toKindScopedComposerContextId("review-comment", id));
        break;
      }
      case "element": {
        const id = freshId();
        const annotation = previewAnnotationContextRecord({
          id,
          pageUrl: record.pageUrl,
          pageTitle: record.pageTitle,
          comment: "",
          elements: [
            {
              id,
              element: {
                pageUrl: record.pageUrl,
                pageTitle: record.pageTitle,
                tagName: record.tagName,
                selector: record.selector,
                htmlPreview: record.htmlPreview,
                componentName: record.componentName,
                source: record.source,
                stack: [],
                styles: record.styles,
                pickedAt: "",
              },
              rect: { x: 0, y: 0, width: 0, height: 0 },
            },
          ],
          regions: [],
          strokes: [],
          styleChanges: [],
          screenshot: null,
          createdAt: "",
        });
        annotations.push(annotation);
        rewritten.set(record.contextId, annotation.contextId);
        break;
      }
      case "preview-annotation": {
        const id = ownId(
          record.annotationId ||
            producerIdFromComposerContextId("preview-annotation", record.contextId),
        );
        const contextId = toKindScopedComposerContextId("preview-annotation", id);
        // The composer names an annotation's screenshot itself when it sends.
        const { screenshotContextId, ...rest } = record;
        if (screenshotContextId) screenshotOwners.set(screenshotContextId, contextId);
        // Pasted records are untrusted, so their counts are capped as apps/web caps its placeholders.
        const shapes = previewAnnotationShapeCounts(rest);
        const regions = Math.min(shapes.regions, PREVIEW_ANNOTATION_SHAPES_MAX);
        const strokes = Math.min(shapes.strokes, PREVIEW_ANNOTATION_SHAPES_MAX);
        const { regionCount: _regions, strokeCount: _strokes, ...kept } = rest;
        annotations.push({
          ...kept,
          contextId,
          annotationId: id,
          ...(regions > 0 ? { regionCount: regions } : {}),
          ...(strokes > 0 ? { strokeCount: strokes } : {}),
        });
        rewritten.set(record.contextId, contextId);
        break;
      }
      case "thread": {
        // The agent reads threads on its own machine and the ones it links to.
        if (record.environmentId !== environmentId && !linked.has(record.environmentId)) break;
        threadMentions.push({
          threadId: record.threadId,
          title: record.title,
          ...(record.environmentId === environmentId
            ? {}
            : { environmentId: record.environmentId }),
        });
        rewritten.set(record.contextId, toKindScopedComposerContextId("thread", record.threadId));
        break;
      }
      // A machine means the same machine from any thread, so a pasted one is kept as it was.
      case "environment": {
        annotations.push(record);
        rewritten.set(record.contextId, record.contextId);
        break;
      }
      case "image":
      case "file": {
        if (skippedScreenshots.has(record.contextId)) break;
        const annotation = screenshotOwners.get(record.contextId) ?? null;
        const contextId = toKindScopedComposerContextId(record.kind, freshId());
        attachments.push({ record, contextId, annotation });
        rewritten.set(record.contextId, contextId);
        break;
      }
      default:
        break;
    }
  }
  const nextContextId = (contextId: string) => {
    const id = rewritten.get(contextId);
    return id === undefined ? undefined : ComposerContextId.make(id);
  };
  const text = replaceComposerContextReferences(paste.text, (occurrence) => {
    const contextId = nextContextId(occurrence.contextId);
    return contextId
      ? formatComposerContextReference({
          ...occurrence,
          contextId,
          kind: occurrence.kind === "element" ? "preview-annotation" : occurrence.kind,
        })
      : occurrence.source;
  });
  return {
    // A thread the import refused, on a machine this agent cannot read, stays the link it was.
    text: threadLinkContextReferences(
      text,
      fragment.records,
      () => undefined,
      (record) => nextContextId(record.contextId),
    ).text,
    annotations,
    reviewComments,
    threadMentions,
    attachments,
  };
}

/** The pasted threads on other machines, which need the machines this one links to. */
export const pastedForeignThreads = (
  paste: Pick<PastedComposerClipboard, "text" | "context">,
  environmentId: EnvironmentId,
) =>
  paste.context?.records.some(
    (record) =>
      record.kind === "thread" &&
      "environmentId" in record &&
      record.environmentId !== environmentId,
  ) === true;
