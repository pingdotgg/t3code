import type {
  CameraAccess,
  CameraPosition,
  CameraState,
  MediaAccess,
  PhotosAccess,
  PickedPhoto,
  RecentPhoto,
} from "@t3tools/client-runtime/attachment-picker";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { type ComponentType, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Platform, type ViewProps } from "react-native";

import {
  createRecentPhotosStore,
  RECENT_PHOTOS_PAGE_SIZE,
  recentsModeFor,
} from "./recentPhotosStore";

const MODULE_NAME = "T3AttachmentPicker";
const PAGE_SIZE = RECENT_PHOTOS_PAGE_SIZE;
const PRELOAD_PAGES = 2;

export interface ScanDocumentOptions {
  readonly maxPages?: number | undefined;
  readonly allowGalleryImport?: boolean | undefined;
  readonly maxDimension?: number | undefined;
  readonly compressionQuality?: number | undefined;
}

export interface ScannedDocument {
  readonly canceled: false;
  readonly uri: string;
  readonly fileName: string;
  readonly mimeType: "application/pdf";
  readonly size: number;
  readonly pageCount: number;
}

export type ScanDocumentResult = ScannedDocument | { readonly canceled: true };

interface RawScanDocumentResult {
  readonly canceled?: boolean | undefined;
  readonly uri?: string | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
  readonly size?: number | null | undefined;
  readonly pageCount?: number | null | undefined;
}

interface AttachmentPickerEvents {
  readonly onLibraryChange: undefined;
  readonly onExportProgress: { readonly request: string; readonly fraction: number };
  readonly onCameraState: CameraState;
}

interface AttachmentPickerNativeModule {
  addListener<Name extends keyof AttachmentPickerEvents>(
    name: Name,
    listener: (event: AttachmentPickerEvents[Name]) => void,
  ): { remove(): void };
  getAccessAsync(): Promise<MediaAccess>;
  requestCameraAccessAsync(): Promise<CameraAccess>;
  requestPhotosAccessAsync?(): Promise<PhotosAccess>;
  presentLimitedLibraryPickerAsync?(): Promise<void>;
  getRecentPhotosAsync?(limit: number, includeVideos?: boolean): Promise<RecentPhoto[]>;
  exportPhotoAsync?(
    id: string,
    request: string,
    maxVideoBytes?: number | null,
  ): Promise<PickedPhoto>;
  cancelExport?(request: string): void;
  startCamera(position: CameraPosition): void;
  stopCamera(): void;
  takePhotoAsync(): Promise<PickedPhoto>;
  whenSystemPickerClosedAsync(): Promise<void>;
  isDocumentScannerSupported?(): boolean;
  isDocumentScannerSupportedAsync?(): Promise<boolean>;
  scanDocumentAsync?(options?: ScanDocumentOptions): Promise<RawScanDocumentResult>;
}

let cachedNative: AttachmentPickerNativeModule | null | undefined;

export function attachmentPickerNative(): AttachmentPickerNativeModule | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  if (cachedNative !== undefined) return cachedNative;
  const loaded = requireOptionalNativeModule<AttachmentPickerNativeModule>(MODULE_NAME);
  if (loaded) cachedNative = loaded;
  return loaded ?? null;
}

export function isAttachmentPickerNativeAvailable(): boolean {
  return attachmentPickerNative() !== null;
}

export function isDocumentScannerSupported(): boolean {
  const native = attachmentPickerNative();
  if (!native || typeof native.scanDocumentAsync !== "function") return false;
  if (typeof native.isDocumentScannerSupported !== "function") return false;
  try {
    return native.isDocumentScannerSupported() === true;
  } catch {
    return false;
  }
}

function resolveNativeView<Props extends object>(
  name: string,
  platforms: readonly string[],
): ComponentType<Props> | null {
  if (!platforms.includes(Platform.OS) || !isAttachmentPickerNativeAvailable()) return null;
  try {
    return requireNativeView<Props>(MODULE_NAME, name);
  } catch {
    return null;
  }
}

export interface PhotoGridDragSelectEvent {
  readonly phase: "began" | "changed" | "ended" | "cancelled";
  readonly anchorIndex: number;
  readonly currentIndex: number;
}

