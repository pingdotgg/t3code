import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { ATTACHMENT_UPLOADS_PER_ENVIRONMENT } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { awaitAtomResult } from "@t3tools/client-runtime/state/runtime";
import {
  createThreadOutboxController,
  outboxStageCommandId,
  rebindOutboxContextAttachments,
  runOutboxAtomCommand,
  runOutboxUploads,
  shouldRetryThreadOutboxDelivery,
} from "@t3tools/client-runtime/state/thread-outbox";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PastedTextAttachmentSource,
  SnapShotSource,
} from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { environmentFileUploadLimit } from "../components/chat/composerAttachmentFiles";
import { newMessageId, randomUUID } from "../lib/utils";
import { readVoiceRecording } from "../lib/voiceRecordingStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "./assets";
import { attachmentEnvironment } from "./attachments";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope, readPreparedConnection } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

const DB_NAME = "t3code:thread-outbox";
const MESSAGES_STORE = "messages";
const BLOBS_STORE = "blobs";
const META_STORE = "meta";
const ENV_INDEX = "by_environment";
const THREAD_INDEX = "by_thread_order";
const BROADCAST_CHANNEL = "t3code:thread-outbox";

const WebQueuedAttachmentSchema = Schema.Struct({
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

const WebQueuedThreadMessageSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  order: Schema.optional(Schema.Number),
  text: Schema.String,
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
  syncBranch: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
  dispatchAttempted: Schema.optional(Schema.Boolean),
  failure: Schema.optional(Schema.String),
});
export type WebQueuedThreadMessage = typeof WebQueuedThreadMessageSchema.Type;

const isWebQueuedMessage = Schema.is(WebQueuedThreadMessageSchema);

let dbPromise: Promise<IDBDatabase | null> | null = null;

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function idbTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise !== null) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const store = db.objectStoreNames.contains(MESSAGES_STORE)
        ? req.transaction!.objectStore(MESSAGES_STORE)
        : db.createObjectStore(MESSAGES_STORE, { keyPath: "messageId" });
      if (!store.indexNames.contains(ENV_INDEX)) {
        store.createIndex(ENV_INDEX, "environmentId", { unique: false });
      }
      if (!store.indexNames.contains(THREAD_INDEX)) {
        store.createIndex(THREAD_INDEX, ["environmentId", "threadId", "order"]);
      }
      if (store.indexNames.contains("by_order")) store.deleteIndex("by_order");
      if (!db.objectStoreNames.contains(BLOBS_STORE)) db.createObjectStore(BLOBS_STORE);
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error("Could not open thread outbox database."));
    };
  });
  return dbPromise;
}

async function idbLoadMessages(
  expected?: WebQueuedThreadMessage,
  requireHead = false,
): Promise<ReadonlyArray<WebQueuedThreadMessage> | null> {
  const db = await openDb();
  if (!db) return [];
  const tx = db.transaction(MESSAGES_STORE, "readonly");
  const store = tx.objectStore(MESSAGES_STORE);
  // Another tab may have changed this row. Only reload the queue when our snapshot is stale.
  if (expected) {
    const key = [expected.environmentId, expected.threadId];
    const current = await idbReq(
      requireHead
        ? store
            .index(THREAD_INDEX)
            .get(IDBKeyRange.bound([...key, 0], [...key, Number.MAX_SAFE_INTEGER]))
        : store.get(expected.messageId),
    );
    if (isWebQueuedMessage(current) && sameWebMessage(current, expected)) return null;
  } else if ((await idbReq(store.count())) === 0) {
    await idbTx(tx);
    return [];
  }
  const rows = await idbReq(store.getAll());
  await idbTx(tx);
  return rows.filter(isWebQueuedMessage);
}

