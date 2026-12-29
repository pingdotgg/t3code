import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  canEditOutboxMessage,
  groupOutboxMessagesByThread,
} from "@t3tools/client-runtime/state/thread-outbox";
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

import { DraftId } from "../composerDraftStore";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

const DB_NAME = "t3code:thread-outbox";
const DB_VERSION = 1;
const MESSAGES_STORE = "messages";
const BLOBS_STORE = "blobs";
const META_STORE = "meta";
const ENV_INDEX = "by_environment";
const ORDER_INDEX = "by_order";
const NEXT_ORDER_META_KEY = "nextOrder";
const BROADCAST_CHANNEL_NAME = "t3code:thread-outbox";
const OUTBOX_STATE_KEY = "t3code:thread-outbox:state";
const OUTBOX_PENDING_CLEARS_KEY = "t3code:thread-outbox:pending-clears:v1";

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
  /** Per-attempt ownership token so an expired non-Web-Lock owner cannot overwrite a reclaimed row. */
  claimToken: Schema.optional(Schema.String),
  /** Monotonic edit revision for cross-tab CAS safety. */
  revision: Schema.optional(Schema.Number),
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
  readonly compactCommandId?: CommandId;
  readonly compactMessageId?: MessageId;
  readonly freshContext?: boolean;
  readonly titleSeed: string;
  readonly syncBranch?: string;
  readonly worktreeBootstrap?: WebQueuedWorktreeBootstrap;
  readonly dispatchAttempted?: boolean;
  /** Optional clear epoch captured before async attachment recovery so removal invalidates the send. */
  readonly expectedClearEpoch?: number;
  readonly createdAt: string;
}

const isWebQueuedThreadMessage = Schema.is(WebQueuedThreadMessageSchema);

export interface DeleteWebOutboxResult {
  readonly deleted: boolean;
  /** Next queued message in the same thread if it inherited `worktreeBootstrap`. */
  readonly transferredBootstrapTo?: WebQueuedThreadMessage;
}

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
    options?: {
      readonly allowSending?: boolean;
      readonly expectedClaimToken?: string;
      readonly preserveWorktreeBootstrap?: boolean;
    },
  ) => Promise<DeleteWebOutboxResult>;
  readonly getBlob: (blobKey: string) => Promise<Blob | null>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
    options?: { readonly shouldStillClear?: () => boolean },
  ) => Promise<void>;
}

