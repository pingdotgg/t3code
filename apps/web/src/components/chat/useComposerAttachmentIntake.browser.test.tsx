import { useEffect } from "react";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { inlineContextReferenceReplacement } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES } from "@t3tools/client-runtime/text-paste";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  type ComposerImageAttachment,
  DraftId,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  questionAttachmentDraftId,
  setQuestionAttachmentsAside,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import { readComposerImageBytes } from "./composerAttachmentFiles";
import { MAX_COMPRESSIBLE_SOURCE_BYTES } from "../../lib/imageCompression";
import {
  getPreparingComposerImages,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";
import {
  type LocalFilePathFallbackEntry,
  useComposerAttachmentIntake,
} from "./useComposerAttachmentIntake";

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
            isPasteAsTextShortcutTaken: () => false,
            activeThreadId: threadId,
            activePendingProgress: null,
            activePendingIsResponding: false,
            pendingUserInputs: [],
            supportsQuestionAttachments: true,
            isLiteralPendingAnswer: true,
            projectSelectionRequired: false,
            questionAttachmentTarget: question,
            attachmentTargetKey: question,
            attachmentDraftTarget: question,
            fileStagingLimit: null,
            indirectUploadRoute: null,
            promptRef: { current: "" },
            composerImagesRef: { current: [] },
            composerFilesRef: { current: [] },
            composerEditorRef: { current: null },
            isRevertingCheckpointRef: { current: false },
            setThreadError,
            countReservedAttachments: () => 0,
            addComposerImage: (image) => store.addImages(question, [image]),
            addComposerImagesToDraft: (images) => store.addImages(question, images),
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
  const addImages = (images: ComposerImageAttachment[]) => {
    const ids = store.addImages(target, images);
    composerImagesRef.current =
      useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [];
    return ids;
  };
  const input = {
    isPasteAsTextShortcutTaken: () => false,
    activeThreadId: ThreadId.make("thread"),
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    attachmentDraftTarget: target,
    fileStagingLimit: null,
    indirectUploadRoute: null,
    promptRef: { current: "" },
    composerImagesRef,
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError: () => {},
    countReservedAttachments: () =>
      composerImagesRef.current.length + getPreparingComposerImages(target).length,
    addComposerImage: (image) => addImages([image]),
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

it("keeps a file whose bytes differ from a held file with the same name, type and size", async () => {
  const target = DraftId.make("intake-distinct-files");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={{
        isPasteAsTextShortcutTaken: () => false,
        activeThreadId: ThreadId.make("thread"),
        activePendingProgress: null,
        activePendingIsResponding: false,
        pendingUserInputs: [],
        supportsQuestionAttachments: false,
        isLiteralPendingAnswer: false,
        projectSelectionRequired: false,
        questionAttachmentTarget: null,
        attachmentTargetKey: target,
        attachmentDraftTarget: target,
        fileStagingLimit: 1024 * 1024,
        indirectUploadRoute: null,
        promptRef: { current: "" },
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerEditorRef: { current: null },
        isRevertingCheckpointRef: { current: false },
        setThreadError: () => {},
        countReservedAttachments: () => 0,
        addComposerImage: (image) => [image.id],
        addComposerImagesToDraft: () => [],
        addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
        removeComposerImageFromDraft: () => {},
        insertAttachmentReferences: () => false,
      }}
      ready={(value) => {
        intake = value;
      }}
    />,
  );
  const notes = (text: string) => new File([text], "notes.txt", { type: "text/plain" });
  await act(() => intake.addComposerAttachments([notes("abc")]));
  await act(() => intake.addComposerAttachments([notes("abc")]));
  await act(() => intake.addComposerAttachments([notes("xyz")]));
  await act(() => intake.addComposerAttachments([notes("def"), notes("def")]));

  const files = store.getComposerDraft(target)?.files ?? [];
  expect(await Promise.all(files.map((file) => file.file?.text()))).toEqual(["abc", "xyz", "def"]);
});

it.each([
  ["an edited copy", "xyz", ["abc", "xyz"]],
  ["an unchanged repeat", "abc", ["abc"]],
] as const)(
  "moves %s to the thread draft when an option is picked while a question reads it",
  async (_name, text, expected) => {
    const store = useComposerDraftStore.getState();
    const environmentId = EnvironmentId.make(`intake-question-read-${text}`);
    const threadId = ThreadId.make("thread");
    const target = scopeThreadRef(environmentId, threadId);
    const question = questionAttachmentDraftId(
      environmentId,
      threadId,
      RuntimeRequestId.make("question"),
      "notes",
    );
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
    let intake!: Intake;
    await using _screen = await render(
      <Harness
        input={{
          isPasteAsTextShortcutTaken: () => false,
          activeThreadId: threadId,
          activePendingProgress: null,
          activePendingIsResponding: false,
          pendingUserInputs: [],
          supportsQuestionAttachments: true,
          isLiteralPendingAnswer: true,
          projectSelectionRequired: false,
          questionAttachmentTarget: question,
          attachmentTargetKey: question,
          attachmentDraftTarget: question,
          fileStagingLimit: 1024 * 1024,
          indirectUploadRoute: null,
          promptRef: { current: "" },
          composerImagesRef: { current: [] },
          composerFilesRef: { current: [] },
          composerEditorRef: { current: null },
          isRevertingCheckpointRef: { current: false },
          setThreadError: () => {},
          countReservedAttachments: () => 0,
          addComposerImage: (image) => [image.id],
          addComposerImagesToDraft: () => [],
          addComposerFilesToDraft: (files, options) =>
            store.addFiles(question, files, { ...options, appendReference: false }),
          removeComposerImageFromDraft: () => {},
          insertAttachmentReferences: () => false,
        }}
        ready={(value) => {
          intake = value;
        }}
      />,
    );
    const notes = (content: string) => new File([content], "notes.txt", { type: "text/plain" });
    await act(() => intake.addComposerAttachments([notes("abc")]));

    const read = deferred<void>();
    const again = notes(text);
    const slice = again.slice.bind(again);
    again.slice = (...range) => {
      const chunk = slice(...range);
      chunk.arrayBuffer = () => read.promise.then(() => new Response(chunk).arrayBuffer());
      return chunk;
    };
    const adding = intake.addComposerAttachments([again]);
    await vi.waitFor(() =>
      expect(useQuestionAttachmentPreparation.getState().counts[question]).toBe(1),
    );

    // The option takes the question's attachments to the thread draft during the read.
    expect(setQuestionAttachmentsAside(question, target, target)).toHaveLength(1);
    await act(async () => {
      read.resolve();
      await adding;
    });

    const files = store.getComposerDraft(target)?.files ?? [];
    expect(await Promise.all(files.map((file) => file.file?.text()))).toEqual(expected);
    expect(store.getComposerDraft(question)?.files ?? []).toEqual([]);
    expect(useQuestionAttachmentPreparation.getState().counts[question] ?? 0).toBe(0);
  },
);

it("keeps an edited copy of a file restored after reload without its bytes", async () => {
  const target = DraftId.make("intake-restored-file");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  // A reload restores an uploaded file with its upload id but no bytes.
  store.addFiles(target, [
    {
      type: "file",
      id: "restored-notes",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: null,
      uploadedAttachmentId: "uploaded-notes",
      uploadEnvironmentId: EnvironmentId.make("environment"),
    },
  ]);
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={{
        isPasteAsTextShortcutTaken: () => false,
        activeThreadId: ThreadId.make("thread"),
        activePendingProgress: null,
        activePendingIsResponding: false,
        pendingUserInputs: [],
        supportsQuestionAttachments: false,
        isLiteralPendingAnswer: false,
        projectSelectionRequired: false,
        questionAttachmentTarget: null,
        attachmentTargetKey: target,
        attachmentDraftTarget: target,
        fileStagingLimit: 1024 * 1024,
        indirectUploadRoute: null,
        promptRef: { current: "" },
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerEditorRef: { current: null },
        isRevertingCheckpointRef: { current: false },
        setThreadError: () => {},
        countReservedAttachments: () => 0,
        addComposerImage: (image) => [image.id],
        addComposerImagesToDraft: () => [],
        addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
        removeComposerImageFromDraft: () => {},
        insertAttachmentReferences: () => false,
      }}
      ready={(value) => {
        intake = value;
      }}
    />,
  );
  await act(() =>
    intake.addComposerAttachments([new File(["gold"], "notes.txt", { type: "text/plain" })]),
  );

  const files = store.getComposerDraft(target)?.files ?? [];
  expect(files.map((file) => file.id)).toContain("restored-notes");
  expect(await Promise.all(files.map((file) => file.file?.text()))).toEqual([undefined, "gold"]);
});

