import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const {
  registry,
  phaseAtom,
  configAtom,
  runAttachmentUploadCycle,
  uploadCacheFile,
  importAttachmentFiles,
  removeCacheFiles,
  showAlert,
} = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtom: { current: undefined as unknown },
  configAtom: { current: undefined as unknown },
  runAttachmentUploadCycle: vi.fn(),
  uploadCacheFile: vi.fn(),
  importAttachmentFiles: vi.fn(),
  removeCacheFiles: vi.fn(async () => {}),
  showAlert: vi.fn(async () => {}),
}));

vi.mock("app-t3uikit", () => ({
  T3UIKit: vi.fn(function () {
    return { importAttachmentFiles };
  }),
}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    writeCacheFile: async () => {},
    removeCacheFiles,
    uploadCacheFile,
    cancelUpload: () => {},
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ showAlert }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: () => phaseAtom.current },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://host" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: () => configAtom.current },
  sessionHasScope: () => true,
}));
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload: () => Effect.succeed({ status: "verified" }),
}));

it("uploads a picked attachment once, after its environment has reconnected", async () => {
  const phase = Atom.make<"reconnecting" | "connected">("reconnecting").pipe(Atom.keepAlive);
  const serverConfig = { environment: { capabilities: {} } };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { restoreDraftAttachments } = await import("./composerAttachments.ts");

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("draft", EnvironmentId.make("env"), [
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
  atoms.set(config, serverConfig);
  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("sends a folded paste as pasted text, and a picked file without a source", async () => {
  vi.resetModules();
  const serverConfig = {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  };
  registry.current = AtomRegistry.make();
  phaseAtom.current = Atom.make("reconnecting").pipe(Atom.keepAlive);
  configAtom.current = Atom.make(serverConfig).pipe(Atom.keepAlive);
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { addPastedTextAttachment, readDraftAttachments, uploadAttachmentsForSend } =
    await import("./composerAttachments.ts");
  const environmentId = EnvironmentId.make("env");

  await addPastedTextAttachment({ key: "draft", environmentId, text: "a long paste" });
  const result = await uploadAttachmentsForSend(environmentId, [
    ...readDraftAttachments("draft"),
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

  // A queued message being edited keeps its attachments outside the draft.
  await addPastedTextAttachment({
    key: "queued-edit",
    environmentId,
    text: "a long paste",
    existingAttachmentNames: ["pasted-text.txt"],
  });
  expect(readDraftAttachments("queued-edit").map(({ name }) => name)).toEqual([
    "pasted-text-2.txt",
  ]);
});

it("keeps a new chat queued when its upload hits a temporary server error", async () => {
  vi.resetModules();
  registry.current = AtomRegistry.make();
  phaseAtom.current = Atom.make("reconnecting").pipe(Atom.keepAlive);
  configAtom.current = Atom.make({
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  }).pipe(Atom.keepAlive);
  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://host/upload").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "uploaded" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  const { uploadAttachmentsForSend } = await import("./composerAttachments.ts");
  const send = () =>
    uploadAttachmentsForSend(EnvironmentId.make("env"), [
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
  vi.resetModules();
  registry.current = AtomRegistry.make();
  phaseAtom.current = Atom.make("connected").pipe(Atom.keepAlive);
  configAtom.current = Atom.make({ environment: { capabilities: {} } }).pipe(Atom.keepAlive);
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { restoreDraftAttachments, takeDraftAttachments, uploadAttachmentsForSend } =
    await import("./composerAttachments.ts");
  const environmentId = EnvironmentId.make("env");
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
  restoreDraftAttachments("draft", environmentId, [photo]);
  await uploadAttachmentsForSend(environmentId, [photo]);

  // Composer releases a refused send's hold before it puts the attachments back.
  takeDraftAttachments("draft", environmentId, [photo])();
  restoreDraftAttachments("draft", environmentId, [photo]);

  expect(await uploadAttachmentsForSend(environmentId, [photo])).toMatchObject({ _tag: "Ready" });
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("keeps pasted videos as video attachments and enforces server file-attachment capabilities", async () => {
  vi.resetModules();
  const atoms = AtomRegistry.make();
  const config = Atom.make<{
    environment: { capabilities: { fileAttachments?: { maxUploadBytes: number } } };
  }>({
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  }).pipe(Atom.keepAlive);
  registry.current = atoms;
  phaseAtom.current = Atom.make("reconnecting").pipe(Atom.keepAlive);
  configAtom.current = config;
  importAttachmentFiles.mockReset();
  removeCacheFiles.mockClear();
  showAlert.mockClear();
  const video = {
    path: "composer-attachments/id-ScreenRecording.mp4",
    name: "ScreenRecording.mp4",
    mimeType: "video/mp4",
    sizeBytes: 2048,
    kind: "video",
    width: 1179,
    height: 2556,
    thumbnailPath: "composer-attachments/id-thumbnail.jpg",
  };
  importAttachmentFiles.mockResolvedValue({ attachments: [video], failedNames: [] });
  const { addPastedImages, readDraftAttachments } = await import("./composerAttachments.ts");
  const environmentId = EnvironmentId.make("env");

  await addPastedImages({
    key: "video-draft",
    environmentId,
    fileURLs: ["file:///tmp/t3-composer-paste/batch/ScreenRecording.mp4"],
  });

  expect(importAttachmentFiles).toHaveBeenCalledWith(
    ["file:///tmp/t3-composer-paste/batch/ScreenRecording.mp4"],
    expect.objectContaining({ includeVideos: true }),
  );
  expect(readDraftAttachments("video-draft")).toEqual([
    expect.objectContaining({
      kind: "video",
      name: "ScreenRecording.mp4",
      mimeType: "video/mp4",
    }),
  ]);

  atoms.set(config, { environment: { capabilities: {} } });
  await addPastedImages({
    key: "unsupported-draft",
    environmentId,
    fileURLs: ["file:///tmp/t3-composer-paste/batch/ScreenRecording.mp4"],
  });

  expect(readDraftAttachments("unsupported-draft")).toEqual([]);
  expect(removeCacheFiles).toHaveBeenCalledWith(video.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(video.thumbnailPath);
  expect(showAlert).toHaveBeenCalled();
});
