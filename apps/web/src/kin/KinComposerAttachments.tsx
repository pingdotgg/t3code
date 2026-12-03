import { unsupportedImageAttachmentMessage } from "@t3tools/shared/image";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
  type EnvironmentId,
  type KinAttachment,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";

import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "../components/chat/ComposerAttachmentStrip";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
} from "../components/chat/composerAttachmentFiles";
import { serializeComposerImages } from "../components/chat/composerImagePersistence";
import { openExpandedImagePreview } from "../components/chat/ExpandedImageDialog";
import type { EditedImage } from "../components/chat/ImageAnnotationOverlay";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
  usePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../composerDraftStore";
import { useTheme } from "../hooks/useTheme";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../lib/attachmentUploadQueue";
import {
  inheritComposerImageThumbnail,
  isHeicImageFile,
  prepareImageForAttachment,
} from "../lib/imageCompression";
import { kinPhotoReencode } from "./kinPhotoReencode";
import { KIN_PHOTO_FIT, kinPhotosFit } from "@t3tools/client-runtime/kin/kinPhotoFit";
import { randomUUID } from "../lib/utils";
import { useServerConfigs } from "../state/entities";
import { kinClient } from "./kinClient";
import { kinAttachmentTarget } from "./kinDraft";

/** Where a Kin chat's image previews open; mount `ExpandedImageDialogHost` with the same key. */
export const kinPreviewKey = (draftKey: string) => `kin:${draftKey}`;

type DraftAttachment = ComposerImageAttachment | ComposerFileAttachment;

export type KinDraftAttachments =
  | {
      readonly _tag: "ready";
      readonly attachments: ReadonlyArray<KinAttachment>;
      /** The images' own bytes, in order, which show until the posted message's copies load. */
      readonly images: ReadonlyArray<Blob>;
    }
  | { readonly _tag: "blocked"; readonly reason: string };

/**
 * The files waiting in one Kin chat's composer, held and uploaded the way a thread's are. A
 * message carries only what the upload returned: an id, a name, a type and a size.
 */
