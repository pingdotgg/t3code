import * as Schema from "effect/Schema";
import { randomUUID } from "~/lib/utils";
import { useEffect, useSyncExternalStore } from "react";

const ALLOWED_WALLPAPER_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
]);

export const WALLPAPER_FILE_ACCEPT = [...ALLOWED_WALLPAPER_MIME_TYPES].join(",");
export const MAX_WALLPAPER_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_WALLPAPER_DIMENSION = 2560;

const DATABASE_NAME = "t3code:chat-wallpaper";
const DATABASE_VERSION = 1;
const STORE_NAME = "wallpapers";
const CURRENT_KEY = "current";

class ChatWallpaperError extends Schema.TaggedError<ChatWallpaperError>()("ChatWallpaperError", {
  code: Schema.Literals([
    "unsupported-type",
    "file-too-large",
    "decode-failed",
    "storage-unavailable",
  ]),
}) {}
export const isChatWallpaperError = Schema.is(ChatWallpaperError);
export type ChatWallpaperErrorCode = ChatWallpaperError["code"];

export interface ChatWallpaperSnapshot {
  readonly id: string | null;
  readonly objectUrl: string | null;
  readonly name: string | null;
  readonly width: number;
  readonly height: number;
}

interface StoredWallpaperRecord {
  readonly id: string;
  readonly blob: Blob;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

const EMPTY_SNAPSHOT: ChatWallpaperSnapshot = {
  id: null,
  objectUrl: null,
  name: null,
  width: 0,
  height: 0,
};

let snapshot = EMPTY_SNAPSHOT;

const listeners = new Set<() => void>();
let database: Promise<IDBDatabase> | undefined;
let connection: IDBDatabase | undefined;
let mutationGeneration = 0;
let loadingForId: string | null = null;

function emitSnapshot(next: ChatWallpaperSnapshot): void {
  const prevUrl = snapshot.objectUrl;
  snapshot = next;
  if (prevUrl && prevUrl !== next.objectUrl && typeof URL !== "undefined") {
    URL.revokeObjectURL(prevUrl);
  }
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ChatWallpaperSnapshot {
  return snapshot;
}

function getServerSnapshot(): ChatWallpaperSnapshot {
  return EMPTY_SNAPSHOT;
}

function forget(db: IDBDatabase): void {
  if (connection !== db) return;
  connection = undefined;
  database = undefined;
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new ChatWallpaperError({ code: "storage-unavailable" }));
  }
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      db.addEventListener("close", () => forget(db));
      db.addEventListener("versionchange", () => {
        forget(db);
        db.close();
      });
      connection = db;
      database = Promise.resolve(db);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error ?? new Error("Failed to open wallpaper database."));
    });
    request.addEventListener("blocked", () => {
      database = undefined;
      reject(new ChatWallpaperError({ code: "storage-unavailable" }));
    });
  }));
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
  retry = true,
): Promise<A | undefined> {
  const db = await openDatabase();
  let transaction: IDBTransaction;
  try {
    transaction = db.transaction(STORE_NAME, mode);
  } catch (error) {
    // Browsers can close an IDB connection without firing a close event.
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      forget(db);
      if (retry) return withStore(mode, use, false);
    }
    throw error;
  }
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

export function validateWallpaperFile(file: {
  readonly type: string;
  readonly size: number;
}): ChatWallpaperErrorCode | null {
  const mime = file.type.trim().toLowerCase();
  if (!ALLOWED_WALLPAPER_MIME_TYPES.has(mime)) {
    return "unsupported-type";
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return "decode-failed";
  }
  if (file.size > MAX_WALLPAPER_FILE_BYTES) {
    return "file-too-large";
  }
  return null;
}

export function computeWallpaperTargetSize(
  width: number,
  height: number,
  maxDimension = MAX_WALLPAPER_DIMENSION,
): { readonly width: number; readonly height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 1, height: 1 };
  }
  const safeMax = Math.max(1, Math.floor(maxDimension));
  if (width <= safeMax && height <= safeMax) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const scale = safeMax / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function decodeRasterViaImageElement(file: File): Promise<{
  readonly source: HTMLImageElement;
  readonly width: number;
  readonly height: number;
  readonly release: () => void;
}> {
  const tempUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new ChatWallpaperError({ code: "decode-failed" }));
      el.src = tempUrl;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => URL.revokeObjectURL(tempUrl),
    };
  } catch (error) {
    URL.revokeObjectURL(tempUrl);
    throw error;
  }
}

