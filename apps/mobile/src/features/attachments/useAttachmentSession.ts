import {
  assembleSelectedImages,
  attachmentFailedNotice,
  attachmentFullNotice,
  beginDragSelection,
  beginExternal,
  endExternal,
  enterFullCamera,
  exitFullCamera,
  flipFacing,
  initialSheetMode,
  isCameraLive,
  keepAvailable,
  mergeFeedPhotos,
  photoAccessActions,
  photoAccessOf,
  selectCapturedPhoto,
  selectionLimit,
  showsRecents,
  toggleSelection,
  updateDragSelection,
  withSelected,
  type CapturedPhotoEntry,
  type DragSelectionSession,
  type ExternalSource,
  type FeedPhoto,
  type MediaAccess,
  type PhotoAccess,
  type PhotoAccessAction,
  type PickedPhoto,
  type SelectionId,
  type SheetMode,
} from "@t3tools/client-runtime/attachment-picker";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import { videoMimeType } from "@t3tools/shared/video";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState, Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { removeTemporaryCapture } from "../../lib/composerImages";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import {
  exportPhotos,
  isDocumentScannerSupported,
  refreshMediaAccess,
  requestMediaAccess,
  scanDocument,
  useAttachmentCamera,
  useMediaAccess,
  useRecentPhotos,
  whenSystemPickerClosed,
  type NativeCameraHandle,
} from "../../native/attachmentPicker";
import {
  closeAttachmentSheet,
  type AttachmentSheetRequest,
  type PickedSheetItem,
} from "./attachmentSheetStore";

export interface AttachmentSession {
  readonly request: AttachmentSheetRequest;
  readonly limit: number;
  readonly keepCapturedInFeed: boolean;
  readonly captureCount: number;
  readonly access: MediaAccess | undefined;
  readonly photoAccess: PhotoAccess | null;
  readonly photoActions: readonly PhotoAccessAction[];
  readonly mode: SheetMode;
  readonly photos: readonly FeedPhoto[];
  readonly photosLoaded: boolean;
  readonly selection: readonly SelectionId[];
  readonly held: number;
  readonly camera: NativeCameraHandle;
  readonly canScan: boolean;
  readonly canAddSecret: boolean;
  readonly isBusy: boolean;
  readonly download: number | null;
  readonly notice: string | null;
  readonly close: () => void;
  readonly openFullCamera: () => void;
  readonly closeFullCamera: () => void;
  readonly flipCamera: () => void;
  readonly select: (id: SelectionId) => void;
  readonly beginDragSelect: (anchorIndex: number, currentIndex: number) => void;
  readonly updateDragSelect: (currentIndex: number) => void;
  readonly endDragSelect: () => void;
  readonly add: () => void;
  readonly takePhoto: () => boolean;
  readonly recordVideo: () => void;
  readonly loadMorePhotos: () => void;
  readonly scanDocument: () => void;
  readonly chooseFiles: () => void;
  readonly openSecret: () => void;
  readonly openLibrary: () => void;
}

function createCaptureEntry(id: string): CapturedPhotoEntry {
  return {
    id,
    createdAt: Date.now(),
    image: null,
    capturing: true,
  };
}

function pickedPhotoToItem(photo: PickedPhoto): PickedSheetItem {
  const mimeType = photo.type.trim().toLowerCase();
  const inferredVideoMime = videoMimeType({ name: photo.name, mimeType });
  const isVideo =
    photo.mediaType === "video" || mimeType.startsWith("video/") || inferredVideoMime !== null;
  return {
    kind: isVideo ? "video" : "photo",
    uri: photo.uri,
    name: photo.name || (isVideo ? "video.mp4" : "photo.jpg"),
    mimeType: isVideo
      ? (inferredVideoMime ?? (mimeType.startsWith("video/") ? mimeType : "video/mp4"))
      : mimeType || "image/jpeg",
    size: photo.size,
    width: photo.width,
    height: photo.height,
    cleanupTemporary: true,
  };
}

