import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  ANYCHAT_THREAD_TAG,
  type AnychatStatus,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { createRef, type Ref, useImperativeHandle } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  type ComposerThreadTarget,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { toastManager } from "../../components/ui/toast";
import { useAnychatSend } from "./anychatSend";

const mockState = vi.hoisted(() => ({
  status: null as AnychatStatus | null,
  statusGate: null as Promise<void> | null,
  classic: new Set<string>(),
  post: vi.fn(),
  createThread: vi.fn(),
  newThread: vi.fn(),
  persistSettings: vi.fn(),
  respond: vi.fn(),
}));

vi.mock(import("./anychatConnection"), async (original) => ({
  ...(await original()),
  readAnychatStatus: async () => {
    await mockState.statusGate;
    return mockState.status;
  },
}));
vi.mock(import("./anychatApi"), async (original) => ({
  ...(await original()),
  postAnychatMessage: mockState.post,
}));
vi.mock(import("./classicDraft"), async (original) => ({
  ...(await original()),
  isClassicDraft: (draftId: string) => mockState.classic.has(draftId),
}));
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => mockState.createThread) as never,
}));
vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => mockState.newThread) as never,
}));

type SendContext = ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
type Send = ReturnType<typeof useAnychatSend>;

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const draftId = "draft-1" as DraftId;
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const project = {
  id: ProjectId.make("project-1"),
  title: "Web",
  environmentId,
} as unknown as EnvironmentProject;
const thread = (tags: ReadonlyArray<string>, worktreePath: string | null = null) =>
  ({
    id: threadId,
    environmentId,
    worktreePath,
    source: { tags },
  }) as unknown as EnvironmentThreadShell;

const textOnly = {
  images: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
  threadContexts: [],
  environmentContexts: [],
  multipleModelSelections: null,
  selectedModelSelection: modelSelection,
  shownPendingApprovalIds: [],
} as unknown as SendContext;

function Harness({ input, ref }: { input: Parameters<typeof useAnychatSend>[0]; ref: Ref<Send> }) {
  const send = useAnychatSend(input);
  useImperativeHandle(ref, () => send);
  return null;
}

const promptRef = { current: "" };
const currentRouteThreadKeyRef = { current: "route" as string | null };
const threadRef = scopeThreadRef(environmentId, threadId);
const composerRef = {
  current: { resetCursorState: vi.fn() },
} as unknown as ComposerHandleRef;
const pendingApprovalsRef = { current: [] as ReadonlyArray<ThreadPendingApproval> };
const respondingRequestIdsRef = { current: [] as ReadonlyArray<RuntimeRequestId> };
const requestId = "request-1" as RuntimeRequestId;
const approval = (id: RuntimeRequestId, supportsFeedback = false): ThreadPendingApproval => ({
  requestId: id,
  requestKind: "command",
  createdAt: "2026-01-01T00:00:00.000Z",
  responseCapability: "live",
  supportsFeedback,
});

async function setUp(options: {
  readonly draft: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly target: ComposerThreadTarget;
  readonly prompt: string;
}) {
  mockState.status = { enabled: true, project: "t3" };
  mockState.statusGate = null;
  mockState.classic.clear();
  mockState.post.mockReset().mockResolvedValue({});
  mockState.createThread.mockReset().mockResolvedValue(AsyncResult.success({}));
  mockState.newThread.mockReset().mockResolvedValue({ draftId: "draft-2", threadId: "thread-2" });
  mockState.persistSettings.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mockState.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  pendingApprovalsRef.current = [];
  respondingRequestIdsRef.current = [];
  useComposerDraftStore.getState().setPrompt(options.target, options.prompt);
  promptRef.current = options.prompt;
  currentRouteThreadKeyRef.current = "route";
  const send = createRef<Send>();
  const screen = await render(
    <Harness
      ref={send}
      input={{
        environmentId,
        routeThreadKey: "route",
        currentRouteThreadKeyRef,
        draftId: options.draft ? draftId : null,
        draftThread: options.draft ? ({} as DraftSessionState) : null,
        activeThread: options.thread,
        activeThreadBranch: "main",
        activeProject: project,
        isLocalDraftThread: options.draft,
        composerDraftTarget: options.target,
        promptRef,
        composerRef,
        runtimeMode: "full-access",
        persistThreadSettingsForNextTurn: mockState.persistSettings,
        pendingApprovalsRef,
        respondingRequestIdsRef,
        onRespondToApproval: mockState.respond,
      }}
    />,
  );
  return {
    screen,
    send: (
      sendContext: Partial<SendContext> = {},
      submissionIntent: ComposerSubmissionIntent = "foreground",
    ) =>
      send.current!({
        sendContext: { ...textOnly, ...sendContext },
        prompt: options.prompt,
        hasAnnotation: false,
        submissionIntent,
      }),
    composerText: () =>
      useComposerDraftStore.getState().getComposerDraft(options.target)?.prompt ?? "",
  };
}

