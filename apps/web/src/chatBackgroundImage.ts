import { useSyncExternalStore } from "react";

import {
  CHAT_BACKGROUND_ACCEPT,
  type ChatBackgroundMimeType,
  type ChatBackgroundValidationError,
  isAllowedChatBackgroundMimeType,
  validateChatBackgroundFile,
  verifyChatBackgroundDecodes,
} from "./chatBackgroundImage.logic";

export { CHAT_BACKGROUND_ACCEPT };

const DATABASE_NAME = "t3code:chat-background";
const DATABASE_VERSION = 1;
const STORE_NAME = "images";
const CURRENT_IMAGE_KEY = "current";

interface StoredChatBackgroundRecord {
  readonly mimeType: ChatBackgroundMimeType;
  readonly bytes: ArrayBuffer;
  readonly updatedAt: number;
}

export interface ChatBackgroundImageSnapshot {
  readonly status: "idle" | "loading" | "ready";
  readonly hasImage: boolean;
  readonly objectUrl: string | null;
}

export type SaveChatBackgroundImageResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ChatBackgroundValidationError | "storage-failed" };

const EMPTY_SNAPSHOT: ChatBackgroundImageSnapshot = {
  status: "idle",
  hasImage: false,
  objectUrl: null,
};

let database: Promise<IDBDatabase> | undefined;
let connection: IDBDatabase | undefined;
let snapshot: ChatBackgroundImageSnapshot = EMPTY_SNAPSHOT;
let loadGeneration = 0;
let activeLoad: Promise<void> | null = null;
const listeners = new Set<() => void>();
let removePageHideListener: (() => void) | null = null;

function revokeObjectUrl(url: string | null): void {
  if (url === null) return;
  try {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  } catch {
    // Best-effort cleanup.
  }
}

function createObjectUrl(blob: Blob): string | null {
  try {
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      return URL.createObjectURL(blob);
    }
  } catch {
    return null;
  }
  return null;
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function replaceSnapshot(next: ChatBackgroundImageSnapshot): void {
  const previousUrl = snapshot.objectUrl;
  snapshot = next;
  if (previousUrl !== next.objectUrl) {
    revokeObjectUrl(previousUrl);
  }
  emitChange();
}

function forgetDatabase(db: IDBDatabase): void {
  if (connection !== db) return;
  connection = undefined;
  database = undefined;
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable."));
  }
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    } catch (error) {
      database = undefined;
      reject(error);
      return;
    }
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      const db = request.result;
      db.addEventListener("close", () => forgetDatabase(db));
      db.addEventListener("versionchange", () => {
        forgetDatabase(db);
        db.close();
      });
      connection = db;
      database = Promise.resolve(db);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
    request.addEventListener("blocked", () => {
      reject(new Error("Chat background storage is blocked."));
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
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      forgetDatabase(db);
      if (retry) return withStore(mode, use, false);
    }
    throw error;
  }
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

function isStoredRecord(value: unknown): value is StoredChatBackgroundRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.mimeType === "string" &&
    isAllowedChatBackgroundMimeType(candidate.mimeType) &&
    candidate.bytes instanceof ArrayBuffer &&
    candidate.bytes.byteLength > 0
  );
}

async function readStoredImage(): Promise<StoredChatBackgroundRecord | null> {
  try {
    const raw = await withStore("readonly", (store) => store.get(CURRENT_IMAGE_KEY));
    return isStoredRecord(raw) ? raw : null;
  } catch {
    return null;
  }
}

async function writeStoredImage(record: StoredChatBackgroundRecord): Promise<boolean> {
  try {
    await withStore("readwrite", (store) => store.put(record, CURRENT_IMAGE_KEY));
    return true;
  } catch {
    return false;
  }
}

async function deleteStoredImage(): Promise<void> {
  try {
    await withStore("readwrite", (store) => store.delete(CURRENT_IMAGE_KEY));
  } catch {
    // Graceful degradation when IndexedDB is unavailable.
  }
}