function waitForForegroundAfterPrompt(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (AppState.currentState === "active") return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (active: boolean) => {
      sub.remove();
      signal.removeEventListener("abort", onAbort);
      resolve(active);
    };
    const onAbort = () => finish(false);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") finish(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function requestSheetAccess(signal: AbortSignal): Promise<void> {
  const access = await refreshMediaAccess();
  if (!access || signal.aborted) return;
  if (access.photos === "undetermined") {
    await requestMediaAccess("photos");
  }
  if (access.camera !== "undetermined" || signal.aborted) return;
  if (!(await waitForForegroundAfterPrompt(signal)) || signal.aborted) return;
  await requestMediaAccess("camera");
}

async function pickDocumentsFromSystem(): Promise<readonly PickedSheetItem[]> {
  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  const result = await getDocumentAsync({ multiple: true, copyToCacheDirectory: true }).finally(
    endHandoff,
  );
  if (result.canceled) return [];
  return result.assets.map((asset) => ({
    kind: "document",
    uri: asset.uri,
    name: asset.name.trim().length > 0 ? asset.name : "file",
    mimeType: asset.mimeType || "application/octet-stream",
    size: asset.size ?? 0,
    cleanupPickerCache: true,
  }));
}

async function pickLibraryFromSystem(
  allowVideos: boolean,
  multiple: boolean,
  limit: number,
): Promise<readonly PickedSheetItem[]> {
  const imagePicker = await import("expo-image-picker");
  const endHandoff = beginForegroundHandoff();
  const result = await imagePicker
    .launchImageLibraryAsync({
      mediaTypes: allowVideos ? ["images", "videos"] : ["images"],
      allowsMultipleSelection: multiple,
      selectionLimit: multiple ? limit : 1,
      base64: false,
      quality: 1,
      shouldDownloadFromNetwork: true,
    })
    .finally(endHandoff);
  if (result.canceled) return [];
  return result.assets.map((asset) => {
    const rawMime = asset.mimeType?.toLowerCase() ?? "";
    const fileName = asset.fileName?.trim() ?? "";
    const inferredVideoMime = videoMimeType({
      name: fileName || asset.uri,
      mimeType: rawMime,
    });
    const isVideo =
      asset.type === "video" || rawMime.startsWith("video/") || inferredVideoMime !== null;
    return {
      kind: isVideo ? "video" : "photo",
      uri: asset.uri,
      name: fileName || (isVideo ? "video" : "image"),
      mimeType: isVideo
        ? (inferredVideoMime ?? (rawMime.startsWith("video/") ? rawMime : "video/mp4"))
        : rawMime || "image/jpeg",
      size: asset.fileSize ?? 0,
      width: asset.width,
      height: asset.height,
      cleanupPickerCache: true,
    };
  });
}

async function runScannerFlow(): Promise<PickedSheetItem | null> {
  const endHandoff = beginForegroundHandoff();
  const result = await scanDocument({ allowGalleryImport: false }).finally(endHandoff);
  if (result.canceled) return null;
  return {
    kind: "document",
    uri: result.uri,
    name: result.fileName,
    mimeType: result.mimeType,
    size: result.size,
    cleanupTemporary: true,
  };
}

async function cleanupUndeliveredExports(images: readonly PickedPhoto[]): Promise<void> {
  if (images.length === 0) return;
  await Promise.allSettled(images.map((item) => removeTemporaryCapture(item.uri)));
}

