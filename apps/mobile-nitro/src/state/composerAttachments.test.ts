import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  addPastedTextAttachment,
  addVoiceRecording,
  clearDraftAttachments,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import { moveComposerDraft, readComposerDraft, setNewChatTarget } from "./composerDrafts.ts";

const { registry, phaseAtoms, configAtoms, runAttachmentUploadCycle, uploadCacheFile } = vi.hoisted(
  () => ({
    registry: { current: undefined as unknown },
    phaseAtoms: new Map<string, unknown>(),
    configAtoms: new Map<string, unknown>(),
    runAttachmentUploadCycle: vi.fn(),
    uploadCacheFile: vi.fn(),
  }),
);

let nextId = 0;
const writeCacheFileBytes = vi.fn(async () => {});
vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => String(++nextId),
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: async () => {},
    writeCacheFileBytes,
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
  atoms.set(config, serverConfig);
  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("keeps pastes and recordings with a moved draft and preserves attachment sources", async () => {
  const config = {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  };
  const { environmentId } = environment("paste", "reconnecting", config);
  const source = environment("source", "reconnecting", config);
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );

  const key = "paste:draft";
  const from = "source:draft";
  const target = {
    environmentId: source.environmentId,
    threadId: ThreadId.make("draft"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  setNewChatTarget(target, { attachments: [] });
  const paste = addPastedTextAttachment({
    key: from,
    environmentId: source.environmentId,
    text: "a long paste",
  });
  moveComposerDraft(from, key, { ...target, environmentId });
  moveDraftAttachments(from, key, environmentId);
  expect(draftImportsPending(key)).toBe(true);
  await paste;
  expect(draftImportsPending(key)).toBe(false);
  expect(readComposerDraft(key).newChatPicks?.attachments).toEqual(readDraftAttachments(key));
  const result = await uploadAttachmentsForSend(environmentId, [
    ...readDraftAttachments(key),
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

  writeCacheFileBytes.mockImplementationOnce(async () => {
    moveComposerDraft(key, from, target);
    moveDraftAttachments(key, from, source.environmentId);
  });
  await addVoiceRecording({
    key,
    environmentId,
    pcm: Promise.resolve(new ArrayBuffer(4)),
    signal: new AbortController().signal,
    maxBytes: 1_000_000,
    existingCount: 0,
  });
  expect(readComposerDraft(from).newChatPicks?.attachments.at(-1)?.mimeType).toBe("audio/wav");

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
