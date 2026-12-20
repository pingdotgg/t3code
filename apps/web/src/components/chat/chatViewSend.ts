import {
  CommandId,
  type MessageId,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  type ThreadId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getClientSettings } from "../../hooks/useSettings";
import {
  thrownErrorMessage,
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@t3tools/client-runtime/errors";
import { Atom } from "effect/reactivity";
import { msg, plural, part, getMessages, type M, mSource } from "gt-react";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import { readLocalApi } from "../../localApi";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newThreadId } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  terminalContextDedupKey,
  useComposerDraftStore,
  composerDraftHasUserContent,
  onComposerDraftContentReset,
  DraftId,
} from "../../composerDraftStore";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  cloneComposerImageForRetry,
  type ComposerSendSnapshot,
  readFileAsDataUrl,
  prepareRevertedMessageAttachments,
  waitForRevertedMessage,
} from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { recallComposerMessage } from "./composerPromptHistory";
import {
  asKnownContextRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainSubmissions: { current: Map<string, ThreadId> };
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = { sendInFlight: { current: false }, uncertainSubmissions: { current: new Map() } };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

/**
 * Starts one thread of a multiple-model send. A request that may have
 * reached the server before failing is remembered by `retryKey`, so sending
 * again cannot silently create a duplicate thread; its failure toast offers
 * to open that thread or to allow the retry.
 */
export async function startFanoutThread(input: {
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainSubmissions: Map<string, ThreadId>;
  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openThread: (threadId: ThreadId) => void;
}): Promise<boolean> {
  const m = await getMessages();
  const { retryKey, uncertainSubmissions } = input;
  const uncertainThreadId = uncertainSubmissions.get(retryKey);
  const targetThreadId = uncertainThreadId ?? newThreadId();
  let requestMayHaveStarted = false;
  try {
    if (uncertainThreadId) {
      throw new Error(
        m(
          msg(
            "The previous request may have started. Open its thread to check before sending again.",
          ),
        ),
      );
    }
    requestMayHaveStarted = true;
    const result = await input.start(targetThreadId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
        requestMayHaveStarted = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    if (requestMayHaveStarted && !uncertainSubmissions.has(retryKey)) {
      uncertainSubmissions.set(retryKey, targetThreadId);
    }
    const retainedThreadId = uncertainSubmissions.get(retryKey);
    const failureToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: translateUi(getClientSettings().uiLanguage, "Could not start {model}", {
          model: input.model,
        }),
        description:
          thrownErrorMessage(error, m) ??
          translateUi(getClientSettings().uiLanguage, "Failed to send message."),
        ...(retainedThreadId
          ? {
              timeout: 0,
              data: {
                secondaryActionProps: {
                  children: translateUi(getClientSettings().uiLanguage, "Allow retry"),
                  onClick: () => {
                    void readLocalApi()
                      ?.dialogs.confirm(
                        m(
                          msg(
                            "The previous request may already be running. Check its thread first. Allow another send that could create a duplicate thread?",
                          ),
                        ),
                      )
                      .then(
                        (confirmed) => {
                          if (
                            confirmed &&
                            uncertainSubmissions.get(retryKey) === retainedThreadId
                          ) {
                            uncertainSubmissions.delete(retryKey);
                            toastManager.close(failureToastId);
                          }
                        },
                        () => undefined,
                      );
                  },
                },
              },
              actionProps: {
                children: m(msg("Open thread")),
                onClick: () => input.openThread(retainedThreadId),
              },
            }
          : {}),
      }),
    );
    return false;
  }
}

// Failed rewinds keep the recalled draft so retrying cannot duplicate it or discard edits.
const recalledRewinds = new Map<
  string,
  {
    messageId: MessageId;
    restoredAttachmentIds: Set<string>;
    attachmentIds: ReadonlyMap<string, string>;
    dispose: () => void;
  }
>();