it("names folded pastes from the draft's current files", async () => {
  const target = DraftId.make("intake-folded-paste-names");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  let rejectNext = false;
  const added: string[] = [];
  const input = {
    isPasteAsTextShortcutTaken: () => false,
    activeThreadId: ThreadId.make("thread"),
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    attachmentDraftTarget: target,
    fileStagingLimit: 1024 * 1024,
    indirectUploadRoute: null,
    promptRef: { current: "" },
    composerImagesRef: { current: [] },
    // Lags the store until React commits, as in the composer.
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError: () => {},
    countReservedAttachments: () => 0,
    addComposerImage: (image) => [image.id],
    addComposerImagesToDraft: () => [],
    addComposerFilesToDraft: (files) => {
      added.push(...files.map((file) => file.name));
      if (rejectNext) return { addedIds: [], committedIds: [] };
      return store.addFiles(target, files);
    },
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
  const largeText = "x".repeat(PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES);
  const fold = () => act(async () => void intake.foldPastedText(largeText, false));

  // Two pastes in one tick, then one kept beside them.
  await act(async () => {
    intake.foldPastedText(largeText, false);
    intake.foldPastedText(largeText, false);
  });
  await fold();
  expect(added).toEqual(["pasted-text.txt", "pasted-text-2.txt", "pasted-text-3.txt"]);

  // Removing the chips (or sending) frees the names, and so does a paste the draft did not take.
  store.clearComposerContent(target);
  added.length = 0;
  rejectNext = true;
  await fold();
  rejectNext = false;
  await fold();
  store.clearComposerContent(target);
  await fold();
  expect(added).toEqual(["pasted-text.txt", "pasted-text.txt", "pasted-text.txt"]);

  // A queued message being edited keeps its attachments outside the draft.
  store.clearComposerContent(target);
  added.length = 0;
  let editIntake!: Intake;
  await using _editScreen = await render(
    <Harness
      input={{ ...input, existingAttachmentNames: ["pasted-text.txt"] }}
      ready={(value) => {
        editIntake = value;
      }}
    />,
  );
  await act(async () => void editIntake.foldPastedText(largeText, false));
  expect(added).toEqual(["pasted-text-2.txt"]);
});

function oversizedFile(name: string, sizeBytes: number, type = "application/x-7z-compressed") {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: sizeBytes });
  return file;
}

