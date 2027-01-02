import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, vi } from "vite-plus/test";

type UploadOptions = {
  signal: AbortSignal;
  onProgress?: (progress: { bytesSent: number; totalBytes: number }) => void;
};
type DraftFault = "decode" | "read" | "write" | null;

const native = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  server: new Map<string, Uint8Array | null>(),
  deleted: [] as string[],
  fault: null as DraftFault,
  canOperate: true,
  nextId: 0,
  nextUuid: 0,
  remove: Symbol("remove"),
  transfer:
    vi.fn<(uri: string, url: string, options: UploadOptions) => Promise<{ status: number }>>(),
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
// The launch never ends here.
vi.mock("../lib/launchSettled", () => ({ whenLaunchFresh: () => new Promise(() => {}) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: Parameters<typeof appAtomRegistry.get>[0]) => appAtomRegistry.get(atom),
}));
vi.mock("expo-file-system", () => {
  const uriOf = (parent: string | { uri: string }) =>
    typeof parent === "string" ? parent : parent.uri;
  class Directory {
    readonly uri: string;
    constructor(parent: string | { uri: string }, name?: string) {
      this.uri = [uriOf(parent), name].filter(Boolean).join("/");
    }
    create() {}
    list() {
      return [...native.files.keys()]
        .filter((uri) => uri.startsWith(`${this.uri}/`))
        .map((uri) => new File(uri));
    }
  }
  class File {
    readonly uri: string;
    readonly name: string;
    readonly parentDirectory: Directory;
    constructor(parent: string | { uri: string }, name?: string) {
      this.uri = [uriOf(parent), name].filter(Boolean).join("/");
      this.name = this.uri.split("/").at(-1)!;
      this.parentDirectory = new Directory(this.uri.slice(0, this.uri.lastIndexOf("/")));
    }
    get exists() {
      return native.files.has(this.uri);
    }
    create() {
      native.files.set(this.uri, new Uint8Array());
    }
    async text() {
      if (native.fault === "read" && this.uri.endsWith("/composer-drafts/drafts.json")) {
        throw new Error("EACCES: drafts.json");
      }
      return Buffer.from(native.files.get(this.uri)!).toString("utf8");
    }
    write(value: string, options?: { encoding?: string }) {
      if (native.fault === "write" && this.uri.includes("/composer-drafts/")) {
        throw new Error("ENOSPC");
      }
      native.files.set(
        this.uri,
        Buffer.from(value, options?.encoding === "base64" ? "base64" : "utf8"),
      );
    }
    moveSync(destination: File) {
      native.files.set(destination.uri, native.files.get(this.uri)!);
      native.files.delete(this.uri);
    }
    delete() {
      native.files.delete(this.uri);
    }
    upload(url: string, options: UploadOptions) {
      return native.transfer(this.uri, url, options);
    }
    open() {
      return { close() {} };
    }
  }
  return {
    Directory,
    File,
    FileMode: { ReadOnly: "r" },
    Paths: { document: new Directory("file:///documents"), cache: new Directory("file:///cache") },
    UploadType: { BINARY_CONTENT: 0 },
  };
});
vi.mock("../lib/uuid", () => ({
  uuidv4: () => `upload-${++native.nextUuid}`,
}));
vi.mock("../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: async () => [],
}));
vi.mock("./entities", () => ({
  useProjects: () => [],
  useServerConfigs: () => new Map([["environment-1", config]]),
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
}));
vi.mock("./projects", () => ({ environmentProjects: {} }));
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([
        { environmentId: "environment-1", connectionState: "connected" },
      ]),
    },
  };
});
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) },
    environmentServerConfigsAtom: Atom.make(
      new Map([["environment-1", { environment: { capabilities: {} } }]]),
    ),
  };
});
vi.mock("./git", () => ({ gitEnvironment: {} }));
vi.mock("./threads", () => ({ threadEnvironment: {} }));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  return {
    readEnvironmentScope: () => native.canOperate,
    sessionHasScope: () => native.canOperate,
    useEnvironmentsWithScope: () => new Set(["environment-1"]),
    environmentSession: {
      sessionStateAtom: Atom.family(() => Atom.make(null)),
      preparedConnectionValueAtom: Atom.family(() =>
        Atom.make(Option.some({ httpBaseUrl: "https://environment.example/" })),
      ),
    },
  };
});
vi.mock("./attachments", async () => {
  const Effect = await import("effect/Effect");
  return {
    attachmentEnvironment: {
      createUploadUrl: {
        run: () =>
          Effect.sync(() => {
            const id = `pending-${++native.nextId}`;
            native.server.set(id, null);
            return { attachmentId: id, relativeUrl: `/upload/${id}`, expiresAt: 1 };
          }),
      },
      remove: native.remove,
    },
  };
});
vi.mock("./assets", () => ({ assetEnvironment: { createUrl: (input: unknown) => input } }));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const Effect = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
    createEnvironmentRpcCommand: () => Symbol("rpc-command"),
    awaitAtomResult: (
      _registry: unknown,
      query: { input: { resource: { attachmentId: string } } },
    ) =>
      Effect.suspend(() =>
        native.server.get(query.input.resource.attachmentId)
          ? Effect.succeed({})
          : Effect.fail({ _tag: "AssetAttachmentNotFoundError" }),
      ),
    runAtomCommand: async (
      _registry: unknown,
      command: unknown,
      target: { input: { attachmentId?: string } },
    ) => {
      if (command === native.remove && target.input.attachmentId) {
        native.deleted.push(target.input.attachmentId);
        native.server.delete(target.input.attachmentId);
        return { _tag: "Success", value: undefined };
      }
      throw new Error("Unexpected RPC command");
    },
  };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editingQueuedMessageIdsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
    dispatchingQueuedMessageIdsAtom: Atom.make<Record<string, true>>({}).pipe(Atom.keepAlive),
    useThreadOutboxMessages: () =>
      appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
    retryingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    threadOutboxShellStatusesAtom: Atom.make(new Map()),
  };
});