async function resolveSelectedExports(input: {
  readonly libraryIds: readonly string[];
  readonly maxVideoBytes: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onDownload: (fraction: number | null) => void;
  readonly pendingCaptureIds: readonly string[];
  readonly resolveCapture: (id: string) => Promise<PickedPhoto | null>;
}): Promise<{
  readonly exported: Awaited<ReturnType<typeof exportPhotos>>;
  readonly settledCaptures: ReadonlyArray<readonly [string, PickedPhoto | null]>;
} | null> {
  let exportedImages: readonly PickedPhoto[] = [];
  let keepExported = false;
  try {
    const [exportedResult, settledCapturesResult] = await Promise.allSettled([
      input.libraryIds.length > 0
        ? exportPhotos({
            ids: input.libraryIds,
            maxVideoBytes: input.maxVideoBytes,
            signal: input.signal,
            onDownload: input.onDownload,
          })
        : Promise.resolve({
            images: [] as readonly PickedPhoto[],
            failed: [] as readonly string[],
            oversized: [] as readonly {
              readonly id: string;
              readonly name: string;
              readonly sizeBytes: number;
            }[],
          }),
      Promise.all(
        input.pendingCaptureIds.map(async (id) => [id, await input.resolveCapture(id)] as const),
      ),
    ]);

    if (exportedResult.status === "fulfilled") {
      exportedImages = exportedResult.value.images;
    }
    if (exportedResult.status === "rejected") {
      throw exportedResult.reason;
    }
    if (settledCapturesResult.status === "rejected") {
      throw settledCapturesResult.reason;
    }
    if (input.signal?.aborted) return null;

    keepExported = true;
    return {
      exported: exportedResult.value,
      settledCaptures: settledCapturesResult.value,
    };
  } finally {
    if (!keepExported) {
      await cleanupUndeliveredExports(exportedImages);
    }
  }
}