export interface PhotoGridDragProps extends ViewProps {
  readonly dragEnabled: boolean;
  readonly columns: number;
  readonly tileSize: number;
  readonly gap: number;
  readonly leadingCount: number;
  readonly photoCount: number;
  readonly contentInsetLeft: number;
  readonly contentInsetTop: number;
  readonly bottomAutoScrollInset: number;
  readonly onDragSelect?: (event: { readonly nativeEvent: PhotoGridDragSelectEvent }) => void;
}

export const CameraPreview = resolveNativeView<ViewProps>("CameraPreview", ["ios", "android"]);
export const PhotoThumbnail = resolveNativeView<ViewProps & { readonly photoId: string }>(
  "PhotoThumbnail",
  ["ios"],
);
export const SheetDetents = resolveNativeView<ViewProps & { readonly expanded: boolean }>(
  "SheetDetents",
  ["ios"],
);
export const PhotoGridDrag = resolveNativeView<PhotoGridDragProps>("PhotoGridDrag", ["ios"]);

// Lightweight external stores for media access and paged recent photos.
interface MediaAccessSnapshot {
  readonly access: MediaAccess | undefined;
}

let accessSnapshot: MediaAccessSnapshot = { access: undefined };
const accessListeners = new Set<() => void>();

function publishAccess(access: MediaAccess) {
  if (
    accessSnapshot.access?.photos === access.photos &&
    accessSnapshot.access?.camera === access.camera
  ) {
    return;
  }
  accessSnapshot = { access };
  for (const listener of accessListeners) listener();
}

export async function refreshMediaAccess(): Promise<MediaAccess | undefined> {
  const native = attachmentPickerNative();
  if (!native) return undefined;
  const next = await native.getAccessAsync();
  publishAccess(next);
  return next;
}

export async function requestMediaAccess(
  kind: "photos" | "camera",
): Promise<MediaAccess | undefined> {
  const native = attachmentPickerNative();
  if (!native) return undefined;
  const current = accessSnapshot.access ?? (await native.getAccessAsync());
  const next: MediaAccess =
    kind === "photos"
      ? {
          ...current,
          photos: native.requestPhotosAccessAsync
            ? await native.requestPhotosAccessAsync()
            : current.photos,
        }
      : {
          ...current,
          camera: await native.requestCameraAccessAsync(),
        };
  publishAccess(next);
  return next;
}

function subscribeAccess(listener: () => void) {
  accessListeners.add(listener);
  return () => {
    accessListeners.delete(listener);
  };
}

function readAccessSnapshot() {
  return accessSnapshot;
}

