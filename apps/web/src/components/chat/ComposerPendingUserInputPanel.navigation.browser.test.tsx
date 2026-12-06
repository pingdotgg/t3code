import {
  EnvironmentId,
  NodeId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock(import("../ChatMarkdown"), async (importOriginal) => ({
  ...(await importOriginal()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

import { act, fakeTimers, render } from "../../../test/render";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import {
  changeQuestionAttachmentPreparation,
  questionAttachmentDraftId,
} from "../../questionAttachments";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { toastManager } from "../ui/toast";
import {
  addPreparingComposerImages,
  getPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt = {
  requestId: RuntimeRequestId.make("question-navigation"),
  createdAt: "2026-10-09T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live" as const,
  questions: [0, 1, 2].map((index) => ({
    id: `question-${index}`,
    header: `Question ${index + 1}`,
    question: `Choose for question ${index + 1}`,
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  })),
};

function questionProjection(threadId: ThreadId, requestIds = ["first", "second"]) {
  const projection = makeThreadProjectionFixture();
  return {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runtimeRequests: requestIds.map((id) => ({
      id: RuntimeRequestId.make(id),
      nodeId: NodeId.make(id),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: projection.updatedAt,
      resolvedAt: null,
    })),
    turnItems: requestIds.map((id, ordinal) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: NodeId.make(id),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: projection.updatedAt,
      completedAt: projection.updatedAt,
      updatedAt: projection.updatedAt,
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(id),
      questions: prompt.questions,
    })),
  } satisfies OrchestrationV2ThreadProjection;
}

interface ProbeProps {
  environmentId: EnvironmentId;
  projection: OrchestrationV2ThreadProjection;
  loading?: boolean;
  draftTarget?: DraftId;
}

function useProbeRequests({ environmentId, projection, loading = false, draftTarget }: ProbeProps) {
  const promptRef = useRef("");
  const composerRef = useRef(null);
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: projection.thread.id,
    serverProjection: loading ? null : projection,
    supportsQuestionAttachments: false,
    composerDraftTarget: draftTarget ?? { environmentId, threadId: projection.thread.id },
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef,
    composerRef,
    setThreadError: () => {},
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: projection.thread.id,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: false,
  });
  return { ...requests, ...draft };
}

let requests: ReturnType<typeof useProbeRequests>;

function PendingRequestsProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  useLayoutEffect(() => {
    requests = state;
  });
  return null;
}

it("retains answers, selections and question position after leaving chat, including while the projection reloads", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("remount-environment");
  const projection = questionProjection(threadRef.threadId);
  const probe = (loading = false) => (
    <PendingRequestsProbe environmentId={environmentId} projection={projection} loading={loading} />
  );
  await using screen = await render(probe());
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Keep my text"),
  );
  await act(() => requests.onAdvanceActivePendingUserInput());
  await act(() => requests.onSelectActivePendingUserInputOption("question-1", "Incremental"));
  await act(() => requests.onAdvanceActivePendingUserInput());
  const expected = {
    activePendingQuestionIndex: 2,
    activePendingDraftAnswers: {
      "question-0": { customAnswer: "Keep my text" },
      "question-1": { selectedOptionValues: ["Incremental"] },
    },
  };
  expect(requests).toMatchObject(expected);

  // New thread and Settings both unmount the chat that owns this hook.
  await screen.rerender(null);
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);

  await screen.rerender(null);
  await screen.rerender(probe(true));
  expect(requests.activePendingUserInput).toBeNull();
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);
});

function QuestionPositionProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <output>Question {state.activePendingQuestionIndex + 1}</output>
      <button
        type="button"
        onClick={() => state.onSelectActivePendingUserInputOption("question-0", "Incremental")}
      >
        Choose Incremental
      </button>
      <button type="button" onClick={() => state.onAdvanceActivePendingUserInput()}>
        Submit
      </button>
    </>
  );
}

