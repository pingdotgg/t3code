import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  environmentContextRecord,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  composerTargetKey,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { readAttachmentUpload, useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { responseContextRecord } from "../../lib/composerContextRecords";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  getPreparingComposerImages,
  movedPreparingImageThread,
} from "./preparingComposerImages";
import {
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
  restoreQueuedMessage,
} from "./queuedMessageEdit";

const environmentId = EnvironmentId.make("remote-environment");
const threadTarget = scopeThreadRef(environmentId, ThreadId.make("thread:edit"));
const editTarget = DraftId.make("queued-edit:test");
const originalModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "original-model",
};
const changedModelSelection = { ...originalModelSelection, model: "changed-model" };
const originalMessage = {
  editTarget,
  threadTarget,
  originalText: "Original message",
  originalReplyTo: null,
};
const reply = responseContextRecord({
  citation: {
    version: 1,
    environmentId,
    threadId: ThreadId.make("thread:edit"),
    messageId: MessageId.make("message:answer"),
    text: "Done.",
    start: 0,
    end: 5,
    prefix: "",
    suffix: "",
  },
  itemId: TurnItemId.make("item:answer"),
  subagents: [],
});
const file: ComposerFileAttachment = {
  type: "file",
  id: "file:report",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 6,
  file: new File(["report"], "report.pdf", { type: "application/pdf" }),
};
const image: ComposerImageAttachment = {
  type: "image",
  id: "image:screen",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 5,
  file: new File(["image"], "screen.png", { type: "image/png" }),
  previewUrl: "blob:screen",
};
const uploadedFile = {
  type: "file" as const,
  id: "upload:report",
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
};

describe("queued message file edits", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    cancelPreparingComposerImages(composerTargetKey(editTarget));
    cancelPreparingComposerImages(composerTargetKey(threadTarget));
  });

  it("returns a removed message and its attachments to the composer alongside an existing draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Current draft");
    expect(
      restoreQueuedMessage({
        threadId: threadTarget.threadId,
        target: threadTarget,
        text: "Queued message",
        images: [image],
        files: [file],
      }),
    ).toBe("Current draft\n\nQueued message");
    expect(store.getComposerDraft(threadTarget)?.images).toEqual([image]);
    expect(store.getComposerDraft(threadTarget)?.files).toEqual([file]);
  });

  it.each([{ images: [image], label: "mixed" }])(
    "preserves a generic file in a $label save",
    async ({ images }) => {
      const attachments = await prepareQueuedEditAttachments({
        existingAttachments: [],
        images,
        files: [file],
        uploadFiles: async () => [uploadedFile],
        readImage: async () => "data:image/png;base64,aW1hZ2U=",
      });
      expect(attachments.at(-1)).toEqual(uploadedFile);
      expect(attachments.length).toBe(images.length + 1);
      if (images.length > 0)
        expect(attachments[0]).toMatchObject({
          type: "image",
          dataUrl: "data:image/png;base64,aW1hZ2U=",
        });
    },
  );

  it("keeps the mentions and reply of a kept edit in the thread draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Edited message");
    const thread = threadContextRecord(
      scopeThreadRef(environmentId, ThreadId.make("thread:other")),
      "Other",
    );
    const machine = environmentContextRecord(EnvironmentId.make("environment-vps"), "vps");
    store.addThreadContexts(editTarget, [thread]);
    store.addEnvironmentContexts(editTarget, [machine]);
    store.setReplyTo(editTarget, reply);
    const editedPrompt = store.getComposerDraft(editTarget)!.prompt;
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("kept");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(store.getComposerDraft(threadTarget)).toMatchObject({
      prompt: editedPrompt,
      threadContexts: [thread],
      environmentContexts: [machine],
      replyTo: reply,
    });
  });

  it.each([
    {
      edit: "changed model",
      originalReplyTo: null,
      replyTo: null,
      modelSelection: changedModelSelection,
      result: "kept",
    },
    {
      edit: "unchanged model",
      originalReplyTo: null,
      replyTo: null,
      modelSelection: originalModelSelection,
      result: "clean",
    },
    {
      edit: "added reply",
      originalReplyTo: null,
      replyTo: reply,
      originalText: "",
      result: "kept",
    },
    { edit: "removed reply", originalReplyTo: reply, replyTo: null, result: "kept" },
    {
      edit: "unchanged reply",
      originalReplyTo: reply,
      replyTo: structuredClone(reply),
      result: "clean",
    },
  ])(
    "reports $result for a queued edit with $edit",
    ({ originalReplyTo, replyTo, originalText = "Original message", modelSelection, result }) => {
      const store = useComposerDraftStore.getState();
      store.setPrompt(editTarget, originalText);
      store.setReplyTo(editTarget, replyTo);
      if (modelSelection) store.setModelSelection(editTarget, modelSelection, { explicit: true });
      expect(
        recoverQueuedMessageEdit({
          editTarget,
          threadTarget,
          originalText,
          originalReplyTo,
          originalModelSelection,
        }),
      ).toBe(result);
      if (result === "kept" && modelSelection) {
        expect(
          store.getComposerDraft(threadTarget)?.modelSelectionByProvider[modelSelection.instanceId],
        ).toEqual(modelSelection);
      }
      expect(store.getComposerDraft(editTarget)).toBeNull();
      expect(store.getComposerDraft(threadTarget)).toEqual(
        result === "kept" ? expect.objectContaining({ prompt: originalText, replyTo }) : null,
      );
    },
  );

  it("does not overwrite a separate draft when the queued run leaves", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Separate draft");
    store.addFiles(editTarget, [file]);
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [file.id]: { status: "ready", environmentId, attachmentId: uploadedFile.id },
      },
    });
    expect(recoverQueuedMessageEdit({ ...originalMessage, originalText: "" })).toBe("discarded");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Separate draft");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(readAttachmentUpload(file.id)).toBeUndefined();
  });

  it.each([
    { edit: "changed text", prompt: "Edited message" },
    { edit: "only a screenshot", prompt: originalMessage.originalText },
  ])("keeps a screenshot still preparing in a queued edit with $edit", ({ prompt }) => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, prompt);
    const preparing = { id: "image:preparing", name: "shot.png", file: image.file, hidden: false };
    addPreparingComposerImages(composerTargetKey(editTarget), [preparing]);
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe(prompt);
    expect(getPreparingComposerImages(composerTargetKey(editTarget))).toEqual([]);
    expect(getPreparingComposerImages(composerTargetKey(threadTarget))).toEqual([preparing]);
    expect(movedPreparingImageThread(preparing)).toEqual(threadTarget);
  });

  it("does not move an edit onto a thread draft holding only a preparing screenshot", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Edited message");
    const preparing = { id: "image:thread", name: "shot.png", file: image.file, hidden: false };
    addPreparingComposerImages(composerTargetKey(threadTarget), [preparing]);
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("discarded");
    expect(store.getComposerDraft(threadTarget)).toBeNull();
    expect(getPreparingComposerImages(composerTargetKey(threadTarget))).toEqual([preparing]);
  });
});