it("falls back to local file paths when files exceed attachment limits", async () => {
  const target = DraftId.make("intake-local-path-fallback");
  const threadId = ThreadId.make("thread");
  const limit = 1024 * 1024;
  const setThreadError = vi.fn();
  const addComposerFilesToDraft = vi.fn(() => ({ addedIds: [], committedIds: [] }));
  const pathsByFile = new Map<File, string>();
  let reservedCount: number = PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
  const insertLocalFileFallbackPaths = vi.fn<
    (
      entries: ReadonlyArray<LocalFilePathFallbackEntry>,
      options: {
        readonly originTargetKey: string;
        readonly selection?: { start: number; end: number };
        readonly focus?: boolean;
      },
    ) => Promise<{
      readonly insertedCount: number;
      readonly failedEntries: ReadonlyArray<LocalFilePathFallbackEntry>;
    }>
  >(async (entries) => ({
    insertedCount: entries.length,
    failedEntries: [],
  }));
  const input = {
    isPasteAsTextShortcutTaken: () => false,
    activeThreadId: threadId,
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    attachmentDraftTarget: target,
    fileStagingLimit: limit,
    indirectUploadRoute: null,
    promptRef: { current: "" },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError,
    // Even at full attachment capacity, a local path fallback does not consume an upload slot.
    countReservedAttachments: () => reservedCount,
    addComposerImage: (image) => [image.id],
    addComposerImagesToDraft: () => [],
    addComposerFilesToDraft,
    removeComposerImageFromDraft: () => {},
    insertAttachmentReferences: () => false,
    createLocalFileFallbackPathResolver: () => (file) => pathsByFile.get(file) ?? null,
    insertLocalFileFallbackPaths,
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

  // Oversized local archives and >50 MB images route to local path insertion; 10-50 MB WebP stays compressible.
  const archive = oversizedFile("Fight Night Round 3 (USA).7z", limit + 1);
  const hugePng = oversizedFile("panorama.png", MAX_COMPRESSIBLE_SOURCE_BYTES + 1, "image/png");
  const compressibleWebp = oversizedFile(
    "photo.webp",
    PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
    "image/webp",
  );
  pathsByFile.set(archive, "/Users/test/Downloads/Fight Night Round 3 (USA).7z");
  pathsByFile.set(hugePng, "/Users/test/Pictures/panorama.png");
  pathsByFile.set(compressibleWebp, "/Users/test/Pictures/photo.webp");

  const result = await act(() => intake.stageComposerAttachments([archive, hugePng]));
  expect(result).toEqual({ inserted: true, staged: 2 });
  expect(addComposerFilesToDraft).not.toHaveBeenCalled();
  expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
  expect(insertLocalFileFallbackPaths).toHaveBeenLastCalledWith(
    [
      {
        path: "/Users/test/Downloads/Fight Night Round 3 (USA).7z",
        fallbackError: "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
      },
      {
        path: "/Users/test/Pictures/panorama.png",
        fallbackError: "'panorama.png' is too large to attach, even after compression.",
      },
    ],
    { originTargetKey: target },
  );

  insertLocalFileFallbackPaths.mockClear();
  const webpResult = await act(() => intake.stageComposerAttachments([compressibleWebp]));
  expect(webpResult).toEqual({ inserted: false, staged: 0 });
  expect(insertLocalFileFallbackPaths).not.toHaveBeenCalled();
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
  );

  // When fallback insertion fails (e.g. WSL path conversion fails), the original limit error surfaces.
  insertLocalFileFallbackPaths.mockResolvedValueOnce({
    insertedCount: 0,
    failedEntries: [
      {
        path: "/Users/test/Downloads/Fight Night Round 3 (USA).7z",
        fallbackError: "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
      },
    ],
  });
  const failed = await act(() => intake.stageComposerAttachments([archive]));
  expect(failed).toEqual({ inserted: false, staged: 0 });
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
  );

  // A synthetic oversized file (no local disk path) still fails with the attachment limit error.
  const synthetic = oversizedFile("synthetic.bin", limit + 1, "application/octet-stream");
  insertLocalFileFallbackPaths.mockClear();
  const nonLocal = await act(() => intake.stageComposerAttachments([synthetic]));
  expect(nonLocal).toEqual({ inserted: false, staged: 0 });
  expect(insertLocalFileFallbackPaths).not.toHaveBeenCalled();
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
  );

  // With one slot left and no local path, an image too large to compress does not take the slot from a valid one.
  reservedCount = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1;
  compression.prepare.mockReset().mockImplementation(compress);
  const unpathedHugePng = oversizedFile("huge.png", MAX_COMPRESSIBLE_SOURCE_BYTES + 1, "image/png");
  const validPng = pastedImage();
  const oneSlot = await act(() => intake.stageComposerAttachments([unpathedHugePng, validPng]));
  expect(oneSlot).toEqual({ inserted: false, staged: 1 });
  expect(compression.prepare).toHaveBeenCalledOnce();
  expect(compression.prepare.mock.lastCall?.[0]).toBe(validPng);
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    "'huge.png' is too large to attach, even after compression.",
  );
});