export function createMemoryWebOutboxStorage(): WebOutboxStorage {
  const messages = new Map<MessageId, WebQueuedThreadMessage>();
  const blobs = new Map<string, Blob>();
  let nextOrder = 0;

  return {
    async loadMessages() {
      return [...messages.values()];
    },
    async putMessage(message, newBlobs) {
      const existing = messages.get(message.messageId);
      if (existing) {
        const nextBlobKeys = new Set(
          message.attachments.flatMap((attachment) =>
            attachment.blobKey ? [attachment.blobKey] : [],
          ),
        );
        for (const attachment of existing.attachments) {
          if (attachment.blobKey && !nextBlobKeys.has(attachment.blobKey)) {
            blobs.delete(attachment.blobKey);
          }
        }
      }
      let recordToStore = message;
      if (recordToStore.order === undefined) {
        nextOrder += 1;
        recordToStore = { ...recordToStore, order: nextOrder };
      } else if (recordToStore.order > nextOrder) {
        nextOrder = recordToStore.order;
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
    async deleteMessage(messageId, options) {
      const existing = messages.get(messageId);
      if (!existing) return { deleted: false };
      if (!options?.allowSending && existing.status === "sending") return { deleted: false };
      if (
        options?.expectedClaimToken !== undefined &&
        existing.claimToken !== options.expectedClaimToken
      ) {
        return { deleted: false };
      }
      messages.delete(messageId);
      for (const attachment of existing.attachments) {
        if (attachment.blobKey) blobs.delete(attachment.blobKey);
      }
      let transferredBootstrapTo: WebQueuedThreadMessage | undefined;
      if (options?.preserveWorktreeBootstrap && existing.worktreeBootstrap !== undefined) {
        const siblings = [...messages.values()]
          .filter(
            (candidate) =>
              candidate.environmentId === existing.environmentId &&
              candidate.threadId === existing.threadId,
          )
          .toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0));
        const successor = siblings[0];
        if (successor && successor.worktreeBootstrap === undefined) {
          transferredBootstrapTo = {
            ...successor,
            worktreeBootstrap: existing.worktreeBootstrap,
          };
          messages.set(successor.messageId, transferredBootstrapTo);
        }
      }
      return {
        deleted: true,
        ...(transferredBootstrapTo ? { transferredBootstrapTo } : {}),
      };
    },
    async getBlob(blobKey) {
      return blobs.get(blobKey) ?? null;
    },
    async clearEnvironment(environmentId, options) {
      if (options?.shouldStillClear && !options.shouldStillClear()) return;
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
          const messageStore = db.objectStoreNames.contains(MESSAGES_STORE)
            ? request.transaction!.objectStore(MESSAGES_STORE)
            : db.createObjectStore(MESSAGES_STORE, { keyPath: "messageId" });
          if (!messageStore.indexNames.contains(ENV_INDEX)) {
            messageStore.createIndex(ENV_INDEX, "environmentId", { unique: false });
          }
          if (!messageStore.indexNames.contains(ORDER_INDEX)) {
            messageStore.createIndex(ORDER_INDEX, "order", { unique: false });
          }
          if (!db.objectStoreNames.contains(BLOBS_STORE)) {
            db.createObjectStore(BLOBS_STORE);
          }
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          db.onclose = () => {
            dbPromise = null;
          };
          resolve(db);
        };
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
      const store = tx.objectStore(MESSAGES_STORE);
      const count = await idbRequest(store.count());
      if (count === 0) return [];
      const raw = await idbRequest(store.getAll());
      return raw.filter(isWebQueuedThreadMessage);
    },
    async putMessage(message, newBlobs) {
      const db = await openDb();
      if (!db) {
        throw new Error("Offline message queue storage (IndexedDB) is unavailable.");
      }
      const hasMeta = db.objectStoreNames.contains(META_STORE);
      const stores = [MESSAGES_STORE, BLOBS_STORE, ...(hasMeta ? [META_STORE] : [])];
      const tx = db.transaction(stores, "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);

      const previousRaw = await idbRequest(messageStore.get(message.messageId));
      if (isWebQueuedThreadMessage(previousRaw)) {
        const nextBlobKeys = new Set(
          message.attachments.flatMap((attachment) =>
            attachment.blobKey ? [attachment.blobKey] : [],
          ),
        );
        for (const attachment of previousRaw.attachments) {
          if (attachment.blobKey && !nextBlobKeys.has(attachment.blobKey)) {
            blobStore.delete(attachment.blobKey);
          }
        }
      }

      let recordToStore = message;
      if (recordToStore.order === undefined) {
        // O(1) atomic monotonic sequence allocation via meta counter (falling back to B-tree cursor).
        let maxOrder = 0;
        const metaStore = hasMeta ? tx.objectStore(META_STORE) : null;
        const savedOrder = metaStore ? await idbRequest(metaStore.get(NEXT_ORDER_META_KEY)) : null;
        if (typeof savedOrder === "number" && Number.isFinite(savedOrder) && savedOrder > 0) {
          maxOrder = savedOrder;
        } else if (messageStore.indexNames.contains(ORDER_INDEX)) {
          const cursor = await idbRequest(messageStore.index(ORDER_INDEX).openCursor(null, "prev"));
          if (cursor && typeof cursor.key === "number" && Number.isFinite(cursor.key)) {
            maxOrder = cursor.key;
          }
        } else {
          const existing = await idbRequest(messageStore.getAll());
          for (const candidate of existing) {
            if (
              isWebQueuedThreadMessage(candidate) &&
              candidate.order !== undefined &&
              candidate.order > maxOrder
            ) {
              maxOrder = candidate.order;
            }
          }
        }
        const allocated = maxOrder + 1;
        recordToStore = { ...recordToStore, order: allocated };
        metaStore?.put(allocated, NEXT_ORDER_META_KEY);
      } else if (hasMeta) {
        const metaStore = tx.objectStore(META_STORE);
        const savedOrder = await idbRequest(metaStore.get(NEXT_ORDER_META_KEY));
        if (typeof savedOrder !== "number" || recordToStore.order > savedOrder) {
          metaStore.put(recordToStore.order, NEXT_ORDER_META_KEY);
        }
      }

      messageStore.put(recordToStore);
      if (newBlobs && newBlobs.size > 0) {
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
    async deleteMessage(messageId, options) {
      const db = await openDb();
      if (!db) return { deleted: false };
      const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE], "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);
      const raw = await idbRequest(messageStore.get(messageId));
      if (!isWebQueuedThreadMessage(raw)) {
        await idbTransactionDone(tx);
        return { deleted: false };
      }
      if (!options?.allowSending && raw.status === "sending") {
        await idbTransactionDone(tx);
        return { deleted: false };
      }
      if (
        options?.expectedClaimToken !== undefined &&
        raw.claimToken !== options.expectedClaimToken
      ) {
        await idbTransactionDone(tx);
        return { deleted: false };
      }
      messageStore.delete(messageId);
      for (const attachment of raw.attachments) {
        if (attachment.blobKey) blobStore.delete(attachment.blobKey);
      }
      let transferredBootstrapTo: WebQueuedThreadMessage | undefined;
      if (options?.preserveWorktreeBootstrap && raw.worktreeBootstrap !== undefined) {
        const candidates = messageStore.indexNames.contains(ENV_INDEX)
          ? await idbRequest(
              messageStore.index(ENV_INDEX).getAll(IDBKeyRange.only(raw.environmentId)),
            )
          : await idbRequest(messageStore.getAll());
        const siblings = candidates
          .filter(
            (candidate): candidate is WebQueuedThreadMessage =>
              isWebQueuedThreadMessage(candidate) &&
              candidate.messageId !== messageId &&
              candidate.environmentId === raw.environmentId &&
              candidate.threadId === raw.threadId,
          )
          .toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0));
        const successor = siblings[0];
        if (successor && successor.worktreeBootstrap === undefined) {
          transferredBootstrapTo = {
            ...successor,
            worktreeBootstrap: raw.worktreeBootstrap,
          };
          messageStore.put(transferredBootstrapTo);
        }
      }
      await idbTransactionDone(tx);
      return {
        deleted: true,
        ...(transferredBootstrapTo ? { transferredBootstrapTo } : {}),
      };
    },
    async getBlob(blobKey) {
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction(BLOBS_STORE, "readonly");
      const result = await idbRequest(tx.objectStore(BLOBS_STORE).get(blobKey));
      return result instanceof Blob ? result : null;
    },
    async clearEnvironment(environmentId, options) {
      const db = await openDb();
      if (!db) return;
      if (options?.shouldStillClear && !options.shouldStillClear()) return;
      const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE], "readwrite");
      const messageStore = tx.objectStore(MESSAGES_STORE);
      const blobStore = tx.objectStore(BLOBS_STORE);
      const deleteMatches = (items: ReadonlyArray<unknown>) => {
        // Re-check synchronously inside the exclusive readwrite transaction so an already-started
        // clear in one tab cannot delete messages enqueued after another tab finished the clear.
        if (options?.shouldStillClear && !options.shouldStillClear()) return;
        for (const candidate of items) {
          if (!isWebQueuedThreadMessage(candidate) || candidate.environmentId !== environmentId) {
            continue;
          }
          messageStore.delete(candidate.messageId);
          for (const attachment of candidate.attachments) {
            if (attachment.blobKey) blobStore.delete(attachment.blobKey);
          }
        }
      };
      if (messageStore.indexNames.contains(ENV_INDEX)) {
        const range = IDBKeyRange.only(environmentId);
        const matches = await idbRequest(messageStore.index(ENV_INDEX).getAll(range));
        deleteMatches(matches);
      } else {
        const all = await idbRequest(messageStore.getAll());
        deleteMatches(all);
      }
      await idbTransactionDone(tx);
    },
  };
}

