import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PastedTextAttachmentSource, SnapShotSource } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { randomUUID } from "../lib/utils";

const DB_NAME = "t3code:thread-outbox";
const DB_VERSION = 1;
const MESSAGES_STORE = "messages";
const BLOBS_STORE = "blobs";
const BROADCAST_CHANNEL_NAME = "t3code:thread-outbox";

export const WebQueuedAttachmentSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["image", "file"]),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  blobKey: Schema.optional(Schema.String),
  uploadedAttachmentId: Schema.optional(Schema.String),
  imageSource: Schema.optional(SnapShotSource),
  fileSource: Schema.optional(PastedTextAttachmentSource),
});
export type WebQueuedAttachment = typeof WebQueuedAttachmentSchema.Type;

export const WebOutboxDeliveryStatusSchema = Schema.Literals(["queued", "sending", "failed"]);
export type WebOutboxDeliveryStatus = typeof WebOutboxDeliveryStatusSchema.Type;

export const WebQueuedWorktreeBootstrapSchema = Schema.Struct({
  existingThread: Schema.Struct({
    projectId: ProjectId,
    title: Schema.String,
  }),
  prepareWorktree: Schema.Struct({
    projectCwd: Schema.String,
    baseBranch: Schema.optional(Schema.String),
    plainProjectBaseBranch: Schema.optional(Schema.String),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String }))),
  }),
  runSetupScript: Schema.optional(Schema.Boolean),
});
export type WebQueuedWorktreeBootstrap = typeof WebQueuedWorktreeBootstrapSchema.Type;

export const WebQueuedThreadMessageSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  /** Monotonic enqueue sequence for clock-skew-safe FIFO delivery order. */
  order: Schema.optional(Schema.Number),
  /** Final outgoing message text (after inline reference formatting). */
  text: Schema.String,
  /** Original composer prompt text for editing. */
  draftText: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(WebQueuedAttachmentSchema),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  compactCommandId: Schema.optional(CommandId),
  compactMessageId: Schema.optional(MessageId),
  freshContext: Schema.optional(Schema.Boolean),
  titleSeed: Schema.String,
  syncBranch: Schema.optional(Schema.String),
  worktreeBootstrap: Schema.optional(WebQueuedWorktreeBootstrapSchema),
  createdAt: IsoDateTime,
  status: WebOutboxDeliveryStatusSchema,
  /** True once a dispatch attempt has started and not yet received a definitive server rejection. */
  dispatchAttempted: Schema.optional(Schema.Boolean),
  /** Epoch ms when the current "sending" claim was acquired (for stale-claim recovery without Web Locks). */
  claimedAt: Schema.optional(Schema.Number),
  failureReason: Schema.optional(Schema.String),
});
export type WebQueuedThreadMessage = typeof WebQueuedThreadMessageSchema.Type;

export interface WebQueuedThreadMessageDraftInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly commandId?: CommandId;
  readonly text: string;
  readonly draftText: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<{
    readonly id: string;
    readonly type: "image" | "file";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly blob?: Blob;
    readonly uploadedAttachmentId?: string;
    readonly imageSource?: SnapShotSource;
    readonly fileSource?: PastedTextAttachmentSource;
  }>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly dispatchMode?: ComposerDispatchMode;
  readonly compactBeforeSend?: boolean;
  readonly freshContext?: boolean;
  readonly titleSeed: string;
  readonly syncBranch?: string;
  readonly worktreeBootstrap?: WebQueuedWorktreeBootstrap;
  readonly createdAt: string;
}

const isWebQueuedThreadMessage = Schema.is(WebQueuedThreadMessageSchema);

export interface WebOutboxStorage {
  readonly loadMessages: () => Promise<ReadonlyArray<WebQueuedThreadMessage>>;
  readonly putMessage: (
    message: WebQueuedThreadMessage,
    blobs?: ReadonlyMap<string, Blob>,
  ) => Promise<WebQueuedThreadMessage>;
  readonly updateMessage: (
    messageId: MessageId,
    updater: (current: WebQueuedThreadMessage) => WebQueuedThreadMessage | null,
  ) => Promise<WebQueuedThreadMessage | null>;
  readonly deleteMessage: (
    messageId: MessageId,
    blobKeys: ReadonlyArray<string>,
    options?: { readonly allowSending?: boolean },
  ) => Promise<boolean>;
  readonly getBlob: (blobKey: string) => Promise<Blob | null>;
  readonly clearEnvironment: (environmentId: EnvironmentId) => Promise<void>;
}