const draft = (prompt = "Draw the plan") =>
  setUp({ draft: true, thread: thread([]), target: draftId, prompt });
const chatThread = (prompt = "And the tests?") =>
  setUp({
    draft: false,
    thread: thread([ANYCHAT_THREAD_TAG]),
    target: threadRef,
    prompt,
  });

/** The action a toast offered, if any. */
const toastAction = (call: ReadonlyArray<unknown> | undefined) =>
  (call?.[0] as { actionProps?: { children: unknown; onClick: () => void } } | undefined)
    ?.actionProps;

describe("Chat draft send", () => {
  it("creates a Chat thread on the draft's own workspace and posts the message", async () => {
    const { screen, send, composerText } = await draft();
    await using _screen = screen;
    expect(await send()).toBe(true);
    expect(mockState.createThread).toHaveBeenCalledTimes(1);
    const { input } = mockState.createThread.mock.calls[0]![0];
    expect(input).toMatchObject({
      threadId,
      projectId: project.id,
      title: "Draw the plan",
      modelSelection,
      branch: "main",
      worktreePath: null,
      anychat: true,
    });
    expect(mockState.post).toHaveBeenCalledWith({
      environmentId,
      project: "t3",
      threadId,
      body: { text: "Draw the plan", session_id: threadId, title: "[Web] Draw the plan" },
    });
    expect(composerText()).toBe("");
    expect(promptRef.current).toBe("");
    expect(mockState.newThread).not.toHaveBeenCalled();
  });

  it("keeps an existing worktree and never asks for a new one", async () => {
    const { screen, send } = await setUp({
      draft: true,
      thread: thread([], "/repo/.worktrees/feature"),
      target: draftId,
      prompt: "Review it",
    });
    await using _screen = screen;
    await send();
    expect(mockState.createThread.mock.calls[0]![0].input.worktreePath).toBe(
      "/repo/.worktrees/feature",
    );
  });

  it("opens a fresh draft for a background send", async () => {
    const { screen, send } = await draft();
    await using _screen = screen;
    expect(await send({}, "background")).toBe(true);
    expect(mockState.createThread).toHaveBeenCalledTimes(1);
    expect(mockState.newThread).toHaveBeenCalledTimes(1);
    expect(mockState.post).toHaveBeenCalledTimes(1);
  });

  it("leaves a Classic draft, or any draft while Chat threads are off, to the usual send", async () => {
    const classic = await draft();
    await using _classic = classic.screen;
    mockState.classic.add(draftId);
    expect(await classic.send()).toBe(false);
    mockState.classic.clear();
    mockState.status = { enabled: false, project: "" };
    expect(await classic.send()).toBe(false);
    expect(mockState.createThread).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
  });

  it.each([
    ["an attachment", { images: [{}] }],
    ["several models", { multipleModelSelections: [modelSelection, modelSelection] }],
  ])("refuses %s and keeps the draft", async (_name, context) => {
    const { screen, send, composerText } = await draft();
    await using _screen = screen;
    expect(await send(context as Partial<SendContext>)).toBe(true);
    expect(mockState.createThread).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("Draw the plan");
  });

  it("opens the new thread at once and keeps the text when the message post fails", async () => {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(environmentId, project.id), draftId, { threadId });
    const { screen, send } = await draft();
    await using _screen = screen;
    using toast = vi.spyOn(toastManager, "add");
    mockState.post.mockRejectedValue(new Error("Bad Gateway"));
    expect(await send()).toBe(true);
    const store = useComposerDraftStore.getState();
    expect(store.getDraftSession(draftId)).toBeNull();
    expect(store.getPromotedDraftRedirect(draftId)).toEqual(threadRef);
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      "Draw the plan",
    );
    expect(toastAction(toast.mock.calls[0])).toBeUndefined();
    useComposerDraftStore.getState().setPrompt(threadRef, "");
  });

  it("sends nothing when the draft changes while Chat status loads", async () => {
    const { screen, send, composerText } = await draft();
    await using _screen = screen;
    let release = () => {};
    mockState.statusGate = new Promise((resolve) => (release = resolve));
    const sent = send();
    useComposerDraftStore.getState().setPrompt(draftId, "Draw the plan, then test it");
    release();
    expect(await sent).toBe(true);
    expect(mockState.createThread).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("Draw the plan, then test it");
  });

  it("sends nothing when the draft moves to another project while Chat status loads", async () => {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(environmentId, project.id), draftId, { threadId });
    const { screen, send, composerText } = await draft();
    await using _screen = screen;
    let release = () => {};
    mockState.statusGate = new Promise((resolve) => (release = resolve));
    const sent = send();
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        scopeProjectRef(environmentId, ProjectId.make("project-2")),
        draftId,
        { threadId },
      );
    release();
    expect(await sent).toBe(true);
    expect(mockState.createThread).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("Draw the plan");
    useComposerDraftStore.getState().clearDraftThread(draftId);
  });

  it("puts the text back when the thread cannot be created", async () => {
    const { screen, send, composerText } = await draft();
    await using _screen = screen;
    mockState.createThread.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Chat threads are off on this server"))),
    );
    expect(await send()).toBe(true);
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("Draw the plan");
  });
});

