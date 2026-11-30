import {
  ComposerContextId,
  EnvironmentId,
  RuntimeRequestId,
  SlackChannelId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { useComposerStash } from "./useComposerStash";

type StashInput = Parameters<typeof useComposerStash>[0];

type StashApi = ReturnType<typeof useComposerStash>;

function Harness({ input, ready }: { input: StashInput; ready?: (api: StashApi) => void }) {
  const api = useComposerStash(input);
  ready?.(api);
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

it("refuses a Slack stash while an agent question is open and keeps the entry", async () => {
  const target = DraftId.make("stash-slack-question");
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const environmentId = EnvironmentId.make("stash-env");
  const promptRef = { current: "" };
  const importContextRecords = vi.fn(() => new Map<string, string>());
  const contextId = ComposerContextId.make("slack_C0000000001");
  usePromptStashStore.getState().stashEntry({
    id: "stash-slack",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Ask about [#deploys](t3-context://v1/slack/slack_C0000000001)",
    attachments: [],
    droppedImageNames: [],
    records: [
      {
        version: 1,
        kind: "slack",
        contextId,
        label: "#deploys",
        channelId: SlackChannelId.make("C0000000001"),
      },
    ],
  });
  using toast = vi.spyOn(toastManager, "add");
  const input = {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [
      {
        requestId: RuntimeRequestId.make("question-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        questions: [],
        responseCapability: "message",
        dismissible: false,
      },
    ],
    activePendingProgress: null,
    prompt: "",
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
    importContextRecords,
    expandMobileComposer: vi.fn(),
  } satisfies StashInput;
  let api!: StashApi;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        api = value;
      }}
    />,
  );

  const [entry] = api.stashQueue;
  if (!entry) throw new Error("the stash entry was not queued");
  await act(() => api.restoreStashEntryStable(entry));

  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Stashed Slack conversations can't go in an answer" }),
  );
  expect(importContextRecords).not.toHaveBeenCalled();
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-slack");
});
