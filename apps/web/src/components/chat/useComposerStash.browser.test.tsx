import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { readVoiceRecording, saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";

const releaseUpload = vi.hoisted(() => vi.fn());
vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  releasePersistedAttachmentUpload: releaseUpload,
  verifyStashedAttachmentUpload: async ({ attachmentId }: { attachmentId: string }) =>
    attachmentId.startsWith("expired-")
      ? { status: "missing" as const }
      : { status: "verified" as const },
}));

type StashInput = Parameters<typeof useComposerStash>[0];

function Harness({ input }: { input: StashInput }) {
  useComposerStash(input);
  return null;
}

function queuedEditInput(
  target: ReturnType<typeof DraftId.make>,
  promptRef: { current: string },
  editingQueuedMessage?: StashInput["editingQueuedMessage"],
): StashInput {
  const environmentId = EnvironmentId.make("stash-env");
  return {
    environmentId,
    linkedEnvironments: new Map(),
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-queued-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
    ...(editingQueuedMessage ? { editingQueuedMessage } : {}),
  };
}

function pressStashShortcut() {
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
  );
}

it("moves an edited queued message to the stash and ends the edit", async () => {
  const target = DraftId.make("stash-queued-edit");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up, edited" };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Queued follow-up, edited",
    ]);
  });
  await vi.waitFor(() => expect(promptRef.current).toBe(""));
  expect(onMovedToStash).toHaveBeenCalledTimes(1);
});

it("restores a stashed code fragment with its first-line indentation", async () => {
  const target = DraftId.make("stash-leading-indent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const original = '    if ready:\n        print("go")';
  const promptRef = { current: original };
  await using _screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([original]);
  });
  expect(promptRef.current).toBe("");

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe(original);
});

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable } = useComposerStash(input);
  return (
    <button
      type="button"
      onClick={() => {
        const entry = usePromptStashStore.getState().entries[0];
        if (entry) void restoreStashEntryStable(entry);
      }}
    >
      Restore
    </button>
  );
}

it("keeps a stashed prompt in the stash until its images finish saving", async () => {
  const target = DraftId.make("stash-restore-while-saving");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const [screenshot] = hydrateImagesFromPersisted([
    {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const held = Promise.withResolvers<() => void>();
  FileReader.prototype.readAsDataURL = function (blob) {
    FileReader.prototype.readAsDataURL = read;
    held.resolve(() => read.call(this, blob));
  };
  using _reader = {
    [Symbol.dispose]: () => {
      FileReader.prototype.readAsDataURL = read;
    },
  };
  const promptRef = { current: "Look at this screenshot" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          readAttachmentDraft: () => ({ images: [screenshot!], files: [] }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  const finishReading = await held.promise;
  expect(promptRef.current).toBe("");

  await act(() => screen.container.querySelector("button")!.click());

  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Look at this screenshot",
  ]);
  expect(promptRef.current).toBe("");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Restore this prompt once its images are saved.");
  });

  finishReading();
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries[0]?.attachments.map((image) => image.id)).toEqual(
      ["stashed-screenshot"],
    );
  });
  await act(() => screen.container.querySelector("button")!.click());

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Look at this screenshot");
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.id),
  ).toEqual(["stashed-screenshot"]);
});

it("keeps a stashed file that shares metadata with a draft file", async () => {
  const target = DraftId.make("stash-file-same-metadata");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const environmentId = EnvironmentId.make("stash-env");
  const draftFile = {
    type: "file" as const,
    id: "draft-file",
    name: "same.log",
    mimeType: "text/plain",
    sizeBytes: 4,
    file: null,
    uploadedAttachmentId: "draft-upload",
    uploadEnvironmentId: environmentId,
  };
  const draftReference = formatInlineContextReference({
    kind: "file",
    contextId: toKindScopedComposerContextId("file", draftFile.id),
    label: draftFile.name,
  });
  const promptRef = { current: draftReference };
  useComposerDraftStore.getState().addFiles(target, [draftFile]);
  useComposerDraftStore.getState().setPrompt(target, draftReference);
  usePromptStashStore.getState().stashEntry({
    id: "stash-file-same-metadata",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "Stashed log",
    attachments: [],
    droppedImageNames: [],
    files: [
      {
        id: "stashed-file",
        name: draftFile.name,
        mimeType: draftFile.mimeType,
        sizeBytes: draftFile.sizeBytes,
        attachmentId: "stashed-upload",
        environmentId,
      },
    ],
  });
  await using screen = await render(<RestoreHarness input={queuedEditInput(target, promptRef)} />);

  await act(() => screen.container.querySelector("button")!.click());

  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.files).toEqual([
    draftFile,
    expect.objectContaining({ id: "stashed-file", uploadedAttachmentId: "stashed-upload" }),
  ]);
  expect(promptRef.current).toContain(draftReference);
  expect(promptRef.current).toContain("Stashed log");

  usePromptStashStore.getState().stashEntry({
    id: "stash-file-same-metadata-again",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "Stashed log",
    attachments: [],
    droppedImageNames: [],
    files: [
      {
        id: "stashed-file",
        name: draftFile.name,
        mimeType: draftFile.mimeType,
        sizeBytes: draftFile.sizeBytes,
        attachmentId: "stashed-upload",
        environmentId,
      },
    ],
  });
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.files.filter((file) => file.uploadedAttachmentId === "stashed-upload"),
  ).toHaveLength(1);
  expect(promptRef.current.match(/file_stashed-file/g)).toHaveLength(1);
});

