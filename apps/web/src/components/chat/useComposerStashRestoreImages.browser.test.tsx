import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { DraftId, composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { useComposerStash } from "./useComposerStash";

type StashInput = Parameters<typeof useComposerStash>[0];

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
      Restore
    </button>
  );
}

const stashedImage = (id: string, name = "screenshot.png") => ({
  id,
  name,
  mimeType: "image/png",
  sizeBytes: 68,
  dataUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
});
const imageChip = (id: string, label: string) =>
  formatInlineContextReference({ kind: "image", contextId: `image_${id}`, label });

it.each([
  {
    name: "the stash holds the same image twice",
    stashed: [
      stashedImage("stashed-screenshot"),
      stashedImage("stashed-copy"),
      stashedImage("stashed-diagram", "diagram.png"),
    ],
    pendingImports: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2,
    restoredPrompt: `Review ${imageChip("stashed-screenshot", "screenshot.png")} ${imageChip("stashed-diagram", "diagram.png")} please`,
    imageIds: ["stashed-screenshot", "stashed-diagram"],
  },
  {
    name: "the composer is at its attachment limit",
    stashed: [stashedImage("stashed-screenshot")],
    pendingImports: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
    restoredPrompt: "Review please",
    imageIds: [],
  },
])(
  "restores a stashed prompt without chips for images it skips when $name",
  async ({ stashed, pendingImports, restoredPrompt, imageIds }) => {
    const target = DraftId.make("stash-restore-skipped-images");
    const store = useComposerDraftStore.getState();
    using _draft = {
      [Symbol.dispose]: () => store.clearComposerContent(target),
    };
    using _stash = {
      [Symbol.dispose]: () => {
        writePromptStashStorageForTest("");
        removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      },
    };
    usePromptStashStore.getState().stashEntry({
      id: "stash-with-skipped-images",
      createdAt: "2026-01-01T00:00:00.000Z",
      prompt: `Review ${stashed.map((image) => imageChip(image.id, image.name)).join(" ")} please`,
      attachments: stashed,
      droppedImageNames: [],
    });
    const environmentId = EnvironmentId.make("stash-env");
    const promptRef = { current: "" };
    const input: StashInput = {
      environmentId,
      composerDraftTarget: target,
      promptRef,
      readAttachmentDraft: () => store.getComposerDraft(target) ?? { images: [], files: [] },
      readTerminalContexts: () => [],
      routeThreadRef: { environmentId, threadId: ThreadId.make("stash-restore-thread") },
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
      pendingThreadImportsRef: {
        current: new Map([[composerTargetKey(target), pendingImports]]),
      },
      setComposerCursor: vi.fn(),
      setComposerTrigger: vi.fn(),
      importContextRecords: () => new Map(),
      expandMobileComposer: vi.fn(),
    };
    await using screen = await render(<RestoreHarness input={input} />);
    await act(() => {
      screen.container.querySelector("button")!.click();
    });
    await vi.waitFor(() => {
      expect(usePromptStashStore.getState().entries).toEqual([]);
    });
    const draft = store.getComposerDraft(target);
    expect(draft?.prompt).toBe(restoredPrompt);
    expect(draft?.images.map((image) => image.id) ?? []).toEqual(imageIds);
  },
);
