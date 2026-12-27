import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ComposerContextId,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  environmentContextRecord,
  formatComposerContextReference,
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
  backfillResumedQueuedEditDraft,
  draftContextRecords,
  hydrateQueuedEditContext,
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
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

const comment = (id: string): ReviewCommentContextRecord => ({
  version: 1,
  kind: "review-comment",
  contextId: ComposerContextId.make(`review-comment_${id}`),
  label: "app.ts L4",
  sectionId: "file:src/app.ts",
  sectionTitle: "File comment",
  filePath: "src/app.ts",
  startIndex: 3,
  endIndex: 3,
  rangeLabel: "L4",
  text: id,
  diff: "const x = 1;",
});

describe("queued message file edits", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    cancelPreparingComposerImages(composerTargetKey(editTarget));
    cancelPreparingComposerImages(composerTargetKey(threadTarget));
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
    { edit: "untouched", text: "note", result: "clean" },
    { edit: "changed", text: "Edited note", result: "kept" },
  ])("reports $result when the only comment of a queued edit is $edit", ({ text, result }) => {
    const store = useComposerDraftStore.getState();
    const record = comment("note");
    const loaded = hydrateQueuedEditContext({
      threadId: threadTarget.threadId,
      sentText: `${formatComposerContextReference(record)} check this`,
      context: { version: 1, records: [record] },
    });
    store.setPrompt(editTarget, loaded.text);
    store.setReviewComments(
      editTarget,
      loaded.reviewComments.map((entry) => ({ ...entry, text })),
    );
    expect(
      recoverQueuedMessageEdit({
        ...originalMessage,
        originalText: loaded.text,
        originalContextRecords: draftContextRecords(loaded),
      }),
    ).toBe(result);
    expect(store.getComposerDraft(threadTarget)?.reviewComments.map((entry) => entry.text)).toEqual(
      result === "kept" ? [text] : undefined,
    );
  });

  it("loads the records an older saved edit lacks, except those whose chip was deleted", () => {
    const store = useComposerDraftStore.getState();
    const records = [comment("kept"), comment("deleted")];
    const [keptChip, deletedChip] = records.map(formatComposerContextReference);
    store.setPrompt(editTarget, `${keptChip} edited`);
    backfillResumedQueuedEditDraft(
      editTarget,
      hydrateQueuedEditContext({
        threadId: threadTarget.threadId,
        sentText: `${keptChip} ${deletedChip} original`,
        context: { version: 1, records },
      }),
    );
    expect(store.getComposerDraft(editTarget)).toMatchObject({
      prompt: `${keptChip} edited`,
      reviewComments: [{ text: "kept" }],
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

  it.each([
    {
      edit: "added text",
      sent: true,
      text: "Original message and more",
      result: "added",
      kept: "and more",
    },
    {
      edit: "rewritten text",
      sent: true,
      text: "Another message",
      result: "kept",
      kept: "Another message",
    },
    {
      edit: "added text to a removed message",
      sent: false,
      text: "Original message and more",
      result: "kept",
      kept: "Original message and more",
    },
  ])("does not offer a sent original again after $edit", ({ sent, text, result, kept }) => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, text);
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: null,
        originalSent: sent,
      }),
    ).toBe(result);
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe(kept);
  });

  it("adds an edit that is only text after a separate draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Separate draft");
    store.setPrompt(editTarget, "Edited message");
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Separate draft\n\nEdited message");
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });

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

  it("adds a text edit beside a screenshot still preparing in the thread draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Edited message");
    const preparing = { id: "image:thread", name: "shot.png", file: image.file, hidden: false };
    addPreparingComposerImages(composerTargetKey(threadTarget), [preparing]);
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Edited message");
    expect(getPreparingComposerImages(composerTargetKey(threadTarget))).toEqual([preparing]);
  });
});