async function idbPutMessage(
  message: WebQueuedThreadMessage,
  blobs?: ReadonlyMap<string, Blob>,
): Promise<WebQueuedThreadMessage> {
  const db = await openDb();
  if (!db) throw new Error("IndexedDB unavailable");
  const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE, META_STORE], "readwrite");
  const msgStore = tx.objectStore(MESSAGES_STORE);
  const blobStore = tx.objectStore(BLOBS_STORE);
  const metaStore = tx.objectStore(META_STORE);
  let record = message;
  if (record.order === undefined) {
    const rawCounter = await idbReq(metaStore.get("nextOrder"));
    const nextOrder = (typeof rawCounter === "number" ? rawCounter : 0) + 1;
    metaStore.put(nextOrder, "nextOrder");
    record = { ...record, order: nextOrder };
  }
  msgStore.put(record);
  if (blobs) {
    for (const [key, blob] of blobs) blobStore.put(blob, key);
  }
  await idbTx(tx);
  return record;
}

async function idbDeleteMessage(message: WebQueuedThreadMessage): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE], "readwrite");
  tx.objectStore(MESSAGES_STORE).delete(message.messageId);
  const blobStore = tx.objectStore(BLOBS_STORE);
  for (const att of message.attachments) {
    if (att.blobKey) blobStore.delete(att.blobKey);
  }
  await idbTx(tx);
}

async function idbClearEnvironment(environmentId: EnvironmentId): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const tx = db.transaction([MESSAGES_STORE, BLOBS_STORE], "readwrite");
  const msgStore = tx.objectStore(MESSAGES_STORE);
  const blobStore = tx.objectStore(BLOBS_STORE);
  const matches = msgStore.indexNames.contains(ENV_INDEX)
    ? await idbReq(msgStore.index(ENV_INDEX).getAll(IDBKeyRange.only(environmentId)))
    : await idbReq(msgStore.getAll());
  for (const raw of matches) {
    if (!isWebQueuedMessage(raw) || raw.environmentId !== environmentId) continue;
    msgStore.delete(raw.messageId);
    for (const att of raw.attachments) {
      if (att.blobKey) blobStore.delete(att.blobKey);
    }
  }
  await idbTx(tx);
}

export async function readWebOutboxBlob(blobKey: string): Promise<Blob | null> {
  const db = await openDb();
  if (!db) return null;
  const tx = db.transaction(BLOBS_STORE, "readonly");
  const value = await idbReq(tx.objectStore(BLOBS_STORE).get(blobKey));
  await idbTx(tx);
  return value instanceof Blob ? value : null;
}

const tabId = randomUUID();
let broadcastChannel: BroadcastChannel | null = null;
const envAbortControllers = new Map<EnvironmentId, AbortController>();
const pendingBlobsByMessageId = new Map<MessageId, ReadonlyMap<string, Blob>>();

function getRemovalSignal(environmentId: EnvironmentId): AbortSignal {
  let controller = envAbortControllers.get(environmentId);
  if (!controller) {
    controller = new AbortController();
    envAbortControllers.set(environmentId, controller);
  }
  return controller.signal;
}

function notifyOtherTabs(): void {
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes 1 argument
    broadcastChannel?.postMessage({ sender: tabId });
  } catch {
    // Ignore closed/unsupported channels.
  }
}

function attachCrossTabSync(): void {
  if (broadcastChannel !== null || typeof BroadcastChannel === "undefined") return;
  try {
    broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL);
    broadcastChannel.onmessage = (event) => {
      if (event.data?.sender === tabId) return;
      void webOutboxController.reload().catch(() => undefined);
    };
  } catch {
    broadcastChannel = null;
  }
}

function sameWebMessage(left: WebQueuedThreadMessage, right: WebQueuedThreadMessage): boolean {
  return (
    left === right ||
    (left.messageId === right.messageId &&
      left.commandId === right.commandId &&
      left.order === right.order &&
      left.text === right.text &&
      left.draftText === right.draftText &&
      left.dispatchAttempted === right.dispatchAttempted &&
      left.failure === right.failure &&
      left.compactBeforeSend === right.compactBeforeSend &&
      left.attachments.length === right.attachments.length &&
      left.attachments.every(
        (att, index) => att.uploadedAttachmentId === right.attachments[index]?.uploadedAttachmentId,
      ))
  );
}

