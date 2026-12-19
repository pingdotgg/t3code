import { type ChatFileAttachment, type ChatImageAttachment } from "../../types";
import type {
  ComposerContextId,
  ComposerContextRecord,
  KnownComposerContextRecord,
  ThreadContextRecord,
  ThreadGroup,
} from "@t3tools/contracts";
import {
  formatComposerContextHref,
  sanitizeComposerContextLabel,
  THREAD_GROUP_CONTEXT_KIND,
  threadGroupReferenceRuns,
} from "@t3tools/shared/composerContextReferences";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord } from "~/lib/composerContextRecords";

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = mSource,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
}

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
export const LONE_IMAGE_MIN_SIDE_PX = 24;

/** A lone image's frame in a wide column: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: { width: number; height: number }) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** An annotation owns only the screenshot its record names; messages from before structured context matched by file name. */
export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  legacy: boolean;
}): ChatImageAttachment | null {
  if (input.record.screenshotContextId) {
    const screenshotRecord = asKnownContextRecord(
      input.recordsById.get(input.record.screenshotContextId),
    );
    return screenshotRecord?.kind === "image"
      ? (input.userImages.find((image) => image.id === screenshotRecord.attachmentId) ?? null)
      : null;
  }
  if (!input.legacy) return null;
  return (
    input.userImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ?? null
  );
}

export interface UserMessageThreadGroup {
  readonly name: string;
  readonly source: string;
  readonly members: ReadonlyArray<ThreadContextRecord>;
}

const NO_THREAD_GROUPS: ReadonlyMap<string, UserMessageThreadGroup> = new Map();

/** Swaps each run of thread references from one group for a single group reference to render. */
export function collapseThreadGroupReferences(
  text: string,
  recordsById: ReadonlyMap<string, ComposerContextRecord>,
  groupOf: (record: ThreadContextRecord) => ThreadGroup | null | undefined,
): { text: string; groups: ReadonlyMap<string, UserMessageThreadGroup> } {
  const threadRecord = (contextId: string) => {
    const record = asKnownContextRecord(recordsById.get(contextId));
    return record?.kind === "thread" ? record : null;
  };
  const runs = threadGroupReferenceRuns(text, (contextId) => {
    const record = threadRecord(contextId);
    return record ? groupOf(record) : null;
  });
  if (runs.length === 0) return { text, groups: NO_THREAD_GROUPS };
  const groups = new Map<string, UserMessageThreadGroup>();
  let collapsed = "";
  let offset = 0;
  runs.forEach((run, index) => {
    const contextId = `group-${index}`;
    const name = sanitizeComposerContextLabel(run.group.name, "thread");
    groups.set(contextId, {
      name,
      source: text.slice(run.start, run.end),
      members: run.contextIds.flatMap((id) => threadRecord(id) ?? []),
    });
    const href = formatComposerContextHref(
      THREAD_GROUP_CONTEXT_KIND,
      contextId as ComposerContextId,
    );
    collapsed += `${text.slice(offset, run.start)}[${name}](${href})`;
    offset = run.end;
  });
  return { text: collapsed + text.slice(offset), groups };
}