it("a stashed file takes the place of a draft file that lost its upload", async () => {
  const target = DraftId.make("stash-file-placeholder");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const environmentId = EnvironmentId.make("stash-env");
  const placeholder = {
    type: "file" as const,
    id: "placeholder-file",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    file: null,
  };
  const placeholderReference = formatInlineContextReference({
    kind: "file",
    contextId: toKindScopedComposerContextId("file", placeholder.id),
    label: placeholder.name,
  });
  const promptRef = { current: placeholderReference };
  useComposerDraftStore.getState().addFiles(target, [placeholder]);
  useComposerDraftStore.getState().setPrompt(target, placeholderReference);
  usePromptStashStore.getState().stashEntry({
    id: "stash-file-placeholder",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "Use this note",
    attachments: [],
    droppedImageNames: [],
    files: [
      {
        id: "stashed-file",
        name: placeholder.name,
        mimeType: placeholder.mimeType,
        sizeBytes: placeholder.sizeBytes,
        attachmentId: "stashed-upload",
        environmentId,
      },
    ],
  });
  await using screen = await render(<RestoreHarness input={queuedEditInput(target, promptRef)} />);

  await act(() => screen.container.querySelector("button")!.click());
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.files).toEqual([
    expect.objectContaining({ id: "stashed-file", uploadedAttachmentId: "stashed-upload" }),
  ]);
  expect(promptRef.current).toContain("file_stashed-file");
  expect(promptRef.current).not.toContain("file_placeholder-file");
});

it("a full composer turns stashed recordings away without deleting what other drafts need", async () => {
  releaseUpload.mockReset();
  const target = DraftId.make("stash-files-needed-elsewhere");
  const sending = DraftId.make("stash-files-needed-by-send");
  const sent = Promise.withResolvers<void>();
  using _cleanup = {
    [Symbol.dispose]: () => {
      sent.resolve();
      useComposerDraftStore.getState().clearComposerContent(target);
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY);
    },
  };
  const environmentId = EnvironmentId.make("stash-env");
  const recording = new File([new Uint8Array([1, 2, 3, 4])], "recording-other-tab.wav", {
    type: "audio/wav",
  });
  const saved = { name: recording.name, sizeBytes: recording.size };
  saveVoiceRecording(recording);
  await vi.waitFor(async () => expect(await readVoiceRecording(saved)).not.toBeNull());
  const stashed = (id: string, name: string) => ({
    id,
    name,
    mimeType: recording.type,
    sizeBytes: recording.size,
    attachmentId: `${id}-upload`,
    environmentId,
  });
  const otherTabFile = stashed("other-tab", recording.name);
  const drafts = useComposerDraftStore.getState();
  drafts.addFiles(
    target,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
      type: "file" as const,
      id: `full-${index}`,
      name: `${index}.log`,
      mimeType: "text/plain",
      sizeBytes: 4,
      file: null,
      uploadedAttachmentId: `full-${index}-upload`,
      uploadEnvironmentId: environmentId,
    })),
  );
  drafts.addFiles(sending, [
    {
      type: "file",
      id: "sending",
      name: "recording-sending.wav",
      mimeType: recording.type,
      sizeBytes: recording.size,
      file: null,
      uploadedAttachmentId: "sending-upload",
      uploadEnvironmentId: environmentId,
    },
  ]);
  drafts.clearComposerContent(sending, { keepSavedUntil: sent.promise });
  localStorage.setItem(
    COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify({
      state: {
        draftsByThreadKey: {
          "other-tab-thread": { prompt: "", attachments: [], files: [otherTabFile] },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
      version: 9,
    }),
  );
  usePromptStashStore.getState().stashEntry({
    id: "stash-files-needed-elsewhere",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "",
    attachments: [],
    droppedImageNames: [],
    files: [
      otherTabFile,
      stashed("sending", "recording-sending.wav"),
      stashed("unneeded", "recording-unneeded.wav"),
    ],
  });
  await using screen = await render(
    <RestoreHarness input={queuedEditInput(target, { current: "" })} />,
  );

  await act(() => screen.container.querySelector("button")!.click());

  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(releaseUpload.mock.calls.map(([upload]) => upload.attachmentId)).toEqual([
    "unneeded-upload",
  ]);
  expect(await readVoiceRecording(saved)).not.toBeNull();
});

