import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { createRef, useLayoutEffect, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { dismissContextMenu, showContextMenuFallback } from "../../contextMenuFallback";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { BackgroundThreadContext } from "./backgroundThread";
import { ToastProvider, toastManager } from "../ui/toast";
import { useComposerStash } from "./useComposerStash";
import { fileContextReference } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  verifyStashedAttachmentUpload: async () => ({ status: "verified" as const }),
}));

type StashInput = Parameters<typeof useComposerStash>[0];

function Harness({ input }: { input: StashInput }) {
  useComposerStash(input);
  return null;
}

it("keeps the draft when stashing while a pasted image is still compressing", async () => {
  const target = DraftId.make("stash-preparing-image");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  addPreparingComposerImages(target, [
    {
      id: "pasted",
      name: "shot.png",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  const environmentId = EnvironmentId.make("stash-env");
  const promptRef = { current: "Describe this screenshot" };
  const input = {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-thread") },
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
  } satisfies StashInput;
  await using _screen = await render(<Harness input={input} />);

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  await act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
    );
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Describe this screenshot");
  expect(countPreparingComposerImages(target)).toBe(1);
});

it("stashes a side chat's prompt when Mod+S is pressed inside its pane", async () => {
  const target = DraftId.make("stash-side-chat");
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
  const promptRef = { current: "Side chat question" };
  const input = {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-side-thread") },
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
  } satisfies StashInput;
  // SideThreadPane renders an on-screen side chat this way (inside RightPanelSheet on narrow layouts).
  await using screen = await render(
    <BackgroundThreadContext value>
      <div role="dialog" data-slot="sheet-popup" data-open="">
        <div data-side-chat-pane="stash-side-thread">
          <textarea aria-label="Side chat composer" />
          <Harness input={input} />
        </div>
      </div>
    </BackgroundThreadContext>,
  );

  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  await expect.element(composer).toHaveFocus();
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    composer.dispatchEvent(event);
  });

  await vi.waitFor(() => {
    expect(event.defaultPrevented).toBe(true);
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat question",
    ]);
  });
});

it("resets editor image history when stashing an image-only draft", async () => {
  const target = DraftId.make("stash-image-only");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  // 1x1 transparent PNG so browser image compression succeeds during stash encoding.
  const pngBytes = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
  ]);
  const file = new File([pngBytes], "shot.png", { type: "image/png" });
  const previewUrl = URL.createObjectURL(file);
  using _url = {
    [Symbol.dispose]: () => URL.revokeObjectURL(previewUrl),
  };
  useComposerDraftStore.getState().addImages(target, [
    {
      type: "image",
      id: "img-stash-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: file.size,
      previewUrl,
      file,
    },
  ]);

  const environmentId = EnvironmentId.make("stash-env");
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const onImageHistoryChange = vi.fn();
  let restoreEntry:
    | ((
        entry: typeof usePromptStashStore.getState extends () => { entries: readonly (infer E)[] }
          ? E
          : never,
      ) => Promise<void>)
    | undefined;

  function StashEditorHarness() {
    const promptRef = useRef("");
    const [historyResetKey, setHistoryResetKey] = useState(0);
    const { restoreStashEntryStable } = useComposerStash({
      environmentId,
      composerDraftTarget: target,
      promptRef,
      readAttachmentDraft: () => ({
        images: useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [],
        files: [],
      }),
      readTerminalContexts: () => [],
      routeThreadRef: { environmentId, threadId: ThreadId.make("stash-image-thread") },
      projectSelectionRequired: false,
      pendingUserInputs: [],
      activePendingProgress: null,
      prompt: "",
      composerMenuOpen: false,
      isComposerCollapsedMobile: false,
      composerPreviewAnnotations: [],
      composerReviewComments: [],
      composerThreadContexts: [],
      attachmentTargetKey: target,
      isComposerDraftTargetOpen: () => true,
      composerEditorRef: editorRef,
      isRevertingCheckpoint: () => false,
      pendingThreadImportsRef: { current: new Map() },
      setComposerCursor: vi.fn(),
      setComposerTrigger: vi.fn(),
      onDraftCleared: () => setHistoryResetKey((generation) => generation + 1),
      importContextRecords: () => new Map(),
      expandMobileComposer: vi.fn(),
    });
    useLayoutEffect(() => {
      restoreEntry = restoreStashEntryStable;
    });

    return (
      <ComposerPromptEditor
        draftKey={target}
        historyResetKey={historyResetKey}
        editorRef={editorRef}
        value=""
        cursor={0}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onImageHistoryChange={onImageHistoryChange}
        onPaste={() => {}}
      />
    );
  }

  await using screen = await render(<StashEditorHarness />);
  const currentEditor = (): Editor => {
    const el = screen.container.querySelector(".tiptap") as
      | (HTMLElement & { editor?: Editor })
      | null;
    if (!el?.editor) throw new Error("expected tiptap editor");
    return el.editor;
  };

  await act(() => {
    currentEditor().view.focus();
    expect(
      editorRef.current?.recordImageHistory({
        kind: "add",
        targetKey: target,
        images: [
          {
            id: "img-stash-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: file.size,
            file,
            index: 0,
          },
        ],
      }),
    ).toBe(true);
  });

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.images ?? []).toHaveLength(0);
    expect(usePromptStashStore.getState().entries).toHaveLength(1);
    expect(usePromptStashStore.getState().entries[0]?.pendingImageCount).toBe(0);
  });

  // Focused Undo and Redo must not replay the stashed image into the emptied draft.
  await act(() => {
    currentEditor().view.focus();
    currentEditor().commands.undo();
    currentEditor().commands.redo();
  });
  expect(onImageHistoryChange).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.images ?? []).toHaveLength(0);

  // Restoring the stashed entry brings the image back normally.
  const entry = usePromptStashStore.getState().entries[0]!;
  await act(async () => {
    await restoreEntry?.(entry);
  });
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.name),
  ).toEqual(["shot.png"]);
});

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
  const onMovedToStash = vi.fn();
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
  expect(onMovedToStash).toHaveBeenCalledTimes(1);
  expect(promptRef.current).toBe("");
});