export function useKinComposerAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  /** A chat's photos keep more pixels (`KIN_CHAT_PHOTO_MAX_EDGE`); unset keeps a thread's edge. */
  readonly photoMaxEdge?: number;
}) {
  const { environmentId, draftKey, photoMaxEdge } = input;
  const target = kinAttachmentTarget(draftKey);
  const draft = useComposerThreadDraft(target);
  const preparing = usePreparingComposerImages(target);
  // Whoever may post in a Kin chat may attach: the upload stays theirs alone until a send the
  // host checks against the chat claims it.
  const canPost = useAtomValue(kinClient.send.permissionAtom(environmentId));
  const config = useServerConfigs().get(environmentId) ?? null;
  const maxFileBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null;
  const capability = {
    attachmentUploadsCapabilityKnown: config !== null,
    supportsAttachmentUploads: config !== null,
    maxFileAttachmentBytes: maxFileBytes,
  };
  const stagingLimit = fileAttachmentStagingLimit(capability);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const [error, setError] = useState<string | null>(null);

  const attachments: ReadonlyArray<DraftAttachment> = [...draft.images, ...draft.files];
  const count = attachments.length + preparing.length;
  const needsReattach = draft.files.some(composerFileNeedsReattach);
  const failed = attachments.find((attachment) => uploads[attachment.id]?.status === "failed");
  const blockReason =
    fileAttachmentCapabilityBlockReason({ ...capability, files: draft.files }) ??
    (needsReattach ? "Attach the marked files again, or remove them to send." : null) ??
    (failed === undefined ? null : `'${failed.name}' did not upload. Retry it or remove it.`);

  const store = () => useComposerDraftStore.getState();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the draft's images as data URLs into the draft store's persisted copy, as the thread composer does, so a reload keeps them
  useEffect(() => {
    let cancelled = false;
    const images = draft.images;
    void (async () => {
      const drafts = useComposerDraftStore.getState();
      if (images.length === 0) {
        drafts.clearPersistedAttachments(target);
        return;
      }
      const serialized = await serializeComposerImages(
        images,
        drafts.getComposerDraft(target)?.persistedAttachments ?? [],
      );
      if (!cancelled) void drafts.syncPersistedAttachments(target, serialized);
    })();
    return () => {
      cancelled = true;
    };
  }, [draft.images, target]);

  /**
   * New photos with those already in the box, under the message's image cap: re-encoded when
   * together they would pass it (`kinPhotosFit`), or null when even that can't fit them.
   */
  const fitPhotos = async (
    images: ReadonlyArray<ComposerImageAttachment>,
  ): Promise<ReadonlyArray<ComposerImageAttachment> | null> => {
    const current = store().getComposerDraft(target);
    const replacing = new Set(images.map((image) => image.id));
    const held = [...(current?.images ?? []), ...(current?.files ?? [])]
      .filter(
        (one) =>
          !replacing.has(one.id) &&
          (one.type === "image" || isProviderSendTurnSupportedImageMimeType(one.mimeType)),
      )
      .reduce((sum, one) => sum + one.sizeBytes, 0);
    const fitted = await kinPhotosFit({
      items: images.map((image) => ({
        source: image,
        bytes: image.sizeBytes,
        longEdge: null,
        reencode: image.mimeType !== "image/gif",
      })),
      cap: KIN_PHOTO_FIT.cap - held,
      encode: async (image, step) => {
        const file = await kinPhotoReencode(image.file, step.quality, step.maxEdge);
        if (file === null) return null;
        inheritComposerImageThumbnail(image.file, file);
        const photo: ComposerImageAttachment = {
          ...image,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: URL.createObjectURL(file),
          file,
        };
        return { photo, bytes: file.size };
      },
    });
    return fitted._tag === "fits" ? fitted.items : null;
  };

  const add = async (files: ReadonlyArray<File>): Promise<boolean> => {
    if (!canPost || files.length === 0) return false;
    // Slots are reserved before the first await, so two pastes can't both take the last one.
    let reserved =
      (store().getComposerDraft(target)?.images.length ?? 0) +
      (store().getComposerDraft(target)?.files.length ?? 0) +
      countPreparingComposerImages(target);
    let refusal: string | null = null;
    const acceptedImages: File[] = [];
    const acceptedFiles: ComposerFileAttachment[] = [];
    for (const file of files) {
      const kind = classifyComposerAttachmentFile(file);
      if (reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        refusal = `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`;
        continue;
      }
      if (kind === "unsupported-image") {
        refusal = unsupportedImageAttachmentMessage(file.name);
        continue;
      }
      if (kind === "image") {
        acceptedImages.push(normalizeComposerImageFileMimeType(file));
      } else if (stagingLimit === null) {
        refusal = "This server does not support file attachments.";
        continue;
      } else if (file.size <= 0) {
        refusal = `'${file.name}' is empty or could not be read.`;
        continue;
      } else if (file.size > stagingLimit) {
        refusal = fileAttachmentTooLargeMessage(file.name, stagingLimit);
        continue;
      } else {
        const mimeType = composerFileAttachmentMimeType(file);
        const typed =
          file.type === mimeType
            ? file
            : new File([file], file.name, { type: mimeType, lastModified: file.lastModified });
        acceptedFiles.push({
          type: "file",
          id: randomUUID(),
          name: typed.name || "file",
          mimeType,
          sizeBytes: typed.size,
          file: typed,
        });
      }
      reserved += 1;
    }
    setError(refusal);
    const storedFiles = new Set(
      store().addFiles(target, acceptedFiles, { appendReference: false }).addedIds,
    );
    for (const file of acceptedFiles) {
      if (storedFiles.has(file.id))
        startAttachmentUpload({ environmentId, image: file, draftTarget: target });
    }
    const added = storedFiles.size > 0;
    if (acceptedImages.length === 0) return added;

    const placeholders = acceptedImages.map((file) => ({
      id: randomUUID(),
      name: file.name || "image",
      file,
      hidden: false,
    }));
    const prepare = (file: File) =>
      prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, photoMaxEdge).catch(
        () => ({ ok: false, reason: "unreadable" }) as const,
      );
    // A HEIC tile's thumbnail starts its one conversion, so this edge must ask first. HEIC
    // conversions run one at a time; other photos stay one at a time in the loop below.
    const heic = new Map(
      acceptedImages.filter((file) => isHeicImageFile(file)).map((file) => [file, prepare(file)]),
    );
    addPreparingComposerImages(target, placeholders);
    const prepared: ComposerImageAttachment[] = [];
    for (const { id, file } of placeholders) {
      const result = await (heic.get(file) ?? prepare(file));
      if (!result.ok) {
        setError(
          result.reason === "unreadable"
            ? `'${file.name}' could not be read as an image.`
            : `'${file.name}' is too large to attach, even after compression.`,
        );
        continue;
      }
      inheritComposerImageThumbnail(file, result.file);
      prepared.push({
        type: "image",
        id,
        name: result.file.name || "image",
        mimeType: result.file.type,
        sizeBytes: result.file.size,
        previewUrl: URL.createObjectURL(result.file),
        file: result.file,
      });
    }
    // A placeholder removed from the strip meanwhile stays removed.
    const kept = removePreparingComposerImages(target, new Set(placeholders.map(({ id }) => id)));
    const fitted = await fitPhotos(prepared.filter((image) => kept.has(image.id)));
    if (fitted === null) {
      for (const image of prepared) URL.revokeObjectURL(image.previewUrl);
      setError(KIN_PHOTO_FIT.tooLarge);
      return added;
    }
    const images = [...fitted];
    const stored = new Set(store().addImages(target, images));
    for (const image of new Set([...prepared, ...images])) {
      if (stored.has(image.id))
        startAttachmentUpload({ environmentId, image, draftTarget: target });
      else URL.revokeObjectURL(image.previewUrl);
    }
    return added || stored.size > 0;
  };

  const removeImage = (imageId: string) => {
    if (removePreparingComposerImages(target, new Set([imageId])).size > 0) return;
    releaseAttachmentUpload(imageId);
    store().removeImage(target, imageId);
  };

  /** T3's drawing tool saved: the flattened picture takes the draft picture's place and id. */
  const saveImageEdit = async (imageId: string, file: File): Promise<EditedImage | null> => {
    const previous = store()
      .getComposerDraft(target)
      ?.images.find((image) => image.id === imageId);
    if (!canPost || previous === undefined) return null;
    const prepared = await prepareImageForAttachment(
      file,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      photoMaxEdge,
    ).catch(() => null);
    if (!prepared?.ok) return null;
    await readComposerImageBytes(prepared.file);
    const fitted = await fitPhotos([
      {
        ...previous,
        name: prepared.file.name,
        mimeType: prepared.file.type,
        sizeBytes: prepared.file.size,
        file: prepared.file,
      },
    ]);
    const fit = fitted?.[0];
    if (fit === undefined) return null;
    // A re-encode made its own preview; the draft store makes the one it keeps.
    if (fit.previewUrl !== previous.previewUrl) URL.revokeObjectURL(fit.previewUrl);
    const edited = fit.file;
    // The edited bytes replace the old ones under the same id, so its finished upload is stale.
    releaseAttachmentUpload(imageId);
    if (!store().replaceImageFile(target, imageId, edited)) return null;
    const stored = store()
      .getComposerDraft(target)
      ?.images.find((image) => image.id === imageId);
    if (stored === undefined) return null;
    startAttachmentUpload({ environmentId, image: stored, draftTarget: target });
    return { src: stored.previewUrl, file: stored.file };
  };

  const removeFile = (fileId: string) => {
    const file = store()
      .getComposerDraft(target)
      ?.files.find((candidate) => candidate.id === fileId);
    if (file) releaseDraftAttachment(file);
    else releaseAttachmentUpload(fileId);
    store().removeFile(target, fileId);
  };

  /**
   * Waits for the uploads and returns what the message carries. The draft keeps its files until
   * `clear`, so a send that fails here leaves the composer as it was.
   */
  const settle = async (): Promise<KinDraftAttachments> => {
    const current = store().getComposerDraft(target);
    const waiting: ReadonlyArray<DraftAttachment> = [
      ...(current?.images ?? []),
      ...(current?.files ?? []),
    ];
    if (waiting.length === 0) return { _tag: "ready", attachments: [], images: [] };
    for (const attachment of waiting) {
      const upload =
        readAttachmentUpload(attachment.id)?.status === "failed"
          ? retryAttachmentUpload
          : startAttachmentUpload;
      upload({ environmentId, image: attachment, draftTarget: target });
    }
    await awaitAttachmentUploads(waiting.map((attachment) => attachment.id));
    const uploaded = getUploadedAttachments({ environmentId, images: waiting });
    if (uploaded === null)
      return { _tag: "blocked", reason: "An attachment did not upload. Retry it or remove it." };
    return {
      _tag: "ready",
      images: waiting.flatMap((attachment, index) =>
        attachment.type === "image" && uploaded[index] !== undefined ? [attachment.file] : [],
      ),
      // The queue answers in the order asked; a Kin message keeps the kind, not the source.
      attachments: waiting.flatMap((attachment, index) => {
        const stored = uploaded[index];
        return stored === undefined
          ? []
          : [
              {
                type: attachment.type,
                id: stored.id,
                name: stored.name,
                mimeType: stored.mimeType,
                sizeBytes: stored.sizeBytes,
              },
            ];
      }),
    };
  };

  /** Empties the draft once its message is queued. The uploads stay: the message owns them now. */
  const clear = () => {
    setError(null);
    store().clearComposerContent(target);
  };

  return {
    target,
    images: draft.images,
    files: draft.files,
    nonPersistedImageIds: draft.nonPersistedImageIds,
    preparing,
    count,
    /** Why the last pick was turned away; the rest of the draft can still go. */
    refusal: error,
    /** Why the draft cannot go as it stands. */
    blockReason: blockReason ?? (preparing.length > 0 ? "Preparing images" : null),
    canAttach: canPost && config !== null,
    maxFileBytes,
    stagingLimit,
    add,
    removeImage,
    saveImageEdit,
    removeFile,
    settle,
    clear,
  };
}

