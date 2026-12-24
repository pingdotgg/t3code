import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { RunId } from "@t2code/contracts";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import { environmentContextRecord, threadContextRecord } from "@t2code/shared/composerContextReferences";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore, type ComposerFileAttachment, type ComposerImageAttachment } from "../../composerDraftStore";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { responseContextRecord } from "../../lib/composerContextRecords";
import { prepareQueuedEditAttachments, recoverQueuedMessageEdit, stashExitedQueuedMessageEdit } from "./queuedMessageEdit";

const reserveComposerSendRecovery = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/composerSendRecovery", () => ({ reserveComposerSendRecovery }));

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
    reserveComposerSendRecovery.mockClear();
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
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
    const mention = threadContextRecord(
      scopeThreadRef(environmentId, ThreadId.make("thread:other")),
      "Other",
    );
    const machine = environmentContextRecord(EnvironmentId.make("environment-vps"), "vps");
    store.addThreadContexts(editTarget, [mention]);
    store.addEnvironmentContexts(editTarget, [machine]);
    store.setReplyTo(editTarget, reply);
    const editedPrompt = store.getComposerDraft(editTarget)!.prompt;
    expect(recoverQueuedMessageEdit(originalMessage)).toBe("kept");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(store.getComposerDraft(threadTarget)).toMatchObject({
      prompt: editedPrompt,
      threadContexts: [mention],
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
  });

  it("saves a recovery copy containing a thread mention", async () => {
    const store = useComposerDraftStore.getState();
    const mention = threadContextRecord(threadTarget, "Thread");
    store.setPrompt(editTarget, "Edited message");
    store.setThreadContexts(editTarget, [mention]);
    const recovery = await stashExitedQueuedMessageEdit({
      editTarget,
      threadTarget,
      environmentId,
      threadId: ThreadId.make("thread:edit"),
      runId: RunId.make("run:edit"),
      messageId: MessageId.make("message:edit"),
      originalText: "Original message",
      originalAttachments: [],
      existingAttachments: [],
      saveOutcome: "not-sent",
      isCurrent: () => true,
    });
    expect(recovery).not.toBeNull();
    expect(reserveComposerSendRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        contents: expect.objectContaining({ threadContexts: [mention] }),
      }),
    );
    // The caller clears the edit once the recovery copy is saved.
    store.clearComposerContent(editTarget);
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });
});
