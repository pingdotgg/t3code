import * as Cause from "effect/Cause";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  CommandId,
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
  threadContextReference,
} from "../../lib/composerContextRecords";
import { deriveComposerSendState } from "../ChatView.logic";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { queuedRunEdits } from "./queuedMessageEdit";
import { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { ChatComposerHandle } from "./ChatComposer";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";

interface RunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly activeAttemptId?: string;
  readonly userMessageId?: MessageId;
  readonly pendingSteer?: {
    readonly revision: CommandId;
    readonly editing?: true;
    readonly targetRunId?: RunId;
    readonly targetAttemptId?: string;
  };
  readonly queueHeld?: boolean;
}

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    promoteQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" }>>(),
    promoteCommand: {},
    cancelQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    cancelCommand: {},
    holdCommand: {},
    holdSteer:
      vi.fn<
        (
          value: unknown,
        ) => Promise<{ readonly _tag: "Success"; readonly value?: { revision: CommandId } }>
      >(),
    latestMessages: [] as ReadonlyArray<unknown>,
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
        : command === mocks.holdCommand
          ? mocks.holdSteer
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
      holdQueuedSteer: mocks.holdCommand,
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
              messages: mocks.latestMessages,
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
const RUN_2 = RunId.make("run-2");
const SECOND_MESSAGE = { id: MessageId.make("message-2"), text: "second", attachments: [] };
const ACTIVE = { id: RunId.make("active"), status: "running", activeAttemptId: "attempt" };
type SteerFixture = { readonly revision: CommandId; readonly held: boolean };
const ORIGINAL_MESSAGE = { id: MessageId.make("message-1"), text: "original", attachments: [] };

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
  readonly steer?: SteerFixture | undefined;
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
          userMessageId: ORIGINAL_MESSAGE.id,
          ...(props.steer
            ? {
                queueHeld: props.steer.held,
                pendingSteer: {
                  revision: props.steer.revision,
                  targetRunId: ACTIVE.id,
                  targetAttemptId: ACTIVE.activeAttemptId,
                  ...(props.steer.held ? { editing: true as const } : {}),
                },
              }
            : {}),
        },
        { id: RUN_2, status: "queued", userMessageId: SECOND_MESSAGE.id },
        ...(props.steer ? [ACTIVE] : []),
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
  messages: ReadonlyArray<unknown> = [ORIGINAL_MESSAGE, SECOND_MESSAGE],
  composer?: ComposerRefs,
  steer?: SteerFixture,
) {
  return (
    <AppAtomRegistryProvider>
      <Harness
        threadRef={threadRef}
        runStatus={runStatus}
        hookRef={hook}
        messages={messages}
        composer={composer}
        steer={steer}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  for (const thread of [THREAD_A, THREAD_B, THREAD_C, THREAD_D])
    queuedRunEdits.end(scopedThreadKey(thread));
  mocks.editQueuedRun.mockReset();
  mocks.promoteQueuedRun.mockReset();
  mocks.cancelQueuedRun.mockReset();
  mocks.holdSteer.mockReset().mockResolvedValue({ _tag: "Success" });
  mocks.latestMessages = [];
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setRuns(THREAD_A, "queued");
  setRuns(THREAD_B, "queued");
  return { hook: { current: null as HookResult | null } };
}

function acknowledgeTakeover(revision: CommandId) {
  mocks.latestMessages = [ORIGINAL_MESSAGE];
  appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
    {
      id: RUN,
      status: "queued",
      userMessageId: ORIGINAL_MESSAGE.id,
      modelSelection: savedContent("").modelSelection,
      pendingSteer: { revision, editing: true },
      queueHeld: true,
    },
  ]);
  mocks.holdSteer.mockResolvedValueOnce({ _tag: "Success", value: { revision } });
}

function requireHook(hook: { current: HookResult | null }): HookResult {
  if (hook.current === null) throw new Error("hook did not render");
  return hook.current;
}

