import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type ElementContextRecord,
  type PreviewAnnotationContextRecord,
  type ReviewCommentContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useImperativeHandle, useLayoutEffect, useRef, type RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { toastManager } from "../ui/toast";

import { act, render } from "../../../test/render";
import {
  queuedRunEditDraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  previewAnnotationContextId,
  responseContextRecord,
  reviewCommentContextId,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { deriveComposerSendState } from "../ChatView.logic";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { ChatComposerHandle } from "./ChatComposer";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";

interface RunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly activeAttemptId?: string;
  readonly userMessageId?: MessageId;
}

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    promoteQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" }>>(),
    promoteCommand: {},
    cancelQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    cancelCommand: {},
    // The projection's runs per thread, written by each test to stand in for the server.
    threadRuns: Atom.family((_key: string) =>
      Atom.make<ReadonlyArray<RunStatus> | null>(null).pipe(Atom.keepAlive),
    ),
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === mocks.promoteCommand
      ? mocks.promoteQueuedRun
      : command === mocks.cancelCommand
        ? mocks.cancelQueuedRun
        : mocks.editQueuedRun,
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
}));

const runsKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const key = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;
  return {
    threadEnvironment: {
      snapshotAtom: () => Atom.make(null),
      editQueuedRun: {},
      promoteQueuedRun: mocks.promoteCommand,
      cancelQueuedRun: mocks.cancelCommand,
    },
    environmentThreadDetails: {
      statusAtom: () => Atom.make("ready"),
      quietThreadAtom: (ref: ScopedThreadRef) =>
        Atom.make((get) => {
          const runs = get(mocks.threadRuns(key(ref)));
          if (runs === null) return null;
          // A Claude-like session whose running turn takes steering.
          return {
            projection: {
              thread: { id: ref.threadId, activeProviderThreadId: null },
              runs,
              messages: [],
              turnItems: [],
              providerThreads: [],
              providerSessions: [
                {
                  id: "session",
                  status: "running",
                  capabilities: { turns: { supportsActiveSteering: true } },
                },
              ],
              providerTurns: runs.flatMap((run) =>
                run.activeAttemptId
                  ? [{ runAttemptId: run.activeAttemptId, status: "running" }]
                  : [],
              ),
            },
          };
        }),
    },
    environmentThreadShells: {
      threadShellAtom: () => Atom.make(null),
    },
  };
});

const ENV = EnvironmentId.make("env-1");
const THREAD_A: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-a") };
const THREAD_B: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-b") };
const THREAD_C: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-c") };
const THREAD_D: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-d") };
const RUN = RunId.make("run-1");

type HookResult = ReturnType<typeof useQueuedRunEdit>;

function projection(runs: ReadonlyArray<RunStatus>, messages: ReadonlyArray<unknown>) {
  return {
    runs,
    messages,
    runtimeRequests: [],
    turnItems: [],
    thread: {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "current-model" },
    },
  } as unknown as ThreadStructure;
}

function setRuns(ref: ScopedThreadRef, status: string) {
  appAtomRegistry.set(mocks.threadRuns(runsKey(ref)), [{ id: RUN, status }]);
}

interface ComposerRefs {
  readonly promptRef: RefObject<string>;
  readonly composerRef: Parameters<typeof useQueuedRunEdit>[0]["composerRef"];
}