export function createMemoryWebOutboxStorage(): WebOutboxStorage {
  const messages = new Map<MessageId, WebQueuedThreadMessage>();
  const blobs = new Map<string, Blob>();
  return {
    async loadMessages() {
      return [...messages.values()];
    },
    async putMessage(message, newBlobs) {
      let recordToStore = message;
      if (recordToStore.order === undefined) {
        let maxOrder = 0;
        for (const existing of messages.values()) {
          if (existing.order !== undefined && existing.order > maxOrder) maxOrder = existing.order;
        }
        recordToStore = { ...recordToStore, order: maxOrder + 1 };
      }
      messages.set(recordToStore.messageId, recordToStore);
      if (newBlobs) {
        for (const [key, blob] of newBlobs) blobs.set(key, blob);
      }
      return recordToStore;
    },
    async updateMessage(messageId, updater) {
      const current = messages.get(messageId);
      if (!current) return null;
      const next = updater(current);
      if (!next) return null;
      messages.set(messageId, next);
      return next;
    },
    async deleteMessage(messageId, blobKeys, options) {
      const existing = messages.get(messageId);
      if (!existing) return false;
      if (!options?.allowSending && existing.status === "sending") return false;
      messages.delete(messageId);
      for (const key of blobKeys) blobs.delete(key);
      return true;
    },
    async getBlob(blobKey) {
      return blobs.get(blobKey) ?? null;
    },
    async clearEnvironment(environmentId) {
      for (const [id, message] of messages) {
        if (message.environmentId !== environmentId) continue;
        messages.delete(id);
        for (const attachment of message.attachments) {
          if (attachment.blobKey) blobs.delete(attachment.blobKey);
        }
      }
    },
  };
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

function createIndexedDbWebOutboxStorage(): WebOutboxStorage {
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    dbPromise ??= new Promise<IDBDatabase | null>((resolve, reject) => {
      try {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
            db.createObjectStore(MESSAGES_STORE, { keyPath: "messageId" });
          }
          if (!db.objectStoreNames.contains(BLOBS_STORE)) {
            db.createObjectStore(BLOBS_STORE);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          dbPromise = null;
          reject(
            request.error ?? new Error("Offline message queue storage (IndexedDB) is unavailable."),
          );
        };
      } catch (error) {
        dbPromise = null;
        reject(
          error instanceof Error
            ? error
            : new Error("Offline message queue storage (IndexedDB) is unavailable."),
        );
      }
    });
    return dbPromise;
  };

  return {
    async loadMessages() {
      const db = await openDb();
      if (!db) return [];
      const tx = db.transaction(MESSAGES_STORE, "readonly");
      const raw = await idbRequest(tx.objectStore(MESSAGES_STORE).getAll());
      return raw.filter(isWebQueuedThreadMessage);
    },
    async putMessage(message, newBlobs) {
      const db = await openDb();
      if (!db) {
        throw new Error("Offline message queue storage (IndexedDB) is unavailable.");
      }
      const stores =
        newBlobs && newBlobs.size > 0 ? [MESSAGES_STORE, BLOBS_STORE] : [MESSAGES_STORE];
      const tx = db.transaction(stores, "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      // Allocate monotonic FIFO order from the durable store inside the same transaction so
      // concurrent tabs never collide on sequence numbers.
      let recordToStore = message;
      if (recordToStore.order === undefined) {
        const existing = await idbRequest(messageStore.getAll());
        let maxOrder = 0;
        for (const candidate of existing) {
          if (
            isWebQueuedThreadMessage(candidate) &&
            candidate.order !== undefined &&
            candidate.order > maxOrder
          ) {
            maxOrder = candidate.order;
          }
        }
        recordToStore = { ...recordToStore, order: maxOrder + 1 };
      }
      messageStore.put(recordToStore);
      if (newBlobs && newBlobs.size > 0) {
        const blobStore = tx.objectStore(BLOBS_STORE);
        for (const [key, blob] of newBlobs) blobStore.put(blob, key);
      }
      await idbTransactionDone(tx);
      return recordToStore;
    },
    async updateMessage(messageId, updater) {
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction(MESSAGES_STORE, "readwrite");
      const store = tx.objectStore(MESSAGES_STORE);
      const raw = await idbRequest(store.get(messageId));
      if (!isWebQueuedThreadMessage(raw)) {
        await idbTransactionDone(tx);
        return null;
      }
      const next = updater(raw);
      if (!next) {
        await idbTransactionDone(tx);
        return null;
      }
      store.put(next);
      await idbTransactionDone(tx);
      return next;
    },
    async deleteMessage(messageId, blobKeys, options) {
      const db = await openDb();
      if (!db) return false;
      const stores = blobKeys.length > 0 ? [MESSAGES_STORE, BLOBS_STORE] : [MESSAGES_STORE];
      const tx = db.transaction(stores, "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      const raw = await idbRequest(messageStore.get(messageId));
      if (!isWebQueuedThreadMessage(raw)) {
        await idbTransactionDone(tx);
        return false;
      }
      if (!options?.allowSending && raw.status === "sending") {
        await idbTransactionDone(tx);
        return false;
      }
      messageStore.delete(messageId);
      if (blobKeys.length > 0) {
        const blobStore = tx.objectStore(BLOBS_STORE);
        for (const key of blobKeys) blobStore.delete(key);
      }
      await idbTransactionDone(tx);
      return true;
    },
    async getBlob(blobKey) {
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction(BLOBS_STORE, "readonly");
      const result = await idbRequest(tx.objectStore(BLOBS_STORE).get(blobKey));
      return result instanceof Blob ? result : null;
    },
    async clearEnvironment(environmentId) {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE], "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);
      const all = await idbRequest(messageStore.getAll());
      for (const candidate of all) {
        if (!isWebQueuedThreadMessage(candidate) || candidate.environmentId !== environmentId) {
          continue;
        }
        messageStore.delete(candidate.messageId);
        for (const attachment of candidate.attachments) {
          if (attachment.blobKey) blobStore.delete(attachment.blobKey);
        }
      }
      await idbTransactionDone(tx);
    },
  };
}

