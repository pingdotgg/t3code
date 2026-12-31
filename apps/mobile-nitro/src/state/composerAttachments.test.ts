import { scopedThreadKey } from "@t3tools/client-runtime/environment";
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
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  addPastedImages,
  addPastedTextAttachment,
  addSharedAttachmentFiles,
  addVoiceRecording,
  clearDraftAttachments,
  draftImportsPending,
  moveDraftAttachments,
  pickDraftAttachments,
  pickTextFile,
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
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";

const {
  registry,
  phaseAtoms,
  configAtoms,
  runAttachmentUploadCycle,
  uploadCacheFile,
  importAttachmentFiles,
  pickDocuments,
  takePhoto,
  readCacheFileBytes,
} = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtoms: new Map<string, unknown>(),
  configAtoms: new Map<string, unknown>(),
  runAttachmentUploadCycle: vi.fn(),
  uploadCacheFile: vi.fn(),
  importAttachmentFiles: vi.fn(),
  pickDocuments: vi.fn(),
  takePhoto: vi.fn(),
  readCacheFileBytes: vi.fn(),
}));

vi.mock("app-t3uikit", () => ({
  T3UIKit: vi.fn(function () {
    return { importAttachmentFiles, pickDocuments, takePhoto };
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
    readCacheFileBytes,
    uploadCacheFile,
    cancelUpload: () => {},
    removeCacheFiles: async () => {},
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
  environmentCatalog: { catalogValueAtom: Atom.make({ entries: new Map() }) },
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

it("saves a thread's unsent file with its draft until the message has left", async () => {
  const { environmentId } = environment("thread-files", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const key = `${environmentId}:thread`;

  await addPastedTextAttachment({ key, environmentId, text: "a long paste" });
  const attachments = readDraftAttachments(key);
  expect(readComposerDraft(key).files).toEqual({ environmentId, attachments });

  // A file attached while the first is on its way out is saved beside it, not over it.
  const release = takeDraftAttachments(key, environmentId, attachments);
  await addPastedTextAttachment({ key, environmentId, text: "another long paste" });
  const added = readDraftAttachments(key);
  expect(added).toHaveLength(1);
  expect(readComposerDraft(key).files?.attachments).toEqual([...attachments, ...added]);
  release();
  expect(readComposerDraft(key).files?.attachments).toEqual(added);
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
  expect(importAttachmentFiles.mock.lastCall?.at(-1)).toMatchObject({
    maxVideoBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  });
});

it("caps native copies for voice recordings and picked text files", async () => {
  const { environmentId } = environment("bounded-imports", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 2048 } } },
  });
  importAttachmentFiles.mockResolvedValueOnce({
    attachments: [
      {
        path: "composer-attachments/recording.m4a",
        name: "recording.m4a",
        mimeType: "audio/mp4",
        sizeBytes: 4096,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  await expect(
    addVoiceRecording({
      key: "bounded-voice-draft",
      environmentId,
      path: "/tmp/voice.m4a",
      driver: "codex",
      durationMillis: 1500,
      capabilities: undefined,
      selectableModels: [],
      decode: async () => new ArrayBuffer(0),
      signal: new AbortController().signal,
      maxBytes: 2048,
      existingCount: 0,
    }),
  ).rejects.toThrow();
  expect(importAttachmentFiles.mock.lastCall?.at(-1)).toMatchObject({
    maxVideoBytes: 2048,
  });

  pickDocuments.mockResolvedValueOnce({
    attachments: [
      {
        path: "composer-attachments/huge.json",
        name: "huge.json",
        mimeType: "application/json",
        sizeBytes: 513,
        kind: "file",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  readCacheFileBytes.mockClear();

  await expect(pickTextFile(512, "Too large")).rejects.toThrow("Too large");
  expect(pickDocuments.mock.lastCall?.at(-1)).toMatchObject({
    maxVideoBytes: 512,
  });
  expect(readCacheFileBytes).not.toHaveBeenCalled();

  // A camera video capped by the initial server must not be accepted if the draft moves to a server
  // with a higher cap while the camera is open.
  const larger = environment("camera-moved-large", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 100_000 } } },
  }).environmentId;
  const cameraCapture = Promise.withResolvers<unknown>();
  takePhoto.mockReturnValueOnce(cameraCapture.promise);
  const cameraPick = pickDraftAttachments({
    key: "camera-from",
    environmentId,
    source: "camera",
    readExistingCount: () => 0,
  });
  moveDraftAttachments("camera-from", "camera-to", larger);
  cameraCapture.resolve({
    attachments: [
      {
        path: "composer-attachments/clip.mp4",
        name: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 2049,
        kind: "video",
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  await cameraPick;
  expect(readDraftAttachments("camera-to")).toEqual([]);
});

const threadRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([]).pipe(Atom.keepAlive);
const threadShellAtom = Atom.family((_key: string) =>
  Atom.make<{ handoff: (ScopedThreadRef & { state: "departed" }) | null }>({ handoff: null }).pipe(
    Atom.keepAlive,
  ),
);

it("holds files to the limits of the server their thread moved to while they were copied", async () => {
  const { installMovedThreadDrafts } = await import("./threadRun.ts");
  const { waitForReviewCommentsLoaded } = await import("./reviewComments.ts");
  const stop = installMovedThreadDrafts();
  onTestFinished(stop);
  await Promise.all([waitForComposerDraftsLoaded(), waitForReviewCommentsLoaded()]);
  const capped = (name: string, maxUploadBytes: number) =>
    environment(name, "reconnecting", {
      environment: { capabilities: { fileAttachments: { maxUploadBytes } } },
    }).environmentId;
  const small = capped("moved-small", 10);
  const large = capped("moved-large", 1_000);
  const { environmentId: noFiles } = environment("moved-no-files", "reconnecting", {
    environment: { capabilities: {} },
  });
  const file = (name: string, sizeBytes: number, kind = "file") => ({
    path: `composer-attachments/${name}`,
    name,
    mimeType: kind === "image" ? "image/png" : "text/plain",
    sizeBytes,
    kind,
    width: 0,
    height: 0,
    thumbnailPath: "",
  });
  const files = [file("photo.png", 50, "image"), file("small.txt", 5), file("large.txt", 50)];
  const share = (key: string, environmentId: EnvironmentId) =>
    addSharedAttachmentFiles({
      key,
      environmentId,
      fileURLs: files.map(({ name }) => `file:///tmp/${name}`),
    });
  const pick = (key: string, environmentId: EnvironmentId) =>
    pickDraftAttachments({ key, environmentId, source: "files", readExistingCount: () => 0 });

  for (const [name, start, copy] of [
    ["share", share, importAttachmentFiles],
    ["pick", pick, pickDocuments],
  ] as const) {
    for (const [from, to, kept] of [
      [large, small, ["photo.png", "small.txt"]],
      [large, noFiles, ["photo.png"]],
      [small, large, ["photo.png", "small.txt", "large.txt"]],
    ] as const) {
      const copied = Promise.withResolvers<unknown>();
      copy.mockReturnValueOnce(copied.promise);
      const thread = { environmentId: from, threadId: ThreadId.make(`${name}-to-${to}`) };
      const moved = { environmentId: to, threadId: ThreadId.make(`${name}-from-${from}`) };
      const key = scopedThreadKey(thread);
      atoms.set(threadRefsAtom, [thread]);
      const importing = start(key, from);
      atoms.set(threadShellAtom(key), { handoff: { state: "departed", ...moved } });
      copied.resolve({ attachments: files, failedNames: [] });
      await importing;
      expect(readDraftAttachments(key)).toEqual([]);
      expect(
        readDraftAttachments(scopedThreadKey(moved)).map((attachment) => attachment.name),
      ).toEqual(kept);
      // Android cuts a copy off at this size, so the first server's smaller limit must not reach it.
      expect(copy.mock.lastCall?.at(-1)).toMatchObject({
        maxVideoBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      });
    }
  }
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: { cancel: vi.fn() } }));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadRefsAtom,
    quietThreadShellAtom: (ref: ScopedThreadRef) => threadShellAtom(scopedThreadKey(ref)),
  },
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
