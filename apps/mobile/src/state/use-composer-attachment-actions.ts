import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, msg } from "gt-react-native";
import { useRef } from "react";

import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  clampFileAttachmentUploadBytes,
  dedupeComposerAttachments,
} from "@t3tools/client-runtime/state/attachments";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import { imageMimeType, isHeicImage } from "@t3tools/shared/image";
import type { ComposerTextPaste } from "../components/ComposerEditor";
import {
  convertPastedFilesToAttachments,
  convertPastedImagesToAttachments,
  createComposerFileAttachment,
  createPastedTextComposerAttachment,
  isPastedFileUri,
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../lib/composerImages";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  getComposerDraftSnapshot,
  scheduleUnusedComposerAttachmentCleanup,
  type ComposerDraftInsertion,
} from "./use-composer-drafts";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { getQueuedRunEdit, keptQueuedEditAttachments } from "./queued-run-edit";
import { loadResizeImageAttachments } from "./preferences";
import type { AttachPreviewFile } from "../lib/mediaActionsSource";

type ComposerDraftOperationHandle = ReturnType<typeof startComposerDraftOperation>;

async function readAttachmentDigest(item: DraftComposerAttachment, cache: Map<string, string>) {
  if (!item.fileUri) return undefined;
  const cached = cache.get(item.fileUri);
  if (cached) return cached;
  const { File } = await import("expo-file-system");
  const digest = await new File(item.fileUri).digest("SHA-256");
  if (digest) cache.set(item.fileUri, digest);
  return digest;
}