import {
  composerAttachmentUploadBlockReason,
  composerAttachmentUploadKey,
} from "../lib/composerAttachmentUploadQueue";
import type { DraftComposerAttachment } from "../lib/composerImages";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { preparedComposerAttachmentsAtom } from "./preparedComposerAttachments";
import {
  composerAttachmentUploadRequests,
  composerAttachmentUploadsAtom,
  createComposerAttachmentUploadWorker,
} from "./composer-attachment-uploads";
import {
  confirmThreadOutboxMessageQueued,
  enqueueThreadOutboxMessage,
  flattenQueuedThreadMessages,
  flushThreadOutbox,
  threadOutboxManager,
} from "./thread-outbox";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import * as drafts from "./use-composer-drafts";
import { prepareQueuedMessageAttachments } from "./threadOutboxDelivery";

const environmentId = EnvironmentId.make("environment-1");
const draftKey = "environment-1:thread-1";
const draftsUri = "file:///documents/composer-drafts/drafts.json";
const config = { environment: { capabilities: {} } };
const image: DraftComposerAttachment = {
  id: "image-1",
  type: "image",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 3,
  dataUrl: "data:image/png;base64,YWJj",
  previewUri: "data:image/png;base64,YWJj",
};
let disposeWorker: (() => void) | undefined;

const connectedAtom = Atom.make(true).pipe(Atom.keepAlive);
const requestsAtom = Atom.make((get) => {
  const connected = new Set(get(connectedAtom) ? [environmentId] : []);
  const disconnected = new Set(get(connectedAtom) ? [] : [environmentId]);
  const requests = composerAttachmentUploadRequests({
    drafts: get(drafts.composerDraftUploadSourcesAtom),
    prepared: get(preparedComposerAttachmentsAtom),
    queuedMessagesByThreadKey: get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
    editingQueuedMessageIds: {},
    knownEnvironmentIds: [environmentId],
    connectedEnvironmentIds: connected,
    disconnectedEnvironmentIds: disconnected,
    operableEnvironmentIds: connected,
    serverConfigs: new Map([[environmentId, config]]),
  });
  return { requests, disconnected };
});

function worker() {
  const { queue, dispose } = createComposerAttachmentUploadWorker(requestsAtom);
  disposeWorker = dispose;
  return queue;
}

function sendInput() {
  return {
    environmentId,
    attachments: drafts.getComposerDraftSnapshot(draftKey).attachments,
    connected: true,
    serverConfig: config,
    states: appAtomRegistry.get(composerAttachmentUploadsAtom),
  };
}

function queuedMessage(): QueuedThreadMessage {
  return {
    environmentId,
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    commandId: CommandId.make("command-1"),
    text: "Look at this",
    attachments: drafts.getComposerDraftSnapshot(draftKey).attachments,
    createdAt: "2026-10-17T00:00:00.000Z",
  };
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  native.files.clear();
  native.server.clear();
  native.deleted.length = 0;
  native.fault = null;
  native.canOperate = true;
  appAtomRegistry.set(connectedAtom, true);
  native.nextId = 0;
  native.nextUuid = 0;
  native.files.set(draftsUri, Buffer.from('{"schemaVersion":1,"drafts":{}}'));
  drafts.resetComposerDraftsLoadState();
  appAtomRegistry.set(drafts.composerDraftsAtom, {
    [draftKey]: { text: "Look at this", attachments: [image] },
  });
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  await drafts.flushComposerDrafts();
  await threadOutboxManager.load();
  native.transfer.mockReset();
  native.transfer.mockImplementation(async (uri, url, options) => {
    const bytes = native.files.get(uri)!;
    options.onProgress?.({ bytesSent: bytes.length, totalBytes: bytes.length });
    native.server.set(url.split("/").at(-1)!, bytes);
    return { status: 204 };
  });
});