function compareOutboxOrder(left: WebQueuedThreadMessage, right: WebQueuedThreadMessage): number {
  const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  return left.createdAt.localeCompare(right.createdAt);
}

const EMPTY_THREAD_QUEUE: ReadonlyArray<WebQueuedThreadMessage> = [];
const EMPTY_BY_THREAD: Readonly<Record<string, ReadonlyArray<WebQueuedThreadMessage>>> = {};
const OUTBOX_VERSION_KEY = "t3code:thread-outbox:v";

function groupWebOutboxMessages(
  messages: ReadonlyArray<WebQueuedThreadMessage>,
): Readonly<Record<string, ReadonlyArray<WebQueuedThreadMessage>>> {
  if (messages.length === 0) return EMPTY_BY_THREAD;
  const byThread: Record<string, Array<WebQueuedThreadMessage>> = {};
  for (const message of messages) {
    const key = scopedThreadKey({
      environmentId: message.environmentId,
      threadId: message.threadId,
    });
    (byThread[key] ??= []).push(message);
  }
  for (const list of Object.values(byThread)) {
    if (list.length > 1) list.sort(compareOutboxOrder);
  }
  return byThread;
}

const webOutboxMessagesAtom = Atom.make<ReadonlyArray<WebQueuedThreadMessage>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:messages"),
);

export const webOutboxByThreadKeyAtom = Atom.make((get) =>
  groupWebOutboxMessages(get(webOutboxMessagesAtom)),
).pipe(Atom.keepAlive, Atom.withLabel("web:thread-outbox:by-thread"));

export const webOutboxForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ReadonlyArray<WebQueuedThreadMessage> =>
      get(webOutboxByThreadKeyAtom)[threadKey] ?? EMPTY_THREAD_QUEUE,
  ).pipe(Atom.withLabel(`web:thread-outbox:thread:${threadKey}`)),
);

export const webOutboxPendingCountForEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    let count = 0;
    for (const message of get(webOutboxMessagesAtom)) {
      if (message.environmentId === environmentId && message.status !== "failed") count += 1;
    }
    return count;
  }).pipe(Atom.withLabel(`web:thread-outbox:env-pending-count:${environmentId}`)),
);

