import { useEffect } from "react";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  type ComposerImageAttachment,
  DraftId,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { readComposerImageBytes } from "./composerAttachmentFiles";
import {
  getPreparingComposerImages,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";
import { useComposerAttachmentIntake } from "./useComposerAttachmentIntake";

const compression = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("../../lib/imageCompression", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/imageCompression")>()),
  prepareImageForAttachment: compression.prepare,
}));
vi.mock("../../hooks/showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));

type IntakeInput = Parameters<typeof useComposerAttachmentIntake>[0];
type Intake = ReturnType<typeof useComposerAttachmentIntake>;

function Harness({ input, ready }: { input: IntakeInput; ready: (value: Intake) => void }) {
  const intake = useComposerAttachmentIntake(input);
  useEffect(() => ready(intake));
  return null;
}

function SendProbe(props: {
  target: string;
  ready: (holdSend: ReturnType<typeof useSubmitAfterPreparingImages>) => void;
}) {
  const holdSend = useSubmitAfterPreparingImages(props.target, false, "", []);
  useEffect(() => props.ready(holdSend));
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

// A clipboard image arrives as a new File named image.png on every paste.
const pastedImage = (fill = 0) =>
  new File([new Uint8Array(100).fill(fill)], "image.png", { type: "image/png" });
// Compression shrinks an image, so the draft's copy no longer matches the pasted bytes; images
// with different pixels compress to different sizes.
const compress = async (source: File) => {
  const [firstByte = 0] = new Uint8Array(await source.arrayBuffer());
  return {
    ok: true as const,
    file: new File([new Uint8Array(60 + firstByte)], "image.png", { type: "image/png" }),
    recompressed: true as const,
  };
};
const visiblePreparing = (targetKey: string) =>
  getPreparingComposerImages(targetKey).filter((image) => !image.hidden);

it.each(["available", "full", "duplicate"] as const)(
  "finishes a cancelled question's screenshot and handles a waiting send (%s)",
  async (capacity) => {
    const store = useComposerDraftStore.getState();
    const environmentId = EnvironmentId.make(`intake-recovery-${capacity}`);
    const threadId = ThreadId.make("thread");
    const requestId = RuntimeRequestId.make("question");
    const target = scopeThreadRef(environmentId, threadId);
    const question = questionAttachmentDraftId(environmentId, threadId, requestId, "image");
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
    if (capacity !== "available") {
      store.addFiles(
        target,
        Array.from(
          { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - (capacity === "duplicate" ? 1 : 0) },
          (_, index) => {
            const name = `notes-${index}.txt`;
            return {
              type: "file" as const,
              id: name,
              name,
              mimeType: "text/plain",
              sizeBytes: 1,
              file: new File(["a"], name, { type: "text/plain" }),
            };
          },
        ),
      );
    }
    if (capacity === "duplicate") {
      const { file } = await compress(pastedImage());
      await readComposerImageBytes(file);
      store.addImages(target, [
        {
          type: "image",
          id: "existing-image",
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
          previewUrl: URL.createObjectURL(file),
        },
      ]);
    }
    const resumeCompression = deferred<void>();
    compression.prepare.mockReset().mockImplementation(async (file: File) => {
      await resumeCompression.promise;
      return compress(file);
    });
    const setThreadError = vi.fn();
    let intake!: Intake;
    let holdSend!: ReturnType<typeof useSubmitAfterPreparingImages>;
    const send = vi.fn();
    await using _screen = await render(
      <>
        <Harness
          input={{
            activeThreadId: threadId,
            activePendingProgress: null,
            activePendingIsResponding: false,
            pendingUserInputs: [],
            supportsQuestionAttachments: true,
            isLiteralPendingAnswer: true,
            projectSelectionRequired: false,
            questionAttachmentTarget: question,
            attachmentTargetKey: question,
            fileStagingLimit: null,
            promptRef: { current: "" },
            composerImagesRef: { current: [] },
            composerFilesRef: { current: [] },
            composerEditorRef: { current: null },
            isRevertingCheckpointRef: { current: false },
            setThreadError,
            countReservedAttachments: () => 0,
            addComposerImage: (image, options) => store.addImages(question, [image], options),
            addComposerImagesToDraft: (images, options) =>
              store.addImages(question, images, options),
            addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
            removeComposerImageFromDraft: () => {},
            insertAttachmentReferences: () => false,
          }}
          ready={(value) => {
            intake = value;
          }}
        />
        {capacity !== "available" && (
          <SendProbe
            target={composerTargetKey(target)}
            ready={(value) => {
              holdSend = value;
            }}
          />
        )}
      </>,
    );
    const attaching = intake.addComposerAttachments([pastedImage()]);
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: requestId, status: "cancelled" }]);
    if (capacity !== "available") {
      expect(holdSend(send)).toBe(true);
    }
    await act(async () => {
      resumeCompression.resolve();
      await attaching;
    });

    if (capacity === "full") {
      expect(send).not.toHaveBeenCalled();
      expect(store.getComposerDraft(target)?.images).toEqual([]);
      expect(setThreadError).toHaveBeenLastCalledWith(
        threadId,
        expect.stringContaining("image.png could not be restored"),
      );
    } else if (capacity === "duplicate") {
      expect(send).toHaveBeenCalledOnce();
      expect(store.getComposerDraft(target)?.images.map(({ id }) => id)).toEqual([
        "existing-image",
      ]);
      expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
    } else {
      expect(store.getComposerDraft(target)?.persistedAttachments).toEqual([
        expect.objectContaining({
          name: "image.png",
          dataUrl: expect.stringContaining("data:image/png;base64,"),
        }),
      ]);
      expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
    }
  },
);