it("stays on an unanswered question when the composer submits", async () => {
  await using screen = await render(
    <QuestionPositionProbe
      environmentId={EnvironmentId.make("unanswered-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  const submit = screen.getByRole("button", { name: "Submit" });
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");

  await userEvent.click(screen.getByRole("button", { name: "Choose Incremental" }));
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 2");
});

it("isolates drafts by environment, thread and request and discards only resolved requests", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("scope-environment");
  const projection = questionProjection(threadRef.threadId);
  const scopes = [
    { environmentId, projection },
    { environmentId: EnvironmentId.make("other-environment"), projection },
    { environmentId, projection: questionProjection(ThreadId.make("other-thread")) },
    { environmentId, projection: questionProjection(threadRef.threadId, ["second", "first"]) },
  ];
  await using screen = await render(null);
  const show = (scope: ComponentProps<typeof PendingRequestsProbe>) =>
    screen.rerender(<PendingRequestsProbe {...scope} />);
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(0);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBeUndefined();
    await act(() =>
      requests.onChangeActivePendingUserInputCustomAnswer("question-0", `Answer ${index}`),
    );
    await act(() => requests.onAdvanceActivePendingUserInput());
  }

  // "first" was answered on another device.
  await show({
    environmentId,
    projection: {
      ...projection,
      runtimeRequests: projection.runtimeRequests.map((request) =>
        request.id === "first"
          ? { ...request, status: "resolved", resolvedAt: projection.updatedAt }
          : request,
      ),
    },
  });
  expect(requests.activePendingUserInput?.requestId).toBe("second");
  await act(() =>
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadRef.threadId,
    )([
      { id: RuntimeRequestId.make("first"), status: "resolved" },
      { id: RuntimeRequestId.make("second"), status: "pending" },
    ]),
  );
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(index === 0 ? 0 : 1);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBe(
      index === 0 ? undefined : `Answer ${index}`,
    );
  }
});

it.each([
  { name: "sets the custom answer's image aside with its text", text: "Maybe this shade", held: 0 },
  { name: "sets an image-only custom answer aside", text: "", held: 0 },
  {
    name: "keeps the custom answer and its image when the composer has no room for it",
    text: "Maybe this shade",
    held: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  },
])("$name when an option replaces it", async ({ text, held }) => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make(
    `displaced-attachments-environment-${held}-${text.length}`,
  );
  const projection = questionProjection(threadRef.threadId, ["displaced"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "displaced",
    "question-0",
  );
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  if (text) {
    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", text));
  }
  const image = (id: string) => ({
    type: "image" as const,
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: `blob:${id}`,
    file: new File([id], `${id}.png`, { type: "image/png" }),
  });
  useComposerDraftStore.getState().addImages(
    threadDraft,
    Array.from({ length: held }, (_, index) => image(`held-${index}`)),
  );
  useComposerDraftStore.getState().addImages(questionDraft, [image("shade")]);

  let taken = false;
  await act(() => {
    taken = requests.onSelectActivePendingUserInputOption("question-0", "Incremental");
  });

  const store = useComposerDraftStore.getState();
  const ids = (draft: typeof threadDraft | typeof questionDraft) =>
    (store.getComposerDraft(draft)?.images ?? []).map(({ id }) => id);
  const moved = held === 0;
  expect(taken).toBe(moved);
  expect(store.getComposerDraft(threadDraft)?.prompt ?? "").toBe(moved ? text : "");
  expect(ids(moved ? threadDraft : questionDraft)).toContain("shade");
  expect(ids(moved ? questionDraft : threadDraft)).not.toContain("shade");
  // What is submitted: the option alone, or still the custom answer with its image.
  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject(
    moved
      ? { customAnswer: "", selectedOptionValues: ["Incremental"], attachmentCount: 0 }
      : { customAnswer: text, attachmentCount: 1 },
  );
  if (!moved) {
    expect(requests.activePendingDraftAnswers["question-0"]?.selectedOptionValues).toBeUndefined();
  }
});

it("gives the image back to a custom answer restored with undo, which keeps its thread chip", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("restored-attachments-environment");
  const projection = questionProjection(threadRef.threadId, ["restored"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "restored",
    "question-0",
  );
  const reference = threadContextRecord(
    { environmentId, threadId: ThreadId.make("reference-thread") },
    "Reference work",
  );
  const answer = `Like ${formatInlineContextReference(threadContextReference(reference))}`;
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  const store = useComposerDraftStore.getState();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  store.setThreadContexts(questionDraft, [reference]);
  store.addImages(questionDraft, [
    {
      type: "image",
      id: "shade",
      name: "shade.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:shade",
      file: new File(["shade"], "shade.png", { type: "image/png" }),
    },
  ]);

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(store.getComposerDraft(threadDraft)?.images).toHaveLength(1);
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(store.getComposerDraft(threadDraft)?.images ?? []).toEqual([]);
  expect(store.getComposerDraft(questionDraft)).toMatchObject({
    images: [expect.objectContaining({ id: "shade", previewUrl: "blob:shade" })],
    threadContexts: [reference],
  });
});

