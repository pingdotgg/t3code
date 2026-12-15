import { type ChatFileAttachment, type ChatImageAttachment } from "../../types";
import type {
  ComposerContextRecord,
  KnownComposerContextRecord,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord } from "~/lib/composerContextRecords";

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = mSource,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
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

/** The server's own check: an unread steer whose provider session can act on it. */
export function unreadSteerCanBeControlled(
  projection: Pick<ThreadStructure, "providerThreads" | "providerSessions"> | null,
  item: OrchestrationV2TurnItem | undefined,
): boolean {
  if (
    item?.type !== "user_message" ||
    (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer") ||
    item.status !== "pending" ||
    item.withdrawn === true ||
    item.providerThreadId === null ||
    projection === null
  ) {
    return false;
  }
  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === item.providerThreadId,
  )?.providerSessionId;
  return (
    sessionId != null &&
    projection.providerSessions.find((session) => session.id === sessionId)?.capabilities.turns
      .canControlUnreadSteer === true
  );
}
