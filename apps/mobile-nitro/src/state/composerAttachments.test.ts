import type { EditQueuedRunInput } from "@t3tools/client-runtime/operations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  MessageId,
  RunId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import {
  addPastedImages,
  addPastedTextAttachment,
  addSharedAttachmentFiles,
  clearDraftAttachments,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  composerDraftContext,
  readComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
} from "./composerDrafts.ts";

const {
  registry,
  phaseAtoms,
  configAtoms,
  runAttachmentUploadCycle,
  uploadCacheFile,
  importAttachmentFiles,
  removeCacheFiles,
} = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtoms: new Map<string, unknown>(),
  configAtoms: new Map<string, unknown>(),
  runAttachmentUploadCycle: vi.fn(),
  uploadCacheFile: vi.fn(),
  importAttachmentFiles: vi.fn(),
  removeCacheFiles: vi.fn(async () => {}),
}));

vi.mock("app-t3uikit", () => ({
  T3UIKit: vi.fn(function () {
    return { importAttachmentFiles };
  }),
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    readDocumentFile: async () => undefined,
    readCacheFile: async () => undefined,
    writeDocumentFile: async () => {},
    writeCacheFile: async () => {},
    uploadCacheFile,
    cancelUpload: () => {},
    removeCacheFiles,
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: (id: string) => phaseAtoms.get(id) },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://host" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: (id: string) => configAtoms.get(id) },
  sessionHasScope: () => true,
}));
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload: () => Effect.succeed({ status: "verified" }),
}));

// One module instance for the file: re-importing it per test re-evaluates the workspace packages
// it pulls in, which under a loaded CI runner outlasted the test timeout. Each test gets its own
// environment and draft key instead, since the module keys all of its state by those.
const atoms = AtomRegistry.make();
registry.current = atoms;

function environment<Phase extends string, Config>(name: string, phase: Phase, config: Config) {
  const environmentId = EnvironmentId.make(name);
  const phaseAtom = Atom.make<Phase>(phase).pipe(Atom.keepAlive);
  const configAtom = Atom.make<Config | null>(config).pipe(Atom.keepAlive);
  phaseAtoms.set(environmentId, phaseAtom);
  configAtoms.set(environmentId, configAtom);
  return { environmentId, phaseAtom, configAtom };
}

