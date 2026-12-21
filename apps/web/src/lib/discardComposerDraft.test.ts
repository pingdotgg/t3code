import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  DraftId,
  queuedRunEditDraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { questionAttachmentDraftId } from "../questionAttachments";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { releaseComposerDraftUploads, releaseProjectDraftUploads } from "./composerDraftUploads";
import { discardComposerDraft, discardComposerDraftContent } from "./discardComposerDraft";

vi.mock("./attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function undoNotice() {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) throw new Error("Undo notice is missing");
  return notice;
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
  vi.useFakeTimers();
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    useComposerDraftStore.getState().addImage(threadRef, oldPreview.image);
    discardComposerDraft(threadRef);
    useComposerDraftStore.getState().setPrompt(threadRef, "new reply");
    useComposerDraftStore.getState().addImage(threadRef, newPreview.image);

    await undoNotice().undo();
    expect(addToast).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Discarded", count: 1 });
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("new reply");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await undoNotice().undo();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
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
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();
  });
});

function fileAttachment(name: string, uploadedAttachmentId?: string): ComposerFileAttachment {
  return {
    type: "file",
    id: name,
    name,
    mimeType: "audio/webm",
    sizeBytes: 12,
    file: new File(["voice bytes"], name, { type: "audio/webm" }),
    ...(uploadedAttachmentId ? { uploadedAttachmentId, uploadEnvironmentId: environmentId } : {}),
  };
}

describe("composerDraftUploads", () => {
  it("releases main, queued-edit, and question draft uploads for a deleted thread only", () => {
    using mainImg = imagePreview("main.png");
    using editImg = imagePreview("edit.png");
    using qImg = imagePreview("question.png");
    using siblingImg = imagePreview("sibling.png");
    using otherEnvImg = imagePreview("other-env.png");
    const editVoice = fileAttachment("voice-edit.webm", "upload-edit");
    const qVoice = fileAttachment("voice-q.webm", "upload-q");
    const otherEnv = EnvironmentId.make("environment-remote");
    const siblingThread = scopeThreadRef(environmentId, ThreadId.make("thread-1:child"));
    const otherEnvThread = scopeThreadRef(otherEnv, threadRef.threadId);
    const editKey = queuedRunEditDraftId(threadRef, "run:1");
    const questionKey = questionAttachmentDraftId(environmentId, threadRef.threadId, "req:1", "q1");
    const store = useComposerDraftStore.getState();
    store.addImage(threadRef, mainImg.image);
    store.addImage(editKey, editImg.image);
    store.addFiles(editKey, [editVoice]);
    store.addImages(questionKey, [qImg.image]);
    store.addFiles(questionKey, [qVoice]);
    store.addImages(queuedRunEditDraftId(siblingThread, "run-1"), [siblingImg.image]);
    store.addImages(queuedRunEditDraftId(otherEnvThread, "run-1"), [otherEnvImg.image]);
    store.addImages(questionAttachmentDraftId(otherEnv, threadRef.threadId, "req-1", "q1"), [
      otherEnvImg.image,
    ]);

    releaseComposerDraftUploads(threadRef);

    const released = vi
      .mocked(releaseDraftAttachments)
      .mock.calls.flatMap(([attachments]) => attachments.map((a) => a.id));
    expect(released.toSorted()).toEqual(
      ["main.png", "edit.png", "voice-edit.webm", "question.png", "voice-q.webm"].toSorted(),
    );
  });

  it("releases draft-session, thread, queued-edit, and question uploads once on project deletion", () => {
    using sessionImg = imagePreview("session.png");
    using sessionQImg = imagePreview("session-question.png");
    using threadImg = imagePreview("thread.png");
    using editImg = imagePreview("proj-edit.png");
    using qImg = imagePreview("proj-question.png");
    using otherProjImg = imagePreview("other-proj.png");
    const otherProjectRef = scopeProjectRef(environmentId, ProjectId.make("project-2"));
    const otherDraftId = DraftId.make("draft-2");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setProjectDraftThreadId(otherProjectRef, otherDraftId);
    const sessionThreadId = store.getDraftSession(draftId)!.threadId;
    store.addImages(draftId, [sessionImg.image]);
    store.addImages(questionAttachmentDraftId(environmentId, sessionThreadId, "r0", "q0"), [
      sessionQImg.image,
    ]);
    store.addImages(threadRef, [threadImg.image]);
    store.addImages(queuedRunEditDraftId(threadRef, "run-2"), [editImg.image]);
    store.addImages(questionAttachmentDraftId(environmentId, threadRef.threadId, "r2", "q2"), [
      qImg.image,
    ]);
    store.addImages(otherDraftId, [otherProjImg.image]);

    releaseProjectDraftUploads(projectRef, [threadRef, threadRef]);

    const released = vi
      .mocked(releaseDraftAttachments)
      .mock.calls.flatMap(([attachments]) => attachments.map((a) => a.id));
    expect(released.toSorted()).toEqual(
      [
        "session.png",
        "session-question.png",
        "thread.png",
        "proj-edit.png",
        "proj-question.png",
      ].toSorted(),
    );
  });
});