export const webOutboxFailedCountForEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    let count = 0;
    for (const message of get(webOutboxMessagesAtom)) {
      if (message.environmentId === environmentId && message.status === "failed") count += 1;
    }
    return count;
  }).pipe(Atom.withLabel(`web:thread-outbox:env-failed-count:${environmentId}`)),
);

/** Messages currently held in-memory (e.g. being edited) so delivery skips them without losing FIFO order. */
export const webOutboxHeldIdsAtom = Atom.make<Readonly<Partial<Record<MessageId, true>>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:held"),
);

/** Tracks synchronous in-flight enqueues per thread so an online send never races ahead of an IndexedDB write. */
const pendingEnqueuesByThread = new Map<string, number>();

let activeStorage: WebOutboxStorage = createIndexedDbWebOutboxStorage();
let loadPromise: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
let broadcastChannel: BroadcastChannel | null = null;
let syncedStorageVersion: string | null = null;
const tabId = randomUUID();

function readStorageVersion(): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(OUTBOX_VERSION_KEY) : null;
  } catch {
    return null;
  }
}

function bumpStorageVersion(): void {
  const next = `${Date.now()}:${randomUUID()}`;
  syncedStorageVersion = next;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(OUTBOX_VERSION_KEY, next);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function sameOutboxSnapshot(
  left: ReadonlyArray<WebQueuedThreadMessage>,
  right: ReadonlyArray<WebQueuedThreadMessage>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.messageId !== b.messageId ||
      a.status !== b.status ||
      a.order !== b.order ||
      a.draftText !== b.draftText ||
      a.failureReason !== b.failureReason ||
      a.claimedAt !== b.claimedAt
    ) {
      return false;
    }
  }
  return true;
}

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = mutationQueue.then(work, work);
  mutationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function notifyOtherTabs(): void {
  bumpStorageVersion();
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes 1 argument
    broadcastChannel?.postMessage({ sender: tabId, type: "changed" });
  } catch {
    // Ignore closed/unsupported channels.
  }
}

function setMessages(messages: ReadonlyArray<WebQueuedThreadMessage>): void {
  if (sameOutboxSnapshot(appAtomRegistry.get(webOutboxMessagesAtom), messages)) return;
  appAtomRegistry.set(webOutboxMessagesAtom, messages);
}

function readWebOutboxMessages(): ReadonlyArray<WebQueuedThreadMessage> {
  return appAtomRegistry.get(webOutboxMessagesAtom);
}

export function hasWebOutboxBacklog(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  const threadKey = scopedThreadKey({ environmentId, threadId });
  if ((pendingEnqueuesByThread.get(threadKey) ?? 0) > 0) return true;
  return (appAtomRegistry.get(webOutboxByThreadKeyAtom)[threadKey]?.length ?? 0) > 0;
}

export function loadWebThreadOutbox(): Promise<void> {
  if (loadPromise !== null) return loadPromise;
  if (broadcastChannel === null && typeof BroadcastChannel !== "undefined") {
    try {
      broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.onmessage = (event) => {
        if (event.data?.sender === tabId) return;
        void reloadWebThreadOutbox();
      };
    } catch {
      broadcastChannel = null;
    }
  }
  loadPromise = serialize(async () => {
    const version = readStorageVersion();
    const loaded = await activeStorage.loadMessages();
    const hasWebLocks = typeof navigator !== "undefined" && Boolean(navigator.locks?.request);
    // Reset stale "sending" status left behind by a previous tab crash/reload. When Web Locks are
    // unavailable, also persist the reset so the next claim does not stall on a durable "sending" row.
    const normalized = await Promise.all(
      loaded.map(async (message) => {
        if (message.status !== "sending") return message;
        if (!hasWebLocks) {
          const recovered = await activeStorage.updateMessage(message.messageId, (current) =>
            current.status === "sending"
              ? { ...current, status: "queued" as const, claimedAt: undefined }
              : null,
          );
          if (recovered) return recovered;
        }
        return { ...message, status: "queued" as const };
      }),
    );
    syncedStorageVersion = version;
    setMessages(normalized);
  }).catch((error: unknown) => {
    loadPromise = null;
    throw error;
  });
  return loadPromise;
}

export function reloadWebThreadOutbox(): Promise<void> {
  return serialize(async () => {
    const version = readStorageVersion();
    const loaded = await activeStorage.loadMessages();
    syncedStorageVersion = version;
    setMessages(loaded);
  });
}