function toChatAttachment(
  att: WebQueuedAttachment,
  id: string,
  sizeBytes = att.sizeBytes,
): ChatAttachment {
  return att.type === "image"
    ? {
        type: "image",
        id,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes,
        ...(att.imageSource ? { source: att.imageSource } : {}),
      }
    : {
        type: "file",
        id,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes,
        ...(att.fileSource ? { source: att.fileSource } : {}),
      };
}

class OutboxAttachmentTransferError extends Schema.TaggedError<OutboxAttachmentTransferError>()(
  "OutboxAttachmentTransferError",
  {
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? "Attachment upload failed."
      : `Attachment upload failed (${this.status}).`;
  }
}

const isOutboxAttachmentTransferError = Schema.is(OutboxAttachmentTransferError);

async function uploadAttachmentBlob(
  url: string,
  mimeType: string,
  blob: Blob,
  signal: AbortSignal,
): Promise<void> {
  const response = await globalThis.fetch(url, {
    method: "POST",
    headers: { "Content-Type": mimeType || "application/octet-stream" },
    body: blob,
    signal,
  });
  if (!response.ok) throw new OutboxAttachmentTransferError({ status: response.status });
}

async function prepareOutboxAttachments(
  message: WebQueuedThreadMessage,
  signal: AbortSignal,
  patchEntry: (
    updater: (current: WebQueuedThreadMessage) => WebQueuedThreadMessage,
  ) => Promise<void>,
): Promise<{
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly idMap: ReadonlyMap<string, string>;
  readonly mintedIds: ReadonlyArray<string>;
}> {
  if (message.attachments.length === 0) {
    return { attachments: [], idMap: new Map(), mintedIds: [] };
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(message.environmentId));
  if (config === null) {
    throw new ConnectionTransientError({
      reason: "transport",
      detail: "Environment config unavailable",
    });
  }
  const supportsUploads = config.environment.capabilities.attachmentUploads !== false;
  const { maxFileAttachmentBytes: maxUploadBytes } = environmentFileUploadLimit(
    config,
    readPreparedConnection(message.environmentId),
  );
  const idMap = new Map<string, string>();
  const mintedIds: Array<string> = [];
  const attachments = await runOutboxUploads(
    signal,
    message.attachments,
    ATTACHMENT_UPLOADS_PER_ENVIRONMENT,
    async (att) => {
      if (att.uploadedAttachmentId && supportsUploads) {
        const verified = await Effect.runPromise(
          verifyPersistedAttachmentUpload({
            registry: appAtomRegistry,
            createAssetUrl: assetEnvironment.createUrl,
            environmentId: message.environmentId,
            attachmentId: att.uploadedAttachmentId,
          }),
          { signal },
        ).catch((error) => ({ status: "failed" as const, error }));
        if (verified.status === "verified") {
          idMap.set(att.id, att.uploadedAttachmentId);
          return toChatAttachment(att, att.uploadedAttachmentId);
        }
        if (verified.status === "failed") throw verified.error;
      }
      if (!att.blobKey) throw new Error(`Missing offline attachment "${att.name}".`);
      const blob = await readWebOutboxBlob(att.blobKey);
      if (!blob) throw new Error(`Offline attachment "${att.name}" is no longer in local storage.`);
      if (!supportsUploads || (att.type === "file" && maxUploadBytes === null)) {
        const m = await getMessages();
        throw new Error(m(msg("This server does not support file attachments.")));
      }
      if (maxUploadBytes !== null && blob.size > maxUploadBytes) {
        const m = await getMessages();
        throw new Error(fileAttachmentTooLargeMessage(att.name, maxUploadBytes, m));
      }
      const upload = await Effect.runPromise(
        runAttachmentUploadCycle({
          registry: appAtomRegistry,
          createUploadUrl: attachmentEnvironment.createUploadUrl,
          remove: attachmentEnvironment.remove,
          environmentId: message.environmentId,
          upload: {
            ...(att.type === "file" ? { type: "file" as const } : {}),
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: blob.size,
          },
          resolveUploadUrl: (relativeUrl) => {
            const conn = readPreparedConnection(message.environmentId);
            return conn ? resolveAssetUrl(conn.httpBaseUrl, relativeUrl) : null;
          },
          transport: (url) =>
            Effect.tryPromise({
              try: (transportSignal) =>
                uploadAttachmentBlob(url, att.mimeType, blob, transportSignal),
              catch: (err) =>
                isOutboxAttachmentTransferError(err)
                  ? err
                  : new OutboxAttachmentTransferError({ cause: err }),
            }),
        }),
        { signal },
      );
      if (upload.status === "failed") {
        if (upload.attachmentId) {
          deletePendingAttachmentUpload({
            registry: appAtomRegistry,
            remove: attachmentEnvironment.remove,
            environmentId: message.environmentId,
            attachmentId: upload.attachmentId,
          });
        }
        throw upload.error;
      }
      mintedIds.push(upload.attachmentId);
      idMap.set(att.id, upload.attachmentId);
      await patchEntry((cur) => ({
        ...cur,
        attachments: cur.attachments.map((entry) =>
          entry.id === att.id ? { ...entry, uploadedAttachmentId: upload.attachmentId } : entry,
        ),
      })).catch(() => undefined);
      return toChatAttachment(att, upload.attachmentId, blob.size);
    },
  );
  return { attachments, idMap, mintedIds };
}