it("keeps displaced text and photo intact on undo storage failure and restores them on retry", async () => {
  const environmentId = EnvironmentId.make("undo-storage-failure-environment");
  const projection = questionProjection(threadRef.threadId, ["undo-storage"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "undo-storage",
    "question-0",
  );
  const answer = "Keep this custom answer";
  const file = new File([new Uint8Array(8).fill(7)], "photo.png", { type: "image/png" });
  const savedPhoto = {
    id: "preparing-photo",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: file.size,
    dataUrl: "data:image/png;base64,BwcHBwcHBwc=",
  };
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  using _timers = fakeTimers();
  using toastAdd = vi.spyOn(toastManager, "add");
  const originalSetItem = Storage.prototype.setItem;
  let rejectQuestionKey = false;
  using _setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (rejectQuestionKey && key === COMPOSER_DRAFT_STORAGE_KEY && value.includes(questionDraft)) {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  const store = useComposerDraftStore.getState();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  addPreparingComposerImages(questionDraft, [
    { id: savedPhoto.id, name: savedPhoto.name, file, hidden: false },
  ]);
  changeQuestionAttachmentPreparation(questionDraft, 1);

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  // Compression finishes in the thread draft and saves there.
  removePreparingComposerImages(scopedThreadKey(threadDraft), new Set([savedPhoto.id]));
  store.addImages(threadDraft, [
    {
      type: "image",
      id: savedPhoto.id,
      name: savedPhoto.name,
      mimeType: savedPhoto.mimeType,
      sizeBytes: savedPhoto.sizeBytes,
      previewUrl: "blob:preparing-photo",
      file,
    },
  ]);
  await store.syncPersistedAttachments(threadDraft, [savedPhoto]);
  toastAdd.mockClear();

  // Undo while quota fits the thread draft but rejects the longer question key.
  rejectQuestionKey = true;
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title:
        "Local storage is unavailable or full. Try again after freeing space or allowing storage.",
    }),
  );
  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject({
    customAnswer: "",
    selectedOptionValues: ["Incremental"],
  });
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe(answer);
  expect(store.getComposerDraft(threadDraft)?.images.map((image) => image.id)).toEqual([
    savedPhoto.id,
  ]);
  expect(store.getComposerDraft(questionDraft)).toBeNull();

  // Freeing space allows the intact displacement record to retry and restore both text and photo.
  rejectQuestionKey = false;
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject({
    customAnswer: answer,
  });
  expect(store.getComposerDraft(threadDraft)).toBeNull();
  expect(store.getComposerDraft(questionDraft)?.images.map((image) => image.id)).toEqual([
    savedPhoto.id,
  ]);
  expect(store.getComposerDraft(questionDraft)?.persistedAttachments).toEqual([savedPhoto]);
});

