import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  flushComposerDraftPersistence,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { fileContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";

const uploadMocks = vi.hoisted(() => ({
  releasePersistedAttachmentUpload: vi.fn(),
}));
vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  releasePersistedAttachmentUpload: uploadMocks.releasePersistedAttachmentUpload,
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
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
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

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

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
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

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

it("restores distinct same-size files with the same name without discarding or releasing the second upload", async () => {
  uploadMocks.releasePersistedAttachmentUpload.mockReset();
  const target = DraftId.make("stash-distinct-same-size-files");
  const environmentId = EnvironmentId.make("stash-env");
  using _draft = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(target);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
    },
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };

  const firstFile = {
    type: "file" as const,
    id: "file-report-1",
    name: "report.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    file: new File(["aaaa"], "report.txt", { type: "text/plain" }),
    uploadedAttachmentId: "upload-report-1",
    uploadEnvironmentId: environmentId,
  };
  const secondFile = {
    type: "file" as const,
    id: "file-report-2",
    name: "report.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    file: new File(["bbbb"], "report.txt", { type: "text/plain" }),
    uploadedAttachmentId: "upload-report-2",
    uploadEnvironmentId: environmentId,
  };
  const firstRef = formatInlineContextReference(fileContextReference(firstFile));
  const secondRef = formatInlineContextReference(fileContextReference(secondFile));
  const store = useComposerDraftStore.getState();
  store.addFiles(target, [firstFile, secondFile], { appendReference: true });
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [firstFile.id]: {
        status: "ready",
        environmentId,
        attachmentId: "upload-report-1",
      },
      [secondFile.id]: {
        status: "ready",
        environmentId,
        attachmentId: "upload-report-2",
      },
    },
  });

  const promptRef = { current: `Compare ${firstRef} and ${secondRef} ` };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          readAttachmentDraft: () => ({
            images: [],
            files: useComposerDraftStore.getState().getComposerDraft(target)?.files ?? [],
          }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toHaveLength(1);
  });
  expect(usePromptStashStore.getState().entries[0]?.files?.map((file) => file.id)).toEqual([
    firstFile.id,
    secondFile.id,
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.files ?? []).toEqual([]);

  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });

  const restoredDraft = useComposerDraftStore.getState().getComposerDraft(target);
  expect(restoredDraft?.files.map((file) => [file.id, file.uploadedAttachmentId])).toEqual([
    [firstFile.id, "upload-report-1"],
    [secondFile.id, "upload-report-2"],
  ]);
  expect(restoredDraft?.prompt).toContain(firstRef);
  expect(restoredDraft?.prompt).toContain(secondRef);
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();
});

it("keeps the stash entry and saved uploads intact when draft storage reads or writes fail during restore", async () => {
  uploadMocks.releasePersistedAttachmentUpload.mockReset();
  const target = DraftId.make("stash-storage-failure-restore");
  const environmentId = EnvironmentId.make("stash-env");
  using _draft = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(target);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
    },
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };

  const stashedFile = {
    type: "file" as const,
    id: "file-stash-storage-fail",
    name: "design.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    file: new File(["design-bytes"], "design.pdf", { type: "application/pdf" }),
    uploadedAttachmentId: "upload-stash-storage-fail",
    uploadEnvironmentId: environmentId,
  };
  const [stashedImage] = hydrateImagesFromPersisted([
    {
      id: "image-stash-storage-fail",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const fileRef = formatInlineContextReference(fileContextReference(stashedFile));
  const store = useComposerDraftStore.getState();
  store.addFiles(target, [stashedFile], { appendReference: true });
  store.addImages(target, [stashedImage!]);
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [stashedFile.id]: {
        status: "ready",
        environmentId,
        attachmentId: "upload-stash-storage-fail",
      },
    },
  });

  const promptRef = { current: `Review ${fileRef} ` };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          readAttachmentDraft: () => ({
            images: useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [],
            files: useComposerDraftStore.getState().getComposerDraft(target)?.files ?? [],
          }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    const entry = usePromptStashStore.getState().entries[0];
    expect(entry?.files?.map((file) => file.id)).toEqual([stashedFile.id]);
    expect(entry?.attachments.map((image) => image.id)).toEqual([stashedImage!.id]);
    expect(entry?.pendingImageCount ?? 0).toBe(0);
  });
  expect(promptRef.current).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();

  // 1. Storage read failure on the draft store must abort restore without taking the stash entry or releasing uploads.
  let failDraftReads = true;
  let failDraftWrites = false;
  const originalGetItem = Storage.prototype.getItem;
  const originalSetItem = Storage.prototype.setItem;
  using _getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (failDraftReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
      throw new DOMException("Storage read denied", "SecurityError");
    }
    return originalGetItem.call(this, key);
  });
  using _setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (failDraftWrites && key === COMPOSER_DRAFT_STORAGE_KEY) {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Local storage is unavailable or full.");
  });
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  expect(usePromptStashStore.getState().entries[0]?.files?.map((file) => file.id)).toEqual([
    stashedFile.id,
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();
  expect(promptRef.current).toBe("");
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("attachment limit");

  // 2. Storage write/quota failure on the draft store must likewise preserve the stash entry and uploads intact.
  failDraftReads = false;
  failDraftWrites = true;
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toHaveLength(1);
    expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();
  });
  expect(promptRef.current).toBe("");
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();

  // 3. Once storage recovers, restoring succeeds with both the file and image intact.
  failDraftWrites = false;
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const restored = useComposerDraftStore.getState().getComposerDraft(target);
  expect(restored?.files.map((file) => [file.id, file.uploadedAttachmentId])).toEqual([
    [stashedFile.id, "upload-stash-storage-fail"],
  ]);
  expect(restored?.images.map((image) => image.id)).toEqual([stashedImage!.id]);
  expect(promptRef.current).toContain(fileRef);
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();
});