describe("Chat thread send", () => {
  it("posts the text to anychat and clears the composer", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    expect(await send()).toBe(true);
    expect(mockState.createThread).not.toHaveBeenCalled();
    expect(mockState.persistSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        runtimeMode: "full-access",
        interactionMode: "default",
      }),
    );
    expect(mockState.persistSettings.mock.invocationCallOrder[0]).toBeLessThan(
      mockState.post.mock.invocationCallOrder[0]!,
    );
    expect(mockState.post).toHaveBeenCalledWith({
      environmentId,
      project: "t3",
      threadId,
      body: { text: "And the tests?", session_id: threadId },
    });
    expect(composerText()).toBe("");
  });

  it("puts failed text back only while the composer is still empty", async () => {
    let fail: (error: Error) => void = () => {};
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    using toast = vi.spyOn(toastManager, "add");
    mockState.post.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    await send();
    fail(new Error("Bad Gateway"));
    await vi.waitFor(() => expect(composerText()).toBe("And the tests?"));

    mockState.post.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    await send();
    useComposerDraftStore.getState().setPrompt(scopeThreadRef(environmentId, threadId), "Next");
    promptRef.current = "Next";
    fail(new Error("Bad Gateway"));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(composerText()).toBe("Next");
    expect(toastAction(toast.mock.calls[0])).toBeUndefined();
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const action = toastAction(toast.mock.calls[1]);
    expect(action?.children).toBe("Copy");
    action?.onClick();
    expect(copy).toHaveBeenCalledWith("And the tests?");
  });

  it("offers to copy failed text once the user has left the thread", async () => {
    let fail: (error: Error) => void = () => {};
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    using toast = vi.spyOn(toastManager, "add");
    mockState.post.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    await send();
    currentRouteThreadKeyRef.current = "other";
    fail(new Error("Bad Gateway"));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(composerText()).toBe("And the tests?");
    expect(toastAction(toast.mock.calls[0])?.children).toBe("Copy");
  });

  it("keeps the message while Chat threads are off", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    mockState.status = { enabled: false, project: "" };
    expect(await send()).toBe(true);
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("And the tests?");
  });

  it("keeps the text and posts nothing when the thread settings cannot be saved", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    mockState.persistSettings.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Settings not saved"))),
    );
    expect(await send()).toBe(true);
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("And the tests?");
  });

  it("answers a shown approval that takes feedback instead of posting to anychat", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    pendingApprovalsRef.current = [approval(requestId, true)];
    mockState.status = null;
    expect(await send({ shownPendingApprovalIds: [requestId] })).toBe(true);
    expect(mockState.respond).toHaveBeenCalledWith(requestId, "decline", "And the tests?");
    expect(mockState.persistSettings).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("");
  });

  it("declines shown approvals, then posts the redirect to anychat", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    pendingApprovalsRef.current = [approval(requestId)];
    expect(await send({ shownPendingApprovalIds: [requestId] })).toBe(true);
    expect(mockState.respond).toHaveBeenCalledWith(requestId, "decline");
    expect(mockState.respond.mock.invocationCallOrder[0]).toBeLessThan(
      mockState.post.mock.invocationCallOrder[0]!,
    );
    expect(mockState.post).toHaveBeenCalledTimes(1);
    expect(composerText()).toBe("");
  });

  it("keeps the text and posts nothing when declining an approval fails", async () => {
    const { screen, send, composerText } = await chatThread();
    await using _screen = screen;
    pendingApprovalsRef.current = [approval(requestId)];
    mockState.respond.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Decline failed"))),
    );
    expect(await send({ shownPendingApprovalIds: [requestId] })).toBe(true);
    expect(mockState.persistSettings).not.toHaveBeenCalled();
    expect(mockState.post).not.toHaveBeenCalled();
    expect(composerText()).toBe("And the tests?");
  });
});