it.each([
  ["a file whose local path cannot be used", "archive.7z"],
  ["an edited copy of a held file", "notes.txt"],
] as const)("keeps %s ahead of a file added after it", async (_case, name) => {
  const target = DraftId.make(`intake-order-${name}`);
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const limit = 1024 * 1024;
  const fallback = deferred<void>();
  const archive = oversizedFile("archive.7z", PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1);
  const promptRef = { current: "" };
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={{
        isPasteAsTextShortcutTaken: () => false,
        activeThreadId: ThreadId.make("thread"),
        activePendingProgress: null,
        activePendingIsResponding: false,
        pendingUserInputs: [],
        supportsQuestionAttachments: false,
        isLiteralPendingAnswer: false,
        projectSelectionRequired: false,
        questionAttachmentTarget: null,
        attachmentTargetKey: target,
        attachmentDraftTarget: target,
        fileStagingLimit: PROVIDER_SEND_TURN_MAX_FILE_BYTES + limit,
        indirectUploadRoute: null,
        promptRef,
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerEditorRef: { current: null },
        isRevertingCheckpointRef: { current: false },
        setThreadError: () => {},
        countReservedAttachments: () => 0,
        addComposerImage: (image) => [image.id],
        addComposerImagesToDraft: () => [],
        addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
        removeComposerImageFromDraft: () => {},
        insertAttachmentReferences: (references, selection) => {
          const prompt = promptRef.current;
          const end = { start: prompt.length, end: prompt.length };
          const edit = inlineContextReferenceReplacement(prompt, selection ?? end, references);
          promptRef.current = prompt.slice(0, edit.start) + edit.text + prompt.slice(edit.end);
          return true;
        },
        createLocalFileFallbackPathResolver: () => (file) =>
          file === archive ? "/Users/test/Downloads/archive.7z" : null,
        insertLocalFileFallbackPaths: async (entries) => {
          await fallback.promise;
          return { insertedCount: 0, failedEntries: entries };
        },
      }}
      ready={(value) => {
        intake = value;
      }}
    />,
  );
  const text = (fileName: string, content: string) =>
    new File([content], fileName, { type: "text/plain" });
  const later = text("later.txt", "later");
  if (name === "archive.7z") {
    const slow = intake.addComposerAttachments([archive]);
    await act(() => intake.addComposerAttachments([later]));
    fallback.resolve();
    await act(() => slow);
  } else {
    await act(() => intake.addComposerAttachments([text(name, "old!")]));
    const held = store.getComposerDraft(target)!.files[0]!;
    await act(() => intake.addComposerAttachments([text(name, "new!"), later]));
    store.removeFile(target, held.id);
  }

  expect(store.getComposerDraft(target)?.files.map((file) => file.name)).toEqual([
    name,
    "later.txt",
  ]);
  const chips = collectComposerContextReferences(promptRef.current).map(({ label }) => label);
  expect(chips.slice(-2)).toEqual([name, "later.txt"]);
});