it("preserves text-only stash on quota failure, rejects conflicting stored photo bytes, and preserves concurrent tab prompts across restores and rollbacks", async () => {
  uploadMocks.releasePersistedAttachmentUpload.mockReset();
  const targetTextOnly = DraftId.make("stash-text-only-quota");
  const targetConflict = DraftId.make("stash-photo-conflict");
  const targetMerge = DraftId.make("stash-concurrent-merge");
  const environmentId = EnvironmentId.make("stash-env");

  const cleanupDraft = (target: ReturnType<typeof DraftId.make>) => {
    useComposerDraftStore.getState().clearComposerContent(target);
    flushComposerDraftPersistence();
    const raw = window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      delete parsed.state.draftsByThreadKey[target];
      window.localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(parsed));
    }
  };
  using _cleanup = {
    [Symbol.dispose]: () => {
      cleanupDraft(targetTextOnly);
      cleanupDraft(targetConflict);
      cleanupDraft(targetMerge);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };

  // 1. Text-only stash restore must survive a quota failure without being taken from the stash.
  const textPromptRef = { current: "Important text-only prompt" };
  await using textScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetTextOnly, textPromptRef)} />
    </ToastProvider>,
  );
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Important text-only prompt",
    ]);
  });
  expect(textPromptRef.current).toBe("");
  flushComposerDraftPersistence();

  const originalSetItem = Storage.prototype.setItem;
  let quotaMode: "off" | "all" | "large-only" = "all";
  using _setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === COMPOSER_DRAFT_STORAGE_KEY) {
      if (quotaMode === "all") {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      if (quotaMode === "large-only" && value.includes("data:image/png;base64,")) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
    }
    return originalSetItem.call(this, key, value);
  });

  await act(() => {
    textScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Local storage is unavailable or full.");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
    "Important text-only prompt",
  ]);
  expect(textPromptRef.current).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(targetTextOnly)).toBeNull();

  // 2. Once quota clears AND Tab B saves a concurrent prompt to storage, text-only restore merges
  // instead of overwriting Tab B's prompt.
  quotaMode = "off";
  const seedRaw = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ??
      JSON.stringify({
        version: 9,
        state: {
          draftsByThreadKey: {},
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      }),
  );
  seedRaw.state.draftsByThreadKey[targetTextOnly] = {
    prompt: "Tab B concurrent text",
    attachments: [],
  };
  originalSetItem.call(window.localStorage, COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(seedRaw));

  await act(() => {
    textScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(textPromptRef.current).toBe("Tab B concurrent text\n\nImportant text-only prompt");
  const persistedTextMerge = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(persistedTextMerge.state.draftsByThreadKey[targetTextOnly]?.prompt).toBe(
    "Tab B concurrent text\n\nImportant text-only prompt",
  );

  // 3. Conflicting stored photo bytes under the same ID keep the stash entry intact and preserve
  // Tab B's stored photo bytes and prompt.
  const conflictRecord = {
    id: "conflict-photo-id",
    name: "diagram.png",
    mimeType: "image/png",
    sizeBytes: 68,
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  };
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "stash-conflict-entry",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Stashed conflict prompt",
      attachments: [conflictRecord],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);
  const conflictRaw = JSON.parse(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
  const tabBPhotoRecord = {
    ...conflictRecord,
    dataUrl: "data:image/png;base64,VEFCQl9CWVRFUw==",
  };
  conflictRaw.state.draftsByThreadKey[targetConflict] = {
    prompt: "Tab B conflict prompt",
    attachments: [tabBPhotoRecord],
  };
  originalSetItem.call(
    window.localStorage,
    COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify(conflictRaw),
  );

  const conflictPromptRef = { current: "" };
  await using conflictScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetConflict, conflictPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    conflictScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Browser storage is unavailable, so the change was not kept.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "stash-conflict-entry",
  ]);
  expect(conflictPromptRef.current).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(targetConflict)).toBeNull();
  const persistedAfterConflict = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(persistedAfterConflict.state.draftsByThreadKey[targetConflict]).toEqual({
    prompt: "Tab B conflict prompt",
    attachments: [tabBPhotoRecord],
  });

  // 4. File + photo restore hitting quota on the photo preserves Tab B's stored draft untouched,
  // and a photo-only restore on recovery merges with Tab B's concurrent prompt instead of overwriting.
  const mergeFile = {
    id: "merge-stash-file",
    name: "spec.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    attachmentId: "upload-merge-stash-file",
    environmentId,
  };
  const mergePhoto = {
    id: "merge-stash-photo",
    name: "snap.png",
    mimeType: "image/png",
    sizeBytes: 68,
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  };
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "stash-file-and-photo",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "File and photo note",
      files: [mergeFile],
      attachments: [mergePhoto],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);
  const mergeRaw = JSON.parse(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
  mergeRaw.state.draftsByThreadKey[targetMerge] = {
    prompt: "Tab B important draft",
    attachments: [],
  };
  originalSetItem.call(window.localStorage, COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(mergeRaw));

  quotaMode = "large-only";
  const mergePromptRef = { current: "" };
  await using mergeScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetMerge, mergePromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    mergeScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Local storage is unavailable or full.");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "stash-file-and-photo",
  ]);
  const persistedAfterFilePhotoQuota = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(persistedAfterFilePhotoQuota.state.draftsByThreadKey[targetMerge]).toEqual({
    prompt: "Tab B important draft",
    attachments: [],
  });
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();

  // Photo-only restore merges with Tab B's concurrent prompt instead of overwriting it.
  quotaMode = "off";
  await act(() => {
    writePromptStashStorageForTest("");
    expect(
      usePromptStashStore.getState().stashEntry({
        id: "stash-photo-only",
        createdAt: "2026-04-01T00:00:00.000Z",
        prompt: "",
        attachments: [mergePhoto],
        droppedImageNames: [],
        unreadableImageNames: [],
      }).written,
    ).toBe(true);
  });
  await act(() => {
    mergeScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(mergePromptRef.current).toBe("Tab B important draft");
  const persistedAfterPhotoOnly = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(persistedAfterPhotoOnly.state.draftsByThreadKey[targetMerge]?.prompt).toBe(
    "Tab B important draft",
  );
  expect(
    persistedAfterPhotoOnly.state.draftsByThreadKey[targetMerge]?.attachments.map(
      (image: { id: string }) => image.id,
    ),
  ).toEqual([mergePhoto.id]);
});

function DoubleRestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button
      type="button"
      onClick={() => {
        const entry = stashQueue[0]!;
        void Promise.all([restoreStashEntryStable(entry), restoreStashEntryStable(entry)]);
      }}
    >
      Restore twice
    </button>
  );
}

it("guards overlapping restores of the same photo stash entry so the prompt is not duplicated", async () => {
  const target = DraftId.make("stash-overlapping-restore");
  using _cleanup = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(target);
      flushComposerDraftPersistence();
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "stash-overlap-photo-entry",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Restore me only once",
      attachments: [
        {
          id: "overlap-photo",
          name: "overlap.png",
          mimeType: "image/png",
          sizeBytes: 68,
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);
  const promptRef = { current: "" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <DoubleRestoreHarness input={queuedEditInput(target, promptRef)} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Restore me only once");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
    "Restore me only once",
  );
});

it("keeps stash and uploads intact on conflicting live photo bytes, unsaved duplicate storage failures, and file-only capacity overflow", async () => {
  uploadMocks.releasePersistedAttachmentUpload.mockReset();
  const targetConflictLive = DraftId.make("stash-live-photo-conflict");
  const targetUnsavedDup = DraftId.make("stash-unsaved-dup-photo");
  const targetAtCap = DraftId.make("stash-file-only-at-cap");
  const environmentId = EnvironmentId.make("stash-env");

  const cleanupDraft = (target: ReturnType<typeof DraftId.make>) => {
    useComposerDraftStore.getState().clearComposerContent(target);
    flushComposerDraftPersistence();
    const raw = window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      delete parsed.state.draftsByThreadKey[target];
      window.localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(parsed));
    }
  };
  using _cleanup = {
    [Symbol.dispose]: () => {
      cleanupDraft(targetConflictLive);
      cleanupDraft(targetUnsavedDup);
      cleanupDraft(targetAtCap);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };

  // 1. Conflicting same-ID photo bytes in the live draft (not even persisted yet) must NOT
  // pre-filter the photo and delete the stash entry.
  const liveBytesPhoto = {
    id: "same-id-live-conflict",
    name: "diagram.png",
    mimeType: "image/png",
    sizeBytes: 4,
    dataUrl: "data:image/png;base64,TElWRQ==",
  };
  const stashBytesPhoto = {
    id: "same-id-live-conflict",
    name: "diagram.png",
    mimeType: "image/png",
    sizeBytes: 4,
    dataUrl: "data:image/png;base64,U1RBUw==",
  };
  const [liveConflictImg] = hydrateImagesFromPersisted([liveBytesPhoto]);
  useComposerDraftStore.getState().addImages(targetConflictLive, [liveConflictImg!]);
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-live-photo-conflict",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Stash with different same-id photo",
      attachments: [stashBytesPhoto],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);

  const conflictPromptRef = { current: "" };
  await using conflictScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetConflictLive, conflictPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    conflictScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Browser storage is unavailable, so the change was not kept.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "entry-live-photo-conflict",
  ]);
  expect(conflictPromptRef.current).toBe("");

  // 2. Existing duplicate photo in live draft is UNSAVED: when draft storage rejects writes,
  // stash entry must stay intact; when storage recovers, restore persists it durably before taking stash.
  const unsavedDupRecord = {
    id: "unsaved-dup-photo-id",
    name: "dup.png",
    mimeType: "image/png",
    sizeBytes: 4,
    dataUrl: "data:image/png;base64,RFVQMQ==",
  };
  const [unsavedLiveImg] = hydrateImagesFromPersisted([unsavedDupRecord]);
  useComposerDraftStore.getState().addImages(targetUnsavedDup, [unsavedLiveImg!]);
  flushComposerDraftPersistence();
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-unsaved-dup-photo",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Restore unsaved dup",
      attachments: [unsavedDupRecord],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);

  const originalSetItem = Storage.prototype.setItem;
  let blockDraftWrites = true;
  using _setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (blockDraftWrites && key === COMPOSER_DRAFT_STORAGE_KEY) {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  const unsavedDupPromptRef = { current: "" };
  await using dupScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetUnsavedDup, unsavedDupPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    dupScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
      "entry-unsaved-dup-photo",
    ]);
  });
  expect(
    useComposerDraftStore.getState().getComposerDraft(targetUnsavedDup)?.persistedAttachments,
  ).toEqual([]);

  blockDraftWrites = false;
  await act(() => {
    dupScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const persistedDupRaw = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(persistedDupRaw.state.draftsByThreadKey[targetUnsavedDup]?.attachments).toEqual([
    unsavedDupRecord,
  ]);

  // 3. File-only stash restore when composer is at 100-attachment capacity must keep the stash
  // entry intact and MUST NOT release its only upload.
  const capFiles = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
    type: "file" as const,
    id: `cap-file-${index}`,
    name: `cap-${index}.txt`,
    mimeType: "text/plain",
    sizeBytes: 3,
    file: new File(["cap"], `cap-${index}.txt`, { type: "text/plain" }),
  }));
  useComposerDraftStore.getState().addFiles(targetAtCap, capFiles);
  flushComposerDraftPersistence();

  const stashedOnlyFile = {
    id: "stashed-only-file",
    name: "important.pdf",
    mimeType: "application/pdf",
    sizeBytes: 9,
    attachmentId: "upload-only-copy",
    environmentId,
  };
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-file-only-at-cap",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "",
      files: [stashedOnlyFile],
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);

  const capPromptRef = { current: "" };
  await using capScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetAtCap, capPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    capScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Some attachments were not restored");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "entry-file-only-at-cap",
  ]);
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();
});