afterEach(async () => {
  disposeWorker?.();
  disposeWorker = undefined;
  native.fault = null;
  native.files.set(draftsUri, Buffer.from('{"schemaVersion":1,"drafts":{}}'));
  drafts.resetComposerDraftsLoadState();
  await drafts.flushComposerDrafts();
  await flushThreadOutbox();
  vi.restoreAllMocks();
});

function uploadState() {
  return appAtomRegistry.get(composerAttachmentUploadsAtom)[
    composerAttachmentUploadKey(environmentId, image.id)
  ];
}

it.effect("uploads again at send time when the server swept a finished upload", () =>
  Effect.gen(function* () {
    const queue = worker();
    yield* Effect.promise(() => queue.settled());
    expect(uploadState()).toEqual({ status: "ready" });
    // The server sweeps pending uploads nothing claimed, here while the draft sat unsent for a day.
    yield* TestClock.setTime(Number.MAX_SAFE_INTEGER);
    native.server.delete("pending-1");

    const message = queuedMessage();
    yield* Effect.promise(() => enqueueThreadOutboxMessage(message));
    const prepared = yield* prepareQueuedMessageAttachments(message);
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") throw new Error("Outbox preparation abandoned");
    expect(prepared.prepared.pendingAttachmentIds).toEqual(["pending-2"]);
    expect(native.transfer).toHaveBeenCalledTimes(2);
  }),
);

it.effect("checks a restored upload again at send time, however recently it was verified", () =>
  Effect.gen(function* () {
    native.server.set("restored", new Uint8Array([1, 2, 3]));
    appAtomRegistry.set(drafts.composerDraftsAtom, {
      [draftKey]: {
        text: "Look at this",
        attachments: [
          { ...image, uploadedAttachmentId: "restored", uploadEnvironmentId: environmentId },
        ],
      },
    });
    const queue = worker();
    yield* Effect.promise(() => queue.settled());
    expect(native.transfer).not.toHaveBeenCalled();
    native.server.delete("restored");

    const message = queuedMessage();
    yield* Effect.promise(() => enqueueThreadOutboxMessage(message));
    const prepared = yield* prepareQueuedMessageAttachments(message);
    expect(prepared.status).toBe("ready");
    expect(native.transfer).toHaveBeenCalledOnce();
  }),
);

it("uploads a photo once while the rest of its batch is prepared, then keeps it in the draft", async () => {
  appAtomRegistry.set(drafts.composerDraftsAtom, {});
  const queue = worker();
  const fileUri = "file:///documents/t3-composer-attachments/photo.png";
  const { dataUrl: _dataUrl, ...fields } = image;
  const photo = { ...fields, fileUri } as DraftComposerAttachment;
  native.files.set(fileUri, new Uint8Array([1, 2, 3]));
  const operation = startComposerDraftOperation(draftKey);
  operation.prepared.add(photo);
  await queue.settled();
  expect(uploadState()).toEqual({ status: "ready" });
  await drafts.releaseUnusedComposerAttachmentFiles([photo]);
  expect(native.files.has(fileUri)).toBe(true);

  const joined = operation.prepared.withUploads([photo]);
  drafts.appendComposerDraftAttachments(draftKey, joined);
  operation.finish();
  await queue.settled();

  expect(native.transfer).toHaveBeenCalledOnce();
  expect(uploadState()).toEqual({ status: "ready" });
  expect(drafts.getComposerDraftSnapshot(draftKey).attachments).toMatchObject([
    { id: image.id, uploadedAttachmentId: "pending-1", uploadEnvironmentId: environmentId },
  ]);
});

it("keeps an upload running when its message is sent and the socket drops mid-upload", async () => {
  const transferStarted = Promise.withResolvers<void>();
  const finishTransfer = Promise.withResolvers<{ status: number }>();
  native.transfer.mockImplementationOnce(async (uri, url) => {
    native.server.set(url.split("/").at(-1)!, native.files.get(uri)!);
    transferStarted.resolve();
    return finishTransfer.promise;
  });
  const queue = worker();
  await transferStarted.promise;

  // Send enqueues the message, then clears the draft that owned the upload.
  await enqueueThreadOutboxMessage(queuedMessage());
  drafts.clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
  appAtomRegistry.set(connectedAtom, false);
  finishTransfer.resolve({ status: 204 });
  await queue.settled();

  expect(native.transfer).toHaveBeenCalledOnce();
  expect(native.deleted).toEqual([]);
  const [queued] = flattenQueuedThreadMessages(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  );
  expect(queued?.attachments[0]?.uploadedAttachmentId).toBe("pending-1");
});