it("keeps an edited copy of a file that uploads because its local path cannot be used", async () => {
  const target = DraftId.make("intake-distinct-fallback-uploads");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const archive = (content: string) => {
    const file = new File([content], "archive.7z", { type: "application/x-7z-compressed" });
    Object.defineProperty(file, "size", { value: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1 });
    return file;
  };
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={{
        isPasteAsTextShortcutTaken: () => false,
        activeThreadId: ThreadId.make("thread"),
        activePendingProgress: null,
        activePendingIsResponding: false,
        pendingUserInputs: [],
        supportsQuestionAttachments: false,
        isLiteralPendingAnswer: false,
        projectSelectionRequired: false,
        questionAttachmentTarget: null,
        attachmentTargetKey: target,
        attachmentDraftTarget: target,
        fileStagingLimit: PROVIDER_SEND_TURN_MAX_FILE_BYTES * 2,
        indirectUploadRoute: null,
        promptRef: { current: "" },
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerEditorRef: { current: null },
        isRevertingCheckpointRef: { current: false },
        setThreadError: () => {},
        countReservedAttachments: () => 0,
        addComposerImage: (image) => [image.id],
        addComposerImagesToDraft: () => [],
        addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
        removeComposerImageFromDraft: () => {},
        insertAttachmentReferences: () => false,
        createLocalFileFallbackPathResolver: () => () => "/other-distro/archive.7z",
        // The path is in another WSL distro, so every file is left to upload.
        insertLocalFileFallbackPaths: async (entries) => ({
          insertedCount: 0,
          failedEntries: entries,
        }),
      }}
      ready={(value) => {
        intake = value;
      }}
    />,
  );
  await act(() => intake.addComposerAttachments([archive("old")]));
  await act(() => intake.addComposerAttachments([archive("old")]));
  await act(() => intake.addComposerAttachments([archive("new")]));

  const files = store.getComposerDraft(target)?.files ?? [];
  expect(await Promise.all(files.map((file) => file.file?.text()))).toEqual(["old", "new"]);
});

