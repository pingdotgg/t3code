import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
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
