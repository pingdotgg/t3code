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
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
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

it("sets the custom answer's image aside with its text when an option replaces it", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("displaced-attachments-environment");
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
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Maybe this shade"),
  );
  useComposerDraftStore.getState().addImages(questionDraft, [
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

  const store = useComposerDraftStore.getState();
  expect(store.getComposerDraft(threadDraft)).toMatchObject({
    prompt: "Maybe this shade",
    images: [expect.objectContaining({ id: "shade" })],
  });
  expect(store.getComposerDraft(questionDraft)?.images ?? []).toEqual([]);
});

it("sets an image-only custom answer aside when an option replaces it", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("image-only-environment");
  const projection = questionProjection(threadRef.threadId, ["image-only"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "image-only",
    "question-0",
  );
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  useComposerDraftStore.getState().addImages(questionDraft, [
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

  const store = useComposerDraftStore.getState();
  expect(store.getComposerDraft(threadDraft)?.images).toEqual([
    expect.objectContaining({ id: "shade" }),
  ]);
  expect(store.getComposerDraft(questionDraft)?.images ?? []).toEqual([]);
});

function AnswerPanelProbe({ onAdvance, ...props }: ProbeProps & { onAdvance: () => void }) {
  const state = useProbeRequests(props);
  useLayoutEffect(() => {
    requests = state;
  });
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={state.pendingUserInputs}
      cwd={undefined}
      threadRef={{ environmentId: props.environmentId, threadId: props.projection.thread.id }}
      respondingRequestIds={state.respondingRequestIds}
      answers={state.activePendingDraftAnswers}
      questionIndex={state.activePendingQuestionIndex}
      onToggleOption={state.onSelectActivePendingUserInputOption}
      onAdvance={onAdvance}
      onDismiss={() => {}}
    />
  );
}

it("refuses the option, without selecting or sending, while the composer has no room for the answer's image", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("full-composer-environment");
  const projection = questionProjection(threadRef.threadId, ["full-composer"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "full-composer",
    "question-0",
  );
  const image = (id: string) => ({
    type: "image" as const,
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: `blob:${id}`,
    file: new File([id], `${id}.png`, { type: "image/png" }),
  });
  const onAdvance = vi.fn();
  await using screen = await render(
    <AnswerPanelProbe
      environmentId={environmentId}
      projection={projection}
      onAdvance={onAdvance}
    />,
  );
  const store = useComposerDraftStore.getState();
  store.addImages(
    threadDraft,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
      image(`full-${index}`),
    ),
  );
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Maybe this shade"),
  );
  store.addImages(questionDraft, [image("shade")]);
  const option = screen.getByRole("button", { name: /Incremental/ });

  await act(() => option.element().dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await act(() => vi.advanceTimersByTime(500));

  expect(onAdvance).not.toHaveBeenCalled();
  await expect.element(option).toHaveAttribute("aria-pressed", "false");
  expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBe("Maybe this shade");
  expect(store.getComposerDraft(questionDraft)?.images).toEqual([
    expect.objectContaining({ id: "shade", previewUrl: "blob:shade" }),
  ]);
  expect(store.getComposerDraft(threadDraft)?.images).toHaveLength(
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  );
});

it("refuses the option while the full composer has no slot for an answer image still compressing", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("compressing-environment");
  const projection = questionProjection(threadRef.threadId, ["compressing"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "compressing",
    "question-0",
  );
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  useComposerDraftStore.getState().addImages(
    threadDraft,
    Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
      type: "image" as const,
      id: `full-${index}`,
      name: `full-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: `blob:full-${index}`,
      file: new File([`full-${index}`], `full-${index}.png`, { type: "image/png" }),
    })),
  );
  addPreparingComposerImages(questionDraft, [
    { id: "shade", name: "shade.png", file: new File(["shade"], "shade.png"), hidden: false },
  ]);

  let taken = true;
  await act(() => {
    taken = requests.onSelectActivePendingUserInputOption("question-0", "Incremental");
  });

  expect(taken).toBe(false);
  expect(countPreparingComposerImages(questionDraft)).toBe(1);
  expect(countPreparingComposerImages(scopedThreadKey(threadDraft))).toBe(0);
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