it("leaves an edited queued message alone when the stash cannot hold all of it", async () => {
  const target = DraftId.make("stash-queued-edit-attachments");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up with a screenshot" };
  const onMovedToStash = vi.fn();
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: false, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(onMovedToStash).not.toHaveBeenCalled();
  expect(promptRef.current).toBe("Queued follow-up with a screenshot");
});

it("reports a failed file upload instead of asking to wait when stashing", async () => {
  const target = DraftId.make("stash-failed-upload");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  const environmentId = EnvironmentId.make("stash-env");
  const file = {
    id: "stash-failed-file",
    type: "file" as const,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: new File(["notes"], "notes.txt", { type: "text/plain" }),
  };
  const uploadingFile = { ...file, id: "stash-uploading-file" };
  const previousUploads = useAttachmentUploadStore.getState().uploadsByImageId;
  using _uploads = {
    [Symbol.dispose]: () =>
      useAttachmentUploadStore.setState({ uploadsByImageId: previousUploads }),
  };
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [uploadingFile.id]: { status: "uploading", environmentId, progress: 0 },
      [file.id]: { status: "failed", environmentId, reason: "Upload failed" },
    },
  });
  const promptRef = { current: "Summarize these notes" };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    readAttachmentDraft: () => ({ images: [], files: [uploadingFile, file] }),
  };
  await using _screen = await render(<Harness input={input} />);
  using toast = vi.spyOn(toastManager, "add").mockImplementation(() => "stash-toast");

  await act(pressStashShortcut);

  expect(toast).toHaveBeenCalledWith({
    type: "error",
    title: "Retry or remove failed file uploads before stashing this prompt",
  });
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Summarize these notes");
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

it("keeps a stashed prompt in the stash and preserves the thread draft while a question is open", async () => {
  const target = DraftId.make("stash-restore-during-question");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  useComposerDraftStore.getState().setPrompt(target, "Unsent draft before question");
  usePromptStashStore.getState().stashEntry({
    id: "stash-plain-during-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Follow up after the question",
    attachments: [],
    droppedImageNames: [],
  });
  const promptRef = { current: "" };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    pendingUserInputs: [
      {
        requestId: RuntimeRequestId.make("request-stash-question"),
        createdAt: "2026-01-01T00:00:00.000Z",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which file should change?",
            options: [{ label: "Strict", description: "Strict schema" }],
            multiSelect: false,
          },
        ],
        responseCapability: "live",
        dismissible: false,
      },
    ],
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Restore this prompt after the agent's question is answered.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Follow up after the question",
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
    "Unsent draft before question",
  );
  expect(promptRef.current).toBe("");
});