function sameWebOutboxMessage(
  left: WebQueuedThreadMessage,
  right: WebQueuedThreadMessage,
): boolean {
  if (left === right) return true;
  if (
    left.messageId !== right.messageId ||
    left.status !== right.status ||
    left.order !== right.order ||
    left.text !== right.text ||
    left.draftText !== right.draftText ||
    left.commandId !== right.commandId ||
    left.runtimeMode !== right.runtimeMode ||
    left.compactBeforeSend !== right.compactBeforeSend ||
    left.compactCommandId !== right.compactCommandId ||
    left.dispatchAttempted !== right.dispatchAttempted ||
    left.revision !== right.revision ||
    (left.worktreeBootstrap !== undefined) !== (right.worktreeBootstrap !== undefined) ||
    left.failureReason !== right.failureReason ||
    left.attachments.length !== right.attachments.length
  ) {
    return false;
  }
  for (let i = 0; i < left.attachments.length; i += 1) {
    const a = left.attachments[i]!;
    const b = right.attachments[i]!;
    if (
      a.id !== b.id ||
      a.blobKey !== b.blobKey ||
      a.uploadedAttachmentId !== b.uploadedAttachmentId
    ) {
      return false;
    }
  }
  return true;
}

function sameOutboxSnapshot(
  left: ReadonlyArray<WebQueuedThreadMessage>,
  right: ReadonlyArray<WebQueuedThreadMessage>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!sameWebOutboxMessage(left[i]!, right[i]!)) return false;
  }
  return true;
}