// While the confirm dialog is open the attachments download ahead of the user's choice; a
// confirmation reuses them, and a cancelled dialog drops them.
let prefetchedRevertedMessageAttachments:
  | {
      readonly environmentId: EnvironmentId;
      readonly messageId: MessageId;
      readonly attachmentIds: ReadonlySet<string>;
      readonly files: Promise<ReadonlyMap<string, File>>;
    }
  | undefined;

export function clearPrefetchedRevertedMessageAttachments(): void {
  prefetchedRevertedMessageAttachments = undefined;
}

export function prefetchRevertedMessageAttachments(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
}): void {
  clearPrefetchedRevertedMessageAttachments();
  const attachments = input.message.attachments ?? [];
  if (attachments.length === 0) return;
  const connection = readPreparedConnection(input.environmentId);
  if (!connection) return;
  const files = prepareRevertedMessageAttachments({
    message: { ...input.message, attachments },
    environmentId: input.environmentId,
    httpBaseUrl: connection.bridgeAuth?.assetBaseUrl ?? connection.httpBaseUrl,
    createAssetUrl: input.createAssetUrl,
  }).then(
    (prepared) =>
      new Map(attachments.map((attachment, index) => [attachment.id, prepared[index]!] as const)),
  );
  // A cancelled dialog may never await this; the confirmation still sees the rejection.
  void files.catch(() => {});
  prefetchedRevertedMessageAttachments = {
    environmentId: input.environmentId,
    messageId: input.message.id,
    attachmentIds: new Set(attachments.map((attachment) => attachment.id)),
    files,
  };
}

function takePrefetchedRevertedMessageAttachments(
  environmentId: EnvironmentId,
  messageId: MessageId,
  requested: ReadonlyArray<{ readonly id: string }>,
): Promise<ReadonlyMap<string, File>> | undefined {
  const prefetched = prefetchedRevertedMessageAttachments;
  if (
    prefetched === undefined ||
    prefetched.environmentId !== environmentId ||
    prefetched.messageId !== messageId ||
    !requested.every((attachment) => prefetched.attachmentIds.has(attachment.id))
  ) {
    return undefined;
  }
  prefetchedRevertedMessageAttachments = undefined;
  return prefetched.files;
}