export type KinComposerAttachmentState = ReturnType<typeof useKinComposerAttachments>;

/** The thread composer's strip over a Kin chat's waiting files: tiles, upload state, remove. */
export function KinComposerAttachmentStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  readonly state: KinComposerAttachmentState;
}) {
  const { environmentId, state } = props;
  const { resolvedTheme } = useTheme();
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const previewFile = state.files.find((file) => file.id === previewFileId);

  if (state.count === 0) return null;
  return (
    <div className="px-3 pt-3">
      {state.images.length + state.preparing.length > 0 ? (
        <ComposerAttachmentMediaRow
          images={state.images}
          expandedImages={state.images}
          preparingImages={state.preparing}
          videos={NONE}
          pendingSnapShotAnimations={NONE}
          pendingSnapShotIds={NONE}
          uncommittedSnapShotIds={NONE}
          nonPersistedImageIds={state.nonPersistedImageIds}
          snapShotAnimations={false}
          supportsAttachmentUploads
          maxFileAttachmentBytes={state.maxFileBytes}
          environmentId={environmentId}
          attachmentDraftTarget={state.target}
          canOperateThread={state.canAttach}
          onExpandImage={(preview) =>
            openExpandedImagePreview(kinPreviewKey(props.draftKey), preview)
          }
          onFileOpen={noop}
          // Only SnapShot captures offer a copy, and a Kin chat takes none.
          onCopySnapshot={noCopy}
          onSaveImageEdit={state.saveImageEdit}
          onRemoveImage={state.removeImage}
          onRemoveFile={state.removeFile}
        />
      ) : null}
      {state.files.length > 0 ? (
        <ComposerAttachmentFileList
          files={state.files}
          resolvedTheme={resolvedTheme}
          supportsAttachmentUploads
          maxFileAttachmentBytes={state.maxFileBytes}
          fileStagingLimit={state.stagingLimit}
          environmentId={environmentId}
          attachmentDraftTarget={state.target}
          canOperateThread={state.canAttach}
          onPreviewFile={setPreviewFileId}
          onRemoveFile={state.removeFile}
        />
      ) : null}
      {previewFile === undefined ? null : (
        <ComposerFilePreviewDialog
          file={previewFile}
          onRemove={state.removeFile}
          onPreviewFileIdChange={setPreviewFileId}
        />
      )}
    </div>
  );
}