const EMPTY_THREAD_QUEUE: ReadonlyArray<WebQueuedThreadMessage> = Object.freeze([]);
export const EMPTY_WEB_OUTBOX_ATOM = Atom.make(EMPTY_THREAD_QUEUE).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:empty"),
);

const webOutboxMessagesAtom = Atom.make<ReadonlyArray<WebQueuedThreadMessage>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:messages"),
);

let previousGroupedOutbox: Readonly<Record<string, ReadonlyArray<WebQueuedThreadMessage>>> =
  Object.freeze({});

export const webOutboxByThreadKeyAtom = Atom.make((get) => {
  previousGroupedOutbox = groupOutboxMessagesByThread(
    get(webOutboxMessagesAtom),
    previousGroupedOutbox,
    sameWebOutboxMessage,
  );
  return previousGroupedOutbox;
}).pipe(Atom.keepAlive, Atom.withLabel("web:thread-outbox:by-thread"));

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

export interface WebOfflineEditSession {
  readonly messageId: MessageId;
  readonly threadKey: string;
  readonly editDraftId: DraftId;
  readonly expectedRevision: number;
  readonly retainedAttachmentCount: number;
}

const webOfflineEditsAtom = Atom.make<Readonly<Partial<Record<string, WebOfflineEditSession>>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("web:thread-outbox:offline-edits"));

const webOfflineEditSavingAtom = Atom.make<Readonly<Partial<Record<string, true>>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:offline-edit-saving"),
);

const offlineEditHoldsByThreadKey = new Map<string, () => void>();
const pendingEditLockReleases = new Map<MessageId, Promise<void>>();

export function waitForPendingWebOutboxEditRelease(
  messageId: MessageId,
): Promise<void> | undefined {
  return pendingEditLockReleases.get(messageId);
}

export const webOfflineEditForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get): WebOfflineEditSession | null => get(webOfflineEditsAtom)[threadKey] ?? null),
);

export const webOfflineEditSavingForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get): boolean => get(webOfflineEditSavingAtom)[threadKey] === true),
);

export function readWebOfflineEdit(threadKey: string): WebOfflineEditSession | null {
  return appAtomRegistry.get(webOfflineEditsAtom)[threadKey] ?? null;
}

export function setWebOfflineEditSession(
  threadKey: string,
  session: WebOfflineEditSession | null,
): void {
  const prevHold = offlineEditHoldsByThreadKey.get(threadKey);
  if (prevHold) {
    offlineEditHoldsByThreadKey.delete(threadKey);
    prevHold();
  }
  if (session !== null) {
    offlineEditHoldsByThreadKey.set(
      threadKey,
      holdWebOutboxMessage(session.messageId, session.threadKey),
    );
    appAtomRegistry.set(webOfflineEditsAtom, {
      ...appAtomRegistry.get(webOfflineEditsAtom),
      [threadKey]: session,
    });
    return;
  }
  const current = appAtomRegistry.get(webOfflineEditsAtom);
  if (!(threadKey in current)) return;
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(webOfflineEditsAtom, rest);
}

export function updateWebOfflineEditExpectedRevision(
  threadKey: string,
  messageId: MessageId,
  expectedRevision: number,
): void {
  const current = appAtomRegistry.get(webOfflineEditsAtom);
  const existing = current[threadKey];
  if (!existing || existing.messageId !== messageId) return;
  if (existing.expectedRevision === expectedRevision) return;
  appAtomRegistry.set(webOfflineEditsAtom, {
    ...current,
    [threadKey]: { ...existing, expectedRevision },
  });
}

export function setWebOfflineEditSaving(threadKey: string, saving: boolean): void {
  const current = appAtomRegistry.get(webOfflineEditSavingAtom);
  if (saving) {
    if (current[threadKey] === true) return;
    appAtomRegistry.set(webOfflineEditSavingAtom, { ...current, [threadKey]: true });
    return;
  }
  if (!(threadKey in current)) return;
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(webOfflineEditSavingAtom, rest);
}