function ensureLoaded(): Promise<void> {
  if (snapshot.status === "ready") return Promise.resolve();
  if (activeLoad !== null) return activeLoad;

  const generation = ++loadGeneration;
  snapshot = { ...snapshot, status: "loading" };
  const loadPromise = (async () => {
    const record = await readStoredImage();
    if (generation !== loadGeneration || listeners.size === 0) return;
    if (record === null) {
      replaceSnapshot({ status: "ready", hasImage: false, objectUrl: null });
      return;
    }
    const url = createObjectUrl(new Blob([record.bytes], { type: record.mimeType }));
    if (generation !== loadGeneration || listeners.size === 0) {
      revokeObjectUrl(url);
      return;
    }
    replaceSnapshot({
      status: "ready",
      hasImage: url !== null,
      objectUrl: url,
    });
  })().finally(() => {
    if (activeLoad === loadPromise) {
      activeLoad = null;
    }
  });
  activeLoad = loadPromise;
  return loadPromise;
}

function releaseActiveResources(): void {
  loadGeneration += 1;
  activeLoad = null;
  const previousUrl = snapshot.objectUrl;
  snapshot = EMPTY_SNAPSHOT;
  revokeObjectUrl(previousUrl);
}

export function getChatBackgroundImageSnapshot(): ChatBackgroundImageSnapshot {
  return snapshot;
}

function getServerChatBackgroundImageSnapshot(): ChatBackgroundImageSnapshot {
  return EMPTY_SNAPSHOT;
}

export function subscribeChatBackgroundImage(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (typeof window !== "undefined") {
      const handlePageHide = () => revokeObjectUrl(snapshot.objectUrl);
      window.addEventListener("pagehide", handlePageHide);
      removePageHideListener = () => {
        window.removeEventListener("pagehide", handlePageHide);
      };
    }
    void ensureLoaded();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      removePageHideListener?.();
      removePageHideListener = null;
      releaseActiveResources();
    }
  };
}

export function useChatBackgroundImage(): ChatBackgroundImageSnapshot {
  return useSyncExternalStore(
    subscribeChatBackgroundImage,
    getChatBackgroundImageSnapshot,
    getServerChatBackgroundImageSnapshot,
  );
}

export async function saveChatBackgroundImage(file: File): Promise<SaveChatBackgroundImageResult> {
  const validationError = validateChatBackgroundFile(file);
  if (validationError !== null) {
    return { ok: false, reason: validationError };
  }

  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    return { ok: false, reason: "decode-failed" };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: "decode-failed" };
  }

  const mimeType = file.type.toLowerCase() as ChatBackgroundMimeType;
  const blob = new Blob([bytes], { type: mimeType });
  const decodes = await verifyChatBackgroundDecodes(blob);
  if (!decodes) {
    return { ok: false, reason: "decode-failed" };
  }

  const saved = await writeStoredImage({
    mimeType,
    bytes,
    updatedAt: Date.now(),
  });
  if (!saved) {
    return { ok: false, reason: "storage-failed" };
  }

  loadGeneration += 1;
  activeLoad = null;
  if (listeners.size === 0) {
    snapshot = EMPTY_SNAPSHOT;
    return { ok: true };
  }
  const objectUrl = createObjectUrl(blob);
  if (objectUrl === null) {
    return { ok: false, reason: "decode-failed" };
  }
  replaceSnapshot({
    status: "ready",
    hasImage: true,
    objectUrl,
  });
  return { ok: true };
}

export async function removeChatBackgroundImage(): Promise<void> {
  loadGeneration += 1;
  activeLoad = null;
  await deleteStoredImage();
  if (listeners.size === 0) {
    releaseActiveResources();
    return;
  }
  replaceSnapshot({
    status: "ready",
    hasImage: false,
    objectUrl: null,
  });
}

export function __resetChatBackgroundImageForTests(): void {
  removePageHideListener?.();
  removePageHideListener = null;
  listeners.clear();
  releaseActiveResources();
  if (connection) {
    try {
      connection.close();
    } catch {
      // Ignore close errors in tests.
    }
  }
  connection = undefined;
  database = undefined;
}