it("keeps a draft's upload running when the last queued message leaves during a launch", async () => {
  const transferStarted = Promise.withResolvers<AbortSignal>();
  const finishTransfer = Promise.withResolvers<{ status: number }>();
  native.transfer.mockImplementationOnce(async (uri, url, { signal }) => {
    native.server.set(url.split("/").at(-1)!, native.files.get(uri)!);
    transferStarted.resolve(signal);
    return finishTransfer.promise;
  });
  const { queue, dispose } = createComposerAttachmentUploadWorker();
  disposeWorker = dispose;
  expect(native.transfer).not.toHaveBeenCalled();

  // Only its queued message makes the machine's session worth a request this early.
  await enqueueThreadOutboxMessage({
    ...queuedMessage(),
    threadId: ThreadId.make("thread-2"),
    attachments: [],
  });
  const signal = await transferStarted.promise;
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  expect(signal.aborted).toBe(false);
  finishTransfer.resolve({ status: 204 });
  await queue.settled();

  expect(uploadState()).toEqual({ status: "ready" });
  expect(native.transfer).toHaveBeenCalledOnce();
  expect(native.deleted).toEqual([]);
});

it.effect("sends each photo once when a later one finishes before the first", () =>
  Effect.gen(function* () {
    const finish = [1, 2].map(() => Promise.withResolvers<{ status: number }>());
    for (const { promise } of finish) native.transfer.mockReturnValueOnce(promise);
    appAtomRegistry.set(drafts.composerDraftsAtom, {
      [draftKey]: { text: "Look at these", attachments: [image, { ...image, id: "image-2" }] },
    });
    const queue = worker();
    const message = queuedMessage();
    yield* Effect.promise(() => enqueueThreadOutboxMessage(message));
    drafts.clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
    const send = yield* Effect.forkChild(prepareQueuedMessageAttachments(message), {
      startImmediately: true,
    });
    // The send asks the same first, so it waits for its photos once this answers.
    yield* Effect.promise(() => confirmThreadOutboxMessageQueued(message));
    const secondRecorded = Promise.withResolvers<void>();
    appAtomRegistry.subscribe(threadOutboxManager.queuedMessagesByThreadKeyAtom, (messages) => {
      const [queued] = flattenQueuedThreadMessages(messages);
      if (queued?.attachments[1]?.uploadedAttachmentId) secondRecorded.resolve();
    });
    finish[1]!.resolve({ status: 204 });
    yield* Effect.promise(() => secondRecorded.promise);
    finish[0]!.resolve({ status: 204 });
    yield* Fiber.join(send);
    yield* Effect.promise(() => queue.settled());
    expect(native.transfer).toHaveBeenCalledTimes(2);
  }),
);

it.each(["http", "permission"] as const)(
  "keeps a real %s upload failure blocking Send",
  async (failure) => {
    if (failure === "http") native.transfer.mockResolvedValueOnce({ status: 503 });
    if (failure === "permission") native.canOperate = false;
    const queue = worker();
    await queue.settled();
    expect(composerAttachmentUploadBlockReason(sendInput())).toBe(
      failure === "http"
        ? `Upload failed for '${image.name}' (503).`
        : "This connection cannot upload attachments.",
    );
    expect([...native.server.values()]).toEqual([]);
  },
);

it("uploads draft attachments for threads whose ids contain colons", () => {
  const keys = [
    "environment-1:thread-1",
    "environment-1:thread:mcp:namespace:key:0",
    "environment-1:command-1:fork",
    "environment-1:thread-1~queued-edit~run:1",
  ];
  const requests = composerAttachmentUploadRequests({
    drafts: Object.fromEntries(keys.map((key) => [key, { attachments: [{ ...image, id: key }] }])),
    prepared: [],
    queuedMessagesByThreadKey: {},
    editingQueuedMessageIds: {},
    knownEnvironmentIds: [environmentId],
    connectedEnvironmentIds: new Set([environmentId]),
    disconnectedEnvironmentIds: new Set(),
    operableEnvironmentIds: new Set([environmentId]),
    serverConfigs: new Map([[environmentId, config]]),
  });
  expect(requests.map((request) => [request.attachment.id, request.environmentId])).toEqual(
    keys.map((key) => [key, environmentId]),
  );
});