/** Tracks synchronous in-flight enqueues per thread so an online send never races ahead of an IndexedDB write. */
const pendingEnqueuesByThread = new Map<string, number>();
/** Fallback in-memory pending clears used only when localStorage is unavailable. */
const fallbackPendingEnvironmentClears = new Map<EnvironmentId, string>();
const environmentClearEpochs = new Map<EnvironmentId, number>();
const environmentAbortListeners = new Set<(environmentId: EnvironmentId) => void>();
const crossTabWakeListeners = new Set<(threadKey?: string) => void>();

export function readWebOutboxEnvironmentClearEpoch(environmentId: EnvironmentId): number {
  return environmentClearEpochs.get(environmentId) ?? 0;
}

function readPendingClearMap(): {
  readonly shared: boolean;
  readonly map: Map<EnvironmentId, string>;
} {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(OUTBOX_PENDING_CLEARS_KEY);
      const map = new Map<EnvironmentId, string>();
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [envId, token] of Object.entries(parsed)) {
            if (envId.length > 0 && typeof token === "string" && token.length > 0) {
              map.set(EnvironmentId.make(envId), token);
            }
          }
        }
      }
      // Merge only tokens that failed to publish to shared localStorage (never drop unpersisted
      // local fallbacks when getItem succeeds while setItem failed due to quota).
      for (const [envId, token] of fallbackPendingEnvironmentClears) {
        map.set(envId, token);
      }
      return { shared: true, map };
    }
  } catch {
    // Fall back to in-memory tracking when localStorage is unavailable.
  }
  return { shared: false, map: new Map(fallbackPendingEnvironmentClears) };
}

function writePendingClearMap(map: ReadonlyMap<EnvironmentId, string>): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (map.size === 0) {
      localStorage.removeItem(OUTBOX_PENDING_CLEARS_KEY);
    } else {
      const record: Record<string, string> = {};
      for (const [envId, token] of map) record[envId] = token;
      localStorage.setItem(OUTBOX_PENDING_CLEARS_KEY, JSON.stringify(record));
    }
    return true;
  } catch {
    return false;
  }
}

function markEnvironmentClearPending(environmentId: EnvironmentId): string {
  const token = randomUUID();
  const { map } = readPendingClearMap();
  map.set(environmentId, token);
  if (writePendingClearMap(map)) {
    // `map` included every unpersisted fallback token, so all of them are now published in shared storage.
    fallbackPendingEnvironmentClears.clear();
  } else {
    fallbackPendingEnvironmentClears.set(environmentId, token);
  }
  return token;
}

function clearEnvironmentClearPending(environmentId: EnvironmentId, expectedToken: string): void {
  if (fallbackPendingEnvironmentClears.get(environmentId) === expectedToken) {
    fallbackPendingEnvironmentClears.delete(environmentId);
  }
  const { shared, map } = readPendingClearMap();
  if (!shared || map.get(environmentId) !== expectedToken) return;
  map.delete(environmentId);
  if (writePendingClearMap(map)) {
    fallbackPendingEnvironmentClears.clear();
  }
}

async function flushPendingEnvironmentClears(targetEnvironmentId?: EnvironmentId): Promise<void> {
  const { map } = readPendingClearMap();
  const targets: Array<readonly [EnvironmentId, string]> =
    targetEnvironmentId !== undefined
      ? map.has(targetEnvironmentId)
        ? [[targetEnvironmentId, map.get(targetEnvironmentId)!]]
        : []
      : [...map.entries()];
  for (const [environmentId, clearToken] of targets) {
    const isStillPending = () => readPendingClearMap().map.get(environmentId) === clearToken;
    if (!isStillPending()) continue;
    await activeStorage.clearEnvironment(environmentId, { shouldStillClear: isStillPending });
    clearEnvironmentClearPending(environmentId, clearToken);
  }
}

export function onWebOutboxEnvironmentCleared(
  listener: (environmentId: EnvironmentId) => void,
): () => void {
  environmentAbortListeners.add(listener);
  return () => environmentAbortListeners.delete(listener);
}

export function onWebOutboxCrossTabWake(listener: (threadKey?: string) => void): () => void {
  crossTabWakeListeners.add(listener);
  return () => crossTabWakeListeners.delete(listener);
}

const defaultIndexedDbStorage = createIndexedDbWebOutboxStorage();
let activeStorage: WebOutboxStorage = defaultIndexedDbStorage;
let loadPromise: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
let broadcastChannel: BroadcastChannel | null = null;
let storageListenerAttached = false;
let syncedStorageVersion: string | null = null;
const tabId = randomUUID();