it("prepares a repeated paste without a tile, and still keeps a different image", async () => {
  const target = DraftId.make("intake-repeat-paste");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const firstCompression = deferred<void>();
  compression.prepare
    .mockReset()
    .mockImplementationOnce(async (file: File) => {
      await firstCompression.promise;
      return compress(file);
    })
    .mockImplementation(compress);
  const composerImagesRef = { current: [] as ComposerImageAttachment[] };
  const addImages = (
    images: ComposerImageAttachment[],
    options?: Parameters<typeof store.addImages>[2],
  ) => {
    const ids = store.addImages(target, images, options);
    composerImagesRef.current =
      useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [];
    return ids;
  };
  const input = {
    activeThreadId: ThreadId.make("thread"),
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    fileStagingLimit: null,
    promptRef: { current: "" },
    composerImagesRef,
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError: () => {},
    countReservedAttachments: () =>
      composerImagesRef.current.length + getPreparingComposerImages(target).length,
    addComposerImage: (image, options) => addImages([image], options),
    addComposerImagesToDraft: addImages,
    addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
    removeComposerImageFromDraft: () => {},
    insertAttachmentReferences: () => false,
  } satisfies IntakeInput;
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        intake = value;
      }}
    />,
  );

  const first = intake.addComposerAttachments([pastedImage()]);
  const whileCompressing = intake.addComposerAttachments([pastedImage()]);
  expect(visiblePreparing(target)).toHaveLength(1);
  await act(async () => {
    firstCompression.resolve();
    await Promise.all([first, whileCompressing]);
  });

  const afterCompression = intake.addComposerAttachments([pastedImage()]);
  expect(visiblePreparing(target)).toHaveLength(0);
  await act(() => afterCompression);
  expect(composerImagesRef.current).toHaveLength(1);

  // Same name, type and size, different pixels: it compresses differently and is kept.
  const different = intake.addComposerAttachments([pastedImage(7)]);
  expect(visiblePreparing(target)).toHaveLength(0);
  await act(() => different);
  expect(composerImagesRef.current).toHaveLength(2);
});