const editing = new Set<MessageId>();

function withWebMessageLock<R>(id: MessageId, fn: () => Promise<R>): Promise<R | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return fn();
  return locks.request(`t3code:outbox:message:${id}`, { ifAvailable: true }, (lock) =>
    lock ? fn() : null,
  );
}

const webOutboxController = createThreadOutboxController<WebQueuedThreadMessage>({
  registry: appAtomRegistry,
  labelPrefix: "web",
  randomUUID,
  allocatesOrder: true,
  isSameMessage: sameWebMessage,
  isEnvironmentConnected: (get, envId) =>
    get(environmentPresentations.connectionPhaseAtom(envId)) === "connected",
  canOperateEnvironment: (get, envId) =>
    sessionHasScope(get(environmentSession.sessionStateAtom(envId)), AuthOrchestrationOperateScope),
  readShellStatus: (get, envId) => get(environmentShell.statusAtom(envId)),
  readThreadExists: (get, envId, threadId) =>
    get(environmentThreadShells.threadShellAtom({ environmentId: envId, threadId })) !== null,
  removalSignal: getRemovalSignal,
  async persistUpsert(entry) {
    const blobs = pendingBlobsByMessageId.get(entry.messageId);
    pendingBlobsByMessageId.delete(entry.messageId);
    const saved = await idbPutMessage(entry, blobs);
    notifyOtherTabs();
    return saved;
  },
  async persistRemove(entry) {
    await idbDeleteMessage(entry);
    notifyOtherTabs();
  },
  async persistClearEnvironment(environmentId) {
    await idbClearEnvironment(environmentId);
    notifyOtherTabs();
  },
  async checkMissingThread(environmentId, threadId, signal) {
    if (signal.aborted) return "retry";
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return "retry";
    if (config.threadLinkMetadata !== true) return "send";
    try {
      const metadata = await Effect.runPromise(
        awaitAtomResult(
          appAtomRegistry,
          orchestrationEnvironment.threadLinkMetadata({
            environmentId,
            input: { threadIds: [threadId] },
          }),
          { refresh: true },
        ),
        { signal },
      );
      return metadata[threadId] !== undefined ? "send" : "deleted";
    } catch {
      return "retry";
    }
  },
  withMessageLock: (id, fn) => (editing.has(id) ? fn() : withWebMessageLock(id, fn)),
  load: idbLoadMessages,
  async dispatch(message, signal, patchEntry, beforeSend) {
    const { attachments, idMap, mintedIds } = await prepareOutboxAttachments(
      message,
      signal,
      patchEntry,
    );
    if (signal.aborted) return;
    const context = rebindOutboxContextAttachments(message.context, idMap);
    try {
      const thread = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({
          environmentId: message.environmentId,
          threadId: message.threadId,
        }),
      );
      if (message.syncBranch) {
        await runOutboxAtomCommand(
          appAtomRegistry,
          threadEnvironment.updateMetadata,
          {
            environmentId: message.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: message.threadId,
              branch: message.syncBranch,
            },
          },
          signal,
        );
      }
      if (thread && message.runtimeMode !== thread.runtimeMode) {
        await runOutboxAtomCommand(
          appAtomRegistry,
          threadEnvironment.setRuntimeMode,
          {
            environmentId: message.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: message.threadId,
              runtimeMode: message.runtimeMode,
              createdAt: message.createdAt,
            },
          },
          signal,
        );
      }
      if (thread && message.interactionMode !== thread.interactionMode) {
        await runOutboxAtomCommand(
          appAtomRegistry,
          threadEnvironment.setInteractionMode,
          {
            environmentId: message.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: message.threadId,
              interactionMode: message.interactionMode,
              createdAt: message.createdAt,
            },
          },
          signal,
        );
      }
      if (message.compactBeforeSend) {
        await runOutboxAtomCommand(
          appAtomRegistry,
          threadEnvironment.startTurn,
          {
            environmentId: message.environmentId,
            input: {
              commandId:
                message.compactCommandId ?? outboxStageCommandId(message.commandId, "compact"),
              threadId: message.threadId,
              message: {
                messageId: message.compactMessageId ?? newMessageId(),
                role: "user",
                text: "/compact",
                attachments: [],
                idleCompaction: "onReturn",
              },
              modelSelection: message.modelSelection,
              runtimeMode: message.runtimeMode,
              interactionMode: message.interactionMode,
              dispatchMode: "queue",
              resendAfterSocketLoss: false,
            },
          },
          signal,
        );
        await patchEntry((cur) => ({ ...cur, compactBeforeSend: false })).catch(() => undefined);
      }
      await beforeSend();
      await runOutboxAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            commandId: message.commandId,
            threadId: message.threadId,
            message: {
              messageId: message.messageId,
              role: "user",
              text: message.text,
              attachments,
              ...(context ? { context } : {}),
            },
            modelSelection: message.modelSelection,
            runtimeMode: message.runtimeMode,
            interactionMode: message.interactionMode,
            dispatchMode: message.dispatchMode ?? "queue",
            ...(message.freshContext ? { freshContext: true } : {}),
            createdAt: message.createdAt,
            resendAfterSocketLoss: false,
          },
        },
        signal,
      );
    } catch (error) {
      if (mintedIds.length > 0 && !shouldRetryThreadOutboxDelivery(error)) {
        for (const attachmentId of mintedIds) {
          deletePendingAttachmentUpload({
            registry: appAtomRegistry,
            remove: attachmentEnvironment.remove,
            environmentId: message.environmentId,
            attachmentId,
          });
        }
      }
      throw error;
    }
  },
  async formatFailure(error) {
    const m = await getMessages();
    return errorDisplayMessage(error, m) ?? m(msg("Failed to send queued message."));
  },
});