function readStorageVersion(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(OUTBOX_STATE_KEY);
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function writeStorageVersion(): string {
  const version = `${Date.now()}:${randomUUID()}`;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OUTBOX_STATE_KEY, version);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
  return version;
}

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = mutationQueue.then(work, work);
  mutationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function notifyOtherTabs(wakeThreadKey?: string): void {
  const version = writeStorageVersion();
  try {
    const payload = { sender: tabId, type: "changed", version, threadKey: wakeThreadKey };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes 1 argument
    broadcastChannel?.postMessage(payload);
  } catch {
    // Ignore closed/unsupported channels.
  }
}

function attachCrossTabListeners(): void {
  if (broadcastChannel === null && typeof BroadcastChannel !== "undefined") {
    try {
      broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      broadcastChannel.onmessage = (event) => {
        if (event.data?.sender === tabId) return;
        const incomingVersion =
          typeof event.data?.version === "string" ? event.data.version : undefined;
        const wakeThreadKey =
          typeof event.data?.threadKey === "string" ? event.data.threadKey : undefined;
        const sync =
          incomingVersion !== undefined && incomingVersion === syncedStorageVersion
            ? Promise.resolve()
            : reloadWebThreadOutbox(incomingVersion);
        void sync.then(() => {
          for (const listener of crossTabWakeListeners) listener(wakeThreadKey);
        });
      };
    } catch {
      broadcastChannel = null;
    }
  }
  if (!storageListenerAttached && typeof window !== "undefined") {
    storageListenerAttached = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== OUTBOX_STATE_KEY && event.key !== null) return;
      const incomingVersion =
        typeof event.newValue === "string" && event.newValue.length > 0
          ? event.newValue
          : undefined;
      if (incomingVersion !== undefined && incomingVersion === syncedStorageVersion) return;
      void reloadWebThreadOutbox(incomingVersion).then(() => {
        for (const listener of crossTabWakeListeners) listener(undefined);
      });
    });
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
  attachCrossTabListeners();
  // Always hydrate authoritatively from IndexedDB once per document lifetime (count()===0 skips row deserialization).
  loadPromise = serialize(async () => {
    await flushPendingEnvironmentClears().catch(() => undefined);
    const versionBefore = readStorageVersion();
    const pendingClears = readPendingClearMap().map;
    const loaded = (await activeStorage.loadMessages()).filter(
      (entry) => !pendingClears.has(entry.environmentId),
    );
    syncedStorageVersion = versionBefore ?? syncedStorageVersion;
    setMessages(loaded);
  }).catch((error: unknown) => {
    loadPromise = null;
    throw error;
  });
  return loadPromise;
}

function reloadWebThreadOutbox(expectedVersion?: string): Promise<void> {
  return serialize(async () => {
    if (expectedVersion !== undefined && expectedVersion === syncedStorageVersion) return;
    await flushPendingEnvironmentClears().catch(() => undefined);
    const versionBefore = readStorageVersion();
    const pendingClears = readPendingClearMap().map;
    const loaded = (await activeStorage.loadMessages()).filter(
      (entry) => !pendingClears.has(entry.environmentId),
    );
    syncedStorageVersion = versionBefore ?? expectedVersion ?? syncedStorageVersion;
    setMessages(loaded);
  });
}

/** Fast-path cross-tab sync: 0 IndexedDB reads when already hydrated and no other tab bumped the version. */
export async function ensureWebOutboxSynced(): Promise<void> {
  await loadWebThreadOutbox();
  const version = readStorageVersion();
  if (version !== null && version !== syncedStorageVersion) {
    await reloadWebThreadOutbox(version);
  }
}