it("succeeds on near-quota single-copy stash restore and restores the stash entry if still over quota", async () => {
  const target = DraftId.make("stash-near-quota-single-copy");
  using _cleanup = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(target);
      flushComposerDraftPersistence();
      const raw = window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        delete parsed.state.draftsByThreadKey[target];
        window.localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(parsed));
      }
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };

  const largePayload = "A".repeat(4000);
  const largePhoto = {
    id: "near-quota-photo",
    name: "large.png",
    mimeType: "image/png",
    sizeBytes: 3000,
    dataUrl: `data:image/png;base64,${btoa(largePayload)}`,
  };
  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-near-quota",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Near quota prompt",
      attachments: [largePhoto],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);
  flushComposerDraftPersistence();

  const originalSetItem = Storage.prototype.setItem;
  const originalGetItem = Storage.prototype.getItem;
  const stashSize = (originalGetItem.call(window.localStorage, PROMPT_STASH_STORAGE_KEY) ?? "")
    .length;
  const draftBaseSize = (
    originalGetItem.call(window.localStorage, COMPOSER_DRAFT_STORAGE_KEY) ?? ""
  ).length;
  // First: draft write still fails even with stash temporarily freed -> stash must be restored intact.
  let forceDraftQuotaFailure = true;
  let quotaErrorCount = 0;
  // Single-copy budget: fits one copy (~5.6KB), NOT two simultaneous copies (~11.1KB).
  const maxCombinedChars = draftBaseSize + stashSize + 500;
  using _quotaSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (forceDraftQuotaFailure && key === COMPOSER_DRAFT_STORAGE_KEY) {
      quotaErrorCount += 1;
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    if (key === COMPOSER_DRAFT_STORAGE_KEY || key === PROMPT_STASH_STORAGE_KEY) {
      const otherKey =
        key === COMPOSER_DRAFT_STORAGE_KEY ? PROMPT_STASH_STORAGE_KEY : COMPOSER_DRAFT_STORAGE_KEY;
      const otherLen = (originalGetItem.call(this, otherKey) ?? "").length;
      if (value.length + otherLen > maxCombinedChars) {
        quotaErrorCount += 1;
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
    }
    return originalSetItem.call(this, key, value);
  });

  const promptRef = { current: "" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(target, promptRef)} />
    </ToastProvider>,
  );

  // 1. Even with stash temporarily freed, draft write fails -> stash must be restored intact and retryable!
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Local storage is unavailable or full.");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "entry-near-quota",
  ]);
  expect(originalGetItem.call(window.localStorage, PROMPT_STASH_STORAGE_KEY)).toContain(
    "entry-near-quota",
  );
  expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();

  // 2. Single-copy budget: Attempt 1 hits quota (both copies cannot coexist), synchronous fallback succeeds!
  forceDraftQuotaFailure = false;
  quotaErrorCount = 0;
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(quotaErrorCount).toBe(1);
  expect(promptRef.current).toBe("Near quota prompt");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.persistedAttachments).toEqual([
    largePhoto,
  ]);
  expect(
    JSON.parse(originalGetItem.call(window.localStorage, PROMPT_STASH_STORAGE_KEY) as string).state
      .entries,
  ).toEqual([]);
});

