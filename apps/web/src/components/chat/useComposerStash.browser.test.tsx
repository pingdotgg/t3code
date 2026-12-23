import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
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
import {
  type DirectSendStashedEntryInput,
  type QueuedMessageStashMove,
  useComposerStash,
} from "./useComposerStash";

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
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

function DeckHarness({ input }: { input: StashInput }) {
  const {
    stashQueue,
    stashCurrentPromptStable,
    restoreStashEntryStable,
    sendStashEntryStable,
    deleteStashEntryStable,
  } = useComposerStash(input);
  return (
    <div>
      <button type="button" data-action="stash" onClick={() => void stashCurrentPromptStable()}>
        Stash
      </button>
      {stashQueue.map((entry) => (
        <div key={entry.id} data-card={entry.id}>
          <button
            type="button"
            data-action="select"
            onClick={() => void restoreStashEntryStable(entry)}
          >
            {entry.prompt}
          </button>
          <button type="button" data-action="send" onClick={() => void sendStashEntryStable(entry)}>
            Send
          </button>
          <button type="button" data-action="delete" onClick={() => deleteStashEntryStable(entry)}>
            Delete
          </button>
        </div>
      ))}
    </div>
  );
}

it("swaps a non-empty front draft into #1 when clicking a card and leaves no blank card when front is empty", async () => {
  const target = DraftId.make("stash-swap-target");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Card A" };
  const focusAtEnd = vi.fn();
  const baseInput = {
    ...queuedEditInput(target, promptRef),
    composerEditorRef: { current: { focusAtEnd } as never },
  };
  await using screen = await render(<DeckHarness input={baseInput} />);

  // Stash Card A, then Card B -> deck is [Card B (#1), Card A (#2)].
  await act(() => {
    screen.container.querySelector<HTMLButtonElement>('[data-action="stash"]')!.click();
  });
  await vi.waitFor(() => expect(promptRef.current).toBe(""));

  promptRef.current = "Card B";
  await act(() => {
    screen.container.querySelector<HTMLButtonElement>('[data-action="stash"]')!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Card B",
      "Card A",
    ]);
  });

  // Front has active WIP text -> clicking Card A swaps WIP text into #1 without losing anything.
  promptRef.current = "Active front WIP";
  const cardAButton = Array.from(
    screen.container.querySelectorAll<HTMLButtonElement>('[data-action="select"]'),
  ).find((button) => button.textContent === "Card A")!;
  await act(() => {
    cardAButton.click();
  });
  await vi.waitFor(() => {
    expect(promptRef.current).toBe("Card A");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
    "Active front WIP",
    "Card B",
  ]);

  // Empty (whitespace-only) front -> clicking Card B loads it directly with NO blank card created.
  promptRef.current = "   \n  ";
  const cardBButton = Array.from(
    screen.container.querySelectorAll<HTMLButtonElement>('[data-action="select"]'),
  ).find((button) => button.textContent === "Card B")!;
  await act(() => {
    cardBButton.click();
  });
  await vi.waitFor(() => {
    expect(promptRef.current).toBe("Card B");
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
    "Active front WIP",
  ]);
});

it("directly sends a stashed card without wiping the front draft and restores it on send failure", async () => {
  const target = DraftId.make("stash-direct-send");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Follow-up card" };
  let lastRequest: DirectSendStashedEntryInput | null = null;
  const onDirectSendStashEntry = vi.fn((request: DirectSendStashedEntryInput) => {
    lastRequest = request;
    request.onAccepted();
    return true;
  });

  await using screen = await render(
    <DeckHarness
      input={{
        ...queuedEditInput(target, promptRef),
        onDirectSendStashEntry,
      }}
    />,
  );

  await act(() => {
    screen.container.querySelector<HTMLButtonElement>('[data-action="stash"]')!.click();
  });
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // Keep a separate WIP draft in the front composer while directly sending the stashed card.
  promptRef.current = "Unsent front draft";
  await act(() => {
    screen.container.querySelector<HTMLButtonElement>('[data-action="send"]')!.click();
  });
  await vi.waitFor(() => expect(onDirectSendStashEntry).toHaveBeenCalledTimes(1));
  expect(lastRequest!.payload.prompt).toBe("Follow-up card");
  expect(usePromptStashStore.getState().entries).toEqual([]);
  // Front draft stays completely intact!
  expect(promptRef.current).toBe("Unsent front draft");

  // If the server rejects the send after acceptance, onFailure puts the card back in stash.
  await act(() => {
    lastRequest!.onFailure();
  });
  expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
    "Follow-up card",
  ]);
  expect(promptRef.current).toBe("Unsent front draft");
});

it("scopes stashed cards per thread and never auto-sends after front draft clears", async () => {
  const threadATarget = DraftId.make("stash-thread-a");
  const threadBTarget = DraftId.make("stash-thread-b");
  using _draftA = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(threadATarget),
  };
  using _draftB = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(threadBTarget),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const envId = EnvironmentId.make("stash-env");
  const promptRefA = { current: "Thread A stashed card" };
  const promptRefB = { current: "" };
  const onDirectSendA = vi.fn(() => true);

  await using screen = await render(
    <div>
      <div data-pane="thread-a">
        <DeckHarness
          input={{
            ...queuedEditInput(threadATarget, promptRefA),
            routeThreadRef: { environmentId: envId, threadId: ThreadId.make("thread-a") },
            onDirectSendStashEntry: onDirectSendA,
          }}
        />
      </div>
      <div data-pane="thread-b">
        <DeckHarness
          input={{
            ...queuedEditInput(threadBTarget, promptRefB),
            routeThreadRef: { environmentId: envId, threadId: ThreadId.make("thread-b") },
          }}
        />
      </div>
    </div>,
  );

  await act(() => {
    screen.container
      .querySelector<HTMLButtonElement>('[data-pane="thread-a"] [data-action="stash"]')!
      .click();
  });
  await vi.waitFor(() => {
    expect(screen.container.querySelectorAll('[data-pane="thread-a"] [data-card]')).toHaveLength(1);
  });
  // Thread B stays isolated from Thread A's deck.
  expect(screen.container.querySelectorAll('[data-pane="thread-b"] [data-card]')).toHaveLength(0);

  // Simulating front composer sending & clearing never auto-sends back-row cards.
  await act(() => {
    useComposerDraftStore.getState().setPrompt(threadATarget, "Front message sent");
    useComposerDraftStore.getState().clearComposerContent(threadATarget);
  });
  expect(onDirectSendA).not.toHaveBeenCalled();
  expect(screen.container.querySelectorAll('[data-pane="thread-a"] [data-card]')).toHaveLength(1);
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