export async function enqueueWebOutboxMessage(
  input: WebQueuedThreadMessageDraftInput,
): Promise<WebQueuedThreadMessage> {
  const threadKey = scopedThreadKey({
    environmentId: input.environmentId,
    threadId: input.threadId,
  });
  const clearEpochAtStart =
    input.expectedClearEpoch ?? readWebOutboxEnvironmentClearEpoch(input.environmentId);
  if (readWebOutboxEnvironmentClearEpoch(input.environmentId) !== clearEpochAtStart) {
    throw new Error("Environment was removed while queueing message.");
  }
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
      if ((environmentClearEpochs.get(input.environmentId) ?? 0) !== clearEpochAtStart) {
        throw new Error("Environment was removed while queueing message.");
      }
      // If a prior removal failed to clear IndexedDB, finish clearing stale pre-removal rows first.
      if (readPendingClearMap().map.has(input.environmentId)) {
        await flushPendingEnvironmentClears(input.environmentId);
      }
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
              compactCommandId: input.compactCommandId ?? CommandId.make(randomUUID()),
              compactMessageId: input.compactMessageId ?? MessageId.make(randomUUID()),
            }
          : {}),
        ...(input.freshContext ? { freshContext: true } : {}),
        titleSeed: input.titleSeed,
        ...(input.syncBranch ? { syncBranch: input.syncBranch } : {}),
        ...(input.worktreeBootstrap ? { worktreeBootstrap: input.worktreeBootstrap } : {}),
        ...(input.dispatchAttempted ? { dispatchAttempted: true } : {}),
        revision: 0,
        createdAt: input.createdAt,
        status: "queued",
      };
      const committed = await activeStorage.putMessage(nextMessage, blobs);
      const current = readWebOutboxMessages();
      const nextList = [
        ...current.filter((entry) => entry.messageId !== committed.messageId),
        committed,
      ];
      setMessages(nextList);
      notifyOtherTabs(threadKey);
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
  options?: { readonly silentBroadcast?: boolean; readonly silentAtom?: boolean },
): Promise<WebQueuedThreadMessage | null> {
  return serialize(async () => {
    const next = await activeStorage.updateMessage(messageId, updater);
    if (!next) {
      if (options?.silentAtom !== true) {
        const loaded = await activeStorage.loadMessages();
        setMessages(loaded);
      }
      return null;
    }
    if (options?.silentAtom !== true) {
      const current = readWebOutboxMessages();
      const exists = current.some((entry) => entry.messageId === messageId);
      const nextList = exists
        ? current.map((entry) => (entry.messageId === messageId ? next : entry))
        : [...current, next];
      setMessages(nextList);
    }
    if (options?.silentBroadcast !== true) {
      notifyOtherTabs(
        scopedThreadKey({ environmentId: next.environmentId, threadId: next.threadId }),
      );
    }
    return next;
  });
}

export function removeWebOutboxMessage(
  messageId: MessageId,
  options?: {
    readonly allowSending?: boolean;
    readonly expectedClaimToken?: string;
    readonly preserveWorktreeBootstrap?: boolean;
  },
): Promise<boolean> {
  return serialize(async () => {
    const existing = readWebOutboxMessages().find((entry) => entry.messageId === messageId);
    const result = await activeStorage.deleteMessage(messageId, options);
    if (!result.deleted) {
      const loaded = await activeStorage.loadMessages();
      setMessages(loaded);
      return false;
    }
    const transferred = result.transferredBootstrapTo;
    const nextList = readWebOutboxMessages().flatMap((entry) => {
      if (entry.messageId === messageId) return [];
      if (transferred && entry.messageId === transferred.messageId) return [transferred];
      return [entry];
    });
    setMessages(nextList);
    notifyOtherTabs(
      existing
        ? scopedThreadKey({ environmentId: existing.environmentId, threadId: existing.threadId })
        : undefined,
    );
    return true;
  });
}

export function retryWebOutboxMessage(
  messageId: MessageId,
): Promise<WebQueuedThreadMessage | null> {
  return updateWebOutboxMessage(messageId, (current) => {
    if (current.status !== "failed") return null;
    // Preserve commandId when an earlier attempt may have reached the server so retry deduplicates.
    if (current.dispatchAttempted === true) {
      return {
        ...current,
        status: "queued",
        claimedAt: undefined,
        claimToken: undefined,
        failureReason: undefined,
      };
    }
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
      claimToken: undefined,
      failureReason: undefined,
    };
  });
}

export type SaveEditedWebOutboxResult =
  | { readonly _tag: "saved"; readonly message: WebQueuedThreadMessage }
  | { readonly _tag: "empty" }
  | { readonly _tag: "sending" }
  | { readonly _tag: "conflict" }
  | { readonly _tag: "removed" };