async function beginChangedEdit(hook: { current: HookResult | null }) {
  await act(() => requireHook(hook).beginEdit(RUN));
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
  it("opens the latest message and attachments only after the server holds a steer", async () => {
    const { hook } = setup();
    const revision = CommandId.make("pending");
    const image = {
      type: "image",
      id: ChatAttachmentId.make("fresh-image"),
      name: "fresh.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    mocks.holdSteer.mockImplementation(async () => {
      mocks.latestMessages = [{ ...ORIGINAL_MESSAGE, text: "fresh", attachments: [image] }];
      appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
        {
          id: RUN,
          status: "queued",
          userMessageId: ORIGINAL_MESSAGE.id,
          modelSelection: savedContent("").modelSelection,
          pendingSteer: { revision, editing: true },
          queueHeld: true,
        },
      ]);
      return { _tag: "Success" };
    });
    await using _screen = await render(
      view(THREAD_A, "queued", hook, undefined, undefined, { revision, held: false }),
    );
    await act(() => requireHook(hook).beginEdit(RUN));
    expect(mocks.holdSteer).toHaveBeenCalledOnce();
    expect(promptOf(requireHook(hook).draftTarget)).toBe("fresh");
    expect(requireHook(hook).editingAttachments?.map(({ attachment }) => attachment)).toEqual([
      image,
    ]);
    await act(() => requireHook(hook).cancelEdit());
    expect(mocks.holdSteer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ runId: RUN, revision, release: true }),
      }),
    );
  });

  it.each([false, true])(
    "keeps the opened revision for Save and Stash after another device edits (reload: %s)",
    async (reload) => {
      const { hook } = setup();
      const rejected = {
        _tag: "Failure" as const,
        cause: Cause.fail(new Error("This queued message has changed.")),
      };
      mocks.editQueuedRun.mockResolvedValue(rejected);
      mocks.cancelQueuedRun.mockResolvedValue(rejected);
      const first = CommandId.make("first");
      const held = (revision: CommandId) =>
        view(THREAD_A, "queued", hook, undefined, undefined, { revision, held: true });
      const second = CommandId.make("second");
      if (reload) {
        useComposerDraftStore.getState().setPrompt(queuedRunEditDraftId(THREAD_A, RUN), "", {
          queuedSteerRevision: first,
        });
      }
      // A takeover keeps the same text but acquires a new revision before
      // the projection catches up. A reload must reuse the saved one.
      acknowledgeTakeover(first);
      await using screen = await render(held(reload ? second : CommandId.make("previous")));
      if (!reload) {
        await beginChangedEdit(hook);
        expect(mocks.holdSteer).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({ takeover: true, revision: "previous" }),
          }),
        );
        await screen.rerender(held(second));
      } else {
        expect(requireHook(hook).editingRunId).toBe(RUN);
        await act(() =>
          useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "changed"),
        );
      }
      const input = expect.objectContaining({ expectedSteerRevision: first });
      const onError = vi.fn();
      await act(() => requireHook(hook).saveEdit(savedContent("changed"), onError));
      expect(onError).toHaveBeenCalledWith(THREAD_A.threadId, "This queued message has changed.");
      expect(mocks.editQueuedRun).toHaveBeenCalledWith(expect.objectContaining({ input }));
      const move = { unstash: vi.fn(), clearComposer: vi.fn() };
      await act(async () => {
        expect(await requireHook(hook).removeEditedRun(move)).toBe(false);
      });
      expect(mocks.cancelQueuedRun).toHaveBeenCalledWith(expect.objectContaining({ input }));
      expect(move.unstash).toHaveBeenCalledOnce();
      expect(promptOf(requireHook(hook).draftTarget)).toBe("changed");
      await act(() => requireHook(hook).cancelEdit());
      expect(mocks.holdSteer).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ revision: first, release: true }),
        }),
      );
    },
  );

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
    await using _screen = await render(view(THREAD_A, "queued", hook, undefined, composer));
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
      const message = {
        id: ORIGINAL_MESSAGE.id,
        text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments,
      };
      await using screen = await render(view(THREAD_A, "queued", hook, [message]));
      await act(() => requireHook(hook).beginEdit(RUN));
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
      await act(() => requireHook(hook).beginEdit(RUN));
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
      await using _screen = await render(view(THREAD_A, "queued", hook, undefined, composer));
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
      const reply = { _tag: result, cause: Cause.fail(null) };
      await act(() => settleCancel(reply));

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
        attachments: [removedImage, keptFile],
        context: { version: 1, records: [kept, removed, removedImageRecord, keptFileRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() => requireHook(hook).beginEdit(RUN));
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

  it("saves the context a queued edit kept, edited or removed", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const terminal: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_term-1"),
      label: "Terminal 1 lines 1-3",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 3,
      text: "FAIL src/foo.test.ts",
    };
    const comment: ReviewCommentContextRecord = {
      version: 1,
      kind: "review-comment",
      contextId: ComposerContextId.make("review-comment_rev-1"),
      label: "app.ts L10",
      sectionId: "file:src/app.ts",
      sectionTitle: "File comment",
      filePath: "src/app.ts",
      startIndex: 9,
      endIndex: 9,
      rangeLabel: "L10",
      text: "Check null case",
      diff: "return value;",
    };
    const screenshot = {
      type: "image" as const,
      id: ChatAttachmentId.make("server-shot-1"),
      name: "annotation.png",
      mimeType: "image/png",
      sizeBytes: 120,
    };
    const { type: _type, id: attachmentId, ...image } = screenshot;
    const screenshotRecord = {
      ...image,
      version: 1 as const,
      kind: "image" as const,
      contextId: ComposerContextId.make("image_ann-1"),
      label: screenshot.name,
      attachmentId,
    };
    // An older record: it counts selected elements whose details it does not hold.
    const annotation: PreviewAnnotationContextRecord = {
      version: 1,
      kind: "preview-annotation",
      contextId: ComposerContextId.make("preview-annotation_ann-1"),
      label: "Align button",
      annotationId: "ann-1",
      pageUrl: "http://localhost:3000/settings",
      pageTitle: "Settings",
      comment: "Align button",
      targetSummary: "2 selected elements, 1 marked region",
      styleChanges: [],
      screenshotContextId: screenshotRecord.contextId,
    };
    const element: ElementContextRecord = {
      version: 1,
      kind: "element",
      contextId: ComposerContextId.make("element_legacy-1"),
      label: "button",
      pageUrl: "http://localhost:3000/settings",
      pageTitle: "Settings",
      tagName: "button",
      selector: "button.save",
      htmlPreview: "<button>Save</button>",
      componentName: null,
      source: null,
      styles: "",
    };
    const reply = responseContextRecord({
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
    const messageId = MessageId.make("message-1");
    const text = `${[reply, terminal, comment, annotation, element]
      .map(formatInlineContextReference)
      .join(" ")} please fix`;
    const records = [terminal, comment, screenshotRecord, annotation, element, reply];
    await using _screen = await render(
      view(THREAD_A, "queued", hook, [
        { id: messageId, text, attachments: [screenshot], context: { version: 1, records } },
      ]),
    );
    await act(() => requireHook(hook).beginEdit(RUN));
    const target = requireHook(hook).draftTarget;
    await act(() => {
      const store = useComposerDraftStore.getState();
      store.setTerminalContexts(target, []);
      store.setReplyTo(target, null);
      store.setReviewComments(
        target,
        store
          .getComposerDraft(target)!
          .reviewComments.map((entry) => ({ ...entry, text: "Updated" })),
      );
    });
    const draft = useComposerDraftStore.getState().getComposerDraft(target)!;
    await requireHook(hook).saveEdit({ ...savedContent(draft.prompt), ...draft }, () => {});

    const upgradedElement = {
      kind: "preview-annotation",
      contextId: previewAnnotationContextId("legacy-1"),
      elements: [expect.objectContaining({ selector: "button.save" })],
    };
    expect(draft.prompt).toContain(upgradedElement.contextId);
    const savedRecords = [
      screenshotRecord,
      expect.objectContaining({ kind: "review-comment", text: "Updated" }),
      annotation,
      expect.objectContaining(upgradedElement),
    ];
    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          edit: expect.objectContaining({ context: { version: 1, records: savedRecords } }),
        }),
      }),
    );
  });

  it("keeps a changed edit when another queued message asks to be edited", async () => {
    const { hook } = setup();
    await using _screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    const { draftTarget } = requireHook(hook);

    await act(() => requireHook(hook).beginEdit(RUN_2));

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(promptOf(draftTarget)).toBe("changed");
  });

  it("retains the saved revision when typing continues before acknowledgement", async () => {
    const { hook } = setup();
    const revision = CommandId.make("original");
    acknowledgeTakeover(revision);
    const save = Promise.withResolvers<{ readonly _tag: "Success" }>();
    mocks.editQueuedRun.mockReturnValueOnce(save.promise).mockResolvedValue({ _tag: "Success" });
    await using screen = await render(
      view(THREAD_A, "queued", hook, undefined, undefined, { revision, held: true }),
    );
    await beginChangedEdit(hook);
    const target = requireHook(hook).draftTarget;
    const saving = requireHook(hook).saveEdit(savedContent("changed"), vi.fn());
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    const request = mocks.editQueuedRun.mock.calls[0]?.[0] as { input: { commandId: CommandId } };
    const saved = request.input.commandId;
    await act(() => useComposerDraftStore.getState().setPrompt(target, "newer"));
    await act(async () => {
      save.resolve({ _tag: "Success" });
      await saving;
    });
    expect(saved).toBeDefined();
    expect(saved).not.toBe(revision);
    expect(useComposerDraftStore.getState().getComposerDraft(target)).toMatchObject({
      prompt: "newer",
      queuedSteerRevision: saved,
    });
    await screen.rerender(
      view(THREAD_A, "queued", hook, undefined, undefined, { revision: saved, held: true }),
    );
    await act(() => requireHook(hook).saveEdit(savedContent("newer"), vi.fn()));
    expect(mocks.editQueuedRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ expectedSteerRevision: saved }) }),
    );
  });

  it("releases the original thread's hold if navigation wins the race to open an edit", async () => {
    const { hook } = setup();
    const revision = CommandId.make("navigation");
    const hold = Promise.withResolvers<{ readonly _tag: "Success" }>();
    mocks.holdSteer.mockReturnValueOnce(hold.promise);
    await using screen = await render(
      view(THREAD_A, "queued", hook, undefined, undefined, { revision, held: false }),
    );
    const opening = requireHook(hook).beginEdit(RUN);
    await screen.rerender(view(THREAD_B, "queued", hook));
    await act(async () => {
      hold.resolve({ _tag: "Success" });
      await opening;
    });
    expect(requireHook(hook).isEditing).toBe(false);
    expect(mocks.holdSteer).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD_A.threadId, runId: RUN, revision, release: true },
    });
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
      act: ({ hook }: MidSave) => act(() => requireHook(hook).beginEdit(RUN_2)),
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
    const reply = { _tag: scenario.reply ?? ("Success" as const), cause: Cause.fail(null) };
    finishSave(reply);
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
      view(THREAD_A, "queued", hook, [{ ...ORIGINAL_MESSAGE, followsThreadSelection: true }]),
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