async function prepareWallpaperRecord(file: File): Promise<StoredWallpaperRecord> {
  const validationError = validateWallpaperFile(file);
  if (validationError) {
    throw new ChatWallpaperError({ code: validationError });
  }
  if (typeof document === "undefined") {
    throw new ChatWallpaperError({ code: "decode-failed" });
  }

  let width = 0;
  let height = 0;
  let drawSource: CanvasImageSource;
  let releaseSource: () => void;

  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new ChatWallpaperError({ code: "decode-failed" });
    }
    width = bitmap.width;
    height = bitmap.height;
    drawSource = bitmap;
    releaseSource = () => bitmap.close();
  } else {
    const decoded = await decodeRasterViaImageElement(file);
    width = decoded.width;
    height = decoded.height;
    drawSource = decoded.source;
    releaseSource = decoded.release;
  }

  try {
    const target = computeWallpaperTargetSize(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new ChatWallpaperError({ code: "decode-failed" });
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(drawSource, 0, 0, target.width, target.height);

    // Re-encoding strips EXIF metadata, freezes animated GIFs to 0fps, and bounds GPU memory.
    const encoded =
      (await canvasToBlob(canvas, "image/webp", 0.88)) ??
      (await canvasToBlob(canvas, "image/jpeg", 0.9));
    if (!encoded) {
      throw new ChatWallpaperError({ code: "decode-failed" });
    }

    return {
      id: randomUUID(),
      blob: encoded,
      name: file.name.trim().slice(0, 120),
      width: target.width,
      height: target.height,
    };
  } finally {
    releaseSource();
  }
}

function displayWallpaper({ id, blob, name, width, height }: StoredWallpaperRecord) {
  emitSnapshot({ id, objectUrl: URL.createObjectURL(blob), name, width, height });
}

export async function saveChatWallpaper(file: File) {
  const gen = ++mutationGeneration;
  const record = await prepareWallpaperRecord(file);
  // A reset or a later drop can supersede the selection while the image decodes.
  if (gen !== mutationGeneration) return null;

  let persisted = true;
  try {
    await withStore("readwrite", (store) => store.put(record, CURRENT_KEY));
  } catch {
    persisted = false;
  }

  if (gen !== mutationGeneration) return null;
  loadingForId = null;
  displayWallpaper(record);
  return { id: record.id, persisted };
}

export async function clearChatWallpaper(): Promise<void> {
  mutationGeneration += 1;
  loadingForId = null;
  emitSnapshot(EMPTY_SNAPSHOT);
  try {
    await withStore("readwrite", (store) => store.delete(CURRENT_KEY));
  } catch {
    // The session-only fallback has no writable database.
  }
}

async function ensureChatWallpaperLoaded(expectedId: string) {
  if (loadingForId === expectedId) return;
  loadingForId = null;
  if (snapshot.id === (expectedId || null)) return;
  if (!expectedId) {
    emitSnapshot(EMPTY_SNAPSHOT);
    return;
  }

  loadingForId = expectedId;
  const record = await withStore<StoredWallpaperRecord | undefined>("readonly", (store) =>
    store.get(CURRENT_KEY),
  ).catch(() => undefined);
  if (loadingForId !== expectedId) return;
  loadingForId = null;
  if (record?.id === expectedId && record.blob instanceof Blob) {
    displayWallpaper(record);
  } else {
    emitSnapshot(EMPTY_SNAPSHOT);
  }
}

export function useChatWallpaper(wallpaperId: string): ChatWallpaperSnapshot {
  const current = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the persisted wallpaper blob from IndexedDB when wallpaperId changes across tabs or reloads.
  useEffect(() => {
    void ensureChatWallpaperLoaded(wallpaperId);
  }, [wallpaperId]);

  return current.id === wallpaperId ? current : EMPTY_SNAPSHOT;
}