it("rejects a cancelled question's preparing image when another tab already saved slot 100 in storage", async () => {
  const store = useComposerDraftStore.getState();
  const environmentId = EnvironmentId.make("intake-merged-cap");
  const threadId = ThreadId.make("thread-merged-cap");
  const requestId = RuntimeRequestId.make("question-merged-cap");
  const target = scopeThreadRef(environmentId, threadId);
  const targetKey = composerTargetKey(target);
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "image");
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };

  store.addFiles(
    target,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => {
      const name = `notes-${index}.txt`;
      return {
        type: "file" as const,
        id: name,
        name,
        mimeType: "text/plain",
        sizeBytes: 1,
        file: new File(["a"], name, { type: "text/plain" }),
      };
    }),
  );
  // Persist the 99 local files first, then simulate another tab saving the 100th attachment to storage.
  await vi.waitFor(() => {
    const raw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    expect(raw && JSON.parse(raw).state?.draftsByThreadKey?.[targetKey]?.files).toHaveLength(
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
    );
  });
  const storedBeforeCancel = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  storedBeforeCancel.state.draftsByThreadKey[targetKey].files.push({
    id: "tab-b-slot-100",
    name: "tab-b-slot-100.txt",
    mimeType: "text/plain",
    sizeBytes: 1,
  });
  localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(storedBeforeCancel));

  const resumeCompression = deferred<void>();
  compression.prepare.mockReset().mockImplementation(async (file: File) => {
    await resumeCompression.promise;
    return compress(file);
  });
  const setThreadError = vi.fn();
  let intake!: Intake;
  let holdSend!: ReturnType<typeof useSubmitAfterPreparingImages>;
  const send = vi.fn();
  await using _screen = await render(
    <>
      <Harness
        input={{
          activeThreadId: threadId,
          activePendingProgress: null,
          activePendingIsResponding: false,
          pendingUserInputs: [],
          supportsQuestionAttachments: true,
          isLiteralPendingAnswer: true,
          projectSelectionRequired: false,
          questionAttachmentTarget: question,
          attachmentTargetKey: question,
          fileStagingLimit: null,
          promptRef: { current: "" },
          composerImagesRef: { current: [] },
          composerFilesRef: { current: [] },
          composerEditorRef: { current: null },
          isRevertingCheckpointRef: { current: false },
          setThreadError,
          countReservedAttachments: () => 0,
          addComposerImage: (image, options) => store.addImages(question, [image], options),
          addComposerImagesToDraft: (images, options) => store.addImages(question, images, options),
          addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
          removeComposerImageFromDraft: () => {},
          insertAttachmentReferences: () => false,
        }}
        ready={(value) => {
          intake = value;
        }}
      />
      <SendProbe
        target={targetKey}
        ready={(value) => {
          holdSend = value;
        }}
      />
    </>,
  );

  const attaching = intake.addComposerAttachments([pastedImage(3)]);
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: requestId, status: "cancelled" }]);
  expect(holdSend(send)).toBe(true);

  await act(async () => {
    resumeCompression.resolve();
    await attaching;
  });

  expect(send).not.toHaveBeenCalled();
  expect(store.getComposerDraft(target)?.images ?? []).toEqual([]);
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    expect.stringContaining("image.png could not be restored"),
  );
  const storedAfter = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  expect(storedAfter.state?.draftsByThreadKey?.[targetKey]?.files).toHaveLength(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  );
  expect(storedAfter.state?.draftsByThreadKey?.[targetKey]?.attachments ?? []).toEqual([]);
});

