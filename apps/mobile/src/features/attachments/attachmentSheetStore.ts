import { isAttachmentPickerNativeAvailable } from "../../native/attachmentPicker";

export interface PickedSheetItem {
  readonly kind: "photo" | "video" | "document";
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** Temporary files exported/captured by the sheet should be deleted after persistence. */
  readonly cleanupTemporary?: boolean | undefined;
  /** Copies staged inside Expo's ImagePicker/DocumentPicker cache should be deleted after persistence. */
  readonly cleanupPickerCache?: boolean | undefined;
}

export interface AttachmentSheetResult {
  readonly items: readonly PickedSheetItem[];
  /** True when the user tapped the Row-1 Secret tile; caller opens ComposerAddSecretSheet after dismiss. */
  readonly openSecretAfterDismiss: boolean;
  /** True when the user tapped Video in Full Camera; caller opens ComposerCamera after dismiss. */
  readonly openVideoRecorderAfterDismiss?: boolean | undefined;
}

export interface AttachmentSheetRequest {
  readonly id: number;
  readonly multiple: boolean;
  readonly maxFiles: number;
  readonly allowFiles: boolean;
  readonly allowVideos: boolean;
  readonly allowSecret: boolean;
  readonly maxVideoBytes?: number | undefined;
}

interface PendingSheet {
  readonly request: AttachmentSheetRequest;
  readonly resolve: (result: AttachmentSheetResult) => void;
}

export interface AttachmentSheetSnapshot {
  readonly request: AttachmentSheetRequest | null;
  readonly shown: AttachmentSheetRequest | null;
}

const EMPTY_RESULT: AttachmentSheetResult = {
  items: [],
  openSecretAfterDismiss: false,
  openVideoRecorderAfterDismiss: false,
};

let hostCount = 0;
let nextRequestId = 1;
let pending: PendingSheet | null = null;
let shownRequest: AttachmentSheetRequest | null = null;
let snapshot: AttachmentSheetSnapshot = { request: null, shown: null };
let dismissWaiters: Array<() => void> = [];
const listeners = new Set<() => void>();

function notify() {
  const nextRequest = pending?.request ?? null;
  if (snapshot.request !== nextRequest || snapshot.shown !== shownRequest) {
    snapshot = { request: nextRequest, shown: shownRequest };
  }
  for (const listener of listeners) listener();
}

export function notifyAttachmentSheetDismissed(): void {
  if (pending !== null) {
    closeAttachmentSheet(pending.request.id, EMPTY_RESULT);
  }
  if (shownRequest !== null) {
    shownRequest = null;
    notify();
  }
  const waiters = dismissWaiters;
  dismissWaiters = [];
  for (const resolve of waiters) resolve();
}

/** Resolves once the modal sheet finishes sliding away (or after a short fallback timeout). */
export function waitForAttachmentSheetDismissed(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 450);
    dismissWaiters.push(finish);
  });
}

export function registerAttachmentSheetHost(): () => void {
  hostCount += 1;
  notify();
  return () => {
    hostCount -= 1;
    if (hostCount === 0 && pending) {
      closeAttachmentSheet(pending.request.id, EMPTY_RESULT);
    } else {
      notify();
    }
  };
}

export function isAttachmentSheetAvailable(): boolean {
  return hostCount > 0 && isAttachmentPickerNativeAvailable();
}

export function subscribeAttachmentSheet(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readAttachmentSheetRequest(): AttachmentSheetRequest | null {
  return pending?.request ?? null;
}

export function readAttachmentSheetSnapshot(): AttachmentSheetSnapshot {
  return snapshot;
}

export function openAttachmentSheet(
  request: Omit<AttachmentSheetRequest, "id">,
): Promise<AttachmentSheetResult> {
  if (pending || !isAttachmentSheetAvailable()) return Promise.resolve(EMPTY_RESULT);
  return new Promise((resolve) => {
    const created: AttachmentSheetRequest = { ...request, id: nextRequestId++ };
    pending = {
      request: created,
      resolve,
    };
    shownRequest = created;
    notify();
  });
}

export function closeAttachmentSheet(
  id: number,
  result: AttachmentSheetResult = EMPTY_RESULT,
): void {
  if (pending?.request.id !== id) return;
  const { resolve } = pending;
  pending = null;
  notify();
  resolve(result);
}
