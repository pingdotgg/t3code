import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  countPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { restoreComposerDraft } from "./components/chat/chatViewSend";
import { toastManager } from "./components/ui/toast";
import { shouldRenderThreadScopedToast } from "./components/ui/toast.logic";
import { DraftId, queuedRunEditDraftId, useComposerDraftStore } from "./composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference, threadContextReference } from "./lib/composerContextRecords";
import {
  createPendingUserInputVoicePersistentDraft,
  questionAttachmentDraftId,
  changeQuestionAttachmentPreparation,
  clearQuestionAttachmentDraft,
  holdQuestionAttachmentPreparation,
  setQuestionAttachmentsAside,
  trackPendingUserInputRequest,
  useQuestionAttachmentPreparation,
} from "./questionAttachments";
import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "./questionAnswerStore";

const release = vi.hoisted(() => vi.fn());
vi.mock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));
const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = ApprovalRequestId.make("request-1");
beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useQuestionAttachmentPreparation.setState({ counts: {} });
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  release.mockClear();
});
it("keeps question files separate from the normal draft and other questions", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  store.setPrompt({ environmentId, threadId }, "Unsent prompt");
  const image = {
    type: "image" as const,
    id: "image-1",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: "blob:question-image",
    file: new File(["image"], "image.png", { type: "image/png" }),
  };
  store.addImages(first, [image]);
  store.addFiles(second, [
    {
      type: "file",
      id: "file-1",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], "spec.txt", { type: "text/plain" }),
    },
  ]);
  changeQuestionAttachmentPreparation(first, 1);
  expect(store.getComposerDraft(first)?.images).toHaveLength(1);
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  clearQuestionAttachmentDraft(first);
  expect(store.getComposerDraft(first)).toBeNull();
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  expect(store.getComposerDraft({ environmentId, threadId })?.prompt).toBe("Unsent prompt");
  expect(useQuestionAttachmentPreparation.getState().counts[first]).toBeUndefined();
  expect(release).toHaveBeenCalledWith([image]);
  expect(revoke).toHaveBeenCalledWith(image.previewUrl);
  revoke.mockRestore();
});

it("keeps a download held before its attachments were set aside out of the next answer", () => {
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const stale = holdQuestionAttachmentPreparation(key);
  expect(
    setQuestionAttachmentsAside(key, { environmentId, threadId }, { environmentId, threadId }),
  ).toEqual([]);
  const current = holdQuestionAttachmentPreparation(key);

  expect(stale.owns()).toBe(false);
  stale.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key]).toBe(1);
  expect(current.owns()).toBe(true);
  current.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key] ?? 0).toBe(0);
});

// Finished attachments go to the composer's draft and images still preparing to the thread's, so
// each needs room only for its share, unless both are one draft, as on a draft thread's route.
it.each([
  { target: "queued edit", full: "queued edit", ready: 1, preparing: 1, setAside: true },
  { target: "queued edit", full: "thread", ready: 2, preparing: 0, setAside: true },
  { target: "draft thread", full: "draft thread", ready: 1, preparing: 1, setAside: false },
] as const)(
  "answering from a $target while the $full is one short of the limit sets aside: $setAside",
  ({ target, full, ready, preparing, setAside }) => {
    const store = useComposerDraftStore.getState();
    const thread = { environmentId, threadId };
    const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
    onTestFinished(() => {
      cancelPreparingComposerImages(key);
      cancelPreparingComposerImages(scopedThreadKey(thread));
    });
    const draftThread = DraftId.make("draft-1");
    if (target === "draft thread") {
      store.setProjectDraftThreadId(
        scopeProjectRef(environmentId, ProjectId.make("project-1")),
        draftThread,
        { threadId },
      );
    }
    const drafts = {
      thread,
      "queued edit": queuedRunEditDraftId(thread, "run-1"),
      "draft thread": draftThread,
    };
    const file = (id: string) => ({
      type: "file" as const,
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      file: new File(["x"], `${id}.txt`, { type: "text/plain" }),
    });
    const filler = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, i) =>
      file(`filler-${i}`),
    );
    store.addFiles(drafts[full], filler);
    const readyIds = Array.from({ length: ready }, (_, i) => `ready-${i}`);
    store.addFiles(key, readyIds.map(file));
    const preparingIds = Array.from({ length: preparing }, (_, i) => `preparing-${i}`);
    addPreparingComposerImages(
      key,
      preparingIds.map((id) => ({
        id,
        name: `${id}.png`,
        file: new File(["p"], id),
        hidden: false,
      })),
    );

    expect(setQuestionAttachmentsAside(key, drafts[target], thread)).toEqual(
      setAside ? [...readyIds, ...preparingIds] : null,
    );
    const landed = store.getComposerDraft(drafts[target])?.files.map(({ id }) => id) ?? [];
    expect(landed.filter((id) => id.startsWith("ready-"))).toEqual(setAside ? readyIds : []);
    expect(countPreparingComposerImages(scopedThreadKey(thread))).toBe(setAside ? preparing : 0);
  },
);