export function useComposerAttachmentActions(props: {
  readonly draftKey: string | null;
  readonly serverConfig: ServerConfig | null | undefined;
  readonly locked?: boolean;
  /** A queued message being edited keeps its attachments outside the draft. */
  readonly queuedEditThreadKey?: string | null;
}) {
  const m = useMessages();
  const reservedNames = useRef(new Map<string, Set<string>>());
  const fileDigests = useRef(new Map<string, string>());
  const capabilities = props.serverConfig?.environment.capabilities;
  const readEdit = () =>
    props.queuedEditThreadKey ? getQueuedRunEdit(props.queuedEditThreadKey) : null;
  const countAfterSelection = (key: string, insertion: ComposerDraftInsertion) => {
    const edit = readEdit();
    if (edit === null) return countComposerDraftAttachmentsAfterSelection(key, insertion);
    const retained = getComposerDraftAfterSelection(key, insertion);
    return retained.attachments.length + keptQueuedEditAttachments(edit, retained.context).length;
  };
  const append = async (
    key: string,
    operation: ComposerDraftOperationHandle,
    attachments: ReadonlyArray<DraftComposerAttachment>,
    insertion: ComposerDraftInsertion,
  ) => {
    if (!operation.signal.aborted) {
      const currentKey = operation.draftKey();
      const existing =
        currentKey === key
          ? getComposerDraftAfterSelection(currentKey, insertion).attachments
          : getComposerDraftSnapshot(currentKey).attachments;
      attachments = await dedupeComposerAttachments(
        existing,
        attachments,
        (item) => readAttachmentDigest(item, fileDigests.current),
        (item) => scheduleUnusedComposerAttachmentCleanup([item]),
      );
    }
    if (operation.signal.aborted) {
      await Promise.all(
        attachments.flatMap((item) =>
          item.fileUri ? [removePersistedComposerAttachmentFile(item.fileUri)] : [],
        ),
      );
      return 0;
    }
    const target = operation.draftKey();
    const moved = target !== key;
    const edit = moved ? null : readEdit();
    const { text } = getComposerDraftSnapshot(target);
    return appendComposerDraftAttachments(target, attachments, {
      appendReference: true,
      skipImageReferencesWithoutText: true,
      addition: operation.addition,
      // The selection was in the draft this left, so chips go after the new draft's text.
      insertion: moved ? { text, start: text.length, end: text.length } : insertion,
      maxAttachments:
        edit === null
          ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS
          : (retained) =>
              PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
              keptQueuedEditAttachments(edit, retained.context).length,
    });
  };
  // A picker may finish after its draft was discarded or the composer moved off it.
  const withDraftOperation = async <T>(
    key: string,
    work: (operation: ComposerDraftOperationHandle) => Promise<T>,
  ) => {
    const operation = startComposerDraftOperation(key);
    return work(operation).finally(operation.finish);
  };
  const importOnSelection = (operation: ComposerDraftOperationHandle) => () => {
    operation.startAttachmentImport();
    return true;
  };
  const report = (title: string, error: string | null | undefined, rejected: number) => {
    const problems = [
      ...(error ? [error] : []),
      ...(rejected
        ? [
            m(
              msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
            ),
          ]
        : []),
    ];
    if (problems.length) Dialog.alert(title, problems.join("\n\n"));
  };
  const onPickDraftMedia = async (source: ComposerMediaSource) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const result = await pickComposerMedia({
        acceptSelection: importOnSelection(operation),
        existingCount: countAfterSelection(key, insertion),
        source,
        maxVideoBytes: capabilities?.fileAttachments?.maxUploadBytes,
        resizeImages: await loadResizeImageAttachments(),
      });
      report(
        m(msg("Could not attach photo or video")),
        result.error,
        await append(key, operation, result.attachments, insertion),
      );
    });
  };
  const onPickDraftFiles = async () => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) {
      Dialog.alert(
        m(msg("Could not attach file")),
        m(msg("This server does not support file attachments.")),
      );
      return;
    }
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const result = await pickComposerFiles({
        acceptSelection: importOnSelection(operation),
        existingCount: countAfterSelection(key, insertion),
        maxBytes,
        resizeImages: await loadResizeImageAttachments(),
      });
      report(
        m(msg("Could not attach file")),
        result.error,
        await append(key, operation, result.files, insertion),
      );
    });
  };
  const onNativePasteImages = async (uris: ReadonlyArray<string>) => {
    const key = props.draftKey;
    if (!key || props.locked || !uris.length) return false;
    const insertion = captureComposerDraftInsertion(key);
    const fileUris = uris.filter(isPastedFileUri);
    const failureTitle = fileUris.length
      ? m(msg("Could not attach file"))
      : m(msg("Could not paste images"));
    const maxFileBytes = capabilities?.fileAttachments?.maxUploadBytes;
    return withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      try {
        const images = await convertPastedImagesToAttachments({
          uris: uris.filter((uri) => !isPastedFileUri(uri)),
          resizeImages: await loadResizeImageAttachments(),
        });
        const files = await convertPastedFilesToAttachments({
          uris: fileUris,
          maxBytes: maxFileBytes,
        });
        const attachments = [...images.attachments, ...files.attachments];
        const problems = [images.error, files.error].filter((problem) => problem !== null);
        const rejected = await append(key, operation, attachments, insertion);
        report(failureTitle, problems.join("\n\n"), rejected);
        if (signal.aborted) return false;
        if (problems.length > 0) return false;
        if (rejected > 0) return false;
        return attachments.length > 0;
      } catch (error) {
        Dialog.alert(failureTitle, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
        return false;
      }
    });
  };
  const onAttachPreviewFile: AttachPreviewFile = async (loadFile) => {
    const key = props.draftKey;
    if (!key || props.locked) return;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    const insertion = captureComposerDraftInsertion(key);
    await withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      const file = await loadFile(signal);
      if (!file) return;
      if (signal.aborted) {
        file.dispose();
        return;
      }
      if (
        !file.mimeType.startsWith("image/") &&
        imageMimeType(file) === null &&
        !isHeicImage(file)
      ) {
        // Videos, PDFs and other files take the file picker's path.
        if (maxBytes === undefined) {
          file.dispose();
          throw new Error(m(msg("This server does not support file attachments.")));
        }
        const attachment = await createComposerFileAttachment({
          uri: file.uri,
          name: file.name,
          mimeType: file.mimeType || "application/octet-stream",
          sizeBytes: null,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        }).finally(file.dispose);
        const rejected = await append(key, operation, [attachment], insertion);
        if (rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        if (!signal.aborted) report(m(msg("Could not attach file")), null, rejected);
        return;
      }
      const result = await convertPastedImagesToAttachments({
        uris: [file.uri],
        previewNames: [file.name],
        resizeImages: await loadResizeImageAttachments(),
      }).finally(file.dispose);
      const rejected = await append(key, operation, result.attachments, insertion);
      if (!signal.aborted)
        report(m(msg("Could not attach photo or video")), result.error, rejected);
    });
  };
  const onNativePasteText = async (paste: ComposerTextPaste) => {
    const key = props.draftKey;
    if (!key || props.locked) return false;
    const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
    if (maxBytes === undefined) return false;
    // Names still being written are reserved until the draft holds them (or drops them).
    const names = reservedNames.current.get(key) ?? new Set<string>();
    reservedNames.current.set(key, names);
    const name = nextPastedTextFileName([
      ...names,
      ...(readEdit()?.existingAttachments.map(({ name }) => name) ?? []),
      ...getComposerDraftSnapshot(key).attachments.map((attachment) => attachment.name),
    ]);
    names.add(name);
    return withDraftOperation(key, async (operation) => {
      const { signal } = operation;
      operation.startAttachmentImport();
      try {
        const attachment = await createPastedTextComposerAttachment({
          text: paste.text,
          name,
          maxBytes: clampFileAttachmentUploadBytes(maxBytes),
        });
        const rejected = await append(key, operation, [attachment], {
          text: paste.value,
          ...paste.selection,
        });
        if (rejected) await removePersistedComposerAttachmentFile(attachment.fileUri);
        report(m(msg("Could not attach pasted text")), null, rejected);
        if (signal.aborted) return false;
        return rejected === 0;
      } catch (error) {
        Dialog.alert(
          m(msg("Could not attach pasted text")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
        return false;
      }
    }).finally(() => names.delete(name));
  };
  return {
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onAttachPreviewFile,
  };
}