/** Fast-path cross-tab sync: 0 IndexedDB reads when already hydrated and no other tab wrote. */
export async function ensureWebOutboxSynced(): Promise<void> {
  await loadWebThreadOutbox();
  if (readStorageVersion() !== syncedStorageVersion) {
    await reloadWebThreadOutbox();
  }
}

export async function enqueueWebOutboxMessage(
  input: WebQueuedThreadMessageDraftInput,
): Promise<WebQueuedThreadMessage> {
  const threadKey = scopedThreadKey({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  pendingEnqueuesByThread.set(threadKey, (pendingEnqueuesByThread.get(threadKey) ?? 0) + 1);
  try {
    await loadWebThreadOutbox();
    const blobs = new Map<string, Blob>();
    const attachments: Array<WebQueuedAttachment> = input.attachments.map((attachment) => {
      const blobKey = attachment.blob ? `${input.messageId}:${attachment.id}` : undefined;
      if (blobKey && attachment.blob) blobs.set(blobKey, attachment.blob);
      return {
        id: attachment.id,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        ...(blobKey ? { blobKey } : {}),
        ...(attachment.uploadedAttachmentId
          ? { uploadedAttachmentId: attachment.uploadedAttachmentId }
          : {}),
        ...(attachment.imageSource ? { imageSource: attachment.imageSource } : {}),
        ...(attachment.fileSource ? { fileSource: attachment.fileSource } : {}),
      };
    });
    const message = await serialize(async () => {
      const nextMessage: WebQueuedThreadMessage = {
        environmentId: input.environmentId,
        threadId: input.threadId,
        messageId: input.messageId,
        commandId: input.commandId ?? CommandId.make(randomUUID()),
        text: input.text,
        draftText: input.draftText,
        ...(input.context ? { context: input.context } : {}),
        attachments,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        ...(input.dispatchMode ? { dispatchMode: input.dispatchMode } : {}),
        ...(input.compactBeforeSend
          ? {
              compactBeforeSend: true,
              compactCommandId: CommandId.make(randomUUID()),
              compactMessageId: MessageId.make(randomUUID()),
            }
          : {}),
        ...(input.freshContext ? { freshContext: true } : {}),
        titleSeed: input.titleSeed,
        ...(input.syncBranch ? { syncBranch: input.syncBranch } : {}),
        ...(input.worktreeBootstrap ? { worktreeBootstrap: input.worktreeBootstrap } : {}),
        createdAt: input.createdAt,
        status: "queued",
      };
      const committed = await activeStorage.putMessage(nextMessage, blobs);
      const current = readWebOutboxMessages();
      setMessages([
        ...current.filter((entry) => entry.messageId !== committed.messageId),
        committed,
      ]);
      notifyOtherTabs();
      return committed;
    });
    return message;
  } finally {
    const remaining = (pendingEnqueuesByThread.get(threadKey) ?? 1) - 1;
    if (remaining <= 0) pendingEnqueuesByThread.delete(threadKey);
    else pendingEnqueuesByThread.set(threadKey, remaining);
  }
}

export function updateWebOutboxMessage(
  messageId: MessageId,
  updater: (current: WebQueuedThreadMessage) => WebQueuedThreadMessage | null,
): Promise<WebQueuedThreadMessage | null> {
  return serialize(async () => {
    const next = await activeStorage.updateMessage(messageId, updater);
    if (!next) {
      // If another tab removed the row, refresh our in-memory snapshot so it doesn't linger.
      const loaded = await activeStorage.loadMessages();
      setMessages(loaded);
      return null;
    }
    const current = readWebOutboxMessages();
    const exists = current.some((entry) => entry.messageId === messageId);
    setMessages(
      exists
        ? current.map((entry) => (entry.messageId === messageId ? next : entry))
        : [...current, next],
    );
    notifyOtherTabs();
    return next;
  });
}

export function removeWebOutboxMessage(
  messageId: MessageId,
  options?: { readonly allowSending?: boolean },
): Promise<boolean> {
  return serialize(async () => {
    const existing = readWebOutboxMessages().find((entry) => entry.messageId === messageId);
    if (!existing) return false;
    const blobKeys = existing.attachments.flatMap((attachment) =>
      attachment.blobKey ? [attachment.blobKey] : [],
    );
    const deleted = await activeStorage.deleteMessage(messageId, blobKeys, options);
    if (!deleted) {
      const loaded = await activeStorage.loadMessages();
      setMessages(loaded);
      return false;
    }
    setMessages(readWebOutboxMessages().filter((entry) => entry.messageId !== messageId));
    notifyOtherTabs();
    return true;
  });
}

export function retryWebOutboxMessage(
  messageId: MessageId,
): Promise<WebQueuedThreadMessage | null> {
  return updateWebOutboxMessage(messageId, (current) => {
    if (current.status !== "failed") return null;
    return {
      ...current,
      commandId: CommandId.make(randomUUID()),
      ...(current.compactBeforeSend
        ? {
            compactCommandId: CommandId.make(randomUUID()),
            compactMessageId: MessageId.make(randomUUID()),
          }
        : {}),
      status: "queued",
      dispatchAttempted: undefined,
      claimedAt: undefined,
      failureReason: undefined,
    };
  });
}

export type SaveEditedWebOutboxResult =
  | { readonly _tag: "saved"; readonly message: WebQueuedThreadMessage }
  | { readonly _tag: "sending" }
  | { readonly _tag: "removed" };

export async function saveEditedWebOutboxMessage(
  messageId: MessageId,
  update: { readonly text: string; readonly draftText: string },
): Promise<SaveEditedWebOutboxResult> {
  let conflict: "sending" | "removed" = "removed";
  const saved = await updateWebOutboxMessage(messageId, (current) => {
    if (
      current.status === "sending" ||
      (current.status === "queued" && current.dispatchAttempted === true)
    ) {
      conflict = "sending";
      return null;
    }
    return {
      ...current,
      text: update.text,
      draftText: update.draftText,
      ...(current.status === "failed"
        ? {
            commandId: CommandId.make(randomUUID()),
            ...(current.compactBeforeSend
              ? {
                  compactCommandId: CommandId.make(randomUUID()),
                  compactMessageId: MessageId.make(randomUUID()),
                }
              : {}),
            dispatchAttempted: undefined,
          }
        : {}),
      status: "queued",
      claimedAt: undefined,
      failureReason: undefined,
    };
  });
  if (saved !== null) return { _tag: "saved", message: saved };
  return { _tag: conflict };
}

export function holdWebOutboxMessage(messageId: MessageId, threadKey?: string): () => void {
  const current = appAtomRegistry.get(webOutboxHeldIdsAtom);
  appAtomRegistry.set(webOutboxHeldIdsAtom, { ...current, [messageId]: true });
  let releaseCrossTabLock: (() => void) | null = null;
  let released = false;
  const controller = new AbortController();
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (threadKey && locks?.request) {
    void locks
      .request(`t3code:outbox:${threadKey}`, { signal: controller.signal }, (lock) => {
        if (!lock || released) return;
        return new Promise<void>((resolve) => {
          releaseCrossTabLock = resolve;
        });
      })
      .catch(() => undefined);
  }
  return () => {
    released = true;
    controller.abort();
    releaseCrossTabLock?.();
    releaseCrossTabLock = null;
    const latest = appAtomRegistry.get(webOutboxHeldIdsAtom);
    if (!(messageId in latest)) return;
    const { [messageId]: _removed, ...rest } = latest;
    appAtomRegistry.set(webOutboxHeldIdsAtom, rest);
  };
}

export function readWebOutboxBlob(blobKey: string): Promise<Blob | null> {
  return activeStorage.getBlob(blobKey);
}

export function clearWebThreadOutboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  return serialize(async () => {
    await activeStorage.clearEnvironment(environmentId);
    setMessages(readWebOutboxMessages().filter((entry) => entry.environmentId !== environmentId));
    notifyOtherTabs();
  });
}

/** Test-only hook to swap storage and reset singleton state between tests. */
export function resetWebThreadOutboxForTest(storage: WebOutboxStorage): void {
  activeStorage = storage;
  loadPromise = null;
  mutationQueue = Promise.resolve();
  pendingEnqueuesByThread.clear();
  syncedStorageVersion = null;
  appAtomRegistry.set(webOutboxMessagesAtom, []);
  appAtomRegistry.set(webOutboxHeldIdsAtom, {});
}