it("clears attachment drafts for requests the thread resolved, wherever they were answered", () => {
  const store = useComposerDraftStore.getState();
  const pending = RuntimeRequestId.make("pending");
  const resolved = RuntimeRequestId.make("resolved");
  const otherThread = ThreadId.make("thread-2");
  const keep = questionAttachmentDraftId(environmentId, threadId, pending, "first");
  const drop = questionAttachmentDraftId(environmentId, threadId, resolved, "first");
  const elsewhere = questionAttachmentDraftId(environmentId, otherThread, resolved, "first");
  for (const key of [keep, drop, elsewhere]) store.setPrompt(key, "Answer context");
  changeQuestionAttachmentPreparation(drop, 1);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, resolved)]: { first: { customAnswer: "Sent" } },
  });

  // The thread's projection synchronizes with only `pending` left, e.g. after
  // `resolved` was answered on another device while no composer showed it.
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([
    { id: pending, status: "pending" },
    { id: resolved, status: "resolved", answers: { first: "Sent" } },
  ]);

  expect(store.getComposerDraft(keep)?.prompt).toBe("Answer context");
  expect(store.getComposerDraft(drop)).toBeNull();
  expect(store.getComposerDraft(elsewhere)?.prompt).toBe("Answer context");
  expect(useQuestionAttachmentPreparation.getState().counts[drop]).toBeUndefined();
  // An answered question's text was sent, so it does not come back as a draft.
  expect(store.getComposerDraft({ environmentId, threadId })).toBeNull();
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});

// Stop cancels an open question; a provider timeout expires it. Neither sends the answer.
it.each(["cancelled"] as const)(
  "returns typed answers and their thread chips to the thread draft when a question is %s",
  (status) => {
    const store = useComposerDraftStore.getState();
    const request = RuntimeRequestId.make("stopped");
    const reference = threadContextRecord(
      { environmentId, threadId: ThreadId.make("reference-thread") },
      "Reference work",
    );
    const answer = `Purple, like ${formatInlineContextReference(threadContextReference(reference))}`;
    store.setPrompt({ environmentId, threadId }, "Earlier draft");
    const questionDraft = questionAttachmentDraftId(environmentId, threadId, request, "first");
    store.setThreadContexts(questionDraft, [reference]);
    store.addFiles(questionDraft, [
      {
        type: "file",
        id: "notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["notes"], "notes.txt", { type: "text/plain" }),
      },
    ]);
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:photo",
      file: new File(["photo"], "photo.png", { type: "image/png" }),
    };
    store.addImages(questionDraft, [photo]);
    const savedPhoto = {
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 5,
      dataUrl: "data:image/png;base64,cGhvdG8=",
    };
    void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: answer },
        second: { customAnswer: "  " },
        third: { customAnswer: "Also this" },
      },
    });

    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([{ id: request, status }]);

    expect(store.getComposerDraft({ environmentId, threadId })).toMatchObject({
      prompt: `Earlier draft\n\n${answer}\n\nAlso this`,
      threadContexts: [reference],
      files: [expect.objectContaining({ name: "notes.txt" })],
      images: [expect.objectContaining({ id: "photo" })],
      persistedAttachments: [savedPhoto],
    });
    expect(usePendingUserInputAnswers.getState()).toEqual({});
  },
);