const NONE: ReadonlyArray<never> = [];
const noop = () => {};
const noCopy = () => Promise.resolve();

/** T3's paperclip with its own hidden file input, for a Kin composer. */
export function KinAttachButton(props: {
  readonly addComposerAttachments: (files: File[]) => Promise<boolean>;
  readonly focusComposer: () => void;
  /** Money's Add › Bills: one line beside the paperclip until files are attached. */
  readonly pickOnArrival?: {
    readonly ask: boolean;
    readonly asked: () => void;
    readonly line: string;
  };
}) {
  const input = useRef<HTMLInputElement>(null);
  const ask = props.pickOnArrival?.ask === true;
  const asked = props.pickOnArrival?.asked;
  const [line, setLine] = useState(ask ? (props.pickOnArrival?.line ?? null) : null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a browser opens a picker only inside a click, so this opens it only while the click that opened the chat still counts
  useEffect(() => {
    if (!ask) return;
    asked?.();
    if (navigator.userActivation?.isActive === true) input.current?.click();
  }, [ask, asked]);
  const onPickFiles = (files: File[]) => {
    const picker = input.current;
    void props.addComposerAttachments(files).then((inserted) => {
      if (picker === null || input.current !== picker) return;
      if (inserted) setLine(null);
      else props.focusComposer();
    });
  };
  return (
    <>
      <ComposerAttachInput ref={input} onPickFiles={onPickFiles} />
      <ComposerAttachButton onOpenPicker={() => input.current?.click()} />
      {line === null ? null : <span className="text-muted-foreground text-xs">{line}</span>}
    </>
  );
}