it("uploads a picked attachment once, after its environment has reconnected", () => {
  const serverConfig = { environment: { capabilities: {} } };
  const {
    environmentId,
    phaseAtom: phase,
    configAtom: config,
  } = environment<"reconnecting" | "connected", typeof serverConfig>(
    "reconnect",
    "reconnecting",
    serverConfig,
  );
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("reconnect-draft", environmentId, [
    {
      id: "attachment",
      kind: "image",
      path: "composer-attachments/photo.png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1,
      width: 1,
      height: 1,
      thumbnailPath: "",
    },
  ]);
  expect(runAttachmentUploadCycle).not.toHaveBeenCalled();

  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  atoms.set(phase, "reconnecting");
  atoms.set(config, null);
  atoms.set(phase, "connected");
  atoms.set(config, serverConfig);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("sends a folded paste as pasted text, and a picked file without a source", async () => {
  const { environmentId } = environment("paste", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );

  await addPastedTextAttachment({ key: "paste-draft", environmentId, text: "a long paste" });
  const result = await uploadAttachmentsForSend(environmentId, [
    ...readDraftAttachments("paste-draft"),
    {
      id: "picked",
      kind: "file",
      path: "composer-attachments/notes.txt",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      width: 0,
      height: 0,
      thumbnailPath: "",
    },
  ]);

  expect(result._tag === "Ready" && result.references).toEqual([
    expect.objectContaining({ type: "file", source: { _tag: "pasted-text" } }),
    expect.not.objectContaining({ source: expect.anything() }),
  ]);

  // Reopening the same queued edit reuses its key while the canceled paste is still writing.
  const canceled = addPastedTextAttachment({ key: "queued-edit", environmentId, text: "old" });
  clearDraftAttachments("queued-edit", environmentId);
  expect(draftImportsPending("queued-edit")).toBe(false);
  const reopened = addPastedTextAttachment({
    key: "queued-edit",
    environmentId,
    text: "a long paste",
    existingAttachmentNames: ["pasted-text.txt"],
  });
  await Promise.all([canceled, reopened]);
  expect(readDraftAttachments("queued-edit").map(({ name }) => name)).toEqual([
    "pasted-text-2.txt",
  ]);
});

it("keeps a pasted picture ahead of a text pasted while the picture was copied", async () => {
  const { environmentId } = environment("added-order", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const key = "added-order-draft";
  const copied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(copied.promise);
  const picture = addPastedImages({
    key,
    environmentId,
    existingCount: 0,
    fileURLs: ["file:///tmp/picture.png"],
    providerFailed: false,
    onFailure: () => {},
  });
  await addPastedTextAttachment({ key, environmentId, text: "a long paste" });
  copied.resolve({
    attachments: [
      {
        path: "attachments/picture.png",
        name: "picture.png",
        mimeType: "image/png",
        sizeBytes: 12,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  await picture;

  expect(readDraftAttachments(key).map(({ name }) => name)).toEqual([
    "picture.png",
    "pasted-text.txt",
  ]);
});

it("keeps a moved draft's text ahead of a picture still being copied when it moved", async () => {
  const { environmentId } = environment("moved-order", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  await addPastedTextAttachment({ key: "moved-order-edit", environmentId, text: "a long paste" });
  const copied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(copied.promise);
  const picture = addPastedImages({
    key: "moved-order-edit",
    environmentId,
    existingCount: 0,
    fileURLs: ["file:///tmp/picture.png"],
    providerFailed: false,
    onFailure: () => {},
  });
  moveDraftAttachments("moved-order-edit", "moved-order-thread", environmentId);
  copied.resolve({
    attachments: [
      {
        path: "attachments/picture.png",
        name: "picture.png",
        mimeType: "image/png",
        sizeBytes: 12,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  await picture;

  expect(readDraftAttachments("moved-order-thread").map(({ name }) => name)).toEqual([
    "pasted-text.txt",
    "picture.png",
  ]);
});

it("lands a paste still being written in the draft its queued edit moved to", async () => {
  const { environmentId } = environment("paste-moved", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const paste = addPastedTextAttachment({ key: "moved-edit", environmentId, text: "a long paste" });

  moveDraftAttachments("moved-edit", "moved-thread", environmentId);
  expect(draftImportsPending("moved-edit")).toBe(false);
  expect(draftImportsPending("moved-thread")).toBe(true);
  await paste;

  expect(readDraftAttachments("moved-edit")).toEqual([]);
  expect(readDraftAttachments("moved-thread")).toHaveLength(1);
  expect(draftImportsPending("moved-thread")).toBe(false);
});

it("keeps a new chat queued when its upload hits a temporary server error", async () => {
  const { environmentId } = environment("temporary-error", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://host/upload").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "uploaded" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  const send = () =>
    uploadAttachmentsForSend(environmentId, [
      {
        id: "picked",
        kind: "file",
        path: "composer-attachments/RpcClientError.log",
        name: "RpcClientError.log",
        mimeType: "text/plain",
        sizeBytes: 1,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ]);

  uploadCacheFile.mockResolvedValueOnce(503);
  expect(await send()).toMatchObject({ _tag: "Failed", temporary: true });

  uploadCacheFile.mockResolvedValueOnce(413);
  expect(await send()).toMatchObject({ _tag: "Failed", temporary: false });

  // A missing cached file fails the same way on every attempt, whatever its name says.
  uploadCacheFile.mockRejectedValueOnce(new Error("file not found"));
  expect(await send()).toMatchObject({ _tag: "Failed", temporary: false });
});

it("keeps a refused send's finished upload when its attachments go back in the draft", async () => {
  const { environmentId } = environment("refused-send", "connected", {
    environment: { capabilities: {} },
  });
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const photo = {
    id: "attachment",
    kind: "image",
    path: "composer-attachments/photo.png",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 1,
    width: 1,
    height: 1,
    thumbnailPath: "",
  } as const;
  restoreDraftAttachments("refused-draft", environmentId, [photo]);
  await uploadAttachmentsForSend(environmentId, [photo]);

  // Composer releases a refused send's hold before it puts the attachments back.
  takeDraftAttachments("refused-draft", environmentId, [photo])();
  restoreDraftAttachments("refused-draft", environmentId, [photo]);

  expect(await uploadAttachmentsForSend(environmentId, [photo])).toMatchObject({ _tag: "Ready" });
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("keeps a late paste saved with the draft while the outbox takes it", async () => {
  const { environmentId } = environment("new-chat", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const target = {
    environmentId,
    threadId: ThreadId.make("draft"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  setNewChatTarget(target, { runtimeMode: "approval-required", attachments: [] });
  const key = `${environmentId}:draft`;

  await addPastedTextAttachment({ key, environmentId, text: "a long paste" });

  const attachments = readDraftAttachments(key);
  expect(attachments).toHaveLength(1);
  const release = takeDraftAttachments(key, environmentId, attachments);
  expect(readDraftAttachments(key)).toHaveLength(0);
  release();
  expect(readComposerDraft(key).newChatPicks).toEqual({
    runtimeMode: "approval-required",
    attachments,
  });
});

it("attaches a document pasted on iOS under its original name, within the server's file cap", async () => {
  const { environmentId } = environment("paste-file", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 10 } } },
  });
  const staged = "0F4C2A52-9A31-4F0E-8C55-1B2D3E4F5A6B";
  const file = (name: string, sizeBytes: number) => ({
    path: `composer-attachments/${name}`,
    name: `${staged}-${name}`,
    mimeType: "application/pdf",
    sizeBytes,
    kind: "file",
    width: 0,
    height: 0,
    thumbnailPath: "",
  });
  importAttachmentFiles.mockResolvedValue({
    attachments: [file("Q3 report 100%.pdf", 5), file("scan.pdf", 11)],
    failedNames: [],
  });
  const onFailure = vi.fn();

  await addPastedImages({
    key: "paste-file-draft",
    environmentId,
    existingCount: 0,
    fileURLs: [
      `file:///tmp/t3-composer-paste/${staged}-Q3%20report%20100%25.pdf`,
      `file:///tmp/t3-composer-paste/${staged}-scan.pdf`,
    ],
    providerFailed: false,
    onFailure,
  });

  expect(readDraftAttachments("paste-file-draft")).toMatchObject([
    { kind: "file", name: "Q3 report 100%.pdf", sizeBytes: 5 },
  ]);
  expect(onFailure).toHaveBeenCalledTimes(1);
});

it("re-checks the live attachment cap after async shared-file import", async () => {
  const { environmentId } = environment("share-cap", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const key = "share-cap-draft";
  const initialCount = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 3;
  restoreDraftAttachments(
    key,
    environmentId,
    Array.from({ length: initialCount }, (_, index) => ({
      id: `existing-${index}`,
      kind: "image" as const,
      path: `composer-attachments/existing-${index}.png`,
      name: `existing-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 10,
      width: 1,
      height: 1,
      thumbnailPath: "",
    })),
  );
  const copied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(copied.promise);
  removeCacheFiles.mockClear();

  const sharing = addSharedAttachmentFiles({
    key,
    environmentId,
    fileURLs: ["file:///tmp/s1.png", "file:///tmp/s2.png", "file:///tmp/s3.png"],
  });

  // Two more attachments arrive while the share import is still copying into cache, leaving 1 slot.
  await addPastedTextAttachment({ key, environmentId, text: "first concurrent paste" });
  await addPastedTextAttachment({ key, environmentId, text: "second concurrent paste" });

  copied.resolve({
    attachments: [
      {
        path: "composer-attachments/s1.png",
        name: "s1.png",
        mimeType: "image/png",
        sizeBytes: 12,
        kind: "image",
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
      {
        path: "composer-attachments/s2.png",
        name: "s2.png",
        mimeType: "image/png",
        sizeBytes: 12,
        kind: "image",
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
      {
        path: "composer-attachments/s3.png",
        name: "s3.png",
        mimeType: "image/png",
        sizeBytes: 12,
        kind: "image",
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  const result = await sharing;
  expect(result.addedCount).toBe(1);
  expect(result.warnings).toHaveLength(1);
  expect(readDraftAttachments(key)).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  expect(removeCacheFiles).toHaveBeenCalledWith("composer-attachments/s2.png");
  expect(removeCacheFiles).toHaveBeenCalledWith("composer-attachments/s3.png");
});

it("validates shared files against the target environment after a draft moves mid-import", async () => {
  const { environmentId: sourceEnv } = environment("share-env-source", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const { environmentId: noFilesEnv } = environment("share-env-no-files", "reconnecting", {
    environment: { capabilities: {} },
  });
  const { environmentId: smallCapEnv } = environment("share-env-small-cap", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 10 } } },
  });

  // Case 1: moved to an environment that does not support file attachments.
  const noFilesCopied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(noFilesCopied.promise);
  removeCacheFiles.mockClear();

  const shareToNoFiles = addSharedAttachmentFiles({
    key: "share-move-1:draft",
    environmentId: sourceEnv,
    fileURLs: ["file:///tmp/photo.png", "file:///tmp/report.pdf"],
  });
  moveDraftAttachments("share-move-1:draft", "share-move-1:moved", noFilesEnv);
  noFilesCopied.resolve({
    attachments: [
      {
        path: "composer-attachments/photo.png",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 12,
        kind: "image",
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
      {
        path: "composer-attachments/report.pdf",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 8,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  const noFilesResult = await shareToNoFiles;
  expect(noFilesResult.addedCount).toBe(1);
  expect(noFilesResult.warnings).toHaveLength(1);
  expect(readDraftAttachments("share-move-1:moved").map(({ name }) => name)).toEqual(["photo.png"]);
  expect(removeCacheFiles).toHaveBeenCalledWith("composer-attachments/report.pdf");

  // Case 2: moved to an environment with a tighter file upload limit.
  const smallCapCopied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(smallCapCopied.promise);
  removeCacheFiles.mockClear();

  const shareToSmallCap = addSharedAttachmentFiles({
    key: "share-move-2:draft",
    environmentId: sourceEnv,
    fileURLs: ["file:///tmp/small.txt", "file:///tmp/large.txt"],
  });
  moveDraftAttachments("share-move-2:draft", "share-move-2:moved", smallCapEnv);
  smallCapCopied.resolve({
    attachments: [
      {
        path: "composer-attachments/small.txt",
        name: "small.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
      {
        path: "composer-attachments/large.txt",
        name: "large.txt",
        mimeType: "text/plain",
        sizeBytes: 11,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  const smallCapResult = await shareToSmallCap;
  expect(smallCapResult.addedCount).toBe(1);
  expect(smallCapResult.warnings).toHaveLength(1);
  expect(readDraftAttachments("share-move-2:moved").map(({ name }) => name)).toEqual(["small.txt"]);
  expect(removeCacheFiles).toHaveBeenCalledWith("composer-attachments/large.txt");

  // Case 3: moved from a smaller-cap environment to a larger-cap environment.
  // Native import must copy up to the protocol ceiling so Android does not truncate the file to
  // the source environment's smaller cap + 1 byte before target validation runs.
  const largerCapCopied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(largerCapCopied.promise);
  removeCacheFiles.mockClear();

  const shareToLargerCap = addSharedAttachmentFiles({
    key: "share-move-3:draft",
    environmentId: smallCapEnv,
    fileURLs: ["content://provider/document.txt"],
  });
  expect(importAttachmentFiles).toHaveBeenLastCalledWith(
    ["content://provider/document.txt"],
    expect.objectContaining({ maxVideoBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES }),
  );
  moveDraftAttachments("share-move-3:draft", "share-move-3:moved", sourceEnv);
  largerCapCopied.resolve({
    attachments: [
      {
        path: "composer-attachments/document.txt",
        name: "document.txt",
        mimeType: "text/plain",
        sizeBytes: 50,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  const largerCapResult = await shareToLargerCap;
  expect(largerCapResult).toEqual({ addedCount: 1, warnings: [] });
  expect(readDraftAttachments("share-move-3:moved")).toMatchObject([
    { kind: "file", name: "document.txt", sizeBytes: 50 },
  ]);
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: { cancel: vi.fn() } }));
vi.mock("./threads.ts", () => ({
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
    editQueuedRun: {
      run: (_: unknown, { input }: { input: EditQueuedRunInput }) =>
        Effect.sync(() => {
          saved = input;
        }),
    },
  },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("live"),
    quietThreadAtom: () => Atom.make({ projection: { runs: [{ id: runId, status: "queued" }] } }),
  },
}));

const runId = RunId.make("queued");
let saved: EditQueuedRunInput | undefined;

it("saves without the queued file and mention whose chips were deleted", async () => {
  const { beginQueuedRunEdit, composerDraftKey, saveQueuedRunEdit } =
    await import("./threadRun.ts");
  const { environmentId } = environment("backspace", "connected", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const ref = { environmentId, threadId: ThreadId.make("thread") };
  const file = {
    type: "file",
    id: ChatAttachmentId.make("notes"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  } as const;
  const record = {
    version: 1,
    kind: "file",
    contextId: ComposerContextId.make("ctx-notes"),
    attachmentId: file.id,
    label: file.name,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  } as const;
  const mention = threadContextRecord({ ...ref, threadId: ThreadId.make("other") }, "Other");
  const originalText = `Summarize ${[record, mention].map(formatComposerContextReference).join(" ")}`;
  beginQueuedRunEdit(ref, {
    runId,
    messageId: MessageId.make("message"),
    originalText,
    existingAttachments: [file],
    context: { version: 1, records: [record, mention] },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const key = composerDraftKey(ref);
  expect(readComposerDraft(key).text).toBe(originalText);
  setComposerDraftText(key, "Summarize ");
  const text = readComposerDraft(key).text.trim();
  expect(text).toBe("Summarize");
  expect(await saveQueuedRunEdit(ref, text, [], composerDraftContext(key, text))).toBeNull();
  expect(saved?.edit?.attachments).toEqual([]);
  expect(saved?.edit?.context?.records).toEqual([]);
});