it("adds a pasted file whose held match was removed while a path fallback ran", async () => {
  const target = DraftId.make("intake-distinct-files-removed");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const limit = 1024 * 1024;
  const fallbackStarted = deferred<void>();
  const fallback = deferred<{ insertedCount: number; failedEntries: [] }>();
  const archive = oversizedFile("archive.7z", limit + 1);
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={{
        isPasteAsTextShortcutTaken: () => false,
        activeThreadId: ThreadId.make("thread"),
        activePendingProgress: null,
        activePendingIsResponding: false,
        pendingUserInputs: [],
        supportsQuestionAttachments: false,
        isLiteralPendingAnswer: false,
        projectSelectionRequired: false,
        questionAttachmentTarget: null,
        attachmentTargetKey: target,
        attachmentDraftTarget: target,
        fileStagingLimit: limit,
        indirectUploadRoute: null,
        promptRef: { current: "" },
        composerImagesRef: { current: [] },
        composerFilesRef: { current: [] },
        composerEditorRef: { current: null },
        isRevertingCheckpointRef: { current: false },
        setThreadError: () => {},
        countReservedAttachments: () => 0,
        addComposerImage: (image) => [image.id],
        addComposerImagesToDraft: () => [],
        addComposerFilesToDraft: (files, options) => store.addFiles(target, files, options),
        removeComposerImageFromDraft: () => {},
        insertAttachmentReferences: () => false,
        createLocalFileFallbackPathResolver: () => (file) =>
          file === archive ? "/Users/test/Downloads/archive.7z" : null,
        insertLocalFileFallbackPaths: () => {
          fallbackStarted.resolve();
          return fallback.promise;
        },
      }}
      ready={(value) => {
        intake = value;
      }}
    />,
  );
  const notes = (text: string) => new File([text], "notes.txt", { type: "text/plain" });
  await act(() => intake.addComposerAttachments([notes("blue")]));
  const original = store.getComposerDraft(target)!.files[0]!;

  const paste = intake.addComposerAttachments([notes("gold"), archive]);
  await fallbackStarted.promise;
  act(() => store.removeFile(target, original.id));
  fallback.resolve({ insertedCount: 1, failedEntries: [] });
  await act(() => paste);

  const files = store.getComposerDraft(target)?.files ?? [];
  expect(await Promise.all(files.map((file) => file.file?.text()))).toEqual(["gold"]);
});