it.each(["failed send", "stopped question"] as const)(
  "a %s never drops images past the attachment limit without saying so",
  (path) => {
    const notify = vi.spyOn(toastManager, "add");
    onTestFinished(() => notify.mockRestore());
    const store = useComposerDraftStore.getState();
    const thread = { environmentId, threadId };
    const image = (id: string) => ({
      type: "image" as const,
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 1,
      previewUrl: `blob:${id}`,
      file: new File(["x"], `${id}.png`, { type: "image/png" }),
    });
    const newer = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, i) =>
      image(`newer-${i}`),
    );
    const returning = [image("returning-1"), image("returning-2")];
    store.addImages(thread, newer);

    if (path === "failed send") {
      restoreComposerDraft(thread, {
        draftText: "Unsent",
        messageText: "Unsent",
        images: returning,
        files: [],
        attachments: returning,
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        replyTo: null,
      });
    } else {
      const request = RuntimeRequestId.make("stopped-full");
      store.addImages(
        questionAttachmentDraftId(environmentId, threadId, request, "first"),
        returning,
      );
      makeThreadRequestsResolvedAnnouncer(
        environmentId,
        threadId,
      )([{ id: request, status: "cancelled" }]);
    }

    const kept = store.getComposerDraft(thread)?.images.map(({ name }) => name) ?? [];
    const dropped = returning.filter(({ name }) => !kept.includes(name));
    // The composer can be a side chat docked beside the thread the route names.
    const parent = { environmentId, threadId: ThreadId.make("parent-thread") };
    const visible = notify.mock.calls.filter(([toast]) =>
      shouldRenderThreadScopedToast(toast.data, parent),
    );
    expect(dropped.length === 0 || visible.length > 0).toBe(true);
  },
);

// A chip pasted into both answers shares the copied File; a same-size edit has its own.
it.each(["the same file", "a same-size edit"] as const)(
  "stopping a question with chips for a file and %s keeps every chip on its own bytes",
  (second) => {
    const store = useComposerDraftStore.getState();
    const request = RuntimeRequestId.make("stopped-duplicate");
    const original = new File(["notes"], "notes.txt", { type: "text/plain" });
    const other =
      second === "the same file"
        ? original
        : new File(["edits"], "notes.txt", { type: "text/plain" });
    const attach = (questionId: string, bytes: File) => {
      const file = {
        type: "file" as const,
        id: `notes-${questionId}`,
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: bytes,
      };
      store.addFiles(questionAttachmentDraftId(environmentId, threadId, request, questionId), [
        file,
      ]);
      return formatInlineContextReference(fileContextReference(file));
    };
    usePendingUserInputAnswers.setState({
      [userInputDraftKey(environmentId, threadId, request)]: {
        first: { customAnswer: `Like ${attach("first", original)}` },
        second: { customAnswer: `Also ${attach("second", other)}` },
      },
    });

    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: request, status: "cancelled" }]);

    const draft = store.getComposerDraft({ environmentId, threadId });
    const files = draft?.files ?? [];
    expect(files.map(({ file }) => file)).toEqual([...new Set([original, other])]);
    const chip = (bytes: File) =>
      formatInlineContextReference(fileContextReference(files.find(({ file }) => file === bytes)!));
    expect(draft?.prompt).toBe(`Like ${chip(original)}\n\nAlso ${chip(other)}`);
  },
);