export function useMediaAccess(): MediaAccess | undefined {
  const snapshot = useSyncExternalStore(subscribeAccess, readAccessSnapshot, readAccessSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to OS photo/camera permission state on mount and foreground return
  useEffect(() => {
    void refreshMediaAccess().catch(() => undefined);
    let previous = AppState.currentState;
    const sub = AppState.addEventListener("change", (next) => {
      const returned = previous !== "active" && next === "active";
      previous = next;
      if (returned) void refreshMediaAccess().catch(() => undefined);
    });
    return () => sub.remove();
  }, []);
  return snapshot.access;
}

const EMPTY_PHOTOS: readonly RecentPhoto[] = [];

const recentPhotosStore = createRecentPhotosStore(async (limit, includeVideos) => {
  const native = attachmentPickerNative();
  if (!native?.getRecentPhotosAsync) return null;
  return native.getRecentPhotosAsync(limit, includeVideos);
}, PAGE_SIZE);

const subscribeRecentsAll = (listener: () => void) => recentPhotosStore.subscribe("all", listener);
const subscribeRecentsPhotos = (listener: () => void) =>
  recentPhotosStore.subscribe("photos", listener);
const readRecentsAll = () => recentPhotosStore.read("all");
const readRecentsPhotos = () => recentPhotosStore.read("photos");

export async function preloadRecentPhotos(force = false): Promise<boolean> {
  if (Platform.OS !== "ios") return false;
  const native = attachmentPickerNative();
  if (!native?.getRecentPhotosAsync) return false;
  const access = await refreshMediaAccess();
  if (!access || (access.photos !== "all" && access.photos !== "limited")) return false;
  const allSnapshot = recentPhotosStore.read("all");
  const refreshes: Promise<void>[] = [];
  if (force || !allSnapshot.loaded || allSnapshot.limit < PAGE_SIZE * PRELOAD_PAGES) {
    refreshes.push(
      recentPhotosStore.fetchLimit(
        "all",
        Math.max(allSnapshot.limit, PAGE_SIZE * PRELOAD_PAGES),
        false,
      ),
    );
  }
  const photosSnapshot = recentPhotosStore.read("photos");
  if (force && photosSnapshot.loaded) {
    refreshes.push(recentPhotosStore.fetchLimit("photos", photosSnapshot.limit, false));
  }
  await Promise.all(refreshes);
  return true;
}

/**
 * Silently preloads the first 2 pages of recent photos only when access is already granted.
 * Never prompts for permission and only attaches the library observer once access exists.
 */
export function usePreloadRecentPhotos(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to PhotoKit library updates and foreground returns to keep recents warm
  useEffect(() => {
    if (Platform.OS !== "ios") return undefined;
    let cancelled = false;
    let librarySub: { remove(): void } | null = null;

    const detach = () => {
      librarySub?.remove();
      librarySub = null;
    };

    const ensureObserver = () => {
      if (librarySub || cancelled) return;
      const native = attachmentPickerNative();
      if (!native) return;
      librarySub = native.addListener("onLibraryChange", () => {
        void recentPhotosStore
          .fetchLimit("all", recentPhotosStore.read("all").limit, false)
          .catch(() => undefined);
        const photosSnapshot = recentPhotosStore.read("photos");
        if (photosSnapshot.loaded) {
          void recentPhotosStore
            .fetchLimit("photos", photosSnapshot.limit, false)
            .catch(() => undefined);
        }
      });
    };

    const sync = (force: boolean) => {
      void preloadRecentPhotos(force)
        .then((preloaded) => {
          if (cancelled) return;
          if (preloaded) ensureObserver();
          else detach();
        })
        .catch(() => undefined);
    };

    sync(false);
    let previous = AppState.currentState;
    const appSub = AppState.addEventListener("change", (next) => {
      const returned = previous !== "active" && next === "active";
      previous = next;
      if (returned) sync(true);
    });
    return () => {
      cancelled = true;
      appSub.remove();
      detach();
    };
  }, []);
}

export function useRecentPhotos(enabled: boolean, includeVideos = true) {
  const mode = recentsModeFor(includeVideos);
  const snapshot = useSyncExternalStore(
    mode === "all" ? subscribeRecentsAll : subscribeRecentsPhotos,
    mode === "all" ? readRecentsAll : readRecentsPhotos,
    mode === "all" ? readRecentsAll : readRecentsPhotos,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes PhotoKit changes while the attachment sheet grid is visible
  useEffect(() => {
    if (!enabled || Platform.OS !== "ios") return undefined;
    const native = attachmentPickerNative();
    if (!native?.getRecentPhotosAsync) return undefined;
    const currentLimit = recentPhotosStore.read(mode).limit;
    void recentPhotosStore
      .fetchLimit(mode, Math.max(currentLimit, PAGE_SIZE), false)
      .catch(() => undefined);
    const sub = native.addListener("onLibraryChange", () => {
      void recentPhotosStore
        .fetchLimit(mode, recentPhotosStore.read(mode).limit, false)
        .catch(() => undefined);
    });
    return () => sub.remove();
  }, [enabled, mode]);

  const photos = useMemo(
    () => (enabled ? snapshot.photos : EMPTY_PHOTOS),
    [enabled, snapshot.photos],
  );

  return {
    photos,
    loaded: enabled && snapshot.loaded,
    loadMore: () => {
      if (!enabled) return;
      void recentPhotosStore.loadMore(mode).catch(() => undefined);
    },
  };
}

let exportCounter = 1;

export interface OversizedExportFailure {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
}

const TOO_LARGE_ERROR_PATTERN = /T3_ATTACHMENT_TOO_LARGE:(\d+):(.+)/;

function parseOversizedExportFailure(id: string, reason: unknown): OversizedExportFailure | null {
  const message =
    reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  const match = TOO_LARGE_ERROR_PATTERN.exec(message);
  if (!match) return null;
  const sizeBytes = Number(match[1]);
  const name = match[2]?.trim() || "video";
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  return { id, name, sizeBytes };
}

export async function exportPhotos(input: {
  readonly ids: readonly string[];
  readonly maxVideoBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onDownload?: ((fraction: number | null) => void) | undefined;
}): Promise<{
  readonly images: readonly PickedPhoto[];
  readonly failed: readonly string[];
  readonly oversized: readonly OversizedExportFailure[];
}> {
  const native = attachmentPickerNative();
  if (!native?.exportPhotoAsync || input.ids.length === 0) {
    return { images: [], failed: input.ids, oversized: [] };
  }
  const progressByRequest = new Map<string, number>();
  const requestIds = input.ids.map(() => `export-${exportCounter++}`);
  const sub = native.addListener("onExportProgress", ({ request, fraction }) => {
    if (!requestIds.includes(request)) return;
    progressByRequest.set(request, Math.max(0, Math.min(1, fraction)));
    let total = 0;
    for (const value of progressByRequest.values()) total += value;
    input.onDownload?.(total / requestIds.length);
  });
  const onAbort = () => {
    for (const request of requestIds) native.cancelExport?.(request);
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const settled = await Promise.allSettled(
    input.ids.map((id, index) =>
      native.exportPhotoAsync!(id, requestIds[index]!, input.maxVideoBytes ?? null),
    ),
  );
  sub.remove();
  input.signal?.removeEventListener("abort", onAbort);
  input.onDownload?.(null);

  const images: PickedPhoto[] = [];
  const failed: string[] = [];
  const oversized: OversizedExportFailure[] = [];
  settled.forEach((result, index) => {
    const id = input.ids[index]!;
    if (result.status === "fulfilled") {
      images.push({
        ...result.value,
        mediaType: result.value.mediaType === "video" ? "video" : "photo",
        duration: result.value.mediaType === "video" ? (result.value.duration ?? null) : null,
      });
    } else {
      failed.push(id);
      const tooLarge = parseOversizedExportFailure(id, result.reason);
      if (tooLarge) oversized.push(tooLarge);
    }
  });
  return { images, failed, oversized };
}

export async function scanDocument(options?: ScanDocumentOptions): Promise<ScanDocumentResult> {
  const native = attachmentPickerNative();
  if (!native?.scanDocumentAsync) return { canceled: true };
  const raw = await native.scanDocumentAsync(options);
  if (!raw || raw.canceled || typeof raw.uri !== "string" || raw.uri.length === 0) {
    return { canceled: true };
  }
  const fileName =
    typeof raw.fileName === "string" && raw.fileName.length > 0 ? raw.fileName : "scan.pdf";
  const size =
    typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? raw.size : 0;
  const pageCount =
    typeof raw.pageCount === "number" && Number.isFinite(raw.pageCount) && raw.pageCount >= 1
      ? Math.floor(raw.pageCount)
      : 1;
  return {
    canceled: false,
    uri: raw.uri,
    fileName,
    mimeType: "application/pdf",
    size,
    pageCount,
  };
}

export async function chooseMorePhotos(): Promise<void> {
  await attachmentPickerNative()?.presentLimitedLibraryPickerAsync?.();
}

export async function whenSystemPickerClosed(): Promise<void> {
  await attachmentPickerNative()?.whenSystemPickerClosedAsync();
}

const CAMERA_OFF: CameraState = {
  status: "off",
  position: "back",
  canFlip: false,
  reason: null,
};

export interface NativeCameraHandle {
  readonly state: CameraState;
  readonly flip: () => void;
  readonly retry: () => void;
  readonly takePhoto: () => Promise<PickedPhoto>;
}

export function useAttachmentCamera(enabled: boolean): NativeCameraHandle {
  const [state, setState] = useState<CameraState>(CAMERA_OFF);
  const activeState = enabled ? state : CAMERA_OFF;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the native AVCaptureSession/CameraX lifecycle while the sheet camera is active
  useEffect(() => {
    const native = attachmentPickerNative();
    if (!enabled || !native) {
      return undefined;
    }
    const sub = native.addListener("onCameraState", setState);
    native.startCamera("back");
    return () => {
      native.stopCamera();
      sub.remove();
    };
  }, [enabled]);

  return {
    state: activeState,
    flip: () => {
      const native = attachmentPickerNative();
      native?.startCamera(activeState.position === "back" ? "front" : "back");
    },
    retry: () => {
      const native = attachmentPickerNative();
      native?.startCamera(activeState.position);
    },
    takePhoto: async () => {
      const native = attachmentPickerNative();
      if (!native) throw new Error("Attachment camera is unavailable.");
      return native.takePhotoAsync();
    },
  };
}