it("leaves the stash and focus alone on Mod+S while a dialog or context menu is open", async () => {
  const target = DraftId.make("stash-open-layers");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  using _contextMenu = { [Symbol.dispose]: () => dismissContextMenu(false) };
  usePromptStashStore.getState().stashEntry({
    id: "stash-existing",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Saved prompt",
    attachments: [],
    droppedImageNames: [],
  });
  const promptRef = { current: "" };
  const input = queuedEditInput(target, promptRef);

  await using screen = await render(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="dialog-popup" data-open="">
        <input aria-label="Name" />
      </div>
    </>,
  );

  const frames: FrameRequestCallback[] = [];
  using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return 0;
  });

  const dispatchModS = async (el: EventTarget) => {
    const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    const event = new KeyboardEvent("keydown", {
      key: "s",
      ...mod,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      el.dispatchEvent(event);
    });
    await act(() => {
      while (frames.length > 0) {
        for (const frame of frames.splice(0)) frame(0);
      }
    });
    return event;
  };

  const composerEl = screen.container.querySelector<HTMLElement>('[data-testid="composer"]')!;
  input.composerEditorRef.current = {
    focusAtEnd: () => composerEl.focus(),
  } as unknown as NonNullable<StashInput["composerEditorRef"]["current"]>;

  const dialogInput = screen.container.querySelector("input")!;
  dialogInput.focus();
  await expect.element(dialogInput).toHaveFocus();

  const restoreEvent = await dispatchModS(dialogInput);
  await expect.element(dialogInput).toHaveFocus();
  await vi.waitFor(() => {
    expect(restoreEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  promptRef.current = "Draft in composer";
  const stashInDialogEvent = await dispatchModS(dialogInput);
  await expect.element(dialogInput).toHaveFocus();
  await vi.waitFor(() => {
    expect(stashInDialogEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="sheet-popup" data-open="" />
    </>,
  );
  const sheetEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(sheetEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="sidebar" data-mobile="true" data-open="" />
    </>,
  );
  const mobileSidebarEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(mobileSidebarEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="dialog-popup" data-closed="" />
      <div role="dialog" data-slot="sidebar" data-mobile="true" data-closed="" />
      <div role="dialog" data-slot="sheet-popup" data-closed="">
        <div role="dialog" aria-label="Browser dialog" />
      </div>
      <div role="dialog" data-theme-editor-panel="" />
      <div role="dialog" aria-modal="false" />
    </>,
  );
  const menuPromise = showContextMenuFallback([{ id: "pin", label: "Pin" }]);
  const menuEl = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-context-menu="true"]');
    expect(el).not.toBeNull();
    expect(el?.contains(document.activeElement)).toBe(true);
    return el!;
  });
  const menuEvent = await dispatchModS(menuEl);
  await vi.waitFor(() => {
    expect(menuEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  dismissContextMenu(false);
  await expect(menuPromise).resolves.toBeNull();
  await vi.waitFor(() => {
    expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
  });
  const stashEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(stashEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft in composer",
      "Saved prompt",
    ]);
  });
});

it("restores a stashed prompt without a chip for a file the composer already holds", async () => {
  const target = DraftId.make("stash-restore-duplicate-file");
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
  const held = {
    type: "file" as const,
    id: "held-report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 4,
    file: new File(["%PDF"], "report.pdf", { type: "application/pdf" }),
  };
  useComposerDraftStore.getState().addFiles(target, [held], { appendReference: true });
  usePromptStashStore.getState().stashEntry({
    id: "stash-with-duplicate-file",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: `Summarise ${formatInlineContextReference(
      fileContextReference({ ...held, id: "stashed-report", file: null }),
    )} please`,
    attachments: [],
    files: [
      {
        id: "stashed-report",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
        attachmentId: "uploaded-report",
        environmentId,
      },
    ],
    droppedImageNames: [],
  });
  const promptRef = { current: useComposerDraftStore.getState().getComposerDraft(target)!.prompt };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    readAttachmentDraft: () => ({
      images: [],
      files: useComposerDraftStore.getState().getComposerDraft(target)!.files,
    }),
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const draft = useComposerDraftStore.getState().getComposerDraft(target)!;
  const chipIds = collectInlineContextIds(draft.prompt);
  const fileIds = new Set(draft.files.map((file) => `file_${file.id}`));
  expect(chipIds.filter((id) => !fileIds.has(id))).toEqual([]);
});