it("restores a set-aside photo and withdraws displaced text atomically under exact quota", async () => {
  const environmentId = EnvironmentId.make("undo-exact-quota-environment");
  const projection = questionProjection(threadRef.threadId, ["undo-exact-quota"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "undo-exact-quota",
    "question-0",
  );
  const answer = "Keep this displaced answer";
  const file = new File([new Uint8Array(12).fill(5)], "photo.png", { type: "image/png" });
  const savedPhoto = {
    id: "exact-quota-photo",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: file.size,
    dataUrl: `data:image/png;base64,${"A".repeat(4_000)}`,
  };
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  using _timers = fakeTimers();
  const originalSetItem = Storage.prototype.setItem;
  let maxChars = Number.POSITIVE_INFINITY;
  using _setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > maxChars) {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  const store = useComposerDraftStore.getState();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  store.addImages(questionDraft, [
    {
      type: "image",
      id: savedPhoto.id,
      name: savedPhoto.name,
      mimeType: savedPhoto.mimeType,
      sizeBytes: savedPhoto.sizeBytes,
      previewUrl: "blob:exact-quota-photo",
      file,
    },
  ]);
  await store.syncPersistedAttachments(questionDraft, [savedPhoto]);
  await vi.advanceTimersByTimeAsync(1000);
  const originalRaw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
  maxChars = originalRaw.length;

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(store.getComposerDraft(questionDraft)).toBeNull();
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe(answer);
  expect(store.getComposerDraft(threadDraft)?.persistedAttachments).toEqual([savedPhoto]);

  // Undo fits quota only because displaced text is withdrawn in the same atomic transfer write.
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject({
    customAnswer: answer,
  });
  expect(store.getComposerDraft(threadDraft)).toBeNull();
  expect(store.getComposerDraft(questionDraft)?.persistedAttachments).toEqual([savedPhoto]);
  const restored = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  expect(restored.state?.draftsByThreadKey?.[scopedThreadKey(threadDraft)]).toBeUndefined();
  expect(restored.state?.draftsByThreadKey?.[questionDraft]?.attachments).toEqual([savedPhoto]);
});

it("withdraws displaced thread mentions atomically on undo under tight quota and rejects undo at capacity", async () => {
  const environmentId = EnvironmentId.make("undo-mention-and-limit-env");
  const projection = questionProjection(threadRef.threadId, ["undo-mention"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "undo-mention",
    "question-0",
  );
  const mentioned = threadContextRecord(
    { environmentId, threadId: ThreadId.make("mentioned-thread") },
    "Referenced thread",
  );
  const answer = `See ${formatInlineContextReference(threadContextReference(mentioned))}`;
  const file = new File([new Uint8Array(12).fill(9)], "mention-photo.png", { type: "image/png" });
  const savedPhoto = {
    id: "mention-quota-photo",
    name: "mention-photo.png",
    mimeType: "image/png",
    sizeBytes: file.size,
    dataUrl: `data:image/png;base64,${"B".repeat(4_000)}`,
  };
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  using _timers = fakeTimers();
  using toastAdd = vi.spyOn(toastManager, "add");
  const originalSetItem = Storage.prototype.setItem;
  let maxChars = Number.POSITIVE_INFINITY;
  using _setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > maxChars) {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  const store = useComposerDraftStore.getState();
  store.setThreadContexts(questionDraft, [mentioned]);
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  store.addImages(questionDraft, [
    {
      type: "image",
      id: savedPhoto.id,
      name: savedPhoto.name,
      mimeType: savedPhoto.mimeType,
      sizeBytes: savedPhoto.sizeBytes,
      previewUrl: "blob:mention-quota-photo",
      file,
    },
  ]);
  await store.syncPersistedAttachments(questionDraft, [savedPhoto]);
  await vi.advanceTimersByTimeAsync(1000);
  const originalRaw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe(answer);
  expect(store.getComposerDraft(threadDraft)?.threadContexts).toEqual([mentioned]);

  // 1. Undo when question draft is already at capacity rejects cleanly without losing thread draft.
  store.addImages(
    questionDraft,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
      type: "image" as const,
      id: `q-full-${index}`,
      name: `q-full-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 4,
      previewUrl: `blob:q-full-${index}`,
      file: new File([new Uint8Array(4).fill(index % 250)], `q-full-${index}.png`, {
        type: "image/png",
        lastModified: 1_000 + index,
      }),
    })),
  );
  toastAdd.mockClear();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "The attachment limit has been reached.",
    }),
  );
  expect(store.getComposerDraft(threadDraft)?.persistedAttachments).toEqual([savedPhoto]);
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe(answer);

  // 2. Remove the filler images and enforce the original quota: undo must strip the unreferenced
  // displaced thread context atomically so the write fits and reload never resurrects the mention.
  for (let index = 0; index < PROVIDER_SEND_TURN_MAX_ATTACHMENTS; index += 1) {
    store.removeImage(questionDraft, `q-full-${index}`);
  }
  maxChars = originalRaw.length;
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject({
    customAnswer: answer,
  });
  expect(store.getComposerDraft(threadDraft)).toBeNull();
  expect(store.getComposerDraft(questionDraft)?.persistedAttachments).toEqual([savedPhoto]);
  const storedAfterUndo = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  expect(storedAfterUndo.state?.draftsByThreadKey?.[scopedThreadKey(threadDraft)]).toBeUndefined();
  expect(storedAfterUndo.state?.draftsByThreadKey?.[questionDraft]?.attachments).toEqual([
    savedPhoto,
  ]);
  await useComposerDraftStore.persist.rehydrate();
  expect(useComposerDraftStore.getState().getComposerDraft(threadDraft)).toBeNull();
});

it("enforces the request-wide attachment limit across questions and preparing images on undo", async () => {
  const environmentId = EnvironmentId.make("undo-request-limit-env");
  const projection = questionProjection(threadRef.threadId, ["req-limit"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const threadKey = scopedThreadKey(threadDraft);
  const questionA = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "req-limit",
    "question-0",
  );
  const questionB = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "req-limit",
    "question-1",
  );
  const makeFillerImages = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      type: "image" as const,
      id: `${prefix}-${index}`,
      name: `${prefix}-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 4,
      previewUrl: `blob:${prefix}-${index}`,
      file: new File([new Uint8Array(4).fill((index + 1) % 250)], `${prefix}-${index}.png`, {
        type: "image/png",
        lastModified: 10_000 + index,
      }),
    }));
  const savedFile = new File([new Uint8Array(8).fill(7)], "saved-a.png", { type: "image/png" });
  const savedPhoto = {
    id: "saved-a",
    name: "saved-a.png",
    mimeType: "image/png",
    sizeBytes: savedFile.size,
    dataUrl: "data:image/png;base64,BwcHBwcHBwc=",
  };
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  using _timers = fakeTimers();
  using toastAdd = vi.spyOn(toastManager, "add");
  const store = useComposerDraftStore.getState();

  // Case 1: 1 saved image set aside from question A, 100 attached to question B -> undo rejects.
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "answer A"));
  store.addImages(questionA, [
    {
      type: "image",
      id: savedPhoto.id,
      name: savedPhoto.name,
      mimeType: savedPhoto.mimeType,
      sizeBytes: savedPhoto.sizeBytes,
      previewUrl: "blob:saved-a",
      file: savedFile,
    },
  ]);
  await store.syncPersistedAttachments(questionA, [savedPhoto]);
  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(store.getComposerDraft(threadDraft)?.persistedAttachments).toEqual([savedPhoto]);

  store.addImages(questionB, makeFillerImages("qb", PROVIDER_SEND_TURN_MAX_ATTACHMENTS));
  toastAdd.mockClear();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "answer A"));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "The attachment limit has been reached.",
    }),
  );
  expect(store.getComposerDraft(questionA)).toBeNull();
  expect(store.getComposerDraft(threadDraft)?.persistedAttachments).toEqual([savedPhoto]);
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe("answer A");

  // Removing one attachment from question B lets undo succeed cleanly.
  store.removeImage(questionB, "qb-0");
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "answer A"));
  expect(store.getComposerDraft(questionA)?.images.map((image) => image.id)).toEqual([
    savedPhoto.id,
  ]);
  expect(store.getComposerDraft(threadDraft)).toBeNull();
  store.clearComposerContent(questionB);

  // Case 2: 1 saved + 1 preparing image set aside from question A, then 99 added to question A -> undo rejects before mutating.
  const preparingImage = {
    id: "preparing-a",
    name: "preparing-a.png",
    file: new File([new Uint8Array(6).fill(3)], "preparing-a.png", { type: "image/png" }),
    hidden: false,
  };
  addPreparingComposerImages(questionA, [preparingImage]);
  changeQuestionAttachmentPreparation(questionA, 1);
  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(getPreparingComposerImages(threadKey).map((image) => image.id)).toEqual([
    preparingImage.id,
  ]);

  store.addImages(questionA, makeFillerImages("qa", PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1));
  toastAdd.mockClear();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "answer A"));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "The attachment limit has been reached.",
    }),
  );
  expect(store.getComposerDraft(questionA)?.images).toHaveLength(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
  );
  expect(getPreparingComposerImages(questionA)).toEqual([]);
  expect(getPreparingComposerImages(threadKey).map((image) => image.id)).toEqual([
    preparingImage.id,
  ]);
  expect(store.getComposerDraft(threadDraft)?.persistedAttachments).toEqual([savedPhoto]);
  expect(store.getComposerDraft(threadDraft)?.prompt).toBe("answer A");

  // Removing one attachment from question A (98 + 1 saved + 1 preparing = 100) lets undo succeed.
  store.removeImage(questionA, "qa-0");
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", "answer A"));
  expect(store.getComposerDraft(questionA)?.images).toHaveLength(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
  );
  expect(getPreparingComposerImages(questionA).map((image) => image.id)).toEqual([
    preparingImage.id,
  ]);
  expect(store.getComposerDraft(threadDraft)).toBeNull();
  removePreparingComposerImages(questionA, new Set([preparingImage.id]));
});