it("keeps a stashed thread mention from an unlinked environment in the stash", async () => {
  const target = DraftId.make("stash-restore-foreign-thread");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const foreignThread = {
    version: 1 as const,
    kind: "thread" as const,
    contextId: toKindScopedComposerContextId("thread", "foreign"),
    label: "Foreign thread",
    title: "Foreign thread",
    environmentId: EnvironmentId.make("other-env"),
    threadId: ThreadId.make("foreign-thread"),
  };
  const promptRef = { current: "Compare with the other thread" };
  const importContextRecords = vi.fn(() => new Map());
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          composerThreadContexts: [foreignThread],
          importContextRecords,
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(promptRef.current).toBe(""));

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Stashed thread mentions belong to another environment",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Compare with the other thread",
  ]);
  expect(promptRef.current).toBe("");
  expect(importContextRecords).not.toHaveBeenCalled();
});

it("leaves the composer draft alone on Mod+S while a file editor outside the composer has focus", async () => {
  const target = DraftId.make("stash-outside-editor");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Draft in composer" };
  await using screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);
  // The file editor is a contenteditable inside a shadow root, so its key events target the host.
  const host = document.createElement("diffs-container");
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  host.attachShadow({ mode: "open" }).append(editor);
  screen.container.append(host);
  editor.focus();

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await act(() => {
    editor.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);

  promptRef.current = "Draft stashed from the composer";
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft stashed from the composer",
    ]);
  });
});

function DeleteHarness({ input }: { input: StashInput }) {
  const { deleteStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => deleteStashEntryStable(stashQueue[0]!)}>
      Delete
    </button>
  );
}

it("deletes a stashed voice recording's saved bytes with its stash entry", async () => {
  const target = DraftId.make("stash-delete-recording");
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const recording = new File([new Uint8Array([1, 2, 3, 4])], "recording-59964.wav", {
    type: "audio/wav",
  });
  const saved = { name: recording.name, sizeBytes: recording.size };
  saveVoiceRecording(recording);
  await vi.waitFor(async () => expect(await readVoiceRecording(saved)).not.toBeNull());
  usePromptStashStore.getState().stashEntry({
    id: "stash-recording",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "Listen to this",
    attachments: [],
    droppedImageNames: [],
    files: [
      {
        id: "recording",
        name: recording.name,
        mimeType: recording.type,
        sizeBytes: recording.size,
        attachmentId: "pending-recording-wav",
        environmentId: EnvironmentId.make("stash-env"),
      },
    ],
  });
  const promptRef = { current: "" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <DeleteHarness input={queuedEditInput(target, promptRef)} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  await vi.waitFor(async () => expect(await readVoiceRecording(saved)).toBeNull());
});

it("keeps a recording another tab's saved draft names", async () => {
  using _drafts = {
    [Symbol.dispose]: () => removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY),
  };
  const recording = new File([new Uint8Array([1, 2, 3, 4])], "recording-62086.wav", {
    type: "audio/wav",
  });
  const saved = { name: recording.name, sizeBytes: recording.size };
  const savedAt = Date.parse("2026-12-19T00:00:00.000Z");
  using clock = vi.spyOn(Date, "now").mockReturnValue(savedAt);
  const stale = new File([new Uint8Array([9])], "recording-62085.wav", { type: "audio/wav" });
  saveVoiceRecording(recording);
  saveVoiceRecording(stale);
  await vi.waitFor(async () => {
    expect(await readVoiceRecording(saved)).not.toBeNull();
    expect(await readVoiceRecording({ name: stale.name, sizeBytes: 1 })).not.toBeNull();
  });
  // Another tab saves its draft naming the recording; this tab's store never loads it.
  localStorage.setItem(
    COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify({
      state: {
        draftsByThreadKey: {
          "other-tab-thread": {
            prompt: "",
            attachments: [],
            files: [
              { id: "recording", name: recording.name, mimeType: recording.type, sizeBytes: 4 },
            ],
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
      version: 9,
    }),
  );
  expect(
    Object.values(useComposerDraftStore.getState().draftsByThreadKey).some((draft) =>
      draft.files.some((file) => file.name === recording.name),
    ),
  ).toBe(false);

  clock.mockReturnValue(savedAt + 2 * 60 * 60 * 1000);
  const next = new File([new Uint8Array([5])], "recording-62087.wav", { type: "audio/wav" });
  saveVoiceRecording(next);
  // The unreferenced recording going away shows the prune ran.
  await vi.waitFor(async () =>
    expect(await readVoiceRecording({ name: stale.name, sizeBytes: 1 })).toBeNull(),
  );
  expect(await readVoiceRecording(saved)).not.toBeNull();
});
