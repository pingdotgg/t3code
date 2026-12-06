import {
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { createMemoryStorage } from "../../lib/storage";
import { readAttachmentUpload, useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { environmentContextRecord, responseContextRecord } from "../../lib/composerContextRecords";
import {
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
  retryPendingQueuedMessageEdit,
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

  it("preserves the source queued edit and saved photo when another tab fills the destination draft or storage is unreadable", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftMod = await import("../../composerDraftStore");
      const queuedMod = await import("./queuedMessageEdit");
      const store = draftMod.useComposerDraftStore.getState();

      const savedPhoto = {
        id: "queued-edit-saved-photo",
        name: "proof.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,UFJPT0Y=",
      };
      const [hydratedPhoto] = draftMod.hydrateImagesFromPersisted([savedPhoto]);
      store.setPrompt(editTarget, "Edited with saved photo");
      store.addImages(editTarget, [hydratedPhoto!]);
      expect(await store.syncPersistedAttachments(editTarget, [savedPhoto])).toBe("ok");
      await vi.advanceTimersByTimeAsync(1000);

      // 1a. Another tab puts a prompt (with 0 attachments, below capacity) into threadTarget in
      // durable storage. Recovery must report "occupied" and preserve both drafts untouched.
      const threadKey = scopedThreadKey(threadTarget);
      const rawPromptOnly = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawPromptOnly.state.draftsByThreadKey[threadKey] = {
        prompt: "Tab B concurrent destination prompt",
        attachments: [],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawPromptOnly));

      const occupiedPromptResult = queuedMod.recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: null,
      });
      expect(occupiedPromptResult).toBe("occupied");
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getComposerDraft(editTarget)?.persistedAttachments).toEqual([savedPhoto]);
      const storedAfterPromptOccupied = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterPromptOccupied.state.draftsByThreadKey[threadKey]?.prompt).toBe(
        "Tab B concurrent destination prompt",
      );
      expect(storedAfterPromptOccupied.state.draftsByThreadKey[editTarget]?.attachments).toEqual([
        savedPhoto,
      ]);

      // 1b. Another tab fills threadTarget in durable storage to 100 attachments.
      const raw = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      raw.state.draftsByThreadKey[threadKey] = {
        prompt: "Tab B full destination",
        attachments: [],
        files: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
          id: `tab-b-dest-file-${index}`,
          name: `dest-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 1,
        })),
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw));

      const overflowResult = queuedMod.recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: null,
      });
      expect(overflowResult).toBe("occupied");
      await vi.advanceTimersByTimeAsync(1000);

      // Source queued edit and its saved photo remain intact in both memory and durable storage.
      expect(store.getComposerDraft(editTarget)?.persistedAttachments).toEqual([savedPhoto]);
      expect(store.getComposerDraft(editTarget)?.images.map((img) => img.id)).toEqual([
        savedPhoto.id,
      ]);
      const storedAfterOverflow = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterOverflow.state.draftsByThreadKey[editTarget]?.attachments).toEqual([
        savedPhoto,
      ]);
      expect(storedAfterOverflow.state.draftsByThreadKey[threadKey]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );

      // 2. When storage reads are denied, recovery likewise preserves the source copy instead of clearing it.
      delete storedAfterOverflow.state.draftsByThreadKey[threadKey];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(storedAfterOverflow));
      failReads = true;
      const readErrorResult = queuedMod.recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: null,
      });
      expect(readErrorResult).toBe("storage");
      failReads = false;
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(editTarget)?.persistedAttachments).toEqual([savedPhoto]);
      const storedAfterReadErr = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterReadErr.state.draftsByThreadKey[editTarget]?.attachments).toEqual([
        savedPhoto,
      ]);

      // 3. Once the destination has room and storage is readable, recovery moves the photo durably.
      const keptResult = queuedMod.recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: null,
      });
      expect(keptResult).toBe("kept");
      expect(store.getComposerDraft(editTarget)).toBeNull();
      expect(store.getComposerDraft(threadTarget)?.persistedAttachments).toEqual([savedPhoto]);
      const storedAfterKept = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterKept.state.draftsByThreadKey[editTarget]).toBeUndefined();
      expect(storedAfterKept.state.draftsByThreadKey[threadKey]?.attachments).toEqual([savedPhoto]);
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("keeps a preserved pending queued edit intact when destination is occupied and restores explicit modelSelection once free", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Occupied thread draft");
    store.setPrompt(editTarget, "Preserved queued edit");
    store.addFiles(editTarget, [file]);
    store.setModelSelection(editTarget, changedModelSelection, {
      explicit: true,
      replaceOptions: true,
    });

    expect(
      retryPendingQueuedMessageEdit({
        editTarget,
        threadTarget,
        preserveExplicitModelSelection: true,
      }),
    ).toBe("occupied");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Occupied thread draft");
    expect(store.getComposerDraft(editTarget)?.prompt).toContain("Preserved queued edit");
    expect(store.getComposerDraft(editTarget)?.files.map((entry) => entry.id)).toEqual([file.id]);
    expect(
      store.getComposerDraft(editTarget)?.modelSelectionByProvider[
        changedModelSelection.instanceId
      ],
    ).toEqual(changedModelSelection);

    // Once the destination draft clears, retrying moves content and explicit modelSelection cleanly.
    store.clearComposerContent(threadTarget);
    expect(
      retryPendingQueuedMessageEdit({
        editTarget,
        threadTarget,
        preserveExplicitModelSelection: true,
      }),
    ).toBe("kept");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(store.getComposerDraft(threadTarget)?.prompt).toContain("Preserved queued edit");
    expect(store.getComposerDraft(threadTarget)?.files.map((entry) => entry.id)).toEqual([file.id]);
    expect(store.getComposerDraft(threadTarget)?.modelSelectionExplicit).toBe(true);
    expect(
      store.getComposerDraft(threadTarget)?.modelSelectionByProvider[
        changedModelSelection.instanceId
      ],
    ).toEqual(changedModelSelection);
  });

  it("preserves an explicitly pinned modelSelection when only text changed during both immediate recovery and quota retry", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Only text changed");
    store.setModelSelection(editTarget, originalModelSelection, {
      explicit: true,
      replaceOptions: true,
    });

    // 1. Immediate recovery when only text changed preserves the explicitly pinned model.
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalModelSelection,
        originalReplyTo: null,
      }),
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Only text changed");
    expect(store.getComposerDraft(threadTarget)?.modelSelectionExplicit).toBe(true);
    expect(
      store.getComposerDraft(threadTarget)?.modelSelectionByProvider[
        originalModelSelection.instanceId
      ],
    ).toEqual(originalModelSelection);

    // 2. Retry after a pending quota/occupied recovery without preserveExplicitModelSelection flag also preserves it.
    store.clearComposerContent(threadTarget);
    store.setPrompt(editTarget, "Text edited before quota retry");
    store.setModelSelection(editTarget, originalModelSelection, {
      explicit: true,
      replaceOptions: true,
    });
    expect(
      retryPendingQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalModelSelection,
      }),
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Text edited before quota retry");
    expect(store.getComposerDraft(threadTarget)?.modelSelectionExplicit).toBe(true);
    expect(
      store.getComposerDraft(threadTarget)?.modelSelectionByProvider[
        originalModelSelection.instanceId
      ],
    ).toEqual(originalModelSelection);
  });
});
