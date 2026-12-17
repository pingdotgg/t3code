import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ComposerImageAttachment,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { discardComposerDraft, discardComposerDraftContent } from "./discardComposerDraft";

vi.mock("./attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("../hooks/showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function undoNotice() {
  const options = vi.mocked(showThreadUndoNotice).mock.calls.at(-1)?.[0];
  if (!options) throw new Error("Undo notice is missing");
  return options;
}

function imagePreview(name = "image.png") {
  const file = new File(["image bytes"], name, { type: "image/png" });
  const previewUrl = URL.createObjectURL(file);
  return {
    image: {
      type: "image",
      id: name,
      name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl,
    } satisfies ComposerImageAttachment,
    [Symbol.dispose]() {
      URL.revokeObjectURL(previewUrl);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

describe("discardComposerDraft", () => {
  it("restores a discarded new-thread draft with its project mapping and a usable preview", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setPrompt(draftId, "half-written prompt");
    store.addImage(draftId, preview.image);
    const before = useComposerDraftStore.getState();

    discardComposerDraft(draftId);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();

    await undoNotice().undo();
    const after = useComposerDraftStore.getState();
    expect(after.getDraftSession(draftId)).toEqual(before.getDraftSession(draftId));
    expect(after.getComposerDraft(draftId)?.prompt).toBe("half-written prompt");
    expect(after.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual(
      before.logicalProjectDraftThreadKeyByLogicalProjectKey,
    );
    const restoredUrl = after.getComposerDraft(draftId)!.images[0]!.previewUrl;
    try {
      expect(await (await fetch(restoredUrl)).text()).toBe("image bytes");
    } finally {
      URL.revokeObjectURL(restoredUrl);
    }
  });

  it("keeps newer draft content and preserves the discarded backup when Undo is refused", async () => {
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    useComposerDraftStore.getState().addImage(threadRef, oldPreview.image);
    discardComposerDraft(threadRef);
    useComposerDraftStore.getState().setPrompt(threadRef, "new reply");
    useComposerDraftStore.getState().addImage(threadRef, newPreview.image);

    const notice = undoNotice();
    const refused = await notice.undo();
    expect(refused._tag).toBe("Failure");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("new reply");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    useComposerDraftStore.getState().clearComposerContent(threadRef);
    const retried = await notice.undo();
    expect(retried._tag).toBe("Success");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.images).toEqual([
      oldPreview.image,
    ]);
  });
});

describe("discardComposerDraftContent", () => {
  it("drops an image-only draft and releases its upload while keeping the draft thread", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.addImage(draftId, preview.image);
    const session = store.getDraftSession(draftId);

    discardComposerDraftContent(draftId);

    const after = useComposerDraftStore.getState();
    expect(after.getComposerDraft(draftId)?.images ?? []).toEqual([]);
    expect(after.getDraftSession(draftId)).toEqual(session);
    expect(releaseDraftAttachments).toHaveBeenCalledWith([preview.image]);
    expect(showThreadUndoNotice).not.toHaveBeenCalled();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();
  });
});
