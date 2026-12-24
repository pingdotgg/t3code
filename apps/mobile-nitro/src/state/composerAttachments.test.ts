import type { EditQueuedRunInput } from "@t3tools/client-runtime/operations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  MessageId,
  RunId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
} from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import {
  addPastedTextAttachment,
  addVoiceRecording,
  clearDraftAttachments,
  draftImportsPending,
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

const { registry, phaseAtoms, configAtoms, runAttachmentUploadCycle, uploadCacheFile } = vi.hoisted(
  () => ({
    registry: { current: undefined as unknown },
    phaseAtoms: new Map<string, unknown>(),
    configAtoms: new Map<string, unknown>(),
    runAttachmentUploadCycle: vi.fn(),
    uploadCacheFile: vi.fn(),
  }),
);

vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: async () => {},
    writeCacheFileBytes: async () => {},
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

it("references a raw voice recording inline in the draft text", async () => {
  const { environmentId } = environment("voice", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const key = "voice-draft";
  setComposerDraftText(key, "text 1");
  await addVoiceRecording({
    key,
    environmentId,
    path: "/recording.wav",
    driver: "codex",
    durationMillis: 1_000,
    capabilities: undefined,
    selectableModels: [],
    decode: async () => new ArrayBuffer(32_000),
    signal: new AbortController().signal,
    maxBytes: 1_000_000,
    existingCount: 0,
  });
  expect(readDraftAttachments(key)).toHaveLength(1);
  expect(readComposerDraft(key).text).toMatch(/\]\(t3-context:\/\/v1\/file\/[^)]+\)/);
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

it("saves without the queued file after deleting its last inline chip", async () => {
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
  const originalText = "Summarize " + formatComposerContextReference(record);
  beginQueuedRunEdit(ref, {
    runId,
    messageId: MessageId.make("message"),
    originalText,
    existingAttachments: [file],
    context: { version: 1, records: [record] },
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

it("saves a full queued message with its new recording unreferenced", async () => {
  const { beginQueuedRunEdit, composerDraftKey, saveQueuedRunEdit } =
    await import("./threadRun.ts");
  const { environmentId } = environment("full-edit", "connected", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded-clip" }),
  );
  const ref = { environmentId, threadId: ThreadId.make("thread") };
  const file = {
    type: "file",
    id: ChatAttachmentId.make("notes"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  } as const;
  const document = {
    version: 1,
    kind: "file",
    contextId: ComposerContextId.make("ctx-notes"),
    attachmentId: file.id,
    label: file.name,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  } as const;
  const mentions = Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS - 1 }, (_, index) => ({
    version: 1 as const,
    kind: "mention" as const,
    contextId: ComposerContextId.make(`mention-${index}`),
    label: `File ${index}`,
    path: `file-${index}.ts`,
  }));
  const records = [...mentions, document];
  const originalText = records.map(formatComposerContextReference).join(" ");
  beginQueuedRunEdit(ref, {
    runId,
    messageId: MessageId.make("message"),
    originalText,
    existingAttachments: [file],
    context: { version: 1, records },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const key = composerDraftKey(ref);
  await addVoiceRecording({
    key,
    environmentId,
    path: "/recording.wav",
    driver: "codex",
    durationMillis: 1_000,
    capabilities: undefined,
    selectableModels: [],
    decode: async () => new ArrayBuffer(32_000),
    signal: new AbortController().signal,
    maxBytes: 1_000_000,
    existingCount: 1,
  });
  const text = readComposerDraft(key).text.trim();
  const added = readDraftAttachments(key);
  expect(await saveQueuedRunEdit(ref, text, added, composerDraftContext(key, text))).toBeNull();
  expect(saved?.edit?.attachments).toHaveLength(2);
  expect(saved?.edit?.context?.records).toEqual(records);
  expect(saved?.text).toBe(originalText);
});