export async function rewindToMessage(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly composerHasPendingAttachments: boolean;
  readonly isLeadingSlashSkill?: (name: string) => boolean;
  readonly onPromptRestored?: (prompt: string) => void;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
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
}): Promise<{ readonly error: string | null }> {
  const mPromise = getMessages();
  const { message, environmentId, draftTarget } = input;
  try {
    if (input.composerHasPendingAttachments) {
      throw new Error(
        (await mPromise)(msg("Wait for attachments to finish preparing before rewinding.")),
      );
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      throw new Error((await mPromise)(msg("The environment is not connected.")));
    }
    const store = useComposerDraftStore.getState();
    const rewindKey = typeof draftTarget === "string" ? draftTarget : scopedThreadKey(draftTarget);
    let recall = recalledRewinds.get(rewindKey);
    const draft = store.getComposerDraft(draftTarget);
    const originalContextIds = new Set(collectInlineContextIds(message.text));
    const referencedAttachments = new Set(
      (message.context?.records ?? []).flatMap((record) =>
        (record.kind === "image" || record.kind === "file") &&
        "attachmentId" in record &&
        originalContextIds.has(record.contextId)
          ? [record.attachmentId]
          : [],
      ),
    );
    const isRetry =
      recall?.messageId === message.id &&
      (composerDraftHasUserContent(draft) ||
        ((message.attachments ?? []).some((item) => referencedAttachments.has(item.id)) &&
          recallComposerMessage(message, new Map(), input.isLeadingSlashSkill).prompt === ""));
    if (
      !isRetry &&
      (draft?.images.length ?? 0) +
        (draft?.files.length ?? 0) +
        (message.attachments?.length ?? 0) >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      throw new Error(
        (await mPromise)(
          msg("Make room for this message's attachments in the composer before rewinding."),
        ),
      );
    }
    if (!isRetry) {
      const currentPrompt = draft?.prompt ?? "";
      const attachmentIds = new Map<string, string>(
        (message.attachments ?? []).map((attachment) => [attachment.id, randomUUID()] as const),
      );
      const attachmentChips = new Map(
        (message.context?.records ?? []).flatMap((record) => {
          if ((record.kind !== "image" && record.kind !== "file") || !("attachmentId" in record))
            return [];
          const id = attachmentIds.get(record.attachmentId);
          return id === undefined
            ? []
            : [
                [
                  record.contextId,
                  formatInlineContextReference({
                    kind: record.kind,
                    contextId: `${record.kind}_${id}`,
                    label: record.label,
                  }),
                ] as const,
              ];
        }),
      );
      // Terminal excerpts go back as drafts; one the draft already holds keeps its chip.
      const heldTerminalContexts = store.getComposerDraft(draftTarget)?.terminalContexts ?? [];
      const terminalContexts: TerminalContextDraft[] = [];
      for (const candidate of message.context?.records ?? []) {
        const record = asKnownContextRecord(candidate);
        if (record?.kind !== "terminal") continue;
        const held = [...heldTerminalContexts, ...terminalContexts];
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const kept = held.find(
          (entry) => terminalContextDedupKey(entry) === terminalContextDedupKey(imported),
        );
        const restored =
          kept ??
          (held.some((entry) => entry.id === imported.id)
            ? { ...imported, id: randomUUID() }
            : imported);
        if (!kept) terminalContexts.push(restored);
        attachmentChips.set(
          record.contextId,
          formatInlineContextReference(terminalContextReference(restored)),
        );
      }
      // Diff comments go back as drafts; the store replaces by id, so a held id gets a fresh one.
      const heldReviewComments = store.getComposerDraft(draftTarget)?.reviewComments ?? [];
      const reviewComments: ReviewCommentContext[] = [];
      for (const candidate of message.context?.records ?? []) {
        const record = asKnownContextRecord(candidate);
        if (record?.kind !== "review-comment") continue;
        const imported = reviewCommentFromRecord(record);
        const restored = [...heldReviewComments, ...reviewComments].some(
          (entry) => entry.id === imported.id,
        )
          ? { ...imported, id: randomUUID() }
          : imported;
        reviewComments.push(restored);
        attachmentChips.set(
          record.contextId,
          formatInlineContextReference(reviewCommentContextReference(restored)),
        );
      }
      const { prompt: restoredPrompt, mentions } = recallComposerMessage(
        message,
        attachmentChips,
        input.isLeadingSlashSkill,
      );
      const nextPrompt =
        restoredPrompt.length === 0
          ? currentPrompt
          : currentPrompt.length > 0
            ? `${currentPrompt}\n\n${restoredPrompt}`
            : restoredPrompt;
      store.setPrompt(draftTarget, nextPrompt);
      store.addThreadContexts(draftTarget, mentions.threadContexts, { appendReference: false });
      store.addEnvironmentContexts(draftTarget, mentions.environmentContexts, {
        appendReference: false,
      });
      store.addTerminalContexts(
        draftTarget,
        terminalContexts.filter((context) =>
          restoredPrompt.includes(terminalContextReference(context).contextId),
        ),
        { appendReference: false },
      );
      for (const comment of reviewComments) {
        if (restoredPrompt.includes(reviewCommentContextId(comment.id))) {
          store.addReviewComment(draftTarget, comment, { appendReference: false });
        }
      }
      recall?.dispose();
      const dispose = onComposerDraftContentReset(draftTarget, () => {
        dispose();
        recalledRewinds.delete(rewindKey);
      });
      recall = {
        messageId: message.id,
        restoredAttachmentIds: new Set(),
        attachmentIds,
        dispose,
      };
      recalledRewinds.set(rewindKey, recall);
      input.onPromptRestored?.(nextPrompt);
    }
    const attempt = recall!;
    const needed = (current: ReturnType<typeof store.getComposerDraft>) => {
      const present = new Set(collectInlineContextIds(current?.prompt ?? ""));
      const localIds = new Set([
        ...(current?.files.map((file) => file.id) ?? []),
        ...(current?.images.map((image) => image.id) ?? []),
        ...(current?.persistedAttachments.map((item) => item.id) ?? []),
      ]);
      return (message.attachments ?? []).filter((attachment) => {
        const id = attempt.attachmentIds.get(attachment.id);
        if (id === undefined || localIds.has(id)) return false;
        return referencedAttachments.has(attachment.id)
          ? present.has(`${attachment.type}_${id}`)
          : !attempt.restoredAttachmentIds.has(attachment.id);
      });
    };
    const requested = needed(store.getComposerDraft(draftTarget));
    const m = await mPromise;
    const files =
      requested.length === 0
        ? []
        : await (async () => {
            const prefetched = takePrefetchedRevertedMessageAttachments(
              environmentId,
              message.id,
              requested,
            );
            if (prefetched !== undefined) {
              const prepared = await prefetched.catch(() => undefined);
              if (prepared !== undefined) {
                return requested.map((attachment) => prepared.get(attachment.id)!);
              }
            }
            return prepareRevertedMessageAttachments({
              message: { ...message, attachments: requested },
              environmentId,
              httpBaseUrl: connection.bridgeAuth?.assetBaseUrl ?? connection.httpBaseUrl,
              createAssetUrl: input.createAssetUrl,
            });
          })();
    const currentDraft = store.getComposerDraft(draftTarget);
    const retained = new Set(needed(currentDraft));
    const requestedAttachments = new Set(requested);
    if (
      recalledRewinds.get(rewindKey) !== attempt ||
      [...retained].some((attachment) => !requestedAttachments.has(attachment))
    ) {
      throw new Error(
        m(msg("The draft changed while restoring attachments. Try rewinding again.")),
      );
    }
    const retainedFiles = requested.flatMap((original, index) =>
      retained.has(original) ? [{ original, file: files[index]! }] : [],
    );
    if (
      (currentDraft?.images.length ?? 0) +
        (currentDraft?.files.length ?? 0) +
        retainedFiles.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      throw new Error(
        m(msg("Make room for this message's attachments in the composer before rewinding.")),
      );
    }
    const images: ComposerImageAttachment[] = [];
    const restoredFiles: ComposerFileAttachment[] = [];
    for (const { file, original } of retainedFiles) {
      const attachment = {
        id: attempt.attachmentIds.get(original.id)!,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (original.type === "image") {
        const image = {
          ...attachment,
          type: "image" as const,
          previewUrl: URL.createObjectURL(file),
        };
        images.push(image);
      } else {
        const restoredFile = { ...attachment, type: "file" as const };
        restoredFiles.push(restoredFile);
      }
    }
    store.addImages(draftTarget, images, { allowDuplicates: true });
    store.addFiles(draftTarget, restoredFiles, { allowDuplicates: true });
    for (const { original } of retainedFiles) attempt.restoredAttachmentIds.add(original.id);
    const commandId = CommandId.make(randomUUID());
    const unrestored = await waitForRevertedMessage(
      input.routeThreadRef,
      input.turnCount,
      commandId,
      async () => {
        const result = await input.revertThreadCheckpoint({
          environmentId,
          input: {
            commandId,
            threadId: input.threadId,
            turnCount: input.turnCount,
            restoreFiles: input.restoreFiles,
            ...(input.checkpoint === undefined
              ? {}
              : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
    );
    if (unrestored.length > 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Some repositories were not rewound")),
        description: m(
          msg`${plural(
            { count: unrestored.length },
            {
              one: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`,
              other: part`${{ repositories: unrestored.join(", ") }} had no snapshot from before these turns, so they keep the changes. Check the uncommitted changes there.`,
            },
          )}`,
        ),
      });
    }
    if (recalledRewinds.get(rewindKey) === attempt) {
      attempt.dispose();
      recalledRewinds.delete(rewindKey);
    }
    return { error: null };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : (await mPromise)(msg("Failed to revert thread state.")),
    };
  }
}

function withRestored<T>(
  existing: ReadonlyArray<T> | undefined,
  restored: ReadonlyArray<T>,
  key: (item: T) => string,
): T[] {
  const kept = existing ?? [];
  return [...kept, ...restored.filter((item) => !kept.some((other) => key(other) === key(item)))];
}

/**
 * Writes a failed send's composer contents back into its draft, after anything
 * typed since. Returns the restored images, which are fresh copies so their
 * preview URLs outlive the optimistic row that held the originals.
 */
export function restoreComposerDraft(
  draftTarget: ScopedThreadRef | DraftId,
  snapshot: ComposerSendSnapshot,
): ComposerImageAttachment[] {
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(draftTarget);
  const images = snapshot.images.map(cloneComposerImageForRetry);
  store.setPrompt(
    draftTarget,
    current?.prompt.trim() ? `${current.prompt}\n\n${snapshot.draftText}` : snapshot.draftText,
  );
  store.setReplyTo(draftTarget, current?.replyTo ?? snapshot.replyTo);
  store.addImages(draftTarget, images);
  store.addFiles(draftTarget, snapshot.files);
  store.setTerminalContexts(
    draftTarget,
    withRestored(current?.terminalContexts, snapshot.terminalContexts, (context) => context.id),
  );
  store.setPreviewAnnotations(
    draftTarget,
    withRestored(current?.previewAnnotations, snapshot.previewAnnotations, (entry) => entry.id),
  );
  store.setReviewComments(
    draftTarget,
    withRestored(current?.reviewComments, snapshot.reviewComments, (comment) => comment.id),
  );
  store.setThreadContexts(
    draftTarget,
    withRestored(current?.threadContexts, snapshot.threadContexts, (record) => record.contextId),
  );
  store.setEnvironmentContexts(
    draftTarget,
    withRestored(
      current?.environmentContexts,
      snapshot.environmentContexts,
      (record) => record.contextId,
    ),
  );
  return images;
}

export interface MultipleModelTarget {
  readonly selection: ModelSelection;
  readonly text: string;
}

/**
 * The thread each selected model starts for a multiple-model send, in
 * selection order, or why that model cannot take the message.
 */
export function resolveMultipleModelTargets(
  input: {
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly messageText: string;
  },
  m: M = mSource,
): Array<MultipleModelTarget | { readonly error: string }> {
  const { messageText } = input;
  return input.selections.map((selection) => {
    const provider = input.providerInstanceEntries.find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
      return { error: m(msg`Provider for ${{ model: selection.model }} is unavailable.`) };
    }
    const providerBlockReason = getAntigravitySendBlockReason(
      provider.snapshot,
      selection.model,
      m,
    );
    if (providerBlockReason) return { error: providerBlockReason };
    const providerState = getComposerProviderState({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
    });
    return {
      selection: createModelSelection(
        selection.instanceId,
        selection.model,
        providerState.modelOptionsForDispatch,
      ),
      text: formatOutgoingPrompt({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        effort: providerState.promptEffort,
        text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      }),
    };
  });
}

/**
 * The attachments a turn sends: the server's upload records when it takes uploads, otherwise
 * images inlined as data URLs. Waits for in-flight uploads; rejects when one cannot go out.
 */
export function prepareTurnAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly usesAttachmentUploads: boolean;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const { environmentId, usesAttachmentUploads, draftTarget } = input;
  return Promise.all(
    input.attachments.map(async (attachment) => {
      const m = await getMessages();
      if (usesAttachmentUploads) {
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: [attachment],
          draftTarget,
        });
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded) {
          throw new Error(m(msg`Attachment '${{ name: attachment.name }}' failed to upload.`));
        }
        return uploaded;
      }
      if (attachment.type !== "image") {
        throw new Error(m(msg("This server does not support file attachments.")));
      }
      return {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: await readFileAsDataUrl(attachment.file),
        ...(attachment.source ? { source: attachment.source } : {}),
      };
    }),
  );
}