export function useAttachmentSession(
  request: AttachmentSheetRequest,
  isOpen: boolean,
  options: { readonly keepCapturedInFeed?: boolean | undefined } = {},
): AttachmentSession {
  const gt = useGT();
  const m = useMessages();
  const limit = selectionLimit({ multiple: request.multiple, maxFiles: request.maxFiles });
  const keepCapturedInFeed = Boolean(options.keepCapturedInFeed) && limit > 1;
  const canScan = request.allowFiles && isDocumentScannerSupported();
  const access = useMediaAccess();
  const photoAccess = access ? photoAccessOf(access.photos) : null;
  const recents = useRecentPhotos(isOpen && showsRecents(photoAccess), request.allowVideos);

  const [mode, setMode] = useState<SheetMode>(initialSheetMode);
  const [captured, setCaptured] = useState<readonly CapturedPhotoEntry[]>([]);
  const [captureCount, setCaptureCount] = useState(0);
  const [held, setHeld] = useState<readonly PickedSheetItem[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [download, setDownload] = useState<number | null>(null);

  const camera = useAttachmentCamera(isOpen && access?.camera === "granted" && isCameraLive(mode));

  const photos = mergeFeedPhotos(captured, recents.photos);
  const available = new Set(photos.map(({ id }) => id));
  const selection = keepAvailable(mode.selected, available);

  const capturedRef = useRef<readonly CapturedPhotoEntry[]>(captured);
  const photosRef = useRef<readonly FeedPhoto[]>(photos);
  const selectionRef = useRef<readonly SelectionId[]>(selection);
  const selectionCountRef = useRef(selection.length);
  const heldCountRef = useRef(held.length);
  const dragSessionRef = useRef<DragSelectionSession | null>(null);
  const suppressTapUntilRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest feed, selection, and held count for serialized capture and native drag-select callbacks
  useLayoutEffect(() => {
    capturedRef.current = captured;
    photosRef.current = photos;
    selectionRef.current = selection;
    selectionCountRef.current = selection.length;
    heldCountRef.current = held.length;
  }, [captured, photos, selection, held.length]);

  const captureSeqRef = useRef(1);
  const captureQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const pendingCapturesRef = useRef<Map<string, Promise<PickedPhoto | null>>>(new Map());
  const closingRef = useRef<AbortSignal | null>(null);
  const runningRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ties permission prompts and in-flight exports to sheet open lifecycle
  useEffect(() => {
    if (!isOpen) return undefined;
    const controller = new AbortController();
    closingRef.current = controller.signal;
    void requestSheetAccess(controller.signal).catch(() => undefined);
    return () => {
      dragSessionRef.current = null;
      suppressTapUntilRef.current = 0;
      controller.abort();
    };
  }, [isOpen]);

  const updateSelection = (next: (current: readonly SelectionId[]) => readonly SelectionId[]) => {
    setMode((prev) => withSelected(prev, next(prev.selected)));
  };

  const runTask = (
    task: () => Promise<void>,
    failureMessage: string,
    external?: ExternalSource,
  ) => {
    const signal = closingRef.current;
    if (runningRef.current || !signal || signal.aborted) return;
    dragSessionRef.current = null;
    suppressTapUntilRef.current = 0;
    runningRef.current = true;
    setIsBusy(true);
    setNotice(null);
    if (external) {
      setMode((prev) => beginExternal(withSelected(prev, selection), external));
    }
    void task()
      .catch(() => {
        if (!signal.aborted) setNotice(failureMessage);
      })
      .finally(() => {
        runningRef.current = false;
        setIsBusy(false);
        setDownload(null);
        if (external) setMode(endExternal);
      });
  };

  const attachItems = async (
    ids: readonly SelectionId[],
    more: readonly PickedSheetItem[],
    afterDismiss?: {
      readonly openSecretAfterDismiss?: boolean;
      readonly openVideoRecorderAfterDismiss?: boolean;
    },
  ) => {
    const others = [...held, ...more];
    const signal = closingRef.current ?? undefined;
    const capturedById = new Map(capturedRef.current.map((entry) => [entry.id, entry]));
    const libraryIds: string[] = [];
    const pendingCaptureIds: string[] = [];
    const resolved = new Map<string, PickedPhoto>();

    for (const id of ids) {
      const entry = capturedById.get(id);
      if (!entry) {
        libraryIds.push(id);
      } else if (entry.image) {
        resolved.set(id, entry.image);
      } else {
        pendingCaptureIds.push(id);
      }
    }

    const outcome = await resolveSelectedExports({
      libraryIds,
      maxVideoBytes: request.allowVideos ? request.maxVideoBytes : undefined,
      signal,
      onDownload: setDownload,
      pendingCaptureIds,
      resolveCapture: async (id) => {
        const pending = pendingCapturesRef.current.get(id);
        return pending
          ? await pending
          : (capturedRef.current.find((entry) => entry.id === id)?.image ?? null);
      },
    });
    if (!outcome) return;

    const { exported, settledCaptures } = outcome;
    const succeededLibraryIds = libraryIds.filter((id) => !exported.failed.includes(id));
    succeededLibraryIds.forEach((id, index) => {
      const image = exported.images[index];
      if (image) resolved.set(id, image);
    });
    for (const [id, image] of settledCaptures) {
      if (image) resolved.set(id, image);
    }

    const { images, failed } = assembleSelectedImages(ids, resolved);
    if (failed.length === 0) {
      closeAttachmentSheet(request.id, {
        items: [...images.map(pickedPhotoToItem), ...others],
        openSecretAfterDismiss: Boolean(afterDismiss?.openSecretAfterDismiss),
        openVideoRecorderAfterDismiss: Boolean(afterDismiss?.openVideoRecorderAfterDismiss),
      });
      return;
    }
    await cleanupUndeliveredExports(exported.images);
    const failedSet = new Set(failed);
    updateSelection(() => ids.filter((id) => !failedSet.has(id)));
    setHeld(others);
    const firstOversized = exported.oversized[0];
    setNotice(
      firstOversized && request.maxVideoBytes !== undefined
        ? fileAttachmentTooLargeMessage(firstOversized.name, request.maxVideoBytes, m)
        : exported.failed.length > 0
          ? attachmentFailedNotice(exported.failed.length, images.length + others.length, m, {
              allowVideos: request.allowVideos,
            })
          : gt`The camera didn’t take that photo. Try again.`,
    );
  };

  const isFullNow = () => limit > 1 && selectionCountRef.current + held.length >= limit;

  return {
    request,
    limit,
    keepCapturedInFeed,
    captureCount,
    access,
    photoAccess,
    photoActions: photoAccessActions(photoAccess),
    mode,
    photos,
    photosLoaded: recents.loaded,
    selection,
    held: held.length,
    camera,
    canScan,
    canAddSecret: request.allowSecret,
    isBusy,
    download,
    notice,
    close: () => closeAttachmentSheet(request.id),
    openFullCamera: () => setMode((prev) => enterFullCamera(prev, camera.state.position)),
    closeFullCamera: () => setMode(exitFullCamera),
    flipCamera: () => {
      camera.flip();
      setMode(flipFacing);
    },
    select: (id) => {
      if (runningRef.current || Date.now() < suppressTapUntilRef.current) return;
      if (limit === 1) {
        runTask(
          () => attachItems([id], []),
          request.allowVideos ? gt`Could not attach item.` : gt`Could not attach photo.`,
        );
        return;
      }
      const next = toggleSelection(selection, id, limit - held.length);
      selectionRef.current = next;
      selectionCountRef.current = next.length;
      setNotice(
        next === selection
          ? attachmentFullNotice(limit, m, { allowVideos: request.allowVideos })
          : null,
      );
      updateSelection(() => next);
    },
    beginDragSelect: (anchorIndex, currentIndex) => {
      if (runningRef.current || limit <= 1) return;
      const maxSelectable = limit - heldCountRef.current;
      const update = beginDragSelection(
        photosRef.current,
        selectionRef.current,
        anchorIndex,
        maxSelectable,
        currentIndex,
      );
      if (!update) return;
      dragSessionRef.current = update.session;
      suppressTapUntilRef.current = Number.POSITIVE_INFINITY;
      selectionRef.current = update.selected;
      selectionCountRef.current = update.selected.length;
      setNotice(
        update.hitLimit
          ? attachmentFullNotice(limit, m, { allowVideos: request.allowVideos })
          : null,
      );
      updateSelection(() => update.selected);
    },
    updateDragSelect: (currentIndex) => {
      const active = dragSessionRef.current;
      if (!active || runningRef.current) return;
      const maxSelectable = limit - heldCountRef.current;
      const update = updateDragSelection(photosRef.current, active, currentIndex, maxSelectable);
      dragSessionRef.current = update.session;
      selectionRef.current = update.selected;
      selectionCountRef.current = update.selected.length;
      setNotice(
        update.hitLimit
          ? attachmentFullNotice(limit, m, { allowVideos: request.allowVideos })
          : null,
      );
      updateSelection(() => update.selected);
    },
    endDragSelect: () => {
      if (dragSessionRef.current === null) return;
      dragSessionRef.current = null;
      suppressTapUntilRef.current = Date.now() + 180;
    },
    add: () => {
      dragSessionRef.current = null;
      runTask(
        () => attachItems(selection, []),
        request.allowVideos ? gt`Could not attach media.` : gt`Could not attach photos.`,
      );
    },
    takePhoto: () => {
      if (runningRef.current) return false;
      if (isFullNow()) {
        setNotice(attachmentFullNotice(limit, m, { allowVideos: request.allowVideos }));
        return false;
      }
      if (!keepCapturedInFeed) {
        runTask(
          async () => attachItems(selection, [pickedPhotoToItem(await camera.takePhoto())]),
          gt`The camera didn’t take that photo. Try again.`,
        );
        return true;
      }
      const signal = closingRef.current;
      if (!signal || signal.aborted) return false;

      const id = `capture:${request.id}:${captureSeqRef.current++}`;
      const entry = createCaptureEntry(id);
      const maxSelectable = limit - held.length;
      selectionCountRef.current += 1;
      const nextCaptured = [entry, ...capturedRef.current];
      capturedRef.current = nextCaptured;
      setCaptured(nextCaptured);
      updateSelection((current) => selectCapturedPhoto(current, id, maxSelectable));
      setNotice(null);
      setCaptureCount((count) => count + 1);

      const capturePromise: Promise<PickedPhoto | null> = captureQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (signal.aborted) return null;
          return camera.takePhoto();
        })
        .then(
          (image) => {
            pendingCapturesRef.current.delete(id);
            if (signal.aborted || !image) return null;
            const updated = capturedRef.current.map((item) =>
              item.id === id ? { ...item, image, capturing: false } : item,
            );
            capturedRef.current = updated;
            setCaptured(updated);
            return image;
          },
          () => {
            pendingCapturesRef.current.delete(id);
            if (signal.aborted) return null;
            const filtered = capturedRef.current.filter((item) => item.id !== id);
            capturedRef.current = filtered;
            setCaptured(filtered);
            updateSelection((current) => current.filter((chosenId) => chosenId !== id));
            setNotice(gt`The camera didn’t take that photo. Try again.`);
            return null;
          },
        );
      captureQueueRef.current = capturePromise;
      pendingCapturesRef.current.set(id, capturePromise);
      return true;
    },
    recordVideo: () => {
      if (!request.allowVideos || runningRef.current) return;
      if (isFullNow()) {
        setNotice(attachmentFullNotice(limit, m, { allowVideos: true }));
        return;
      }
      if (selection.length > 0 || held.length > 0) {
        runTask(
          () => attachItems(selection, [], { openVideoRecorderAfterDismiss: true }),
          gt`Could not attach media.`,
        );
        return;
      }
      closeAttachmentSheet(request.id, {
        items: [],
        openSecretAfterDismiss: false,
        openVideoRecorderAfterDismiss: true,
      });
    },
    loadMorePhotos: recents.loadMore,
    scanDocument: () => {
      if (isFullNow()) {
        setNotice(attachmentFullNotice(limit, m, { allowVideos: request.allowVideos }));
        return;
      }
      if (access?.camera === "denied") {
        Dialog.alert(
          gt`Camera access needed`,
          gt`Camera access was denied for this app. Open Settings to enable it.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
          ],
        );
        return;
      }
      runTask(
        async () => {
          const item = await runScannerFlow();
          await whenSystemPickerClosed();
          if (item) await attachItems(selection, [item]);
        },
        gt`The document couldn’t be scanned. Try again.`,
        "scanner",
      );
    },
    chooseFiles: () =>
      runTask(
        async () => {
          const items = await pickDocumentsFromSystem();
          await whenSystemPickerClosed();
          if (items.length > 0) await attachItems(selection, items);
        },
        gt`Could not open the file picker.`,
        "files",
      ),
    openSecret: () => {
      if (!request.allowSecret) return;
      if (selection.length > 0 || held.length > 0) {
        runTask(
          () => attachItems(selection, [], { openSecretAfterDismiss: true }),
          request.allowVideos ? gt`Could not attach media.` : gt`Could not attach photos.`,
        );
        return;
      }
      closeAttachmentSheet(request.id, {
        items: [],
        openSecretAfterDismiss: true,
        openVideoRecorderAfterDismiss: false,
      });
    },
    openLibrary: () =>
      runTask(
        async () => {
          const remaining = Math.max(1, limit - selection.length - held.length);
          const items = await pickLibraryFromSystem(
            request.allowVideos,
            request.multiple,
            remaining,
          );
          await whenSystemPickerClosed();
          if (items.length > 0) await attachItems(selection, items);
        },
        gt`Could not open the photo library.`,
        "library",
      ),
  };
}