export async function saveEditedWebOutboxMessage(
  messageId: MessageId,
  update: {
    readonly text: string;
    readonly draftText: string;
    readonly runtimeMode?: RuntimeMode;
    readonly expectedRevision?: number;
  },
): Promise<SaveEditedWebOutboxResult> {
  let conflict: "empty" | "sending" | "conflict" | "removed" = "removed";
  const saved = await updateWebOutboxMessage(messageId, (current) => {
    if (!canEditOutboxMessage(current.status, current.dispatchAttempted)) {
      conflict = "sending";
      return null;
    }
    if (
      update.expectedRevision !== undefined &&
      (current.revision ?? 0) !== update.expectedRevision
    ) {
      conflict = "conflict";
      return null;
    }
    if (update.draftText.trim().length === 0 && current.attachments.length === 0) {
      conflict = "empty";
      return null;
    }
    return {
      ...current,
      text: update.text,
      draftText: update.draftText,
      ...(update.runtimeMode !== undefined ? { runtimeMode: update.runtimeMode } : {}),
      revision: (current.revision ?? 0) + 1,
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
      claimToken: undefined,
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
  let lockDone: Promise<void> | null = null;
  // Lock per-message so editing message #3 never blocks messages #1 and #2 in the same thread.
  if (locks?.request) {
    lockDone = locks
      .request(`t3code:outbox:edit:${messageId}`, { signal: controller.signal }, (lock) => {
        if (!lock || released) return;
        return new Promise<void>((resolve) => {
          releaseCrossTabLock = resolve;
        });
      })
      .then(
        () => undefined,
        () => undefined,
      );
  }
  return () => {
    if (released) return;
    released = true;
    controller.abort();
    releaseCrossTabLock?.();
    releaseCrossTabLock = null;
    if (lockDone) {
      const done = lockDone;
      pendingEditLockReleases.set(messageId, done);
      void done.finally(() => {
        if (pendingEditLockReleases.get(messageId) === done) {
          pendingEditLockReleases.delete(messageId);
        }
      });
    }
    const latest = appAtomRegistry.get(webOutboxHeldIdsAtom);
    if (messageId in latest) {
      const { [messageId]: _removed, ...rest } = latest;
      appAtomRegistry.set(webOutboxHeldIdsAtom, rest);
    }
    const wake = () => {
      for (const listener of crossTabWakeListeners) listener(threadKey);
      if (threadKey) notifyOtherTabs(threadKey);
    };
    if (lockDone) void lockDone.then(wake);
    else wake();
  };
}

export function readWebOutboxBlob(blobKey: string): Promise<Blob | null> {
  return activeStorage.getBlob(blobKey);
}

export function clearWebThreadOutboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  environmentClearEpochs.set(environmentId, (environmentClearEpochs.get(environmentId) ?? 0) + 1);
  const clearToken = markEnvironmentClearPending(environmentId);
  for (const listener of environmentAbortListeners) listener(environmentId);
  for (const [threadKey, session] of Object.entries(appAtomRegistry.get(webOfflineEditsAtom))) {
    if (session && threadKey.startsWith(`${environmentId}:`)) {
      setWebOfflineEditSession(threadKey, null);
    }
  }
  const remainingInMemory = readWebOutboxMessages().filter(
    (entry) => entry.environmentId !== environmentId,
  );
  setMessages(remainingInMemory);
  return serialize(async () => {
    const isStillPending = () => readPendingClearMap().map.get(environmentId) === clearToken;
    if (isStillPending()) {
      await activeStorage.clearEnvironment(environmentId, { shouldStillClear: isStillPending });
      clearEnvironmentClearPending(environmentId, clearToken);
    }
    const remaining = readWebOutboxMessages().filter(
      (entry) => entry.environmentId !== environmentId,
    );
    setMessages(remaining);
    notifyOtherTabs();
  });
}

/** Test-only hook to swap IndexedDB for an in-memory store and reset module state. */
export function setWebOutboxStorageForTests(storage: WebOutboxStorage): void {
  activeStorage = storage;
  loadPromise = null;
  mutationQueue = Promise.resolve();
  syncedStorageVersion = null;
  pendingEnqueuesByThread.clear();
  fallbackPendingEnvironmentClears.clear();
  writePendingClearMap(new Map());
  environmentClearEpochs.clear();
  for (const release of offlineEditHoldsByThreadKey.values()) release();
  offlineEditHoldsByThreadKey.clear();
  pendingEditLockReleases.clear();
  previousGroupedOutbox = Object.freeze({});
  appAtomRegistry.set(webOutboxHeldIdsAtom, {});
  appAtomRegistry.set(webOfflineEditsAtom, {});
  appAtomRegistry.set(webOfflineEditSavingAtom, {});
  appAtomRegistry.set(webOutboxMessagesAtom, []);
}
