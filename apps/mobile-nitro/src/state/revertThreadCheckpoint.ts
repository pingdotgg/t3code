import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { translatableError } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { runComposerCheckpointRewind } from "@t3tools/client-runtime/state/thread-rewind";
import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { randomUUID, t3Platform } from "../platform/native.ts";
import { assetEnvironment } from "./assets.ts";
import { discardAttachmentFiles } from "./attachmentCache.ts";
import {
  draftImportsPending,
  readDraftAttachments,
  reserveDraftAttachmentSlots,
  reservedDraftAttachmentSlots,
  restoreDraftAttachments,
  type DraftAttachment,
} from "./composerAttachments.ts";
import {
  appendComposerDraft,
  flushComposerDrafts,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";
import { environmentThreadDetails, threadEnvironment } from "./threads.ts";

export interface RevertThreadCheckpointMessageInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: Pick<ThreadFeedMessage, "id" | "text" | "context" | "attachments">;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly projection: ThreadStructure | null;
  /** Called synchronously right after the merged text lands in the draft, before disk flush. */
  readonly onDraftMerged?: ((mergedText: string) => void) | undefined;
}

export interface RevertThreadCheckpointMessageResult {
  readonly mergedText: string;
  readonly unrestoredRepositories: ReadonlyArray<string>;
}

function safeAttachmentFileName(name: string): string {
  const sanitized = name.replace(/[/\\]+/g, "_").trim();
  return sanitized.length > 0 ? sanitized : "attachment";
}

async function restoreRevertedAttachment(
  environmentId: EnvironmentId,
  httpBaseUrl: string,
  attachment: ChatAttachment,
): Promise<DraftAttachment> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({
      environmentId,
      input: {
        resource: {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
        },
      },
    }),
    { refresh: true, reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  if (!url) {
    throw translatableError(msg("The environment returned an invalid attachment URL."));
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw translatableError(msg`Could not restore attachment: ${{ name: attachment.name }}`);
  }
  const buffer = await response.arrayBuffer();
  const isImage = attachment.type === "image" || imageMimeType(attachment) !== null;
  const maxBytes = isImage ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  if (buffer.byteLength > maxBytes) {
    throw translatableError(msg`Could not restore attachment: ${{ name: attachment.name }}`);
  }
  const id = randomUUID();
  const path = `composer-attachments/${id}-${safeAttachmentFileName(attachment.name)}`;
  await t3Platform().writeCacheFileBytes(path, buffer);
  const kind: DraftAttachment["kind"] = isImage
    ? "image"
    : videoMimeType(attachment) !== null
      ? "video"
      : "file";
  return {
    id,
    kind,
    path,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: buffer.byteLength,
    width: 0,
    height: 0,
    thumbnailPath: "",
  };
}

/**
 * Reverts a thread to before `message`, waits for the rollback to land, and restores the prompt,
 * context records, and attachments into Nitro's composer draft.
 */
export async function revertThreadCheckpointMessage(
  input: RevertThreadCheckpointMessageInput,
): Promise<RevertThreadCheckpointMessageResult> {
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const draftKey = scopedThreadKey(threadRef);
  await waitForComposerDraftsLoaded();
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(input.environmentId),
  );
  if (Option.isNone(connection)) {
    throw translatableError(msg("The environment is not connected."));
  }

  const commandId = CommandId.make(randomUUID());
  const checkpoint = findRevertCheckpoint(input.projection, input.turnCount);
  const threadAtom = environmentThreadDetails.stateAtom(threadRef);

  const { applied: mergedText, unrestoredRepositories } = await runComposerCheckpointRewind({
    message: input.message,
    composerHasPendingAttachments: draftImportsPending(draftKey),
    existingAttachmentCount:
      readDraftAttachments(draftKey).length + reservedDraftAttachmentSlots(draftKey),
    turnCount: input.turnCount,
    requestId: commandId,
    readProjection: () => Option.getOrNull(appAtomRegistry.get(threadAtom).data),
    subscribe: (listener) => appAtomRegistry.subscribe(threadAtom, listener),
    reserveAttachmentSlots: (count) => reserveDraftAttachmentSlots(draftKey, count),
    restoreAttachment: (attachment) =>
      restoreRevertedAttachment(input.environmentId, connection.value.httpBaseUrl, attachment),
    summarizeAttachment: (attachment) => ({
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      isMedia: attachment.kind === "image" || attachment.kind === "video",
    }),
    discardAttachments: (attachments) => {
      const liveIds = new Set(readDraftAttachments(draftKey).map((attachment) => attachment.id));
      const removable = attachments.filter((attachment) => !liveIds.has(attachment.id));
      if (removable.length > 0) discardAttachmentFiles(removable);
    },
    revert: async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.revertCheckpoint,
        {
          environmentId: input.environmentId,
          input: {
            commandId,
            threadId: input.threadId,
            turnCount: input.turnCount,
            restoreFiles: input.restoreFiles,
            ...(checkpoint === undefined
              ? {}
              : { checkpointId: checkpoint.id, scopeId: checkpoint.scopeId }),
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    applyDraft: async ({ text, records, attachments }, markDraftPublished) => {
      if (attachments.length > 0) {
        restoreDraftAttachments(draftKey, input.environmentId, attachments);
      }
      const nextText = appendComposerDraft(draftKey, text, records);
      markDraftPublished();
      // Sync the live editor synchronously before awaiting persistence so keystrokes typed
      // during flushComposerDrafts() are never overwritten by a stale merged snapshot.
      input.onDraftMerged?.(nextText);
      await flushComposerDrafts();
      return nextText;
    },
  });

  return { mergedText, unrestoredRepositories };
}
