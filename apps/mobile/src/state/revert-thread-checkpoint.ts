import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { translatableError } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  executeAtomQuery,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { rewindFileRestore } from "@t3tools/client-runtime/state/thread-repositories";
import { runComposerCheckpointRewind } from "@t3tools/client-runtime/state/thread-rewind";
import type { ThreadFeedMessage } from "@t3tools/client-runtime/work-log/thread-feed";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";

import { downloadAttachmentForPreview } from "../lib/attachmentDownload";
import { referencedComposerContext } from "../lib/composerContext";
import {
  persistComposerAttachmentFile,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { assetEnvironment } from "./assets";
import {
  hasComposerDraftOperations,
  reserveComposerAttachmentSlots,
  reservedComposerAttachmentSlots,
} from "./composerDraftOperations";
import { filesystemEnvironment } from "./filesystem";
import { environmentSession } from "./session";
import { environmentThreadDetails } from "./threads";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

export interface RevertThreadCheckpointMessageInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftKey: string;
  readonly message: Pick<ThreadFeedMessage, "id" | "text" | "context" | "attachments">;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly projection: ThreadStructure | null;
  readonly revertThreadCheckpoint: (value: {
    environmentId: EnvironmentId;
    input: {
      commandId: CommandId;
      threadId: ThreadId;
      turnCount: number;
      restoreFiles: boolean;
      checkpointId?: string;
      scopeId?: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}

export interface RevertThreadCheckpointMessageResult {
  readonly unrestoredRepositories: ReadonlyArray<string>;
}

/** Resolves whether a rewind on `detailRef` can also restore workspace or repository files. */
export async function resolveMobileRevertFileRestoreScope(input: {
  readonly detailRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly worktreePath: string | null;
  readonly turnCount: number;
}): Promise<ReturnType<typeof rewindFileRestore>> {
  const projection = Option.getOrNull(
    appAtomRegistry.get(environmentThreadDetails.stateAtom(input.detailRef)).data,
  );
  if (projection === null || input.worktreePath === null) return null;
  const checkpoint = findRevertCheckpoint(projection, input.turnCount);
  let taskFolder: { readonly projectIsWorktree: boolean } | null | undefined;
  if (checkpoint?.status === "missing") {
    const taskFolderResult = await executeAtomQuery(
      appAtomRegistry,
      filesystemEnvironment.taskFolder({
        environmentId: input.environmentId,
        input: { worktreePath: input.worktreePath },
      }),
      { reportFailure: false },
    );
    if (taskFolderResult._tag === "Success") {
      taskFolder = taskFolderResult.value.taskFolder;
    }
  }
  return rewindFileRestore({ projection, checkpoint, taskFolder });
}

async function restoreRevertedAttachment(
  environmentId: EnvironmentId,
  httpBaseUrl: string,
  attachment: ChatAttachment,
): Promise<DraftComposerAttachment> {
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
  const temporary = await downloadAttachmentForPreview({
    attachment: { name: attachment.name, mimeType: attachment.mimeType },
    url,
    signal: AbortSignal.timeout(30_000),
  });
  if (!temporary) {
    throw translatableError(msg`Could not restore attachment: ${{ name: attachment.name }}`);
  }
  try {
    const isImage = attachment.type === "image";
    const fileUri = await persistComposerAttachmentFile(
      temporary.uri,
      attachment.name,
      isImage ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );
    const { File } = await import("expo-file-system");
    const common = {
      id: uuidv4(),
      fileUri,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: new File(fileUri).size,
    };
    return isImage
      ? {
          ...common,
          type: "image",
          previewUri: fileUri,
        }
      : {
          ...common,
          type: "file",
        };
  } finally {
    temporary.dispose();
  }
}

/**
 * Reverts a thread to before `message`, waits for the rollback to land, and restores that
 * message's prompt text, context records, and attachments into the mobile composer draft.
 */
export async function revertThreadCheckpointMessage(
  input: RevertThreadCheckpointMessageInput,
): Promise<RevertThreadCheckpointMessageResult> {
  await waitForComposerDraftsLoaded();
  const snapshot = getComposerDraftSnapshot(input.draftKey);
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(input.environmentId),
  );
  if (Option.isNone(connection)) {
    throw translatableError(msg("The environment is not connected."));
  }

  const commandId = CommandId.make(uuidv4());
  const checkpoint = findRevertCheckpoint(input.projection, input.turnCount);
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const threadAtom = environmentThreadDetails.stateAtom(threadRef);

  const { unrestoredRepositories } = await runComposerCheckpointRewind({
    message: input.message,
    composerHasPendingAttachments: hasComposerDraftOperations(input.draftKey),
    existingAttachmentCount:
      snapshot.attachments.length + reservedComposerAttachmentSlots(input.draftKey),
    turnCount: input.turnCount,
    requestId: commandId,
    readProjection: () => Option.getOrNull(appAtomRegistry.get(threadAtom).data),
    subscribe: (listener) => appAtomRegistry.subscribe(threadAtom, listener),
    reserveAttachmentSlots: (count) => reserveComposerAttachmentSlots(input.draftKey, count),
    restoreAttachment: (attachment) =>
      restoreRevertedAttachment(input.environmentId, connection.value.httpBaseUrl, attachment),
    summarizeAttachment: (attachment) => ({
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      isMedia: attachment.type === "image",
    }),
    discardAttachments: async (attachments) => {
      const liveIds = new Set(
        getComposerDraftSnapshot(input.draftKey).attachments.map((attachment) => attachment.id),
      );
      await Promise.all(
        attachments.flatMap((attachment) =>
          attachment.fileUri && !liveIds.has(attachment.id)
            ? [removePersistedComposerAttachmentFile(attachment.fileUri).catch(() => {})]
            : [],
        ),
      );
    },
    revert: async () => {
      const result = await input.revertThreadCheckpoint({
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
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    applyDraft: async ({ text, records, attachments }, markDraftPublished) => {
      const context = referencedComposerContext(
        text,
        records.length > 0 ? { version: 1, records: [...records] } : undefined,
      );
      try {
        await mergeComposerDraftContent(input.draftKey, {
          text,
          attachments,
          ...(context ? { context } : {}),
        });
        markDraftPublished();
        await flushComposerDrafts();
      } catch (error) {
        // mergeComposerDraftContent publishes to composerDraftsAtom before writing to disk;
        // if persistence threw after publication, preserve the live draft's attachment files.
        const liveIds = new Set(
          getComposerDraftSnapshot(input.draftKey).attachments.map((attachment) => attachment.id),
        );
        if (attachments.some((attachment) => liveIds.has(attachment.id))) {
          markDraftPublished();
        }
        throw error;
      }
    },
  });

  return { unrestoredRepositories };
}