function Harness(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runStatus: string;
  readonly hookRef: RefObject<HookResult | null>;
  readonly messages: ReadonlyArray<unknown>;
  readonly composer?: ComposerRefs | undefined;
}) {
  const threadKey = scopedThreadKey(props.threadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(threadKey);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = threadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [threadKey]);
  const result = useQueuedRunEdit({
    environmentId: ENV,
    routeThreadRef: props.threadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget: props.threadRef,
    activeThreadId: props.threadRef.threadId,
    serverProjection: projection(
      [
        {
          id: RUN,
          status: props.runStatus,
          modelSelection: savedContent("").modelSelection,
          userMessageId: MessageId.make("message-1"),
        },
      ],
      props.messages,
    ),
    openQuestionCount: 0,
    promptRef: props.composer?.promptRef ?? { current: "" },
    composerRef: props.composer?.composerRef ?? { current: null },
  });
  useImperativeHandle(props.hookRef, () => result);
  const draft = useComposerThreadDraft(result.draftTarget);
  const sendState = deriveComposerSendState({
    prompt: draft.prompt,
    imageCount: draft.images.length + draft.files.length,
    existingAttachmentCount: result.editingAttachments?.length ?? 0,
    terminalContexts: draft.terminalContexts,
  });
  return result.isEditing ? (
    <ComposerPrimaryActions
      compact={false}
      canOperateThread
      pendingAction={null}
      isRunning={false}
      canInterrupt={false}
      isSendBusy={result.isSaving}
      sendDisabledReason={null}
      isEnvironmentUnavailable={false}
      isPreparingWorktree={false}
      hasSendableContent={sendState.hasSendableContent}
      isEditingQueuedMessage
      onSubmitMessage={() => void result.saveEdit(savedContent(draft.prompt), () => {})}
      onPreviousPendingQuestion={() => {}}
      onInterrupt={() => {}}
    />
  ) : null;
}

function view(
  threadRef: ScopedThreadRef,
  runStatus: string,
  hook: { current: HookResult | null },
  messages: ReadonlyArray<unknown> = [],
  composer?: ComposerRefs,
) {
  return (
    <AppAtomRegistryProvider>
      <Harness
        threadRef={threadRef}
        runStatus={runStatus}
        hookRef={hook}
        messages={messages}
        composer={composer}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.editQueuedRun.mockReset();
  mocks.promoteQueuedRun.mockReset();
  mocks.cancelQueuedRun.mockReset();
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setRuns(THREAD_A, "queued");
  setRuns(THREAD_B, "queued");
  return { hook: { current: null as HookResult | null } };
}

function requireHook(hook: { current: HookResult | null }): HookResult {
  if (hook.current === null) throw new Error("hook did not render");
  return hook.current;
}

async function beginChangedEdit(hook: { current: HookResult | null }) {
  await act(() =>
    requireHook(hook).beginEdit({
      runId: RUN,
      messageId: MessageId.make("message-1"),
      text: "original",
      attachments: [],
    }),
  );
  await act(() =>
    useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "changed"),
  );
}

const savedContent = (prompt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  prompt,
  images: [],
  files: [],
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [],
  environmentContexts: [],
});

const promptOf = (ref: ComposerThreadTarget) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

