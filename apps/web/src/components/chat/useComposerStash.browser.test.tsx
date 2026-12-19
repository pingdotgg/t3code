import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import {
  reviewCommentContextId,
  reviewCommentContextReference,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { readVoiceRecording, saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";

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
    pendingAnswer: null,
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

it("stashes the answer typed into an open question and leaves the hidden draft alone", async () => {
  const threadTarget = DraftId.make("stash-question-thread");
  const answerTarget = DraftId.make("stash-question-answer");
  using _draft = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(threadTarget);
      useComposerDraftStore.getState().clearComposerContent(answerTarget);
    },
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  useComposerDraftStore.getState().setPrompt(threadTarget, "Draft from before the question");
  const question = {
    id: "approach",
    header: "Approach",
    question: "Which approach?",
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  };
  const threadMention = (id: string) => ({
    version: 1 as const,
    kind: "thread" as const,
    contextId: toKindScopedComposerContextId("thread", id),
    label: `Thread ${id}`,
    title: `Thread ${id}`,
    environmentId: EnvironmentId.make("stash-env"),
    threadId: ThreadId.make(id),
  });
  const keptMention = threadMention("kept");
  // Question drafts keep a deleted chip's record for undo; it must not travel with the stash.
  const deletedMention = threadMention("deleted");
  const reviewComment = (id: string) => ({
    id,
    sectionId: "section",
    sectionTitle: "Changes",
    filePath: "src/app.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "L1",
    text: `Comment ${id}`,
    diff: "+const a = 1;",
  });
  // While a question is open, a pasted review comment's record lives on the hidden thread draft.
  const answerComment = reviewComment("in-answer");
  const draftComment = reviewComment("draft-only");
  const typedAnswer = `Next prompt, like ${formatInlineContextReference(threadContextReference(keptMention))} per ${formatInlineContextReference(reviewCommentContextReference(answerComment))} but smaller`;
  let answer = typedAnswer;
  const promptRef = { current: answer };
  await using _screen = await render(
    <ToastProvider timeout={0}>
      <Harness
        input={{
          ...queuedEditInput(threadTarget, promptRef),
          prompt: "Draft from before the question",
          pendingUserInputs: [
            {
              requestId: RuntimeRequestId.make("stash-question"),
              createdAt: "2026-12-10T00:00:00.000Z",
              dismissible: false,
              responseCapability: "live",
              questions: [question],
            },
          ],
          activePendingProgress: {
            questionIndex: 0,
            activeQuestion: question,
            activeDraft: { customAnswer: answer },
            selectedOptionValues: [],
            customAnswer: answer,
            resolvedAnswer: answer,
            usingCustomAnswer: true,
            answeredQuestionCount: 1,
            isLastQuestion: true,
            isComplete: true,
            canAdvance: true,
          },
          attachmentTargetKey: answerTarget,
          composerThreadContexts: [keptMention, deletedMention],
          composerReviewComments: [answerComment, draftComment],
          pendingAnswer: {
            draftTarget: answerTarget,
            clear: () => {
              answer = "";
            },
          },
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      typedAnswer,
    ]);
  });
  expect(
    usePromptStashStore.getState().entries[0]?.records?.map((record) => record.contextId),
  ).toEqual([keptMention.contextId, reviewCommentContextId(answerComment.id)]);
  expect(answer).toBe("");
  expect(promptRef.current).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(threadTarget)?.prompt).toBe(
    "Draft from before the question",
  );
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