it("survives Tab B clearing a shared draft on restore and refuses to release a valid upload on same-ID uploadId conflict", async () => {
  const targetShared = DraftId.make("stash-shared-tab-b-clear");
  const targetConflict = DraftId.make("stash-upload-id-conflict");
  const cleanupDraft = (target: ReturnType<typeof DraftId.make>) => {
    useComposerDraftStore.getState().clearComposerContent(target);
    useComposerDraftStore.getState().clearDraftThread(target);
    flushComposerDraftPersistence();
  };
  using _cleanup = {
    [Symbol.dispose]: () => {
      cleanupDraft(targetShared);
      cleanupDraft(targetConflict);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      uploadMocks.releasePersistedAttachmentUpload.mockReset();
    },
  };

  const envId = EnvironmentId.make("stash-env");

  // 1. Both tabs load the same draft; Tab B stashes & clears it in localStorage; Tab A restores it.
  const sharedPhoto = {
    id: "browser-shared-photo",
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 3,
    dataUrl: "data:image/png;base64,QUFB",
  };
  const [hydratedSharedPhoto] = hydrateImagesFromPersisted([sharedPhoto]);
  const sharedFile = {
    type: "file" as const,
    id: "browser-shared-file",
    name: "notes.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    file: null,
    uploadedAttachmentId: "valid-shared-att" as never,
    uploadEnvironmentId: envId,
  };
  const draftStore = useComposerDraftStore.getState();
  draftStore.setPrompt(targetShared, "Shared prompt");
  draftStore.addFiles(targetShared, [sharedFile], { appendReference: true });
  draftStore.addImages(targetShared, [hydratedSharedPhoto!]);
  expect(await draftStore.syncPersistedAttachments(targetShared, [sharedPhoto])).toBe("ok");
  flushComposerDraftPersistence();

  const savedPrompt = draftStore.getComposerDraft(targetShared)!.prompt;

  // Tab B stashes and clears the draft from localStorage.
  const rawDrafts = JSON.parse(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
  delete rawDrafts.state.draftsByThreadKey[targetShared];
  window.localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawDrafts));

  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-shared-tab-b-clear",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: savedPrompt,
      attachments: [sharedPhoto],
      files: [
        {
          id: sharedFile.id,
          name: sharedFile.name,
          mimeType: sharedFile.mimeType,
          sizeBytes: sharedFile.sizeBytes,
          attachmentId: sharedFile.uploadedAttachmentId,
          environmentId: envId,
        },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);

  const sharedPromptRef = { current: savedPrompt };
  await using sharedScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetShared, sharedPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    sharedScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const storedAfterRestore = JSON.parse(
    window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
  );
  expect(storedAfterRestore.state.draftsByThreadKey[targetShared]?.prompt).toBe(savedPrompt);
  expect(storedAfterRestore.state.draftsByThreadKey[targetShared]?.attachments).toEqual([
    sharedPhoto,
  ]);
  expect(storedAfterRestore.state.draftsByThreadKey[targetShared]?.files).toEqual([
    expect.objectContaining({ id: sharedFile.id, attachmentId: sharedFile.uploadedAttachmentId }),
  ]);

  // 2. Same local file ID with expired uploadId in composer vs valid uploadId in stash must fail closed
  // without consuming the stash or releasing the valid upload.
  uploadMocks.releasePersistedAttachmentUpload.mockReset();
  const expiredComposerFile = {
    type: "file" as const,
    id: "conflicting-upload-file",
    name: "spec.pdf",
    mimeType: "application/pdf",
    sizeBytes: 20,
    file: null,
    uploadedAttachmentId: "expired-old-att" as never,
    uploadEnvironmentId: envId,
  };
  draftStore.addFiles(targetConflict, [expiredComposerFile]);
  flushComposerDraftPersistence();

  writePromptStashStorageForTest("");
  expect(
    usePromptStashStore.getState().stashEntry({
      id: "entry-valid-upload-conflict",
      createdAt: "2026-04-01T00:00:00.000Z",
      prompt: "Stash with valid upload",
      attachments: [],
      files: [
        {
          id: expiredComposerFile.id,
          name: expiredComposerFile.name,
          mimeType: expiredComposerFile.mimeType,
          sizeBytes: expiredComposerFile.sizeBytes,
          attachmentId: "valid-fresh-att" as never,
          environmentId: envId,
        },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    }).written,
  ).toBe(true);

  const conflictPromptRef = {
    current: draftStore.getComposerDraft(targetConflict)!.prompt,
  };
  await using conflictScreen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(targetConflict, conflictPromptRef)} />
    </ToastProvider>,
  );
  await act(() => {
    conflictScreen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Browser storage is unavailable, so the change was not kept.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "entry-valid-upload-conflict",
  ]);
  expect(uploadMocks.releasePersistedAttachmentUpload).not.toHaveBeenCalled();
});
