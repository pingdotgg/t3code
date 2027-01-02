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
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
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
  clearDraftAttachments,
  draftImportsPending,
  moveDraftAttachments,
  pickDraftAttachments,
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
  removeCacheFiles,
  fileContents,
} = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtoms: new Map<string, unknown>(),
  configAtoms: new Map<string, unknown>(),
  runAttachmentUploadCycle: vi.fn(),
  uploadCacheFile: vi.fn(),
  importAttachmentFiles: vi.fn(),
  pickDocuments: vi.fn(),
  removeCacheFiles: vi.fn(async (_path: string) => {}),
  fileContents: new Map<string, string>(),
}));

vi.mock("app-t3uikit", () => ({
  T3UIKit: vi.fn(function () {
    return { importAttachmentFiles, pickDocuments };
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
    readCacheFileBytes: async (path: string) => {
      if (!fileContents.has(path)) throw new Error("missing");
      return new TextEncoder().encode(fileContents.get(path)).buffer;
    },
    digest: (_algorithm: string, data: ArrayBuffer) => data,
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
});

it("attaches a file once when it is picked, pasted or shared again, and keeps a different one", async () => {
  const { environmentId } = environment("repeat", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000 } } },
  });
  const key = "repeat-draft";
  const file = (copy: string, contents: string, name: string) => {
    const path = `composer-attachments/${copy}`;
    fileContents.set(path, contents);
    const image = name.endsWith(".png");
    const mimeType = image ? "image/png" : "application/pdf";
    const size = { sizeBytes: 3, width: 0, height: 0, thumbnailPath: "" };
    return { path, name, mimeType, kind: image ? "image" : "file", ...size };
  };
  type PickedFile = ReturnType<typeof file>;
  const pick = (...attachments: PickedFile[]) => {
    pickDocuments.mockResolvedValueOnce({ attachments, failedNames: [] });
    return pickDraftAttachments({
      key,
      environmentId,
      source: "files",
      readExistingCount: () => 0,
    });
  };
  // As native code does, only the files asked for are copied.
  const copyAsked = (attachments: PickedFile[]) => {
    importAttachmentFiles.mockImplementationOnce(
      async (urls: string[], options: { selectionLimit: number }) => ({
        attachments: attachments.slice(0, Math.min(urls.length, options.selectionLimit)),
        failedNames: [],
      }),
    );
    return attachments.map(({ name }) => `file:///tmp/${name}`);
  };
  const share = (...attachments: PickedFile[]) =>
    addSharedAttachmentFiles({ key, environmentId, fileURLs: copyAsked(attachments) });
  const paste = (existingCount: number, ...attachments: PickedFile[]) =>
    addPastedImages({
      key,
      environmentId,
      existingCount,
      fileURLs: copyAsked(attachments),
      providerFailed: false,
      onFailure: () => {},
    });
  const added = () =>
    readDraftAttachments(key).map(({ path }) => path.slice("composer-attachments/".length));

  // Two photos can share a name, type and size, and two documents their contents.
  await pick(file("red", "red", "IMG_0001.png"), file("sky", "sky", "IMG_0001.png"));
  await pick(file("report", "pdf", "report.pdf"), file("copy", "pdf", "copy.pdf"));
  const first = ["red", "sky", "report", "copy"];
  expect(added()).toEqual(first);

  // The names native code gives a pasted image on iOS and Android, and a shared file.
  const uuid = (digit: string) => `${digit}F4C2A52-9A31-4F0E-8C55-1B2D3E4F5A6B`;
  removeCacheFiles.mockClear();
  await pick(file("picked", "red", "IMG_0001.png"));
  await paste(0, file("pasted-ios", "red", `pasted-${uuid("0")}.png`));
  await paste(0, file("pasted-android", "sky", `paste-${uuid("1")}.png`));
  await paste(0, file("pasted-document", "pdf", `${uuid("2")}-report.pdf`));
  await share(file("shared-0", "sky", "0-IMG_0001.png"), file("shared-1", "pdf", "1-report.pdf"));
  expect(added()).toEqual(first);
  expect(removeCacheFiles.mock.calls.flat()).toHaveLength(6);
  // Android cuts a pick to this limit, so a repeat must not count toward the free places.
  expect(pickDocuments).toHaveBeenLastCalledWith(
    expect.objectContaining({ selectionLimit: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }),
  );

  // A repeat does not take the last free place from the file after it.
  const lastPlace = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - first.length - 1;
  const repeat = file("repeat", "red", `pasted-${uuid("3")}.png`);
  await paste(lastPlace, repeat, file("new", "new", `pasted-${uuid("4")}.png`));
  expect(added()).toEqual([...first, "new"]);

  // Two imports at once are compared with each other, not only with the draft they began from.
  await Promise.all([
    share(file("late-share", "sun", "0-IMG_0001.png")),
    paste(0, file("late-paste", "sun", `pasted-${uuid("5")}.png`)),
  ]);
  expect(added()).toEqual([...first, "new", "late-share"]);

  // An attachment that cannot be read does not hide the copy behind it.
  fileContents.delete("composer-attachments/red");
  await pick(file("sky-again", "sky", "IMG_0001.png"));
  expect(added()).toEqual([...first, "new", "late-share"]);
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