describe("useQueuedRunEdit", () => {
  it("clears the prompt and resets the cursor after a successful queued edit", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const resetCursorState = vi.fn();
    const composer: ComposerRefs = {
      promptRef: { current: "changed" },
      composerRef: {
        current: { focusAtEnd: vi.fn(), resetCursorState } as unknown as ChatComposerHandle,
      },
    };
    await using _screen = await render(view(THREAD_A, "queued", hook, [], composer));
    await beginChangedEdit(hook);
    const setThreadError = vi.fn();
    await act(() => requireHook(hook).saveEdit(savedContent("changed"), setThreadError));
    expect(setThreadError).toHaveBeenCalledExactlyOnceWith(THREAD_A.threadId, null);
    expect(resetCursorState).toHaveBeenCalledOnce();
    expect(composer.promptRef.current).toBe("");
  });

  it("saves an edited code fragment with its first line's indentation", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using _screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    const fragment = '    if ready:\n        print("go")';
    await act(() => requireHook(hook).saveEdit(savedContent(`\n${fragment}\n`), () => {}));
    expect(mocks.editQueuedRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: expect.objectContaining({ text: fragment }) }),
    );
  });

  it.each([""])(
    "opens attachment-only edits without the placeholder and preserves effort on save (%j)",
    async (prefix) => {
      const { hook } = setup();
      mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
      await using screen = await render(view(THREAD_A, "queued", hook));
      using toast = vi.spyOn(toastManager, "add");
      const attachments = [
        {
          type: "image" as const,
          id: ChatAttachmentId.make("kept"),
          name: "kept.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ];
      const request = {
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments,
      };
      await act(() => requireHook(hook).beginEdit(request));
      expect(
        useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt ??
          "",
      ).toBe(prefix.trimEnd());
      expect(requireHook(hook).editingAttachments?.map(({ attachment }) => attachment)).toEqual(
        attachments,
      );
      await act(() =>
        useComposerDraftStore
          .getState()
          .setRuntimeMode(requireHook(hook).draftTarget, "full-access"),
      );
      await act(() => setRuns(THREAD_A, "running"));
      expect(toast).not.toHaveBeenCalled();
      expect(requireHook(hook).isEditing).toBe(false);
      await act(() => setRuns(THREAD_A, "queued"));
      await act(() => requireHook(hook).beginEdit(request));
      const update = screen.getByRole("button", { name: "Update queued message" });
      await expect.element(update).toBeEnabled();
      await update.click();
      await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
      expect(mocks.editQueuedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            edit: expect.objectContaining({ attachments }),
          }),
        }),
      );
    },
  );

  it.each([
    // Cmd+Enter or Cmd-click with Queue as the default: save, then steer.
    { dispatchMode: "steer", submissionIntent: "alternate", steers: true },
    // Enter or the Update button with Steer as the default: save in place only.
    { dispatchMode: "steer", submissionIntent: "foreground", steers: false },
    // Cmd+Enter with Steer as the default queues, so the message stays queued.
    { dispatchMode: "queue", submissionIntent: "alternate", steers: false },
  ] as const)(
    "a saved edit sent as $submissionIntent/$dispatchMode steers: $steers",
    async (submission) => {
      const { hook } = setup();
      mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
      mocks.promoteQueuedRun.mockResolvedValue({ _tag: "Success" });
      const activeRun = RunId.make("run-active");
      appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
        { id: activeRun, status: "running", activeAttemptId: "attempt-1" },
        { id: RUN, status: "queued" },
      ]);
      await using _screen = await render(view(THREAD_A, "queued", hook));
      await beginChangedEdit(hook);
      await act(() => requireHook(hook).saveEdit(savedContent("changed"), () => {}, submission));
      expect(mocks.editQueuedRun).toHaveBeenCalledOnce();
      if (!submission.steers) {
        expect(mocks.promoteQueuedRun).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.promoteQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV,
        input: { threadId: THREAD_A.threadId, queuedRunId: RUN, targetRunId: activeRun },
      });
      expect(mocks.editQueuedRun.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.promoteQueuedRun.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each([
    {
      result: "Success",
      replaced: false,
      typed: false,
      moved: true,
      cleared: 1,
      prompt: undefined,
    },
    {
      result: "Failure",
      replaced: false,
      typed: false,
      moved: false,
      cleared: 0,
      prompt: "changed",
    },
  ] as const)(
    "moving an edit to the stash after a $result cancel (replaced: $replaced, typed: $typed)",
    async ({ result, replaced, typed, moved, cleared, prompt }) => {
      const { hook } = setup();
      let settleCancel = (_value: { readonly _tag: "Success" | "Failure" }) => {};
      mocks.cancelQueuedRun.mockImplementation(
        () => new Promise((resolve) => (settleCancel = resolve)),
      );
      const composer: ComposerRefs = {
        promptRef: { current: "changed" },
        composerRef: { current: null },
      };
      await using _screen = await render(view(THREAD_A, "queued", hook, [], composer));
      await beginChangedEdit(hook);
      const editTarget = requireHook(hook).draftTarget;
      const move = { unstash: vi.fn(), clearComposer: vi.fn() };
      const stashedFile = new File(["report"], "report.pdf", { type: "application/pdf" });
      if (typed) {
        useComposerDraftStore.getState().addFiles(editTarget, [
          {
            type: "file",
            id: "stashed-file",
            name: stashedFile.name,
            mimeType: stashedFile.type,
            sizeBytes: stashedFile.size,
            file: stashedFile,
          },
        ]);
      }

      let removal: Promise<boolean> | undefined;
      await act(() => {
        removal = requireHook(hook).removeEditedRun(move);
      });
      if (replaced) {
        await act(() => requireHook(hook).cancelEdit());
        await beginChangedEdit(hook);
      }
      if (typed) {
        await act(() => useComposerDraftStore.getState().setPrompt(editTarget, "newer"));
      }
      await act(() => settleCancel({ _tag: result }));

      expect(await removal).toBe(moved);
      expect(move.unstash).toHaveBeenCalledTimes(moved ? 0 : 1);
      expect(move.clearComposer).toHaveBeenCalledTimes(cleared);
      expect(requireHook(hook).isEditing).toBe(prompt !== undefined);
      expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe(prompt);
      // The stash entry owns the file, so the run-left-queue recovery must not release it.
      if (typed) {
        expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.files).toEqual([]);
      }
      expect(mocks.cancelQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: THREAD_A.environmentId,
        input: { threadId: THREAD_A.threadId, runId: RUN },
      });
    },
  );

  it("saves only the thread mentions and attachments still in the edited message", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const kept = threadContextRecord(THREAD_B, "Kept");
    const removed = threadContextRecord(THREAD_A, "Removed");
    const removedImageId = ChatAttachmentId.make("server-image-removed");
    const keptFileId = ChatAttachmentId.make("server-file-kept");
    const removedImageContextId = ComposerContextId.make("image_local-removed");
    const keptFileContextId = ComposerContextId.make("file_local-kept");
    const removedImage = {
      type: "image" as const,
      id: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFile = {
      type: "file" as const,
      id: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const removedImageRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: removedImageContextId,
      label: "image.png",
      attachmentId: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFileRecord = {
      version: 1 as const,
      kind: "file" as const,
      contextId: keptFileContextId,
      label: "legacy.pdf",
      attachmentId: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const messageId = MessageId.make("message-1");
    const text = [
      formatInlineContextReference(threadContextReference(kept)),
      formatInlineContextReference(threadContextReference(removed)),
      formatInlineContextReference({
        kind: "image",
        contextId: removedImageContextId,
        label: "image.png",
      }),
    ].join(" and ");
    const messages = [
      {
        id: messageId,
        text,
        context: { version: 1, records: [kept, removed, removedImageRecord, keptFileRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [removedImage, keptFile],
      }),
    );
    const target = requireHook(hook).draftTarget;
    await act(() => {
      useComposerDraftStore.getState().setThreadContexts(target, [kept]);
      requireHook(hook).removeEditingAttachment(removedImageId);
    });

    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.prompt).not.toContain(removedImageContextId);
    await requireHook(hook).saveEdit(
      { ...savedContent(draft?.prompt ?? ""), threadContexts: draft?.threadContexts ?? [] },
      () => {},
    );

    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: draft?.prompt,
          edit: expect.objectContaining({
            attachments: [keptFile],
            context: { version: 1, records: [keptFileRecord, kept] },
          }),
        }),
      }),
    );
  });

  it("hydrates, updates, deletes, and preserves screenshot links for draft-owned context records", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const messageId = MessageId.make("message-1");
    const terminalRecord: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_term-1"),
      label: "Terminal 1 lines 1-3",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 3,
      text: "pnpm test\nFAIL src/foo.test.ts",
    };
    const reviewCommentRecord: ReviewCommentContextRecord = {
      version: 1,
      kind: "review-comment",
      contextId: ComposerContextId.make("review-comment_rev-1"),
      label: "#42 app.ts L10",
      sectionId: "pull-request:42",
      sectionTitle: "PR #42 review",
      filePath: "src/app.ts",
      startIndex: 9,
      endIndex: 9,
      rangeLabel: "+10",
      text: "Check null case",
      diff: "+return value;",
    };
    const screenshotAttachmentId = ChatAttachmentId.make("server-shot-1");
    const screenshotContextId = ComposerContextId.make("image_ann-1");
    const screenshotAttachment = {
      type: "image" as const,
      id: screenshotAttachmentId,
      name: "annotation.png",
      mimeType: "image/png",
      sizeBytes: 120,
    };
    const screenshotRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: screenshotContextId,
      label: "annotation.png",
      attachmentId: screenshotAttachmentId,
      name: "annotation.png",
      mimeType: "image/png",
      sizeBytes: 120,
    };
    const previewAnnotationRecord: PreviewAnnotationContextRecord = {
      version: 1,
      kind: "preview-annotation",
      contextId: ComposerContextId.make("preview-annotation_ann-1"),
      label: "Preview annotation",
      annotationId: "ann-1",
      pageUrl: "http://localhost:3000/settings",
      pageTitle: "Settings",
      comment: "Align button",
      targetSummary: "2 selected elements, 1 marked region",
      regionCount: 1,
      styleChanges: [],
      screenshotContextId,
    };
    const legacyElementRecord: ElementContextRecord = {
      version: 1,
      kind: "element",
      contextId: ComposerContextId.make("element_legacy-1"),
      label: "<button>",
      pageUrl: "http://localhost:3000/settings",
      pageTitle: "Settings",
      tagName: "button",
      selector: "button.save",
      htmlPreview: "<button class='save'>Save</button>",
      componentName: "SaveButton",
      source: null,
      styles: "color: red;",
    };
    const replyRecord = responseContextRecord({
      citation: {
        version: 1,
        environmentId: ENV,
        threadId: THREAD_A.threadId,
        messageId: MessageId.make("message-prev"),
        text: "Earlier answer",
        start: 0,
        end: 14,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item-prev"),
      subagents: [],
    });
    const text = [
      formatInlineContextReference({
        kind: "response",
        contextId: replyRecord.contextId,
        label: replyRecord.label,
      }),
      formatInlineContextReference({
        kind: "terminal",
        contextId: terminalRecord.contextId,
        label: terminalRecord.label,
      }),
      formatInlineContextReference({
        kind: "review-comment",
        contextId: reviewCommentRecord.contextId,
        label: reviewCommentRecord.label,
      }),
      formatInlineContextReference({
        kind: "preview-annotation",
        contextId: previewAnnotationRecord.contextId,
        label: previewAnnotationRecord.label,
      }),
      formatInlineContextReference({
        kind: "element",
        contextId: legacyElementRecord.contextId,
        label: legacyElementRecord.label,
      }),
      "please fix",
    ].join(" ");
    const messages = [
      {
        id: messageId,
        text,
        context: {
          version: 1,
          records: [
            terminalRecord,
            reviewCommentRecord,
            screenshotRecord,
            previewAnnotationRecord,
            legacyElementRecord,
            replyRecord,
          ],
        },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [screenshotAttachment],
      }),
    );

    const target = requireHook(hook).draftTarget;
    const hydratedDraft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(hydratedDraft?.terminalContexts).toHaveLength(1);
    expect(hydratedDraft?.terminalContexts[0]).toMatchObject({
      terminalId: "term-1",
      text: "pnpm test\nFAIL src/foo.test.ts",
    });
    expect(hydratedDraft?.reviewComments).toHaveLength(1);
    expect(hydratedDraft?.reviewComments[0]).toMatchObject({
      filePath: "src/app.ts",
      text: "Check null case",
    });
    expect(hydratedDraft?.previewAnnotations).toHaveLength(2);
    expect(hydratedDraft?.replyTo).toEqual(replyRecord);
    // Legacy element chip is upgraded to preview-annotation so the editor resolves it cleanly.
    expect(hydratedDraft?.prompt).not.toContain(legacyElementRecord.contextId);
    expect(hydratedDraft?.prompt).toContain(previewAnnotationContextId("legacy-1"));

    // An older annotation with unrepresented targetSummary metadata refuses a lossy stash move,
    // until that annotation is removed from the edit draft.
    expect(requireHook(hook).canMoveEditToStash).toBe(false);
    await act(() => requireHook(hook).removeEditingAttachment(screenshotAttachmentId));
    expect(requireHook(hook).canMoveEditToStash).toBe(false);
    await act(() =>
      useComposerDraftStore.getState().setPreviewAnnotations(
        target,
        hydratedDraft!.previewAnnotations.filter((entry) => entry.id !== "ann-1"),
      ),
    );
    expect(requireHook(hook).canMoveEditToStash).toBe(true);
    await act(() => {
      useComposerDraftStore
        .getState()
        .setPreviewAnnotations(target, hydratedDraft!.previewAnnotations);
      requireHook(hook).restoreEditingAttachment(screenshotAttachment);
    });
    expect(requireHook(hook).canMoveEditToStash).toBe(false);

    // Drop terminal excerpt, dismiss replyTo, and update review comment body before saving.
    await act(() => {
      const store = useComposerDraftStore.getState();
      store.setTerminalContexts(target, []);
      store.setReplyTo(target, null);
      store.setReviewComments(target, [
        { ...hydratedDraft!.reviewComments[0]!, text: "Updated review body" },
      ]);
    });

    const editedDraft = useComposerDraftStore.getState().getComposerDraft(target)!;
    await requireHook(hook).saveEdit(
      {
        ...savedContent(editedDraft.prompt),
        terminalContexts: editedDraft.terminalContexts,
        reviewComments: editedDraft.reviewComments,
        previewAnnotations: editedDraft.previewAnnotations,
        threadContexts: editedDraft.threadContexts,
        environmentContexts: editedDraft.environmentContexts,
        replyTo: editedDraft.replyTo,
      },
      () => {},
    );

    const savedPayload = mocks.editQueuedRun.mock.calls[0]?.[0] as {
      readonly input: {
        readonly edit: {
          readonly context: { readonly records: ReadonlyArray<Record<string, unknown>> };
        };
      };
    };
    const savedRecords = savedPayload.input.edit.context.records;
    expect(savedRecords.find((record) => record.kind === "terminal")).toBeUndefined();
    expect(savedRecords.find((record) => record.kind === "response")).toBeUndefined();
    expect(savedRecords.find((record) => record.kind === "element")).toBeUndefined();
    expect(savedRecords.find((record) => record.kind === "review-comment")).toMatchObject({
      text: "Updated review body",
    });
    expect(
      savedRecords.find(
        (record) => record.kind === "preview-annotation" && record.annotationId === "ann-1",
      ),
    ).toMatchObject({ screenshotContextId, targetSummary: "2 selected elements, 1 marked region" });
    expect(
      savedRecords.find(
        (record) => record.kind === "preview-annotation" && record.annotationId === "legacy-1",
      ),
    ).toBeDefined();

    // Removing the existing screenshot drops screenshotContextId from the rebuilt annotation record.
    mocks.editQueuedRun.mockClear();
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [screenshotAttachment],
      }),
    );
    await act(() => requireHook(hook).removeEditingAttachment(screenshotAttachmentId));
    const afterShotRemoval = useComposerDraftStore.getState().getComposerDraft(target)!;
    await requireHook(hook).saveEdit(
      {
        ...savedContent(afterShotRemoval.prompt),
        terminalContexts: afterShotRemoval.terminalContexts,
        reviewComments: afterShotRemoval.reviewComments,
        previewAnnotations: afterShotRemoval.previewAnnotations,
        replyTo: afterShotRemoval.replyTo,
      },
      () => {},
    );
    const secondCall = mocks.editQueuedRun.mock.calls[0]?.[0] as
      | {
          readonly input: {
            readonly edit: {
              readonly context: { readonly records: ReadonlyArray<Record<string, unknown>> };
            };
          };
        }
      | undefined;
    expect(secondCall).toBeDefined();
    const secondRecords = secondCall!.input.edit.context.records;
    const rebuiltAnn = secondRecords.find(
      (record) => record.kind === "preview-annotation" && record.annotationId === "ann-1",
    );
    expect(rebuiltAnn).toBeDefined();
    expect(rebuiltAnn?.screenshotContextId).toBeUndefined();
  });

  it("recovers edited review comments when the queued run leaves and stays clean when untouched", async () => {
    const { hook } = setup();
    using toast = vi.spyOn(toastManager, "add");
    const messageId = MessageId.make("message-1");
    const terminalRecord: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_term-keep"),
      label: "Terminal 1 lines 1-2",
      terminalId: "term-keep",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "echo hi",
    };
    const reviewCommentRecord: ReviewCommentContextRecord = {
      version: 1,
      kind: "review-comment",
      contextId: reviewCommentContextId("rev-keep"),
      label: "app.ts L4",
      sectionId: "file:src/app.ts",
      sectionTitle: "File comment",
      filePath: "src/app.ts",
      startIndex: 3,
      endIndex: 3,
      rangeLabel: "L4",
      text: "Initial note",
      diff: "const x = 1;",
    };
    const text = [
      formatInlineContextReference({
        kind: "terminal",
        contextId: terminalRecord.contextId,
        label: terminalRecord.label,
      }),
      formatInlineContextReference({
        kind: "review-comment",
        contextId: reviewCommentRecord.contextId,
        label: reviewCommentRecord.label,
      }),
      "check this",
    ].join(" ");
    const messages = [
      {
        id: messageId,
        text,
        context: { version: 1, records: [terminalRecord, reviewCommentRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() => requireHook(hook).beginEdit({ runId: RUN, messageId, text, attachments: [] }));
    expect(requireHook(hook).canMoveEditToStash).toBe(true);

    // Untouched edit closes cleanly when the run starts.
    await act(() => setRuns(THREAD_A, "running"));
    expect(toast).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_A)).toBeNull();

    // Editing a review comment body (same prompt text) recovers into the thread draft with all contexts.
    await act(() => setRuns(THREAD_A, "queued"));
    await act(() => requireHook(hook).beginEdit({ runId: RUN, messageId, text, attachments: [] }));
    const target = requireHook(hook).draftTarget;
    const current = useComposerDraftStore.getState().getComposerDraft(target)!;
    await act(() => {
      useComposerDraftStore
        .getState()
        .setReviewComments(target, [{ ...current.reviewComments[0]!, text: "Edited note" }]);
    });
    await act(() => setRuns(THREAD_A, "running"));

    const recovered = useComposerDraftStore.getState().getComposerDraft(THREAD_A);
    expect(recovered?.terminalContexts).toHaveLength(1);
    expect(recovered?.reviewComments).toHaveLength(1);
    expect(recovered?.reviewComments[0]?.text).toBe("Edited note");
  });

  it("backfills missing referenced context records when resuming an edit draft after reload", async () => {
    const { hook } = setup();
    setRuns(THREAD_C, "queued");
    const keptTerminal: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_term-kept"),
      label: "Terminal 1 lines 1-2",
      terminalId: "term-kept",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "vitest run",
    };
    const deletedTerminal: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_term-deleted"),
      label: "Terminal 2 lines 1-2",
      terminalId: "term-deleted",
      terminalLabel: "Terminal 2",
      lineStart: 1,
      lineEnd: 2,
      text: "old output",
    };
    const reviewComment: ReviewCommentContextRecord = {
      version: 1,
      kind: "review-comment",
      contextId: reviewCommentContextId("rev-reload"),
      label: "foo.ts L1",
      sectionId: "file:src/foo.ts",
      sectionTitle: "File comment",
      filePath: "src/foo.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "Keep me",
      diff: "export const a = 1;",
    };
    const keptChip = formatInlineContextReference({
      kind: "terminal",
      contextId: keptTerminal.contextId,
      label: keptTerminal.label,
    });
    const deletedChip = formatInlineContextReference({
      kind: "terminal",
      contextId: deletedTerminal.contextId,
      label: deletedTerminal.label,
    });
    const reviewChip = formatInlineContextReference({
      kind: "review-comment",
      contextId: reviewComment.contextId,
      label: reviewComment.label,
    });
    const editTarget = queuedRunEditDraftId(THREAD_C, RUN);
    // Simulate a reloaded edit draft whose prompt kept one terminal and one review comment.
    useComposerDraftStore.getState().setPrompt(editTarget, `${keptChip} ${reviewChip} edited`);
    const message = {
      id: MessageId.make("message-1"),
      text: `${keptChip} ${deletedChip} ${reviewChip} original`,
      attachments: [],
      context: { version: 1, records: [keptTerminal, deletedTerminal, reviewComment] },
    };

    await using _screen = await render(view(THREAD_C, "queued", hook, [message]));
    const resumed = useComposerDraftStore.getState().getComposerDraft(editTarget);
    expect(resumed?.terminalContexts.map((context) => context.terminalId)).toEqual(["term-kept"]);
    expect(resumed?.reviewComments.map((comment) => comment.text)).toEqual(["Keep me"]);
  });

  it("keeps an open edit when the user leaves the thread and comes back", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(requireHook(hook).isEditing).toBe(false);
    await screen.rerender(view(THREAD_A, "queued", hook));

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("changed");
  });

  it("moves a changed edit into the thread draft when its run starts while the user is away", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(promptOf(THREAD_A)).toBe("");
    await act(() => setRuns(THREAD_A, "running"));

    expect(promptOf(THREAD_A)).toBe("changed");
  });

  it.each([
    {
      thread: THREAD_C,
      runStatus: "queued",
      editingRunId: RUN,
      editPrompt: "changed",
      threadPrompt: "",
    },
    {
      thread: THREAD_D,
      runStatus: "running",
      editingRunId: null,
      editPrompt: "",
      threadPrompt: "changed",
    },
  ])(
    "after a reload, an edit draft whose run is $runStatus is not lost",
    async ({ thread, runStatus, ...expected }) => {
      const { hook } = setup();
      setRuns(thread, runStatus);
      // A reload keeps the saved edit draft but not the in-memory edit that pointed at it.
      const editTarget = queuedRunEditDraftId(thread, RUN);
      useComposerDraftStore.getState().setPrompt(editTarget, "changed");
      const message = { id: MessageId.make("message-1"), text: "original", attachments: [] };
      await using _screen = await render(view(thread, runStatus, hook, [message]));

      expect(requireHook(hook).editingRunId).toBe(expected.editingRunId);
      expect(promptOf(editTarget)).toBe(expected.editPrompt);
      expect(promptOf(thread)).toBe(expected.threadPrompt);
    },
  );

  const RUN_2 = RunId.make("run-2");
  type MidSave = {
    readonly hook: { current: HookResult | null };
    readonly screen: Awaited<ReturnType<typeof render>>;
  };
  const typeMore = ({ hook }: MidSave) =>
    act(() => useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "newer"));
  const runStarts = async ({ hook, screen }: MidSave) => {
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook));
  };
  const cancel = ({ hook }: MidSave) => act(() => requireHook(hook).cancelEdit());
  it.each([
    {
      during: "the run starts",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: runStarts,
    },
    {
      during: "the user types more",
      editingRunId: RUN,
      threadPrompt: "",
      errors: ["The earlier edit was saved. Review your newer changes and save again."],
      act: typeMore,
    },
    {
      during: "the user cancels the edit",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: cancel,
    },
    {
      during: "the user cancels the edit and the save fails",
      editingRunId: RUN,
      threadPrompt: "",
      reply: "Failure" as const,
      errors: ["Could not save the edited queued message."],
      act: cancel,
    },
    {
      during: "the user edits another queued message",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: ({ hook }: MidSave) =>
        act(() =>
          requireHook(hook).beginEdit({
            runId: RUN_2,
            messageId: MessageId.make("message-2"),
            text: "second",
            attachments: [],
          }),
        ),
    },
    {
      during: "the user types more and the run starts",
      editingRunId: null,
      threadPrompt: "newer",
      act: async (midSave: MidSave) => {
        await typeMore(midSave);
        await runStarts(midSave);
      },
    },
  ])("settles a mid-save edit when $during", async (scenario) => {
    const { hook } = setup();
    appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
      { id: RUN, status: "queued" },
      { id: RUN_2, status: "queued" },
    ]);
    let finishSave: (result: { readonly _tag: "Success" | "Failure" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    const setThreadError = vi.fn();
    // Not inside act(): act would hold the projection update until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), setThreadError);
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    // The server applied the edit; the projection or the user moves on before its acknowledgement.
    await scenario.act({ hook, screen });
    finishSave({ _tag: scenario.reply ?? "Success" });
    await act(() => saved);

    expect(setThreadError.mock.calls).toEqual(
      (scenario.errors ?? []).map((error) => [THREAD_A.threadId, error]),
    );
    expect(requireHook(hook).editingRunId).toBe(scenario.editingRunId);
    expect(promptOf(THREAD_A)).toBe(scenario.threadPrompt);
  });
});

it.each([false, true])(
  "pins a following queued message only after a model pick: %s",
  async (pick) => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using _screen = await render(
      view(THREAD_A, "queued", hook, [
        { id: MessageId.make("message-1"), followsThreadSelection: true },
      ]),
    );
    await beginChangedEdit(hook);
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "chosen-model" };
    const target = requireHook(hook).draftTarget;
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.activeProvider).toBeNull();
    if (pick)
      await act(() =>
        useComposerDraftStore.getState().setModelSelection(target, selection, { explicit: true }),
      );
    await requireHook(hook).saveEdit(
      { ...savedContent("changed"), modelSelection: selection },
      () => {},
    );
    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining(
          pick ? { modelSelection: selection } : { threadId: THREAD_A.threadId },
        ),
      }),
    );
    if (!pick)
      expect(mocks.editQueuedRun.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          input: expect.not.objectContaining({ modelSelection: expect.anything() }),
        }),
      );
  },
);