let loadPromise: Promise<void> | null = null;

export function loadWebThreadOutbox(): Promise<void> {
  if (loadPromise !== null) return loadPromise;
  attachCrossTabSync();
  loadPromise = webOutboxController.reload().catch((err) => {
    loadPromise = null;
    throw err;
  });
  return loadPromise;
}

export interface WebOutboxAttachmentDraft {
  readonly id: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly blob?: Blob;
  readonly uploadedAttachmentId?: string;
  readonly imageSource?: SnapShotSource;
  readonly fileSource?: PastedTextAttachmentSource;
}

export async function enqueueWebOutboxMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly commandId?: CommandId;
  readonly text: string;
  readonly draftText: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<WebOutboxAttachmentDraft>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly dispatchMode?: ComposerDispatchMode;
  readonly dispatchAttempted?: boolean;
  readonly compactBeforeSend?: boolean;
  readonly compactCommandId?: CommandId;
  readonly compactMessageId?: MessageId;
  readonly freshContext?: boolean;
  readonly syncBranch?: string;
  readonly createdAt: string;
}): Promise<WebQueuedThreadMessage | null> {
  const signal = getRemovalSignal(input.environmentId);
  await loadWebThreadOutbox();
  const blobs = new Map<string, Blob>();
  const attachments: Array<WebQueuedAttachment> = [];
  for (const { blob, ...att } of input.attachments) {
    const bytes = blob ?? (att.type === "file" ? await readVoiceRecording(att) : null);
    if (!bytes && !att.uploadedAttachmentId) return null;
    const blobKey = `${input.messageId}:${att.id}`;
    if (bytes) blobs.set(blobKey, bytes);
    attachments.push(bytes ? { ...att, blobKey } : att);
  }
  if (signal.aborted) return null;
  if (blobs.size > 0) pendingBlobsByMessageId.set(input.messageId, blobs);
  try {
    return await webOutboxController.enqueue({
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
      ...(input.dispatchAttempted ? { dispatchAttempted: true } : {}),
      ...(input.compactBeforeSend
        ? {
            compactBeforeSend: true,
            compactCommandId: input.compactCommandId ?? CommandId.make(randomUUID()),
            compactMessageId: input.compactMessageId ?? newMessageId(),
          }
        : {}),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.syncBranch ? { syncBranch: input.syncBranch } : {}),
      createdAt: input.createdAt as IsoDateTime,
    });
  } finally {
    pendingBlobsByMessageId.delete(input.messageId);
  }
}