it("persists question voice drafts while pending and stops writing once resolved", () => {
  const request = RuntimeRequestId.make("voice-question");
  const requestKey = userInputDraftKey(environmentId, threadId, request);
  const question = {
    id: "q2",
    options: [{ label: "Option A", value: "a" }],
    initialAnswer: "seed",
  };
  const onOpen = vi.fn();
  trackPendingUserInputRequest(environmentId, threadId, request);
  const draft = createPendingUserInputVoicePersistentDraft({
    environmentId,
    threadId,
    requestId: request,
    question,
    questionIndex: 1,
    onOpen,
  });

  expect(draft.readStoredText()).toBe("seed");
  usePendingUserInputAnswers.setState({
    [requestKey]: { q2: { customAnswer: "", selectedOptionValues: ["a"] } },
  });
  expect(draft.readStoredText()).toBe("");
  draft.commitStoredText("dictated answer");
  expect(usePendingUserInputAnswers.getState()[requestKey]?.q2).toEqual({
    customAnswer: "dictated answer",
  });

  draft.open();
  expect(usePendingUserInputQuestionIndex.getState()[requestKey]).toBe(1);
  expect(onOpen).toHaveBeenCalledOnce();

  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: request, status: "resolved" }]);
  expect(draft.readStoredText()).toBeNull();
  draft.commitStoredText("ignored after resolved announcement");
  expect(usePendingUserInputAnswers.getState()[requestKey]).toBeUndefined();
});

it("keeps what each window typed for one request, across a reload", async () => {
  vi.useFakeTimers();
  const saved = new Map<string, string>();
  const onPageHide: Array<() => void> = [];
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: () => void) => {
      if (type === "pagehide") onPageHide.push(listener);
    },
    localStorage: {
      getItem: (name: string) => saved.get(name) ?? null,
      setItem: (name: string, value: string) => void saved.set(name, value),
      removeItem: (name: string) => void saved.delete(name),
    },
  });
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const openWindow = async () => {
    vi.resetModules();
    const store = await import("./questionAnswerStore");
    return {
      ...store,
      answers: store.usePendingUserInputAnswers.getState,
      type: (key: string, question: string, customAnswer: string) =>
        store.usePendingUserInputAnswers.setState((answers) => ({
          ...answers,
          [key]: { ...answers[key], [question]: { customAnswer } },
        })),
    };
  };
  const asked = userInputDraftKey("kept", threadId, "asked");
  const removed = userInputDraftKey("removed", threadId, "asked");
  const before = await openWindow();
  before.type(asked, "q1", "draft");
  vi.runAllTimers();

  const first = await openWindow();
  const second = await openWindow();
  second.usePendingUserInputQuestionIndex.setState({ [asked]: 1, [removed]: 1 });
  second.type(asked, "q2", "second");
  second.type(removed, "q1", "Private");
  vi.advanceTimersByTime(100);
  first.type(asked, "q1", "changed");
  vi.runAllTimers();
  expect(first.answers()).toEqual({ [asked]: { q1: { customAnswer: "changed" } } });
  expect(second.answers()[asked]).toEqual({
    q1: { customAnswer: "draft" },
    q2: { customAnswer: "second" },
  });

  first.clearQuestionAnswersEnvironment(EnvironmentId.make("removed"));
  second.type(asked, "q2", "second, edited");
  for (const hide of onPageHide) hide();
  const reloaded = await openWindow();
  expect(reloaded.answers()).toEqual({
    [asked]: { q1: { customAnswer: "changed" }, q2: { customAnswer: "second, edited" } },
  });
  expect(reloaded.usePendingUserInputQuestionIndex.getState()).toEqual({ [asked]: 1 });

  // The request closed.
  reloaded.usePendingUserInputAnswers.setState({}, true);
  vi.runAllTimers();
  expect((await openWindow()).answers()).toEqual({});
});