it.each(["capacity", "storage-read-error"] as const)(
  "cancels a held send and surfaces an error on ordinary image intake when %s occurs mid-compression",
  async (failureMode) => {
    const store = useComposerDraftStore.getState();
    const environmentId = EnvironmentId.make(`intake-ordinary-${failureMode}`);
    const threadId = ThreadId.make(`thread-ordinary-${failureMode}`);
    const target = scopeThreadRef(environmentId, threadId);
    const targetKey = composerTargetKey(target);
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };

    const seedFiles = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => {
      const name = `ordinary-${index}.txt`;
      return {
        type: "file" as const,
        id: name,
        name,
        mimeType: "text/plain",
        sizeBytes: 1,
        file: new File(["a"], name, { type: "text/plain" }),
      };
    });
    store.addFiles(target, seedFiles);
    await vi.waitFor(() => {
      const raw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      expect(raw && JSON.parse(raw).state?.draftsByThreadKey?.[targetKey]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      );
    });

    const resumeCompression = deferred<void>();
    compression.prepare.mockReset().mockImplementation(async (file: File) => {
      await resumeCompression.promise;
      return compress(file);
    });
    const setThreadError = vi.fn();
    let intake!: Intake;
    let holdSend!: ReturnType<typeof useSubmitAfterPreparingImages>;
    const send = vi.fn();
    await using _screen = await render(
      <>
        <Harness
          input={{
            activeThreadId: threadId,
            activePendingProgress: null,
            activePendingIsResponding: false,
            pendingUserInputs: [],
            supportsQuestionAttachments: false,
            isLiteralPendingAnswer: false,
            projectSelectionRequired: false,
            questionAttachmentTarget: null,
            attachmentTargetKey: targetKey,
            fileStagingLimit: null,
            promptRef: { current: "please inspect" },
            composerImagesRef: { current: [] },
            composerFilesRef: { current: seedFiles },
            composerEditorRef: { current: null },
            isRevertingCheckpointRef: { current: false },
            setThreadError,
            countReservedAttachments: () =>
              (useComposerDraftStore.getState().getComposerDraft(target)?.files.length ?? 0) +
              (useComposerDraftStore.getState().getComposerDraft(target)?.images.length ?? 0) +
              getPreparingComposerImages(targetKey).length,
            addComposerImage: (image, options) => store.addImages(target, [image], options),
            addComposerImagesToDraft: (images, options) => store.addImages(target, images, options),
            addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
            removeComposerImageFromDraft: () => {},
            insertAttachmentReferences: () => false,
          }}
          ready={(value) => {
            intake = value;
          }}
        />
        <SendProbe
          target={targetKey}
          ready={(value) => {
            holdSend = value;
          }}
        />
      </>,
    );

    const attaching = intake.addComposerAttachments([pastedImage(5)]);
    expect(holdSend(send)).toBe(true);

    const originalGetItem = Storage.prototype.getItem;
    let restoreGetItem: (() => void) | null = null;
    if (failureMode === "capacity") {
      // Another tab fills slot 100 in durable storage while the image is compressing.
      const storedBeforeFinish = JSON.parse(
        localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}",
      );
      storedBeforeFinish.state.draftsByThreadKey[targetKey].files.push({
        id: "tab-b-ordinary-slot-100",
        name: "tab-b-ordinary-slot-100.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
      });
      localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(storedBeforeFinish));
    } else {
      const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
        this: Storage,
        key: string,
      ) {
        if (key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return originalGetItem.call(this, key);
      });
      restoreGetItem = () => spy.mockRestore();
    }

    try {
      await act(async () => {
        resumeCompression.resolve();
        await attaching;
      });
    } finally {
      restoreGetItem?.();
    }

    expect(send).not.toHaveBeenCalled();
    expect(store.getComposerDraft(target)?.images ?? []).toEqual([]);
    expect(setThreadError).toHaveBeenLastCalledWith(
      threadId,
      expect.stringContaining(
        failureMode === "capacity"
          ? `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`
          : "Local storage is unavailable or full.",
      ),
    );
    const storedAfter = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
    const expectedFiles =
      failureMode === "capacity"
        ? PROVIDER_SEND_TURN_MAX_ATTACHMENTS
        : PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1;
    expect(storedAfter.state?.draftsByThreadKey?.[targetKey]?.files).toHaveLength(expectedFiles);
    expect(storedAfter.state?.draftsByThreadKey?.[targetKey]?.attachments ?? []).toEqual([]);
  },
);