const ZERO_WEB_OUTBOX_COUNT_ATOM = Atom.make(0).pipe(Atom.keepAlive);
export const webOutboxForThreadAtom = webOutboxController.messagesForThreadAtom;
export const webOutboxCountForThreadAtom = (threadKey: string | null) =>
  threadKey === null
    ? ZERO_WEB_OUTBOX_COUNT_ATOM
    : webOutboxController.countForThreadAtom(threadKey);
export const webOutboxPendingCountForEnvironmentAtom = webOutboxController.pendingCountForEnvAtom;
export const webOutboxFailedCountForEnvironmentAtom = webOutboxController.failedCountForEnvAtom;
export const isWebOutboxMessageInFlightAtom = webOutboxController.isInFlightAtom;
export const hasWebOutboxBacklog = (environmentId: EnvironmentId, threadId: ThreadId) =>
  webOutboxController.hasBacklog({ environmentId, threadId });
export function holdWebOutboxMessage(
  entry: WebQueuedThreadMessage,
  onReady: (held: boolean) => void,
) {
  const id = entry.messageId;
  const release = webOutboxController.hold(id);
  const done = Promise.withResolvers<void>();
  let released = false;
  void withWebMessageLock(id, async () => {
    const loaded = await idbLoadMessages(entry);
    if (loaded || released) return false;
    editing.add(id);
    try {
      onReady(true);
      await done.promise;
    } finally {
      editing.delete(id);
    }
    return true;
  })
    .catch(() => false)
    .then((held) => {
      if (!held && !released) onReady(false);
    })
    // Waking delivery before the browser releases the lock costs a full retry interval.
    .finally(release);
  return () => {
    released = true;
    done.resolve();
  };
}
export const editWebOutboxMessage = (
  messageId: MessageId,
  nextDraftText: string,
): Promise<boolean> =>
  webOutboxController.update(messageId, (cur) => ({
    ...cur,
    text: restoreAttachmentOnlyBootstrapPrompt(nextDraftText, cur.attachments.length > 0),
    draftText: nextDraftText,
  }));
export const retryWebOutboxMessage = webOutboxController.retry;
export const removeWebOutboxMessage = webOutboxController.remove;

export function clearWebThreadOutboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  const prev = envAbortControllers.get(environmentId);
  if (prev) {
    prev.abort();
    envAbortControllers.delete(environmentId);
  }
  return webOutboxController.clearEnvironment(environmentId);
}

/** Mount once at app root to hydrate IndexedDB and drain queued offline messages on reconnect. */
export function useWebThreadOutboxDelivery(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts app-lifetime IndexedDB hydration and reactive reconnect delivery
  useEffect(() => {
    void loadWebThreadOutbox().catch(() => undefined);
    return webOutboxController.start();
  }, []);
}
