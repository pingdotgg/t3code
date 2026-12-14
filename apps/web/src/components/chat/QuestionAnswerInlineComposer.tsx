import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import type {
  ChatFileAttachment,
  EnvironmentId,
  ModelSelection,
  OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import {
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ShortcutMatchContext } from "../../keybindings";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { PendingApproval, PendingUserInput } from "../../session-logic";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { ChatComposer, type ChatComposerHandle } from "./ChatComposer";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ComposerPromptHistory } from "./composerPromptHistory";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { useComposerSelection } from "./useComposerSelection";
import type { EnvironmentUnavailableState } from "./useSystemComposerBanners";

const EMPTY_PENDING_APPROVALS: PendingApproval[] = [];
const EMPTY_PENDING_USER_INPUTS: PendingUserInput[] = [];
const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];
const EMPTY_PROMPT_HISTORY: ComposerPromptHistory = { entries: [], earlier: null };
const noop = () => {};
const readEmptyPromptHistory = () => EMPTY_PROMPT_HISTORY;

export interface QuestionAnswerInlineEditorContext {
  readonly routeThreadRef: ScopedThreadRef;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly activeRuntime: ReturnType<typeof deriveThreadStructureRuntime>;
  readonly activeProjectId: ProjectId | null;
  readonly activeProjectName: string | undefined;
  readonly activeProjectDefaultModelSelection: ModelSelection | null;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly providerCatalogKnown: boolean;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly supportsProviderSwitchingViaHandoff: boolean;
  readonly canOperateThread: boolean;
  readonly attachmentUploadsCapabilityKnown: boolean;
  readonly supportsAttachmentUploads: boolean;
  readonly supportsQuestionAttachments: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly environmentUnavailable: EnvironmentUnavailableState | null;
  readonly resolvedTheme: "light" | "dark";
  readonly settings: UnifiedSettings;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly getShortcutContext: (eventTarget: EventTarget | null) => ShortcutMatchContext;
  readonly gitCwd: string | null;
  readonly pullRequestProjectId: ProjectId | null;
  readonly pullRequestRepository: string | null;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}

/**
 * Inline custom-answer composer revealed inside `ThreadQuestionCard`. Reuses `ChatComposer`
 * so attachments, dictation, mentions, slash commands, and model/effort selection stay in
 * lockstep with the main composer while acting as a single-duty answer submitter.
 */
export function QuestionAnswerInlineComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: DraftId;
  readonly questionRequestKeys: ReadonlyArray<DraftId>;
  readonly questionId: string;
  readonly initialPrompt: string;
  readonly literalText: boolean;
  readonly canCollapse: boolean;
  readonly autoFocusNonce: number;
  readonly pendingAction: {
    readonly questionIndex: number;
    readonly isLastQuestion: boolean;
    readonly canAdvance: boolean;
    readonly isResponding: boolean;
    readonly isComplete: boolean;
  };
  readonly inheritedModelSelection: ModelSelection | null;
  readonly onPromptChange: (value: string) => void;
  readonly onModelSelectionChange: (selection: ModelSelection) => void;
  readonly onPrevious: () => void;
  readonly onSubmit: (modelSelection: ModelSelection | null) => void;
  readonly onCollapse: () => void;
  readonly editorContext: QuestionAnswerInlineEditorContext;
}) {
  const {
    environmentId,
    draftTarget,
    questionRequestKeys,
    questionId,
    initialPrompt,
    literalText,
    canCollapse,
    autoFocusNonce,
    pendingAction,
    inheritedModelSelection,
    onPromptChange,
    onModelSelectionChange,
    onPrevious,
    onSubmit,
    onCollapse,
    editorContext,
  } = props;
  const {
    routeThreadRef,
    activeThread,
    activeThreadRuns,
    activeRuntime,
    activeProjectId,
    activeProjectName,
    activeProjectDefaultModelSelection,
    providerStatuses,
    providerCatalogKnown,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    canOperateThread,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    supportsQuestionAttachments,
    maxFileAttachmentBytes,
    environmentUnavailable,
    resolvedTheme,
    settings,
    keybindings,
    getShortcutContext,
    gitCwd,
    pullRequestProjectId,
    pullRequestRepository,
    threadPullRequests,
    setThreadError,
    onExpandImage,
    onFileOpen,
  } = editorContext;

  const gt = useGT();
  const containerRef = useRef<HTMLDivElement>(null);
  const inlineComposerRef = useRef<ChatComposerHandle | null>(null);
  const inlinePromptRef = useRef(initialPrompt);
  const inlineImagesRef = useRef<ComposerImageAttachment[]>([]);
  const inlineFilesRef = useRef<ComposerFileAttachment[]>([]);
  const inlineTerminalContextsRef = useRef<TerminalContextDraft[]>([]);

  const focusInlineComposer = useStableCallback(() => {
    inlineComposerRef.current?.focusAtEnd();
  });
  const scheduleInlineComposerFocus = useStableCallback(() => {
    window.requestAnimationFrame(() => {
      inlineComposerRef.current?.focusAtEnd();
    });
  });

  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const lastFocusedNonceRef = useRef(0);
  const onPromptChangeStable = useStableCallback(onPromptChange);
  const onModelSelectionChangeStable = useStableCallback(onModelSelectionChange);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles persisted question draft prompt before the editor reads it
  useLayoutEffect(() => {
    const store = useComposerDraftStore.getState();
    const persistedPrompt = store.getComposerDraft(draftTarget)?.prompt ?? "";
    if (persistedPrompt.length > 0 && persistedPrompt !== initialPrompt) {
      inlinePromptRef.current = persistedPrompt;
      onPromptChangeStable(persistedPrompt);
    } else if (persistedPrompt.length === 0 && initialPrompt.length > 0) {
      store.setPrompt(draftTarget, initialPrompt);
      inlinePromptRef.current = initialPrompt;
    }
  }, [draftTarget, initialPrompt, onPromptChangeStable]);

  // Separate from the prompt effect: typing must not reapply the inherited pick over a later effort change.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the inherited request model pick to the question draft before the editor reads it
  useLayoutEffect(() => {
    const store = useComposerDraftStore.getState();
    if (inheritedModelSelection !== null) {
      store.setModelSelection(draftTarget, inheritedModelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    } else if (store.getComposerDraft(draftTarget)?.modelSelectionExplicit) {
      store.clearDraftModelSelection(draftTarget);
    }
  }, [draftTarget, inheritedModelSelection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses and reveals the inline answer composer only after an explicit user action in a visible thread
  useEffect(() => {
    if (
      autoFocusNonce <= 0 ||
      autoFocusNonce === lastFocusedNonceRef.current ||
      backgroundThread ||
      hiddenThread
    ) {
      return;
    }
    lastFocusedNonceRef.current = autoFocusNonce;
    const frame = window.requestAnimationFrame(() => {
      inlineComposerRef.current?.focusAtEnd();
      containerRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocusNonce, backgroundThread, hiddenThread]);

  const { getModelDisabledReason, onProviderModelSelectStable, openProviderSetupStable } =
    useComposerSelection({
      environmentId,
      composerDraftTarget: draftTarget,
      draftThread: null,
      activeThread,
      activeRuntime,
      activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
      settings,
      providerStatuses,
      lockedProvider,
      supportsProviderSwitchingViaHandoff,
      multipleModelSelections: null,
      runtimeMode: activeThread?.runtimeMode ?? "approval-required",
      isLocalDraftThread: true,
      canOverrideServerThreadEnvMode: false,
      setPendingServerThreadEnvModeEntry: noop,
      setPendingServerThreadStartFromOriginByThreadId: noop,
      scheduleComposerFocus: scheduleInlineComposerFocus,
      persistStickyModelSelection: false,
      onExplicitModelSelectionChange: onModelSelectionChangeStable,
    });

  const getInlineShortcutContext = useStableCallback((eventTarget: EventTarget | null) => ({
    ...getShortcutContext(eventTarget),
    composerFocus:
      eventTarget instanceof Element &&
      eventTarget.closest('[data-testid="question-answer-composer-editor"]') !== null,
  }));

  const handleCollapseIfEmpty = useStableCallback((): boolean => {
    if (!canCollapse) return false;
    const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const hasDraftContent =
      (draft?.prompt ?? "").trim().length > 0 ||
      (draft?.images.length ?? 0) > 0 ||
      (draft?.files.length ?? 0) > 0;
    if (!hasDraftContent) {
      onCollapse();
      return true;
    }
    return false;
  });

  const handleSubmit = useStableCallback((event?: { preventDefault: () => void }) => {
    event?.preventDefault();
    if (pendingAction.isResponding || !canOperateThread || environmentUnavailable !== null) {
      return;
    }
    const sendCtx = inlineComposerRef.current?.getSendContext();
    const draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const explicitSelection =
      draft?.modelSelectionExplicit && sendCtx ? sendCtx.selectedModelSelection : null;
    onSubmit(explicitSelection);
  });

  const handleWrapperKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      (inlineComposerRef.current?.isModelPickerOpen() ?? false)
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('[data-slot="popover-popup"], [data-slot="menu-popup"]')
    ) {
      return;
    }
    if (handleCollapseIfEmpty()) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <div
      ref={containerRef}
      data-slot="question-answer-inline-composer"
      data-pending-user-input-custom-composer={questionId}
      className="-mx-1 mt-2 border-t border-border/60"
      onKeyDown={handleWrapperKeyDown}
    >
      <ChatComposer
        editorTestId="question-answer-composer-editor"
        questionAnswer={{
          pendingAction,
          questionRequestKeys,
          literalText,
          placeholder: gt`Type your answer...`,
          ariaLabel: gt`Custom answer`,
          onPromptChange,
          onModelSelectionChange: onModelSelectionChangeStable,
          onEscape: handleCollapseIfEmpty,
        }}
        canOperateThread={canOperateThread}
        reportedModelSelection={null}
        multipleModelSelections={null}
        supportsMultipleModels={false}
        onMultipleModelSelectionsChange={noop}
        composerRef={inlineComposerRef}
        composerDraftTarget={draftTarget}
        environmentId={environmentId}
        attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
        supportsAttachmentUploads={supportsAttachmentUploads && supportsQuestionAttachments}
        supportsQuestionAttachments={supportsQuestionAttachments}
        maxFileAttachmentBytes={supportsQuestionAttachments ? maxFileAttachmentBytes : null}
        routeKind="server"
        routeThreadRef={routeThreadRef}
        draftId={null}
        activeThreadId={activeThread?.id ?? routeThreadRef.threadId}
        activeThread={activeThread}
        activeThreadRuns={activeThreadRuns}
        onSteerNextQueuedMessage={() => false}
        readPromptHistory={readEmptyPromptHistory}
        forceExpandedOnMobile
        projectSelectionRequired={false}
        phase="ready"
        canSteer={false}
        canInterrupt={false}
        isSendBusy={pendingAction.isResponding}
        canResume={false}
        isRevertingCheckpoint={false}
        sendDisabledReason={!canOperateThread ? gt`This connection cannot change threads.` : null}
        isPreparingWorktree={false}
        bannerItems={EMPTY_COMPOSER_BANNER_ITEMS}
        resumeCompactionTokens={null}
        keepFullHistory={false}
        onToggleKeepFullHistory={noop}
        sideChatAvailable={false}
        sideChatDisabledReason={null}
        environmentUnavailable={environmentUnavailable}
        activePendingApproval={null}
        pendingApprovals={EMPTY_PENDING_APPROVALS}
        onHeldRequestIdsChange={noop}
        pendingUserInputs={EMPTY_PENDING_USER_INPUTS}
        activePendingIsResponding={pendingAction.isResponding}
        runtimeMode={activeThread?.runtimeMode ?? "approval-required"}
        defaultRuntimeMode={activeThread?.runtimeMode ?? "approval-required"}
        lockedProvider={lockedProvider}
        providerStatuses={providerStatuses}
        providerCatalogKnown={providerCatalogKnown}
        activeProjectDefaultModelSelection={activeProjectDefaultModelSelection}
        activeThreadModelSelection={activeThread?.modelSelection}
        activeProjectId={activeProjectId}
        projectName={activeProjectName}
        compactThreadUnavailable
        compactDisabled
        resolvedTheme={resolvedTheme}
        settings={settings}
        keybindings={keybindings}
        getShortcutContext={getInlineShortcutContext}
        terminalOpen={false}
        gitCwd={gitCwd}
        pullRequestProjectId={pullRequestProjectId}
        pullRequestRepository={pullRequestRepository}
        threadPullRequests={threadPullRequests}
        onComposerOverlayHeightChange={noop}
        permissionsShownInStrip={false}
        promptRef={inlinePromptRef}
        composerImagesRef={inlineImagesRef}
        composerFilesRef={inlineFilesRef}
        composerTerminalContextsRef={inlineTerminalContextsRef}
        onPageScrollKeyDown={() => false}
        onPageScrollKeyUp={noop}
        onPageScrollRelease={noop}
        onCompactContext={noop}
        onSend={handleSubmit}
        onResume={noop}
        onInterrupt={noop}
        onPreviousActivePendingUserInputQuestion={onPrevious}
        onProviderModelSelect={onProviderModelSelectStable}
        onOpenProviderSetup={openProviderSetupStable}
        getModelDisabledReason={getModelDisabledReason}
        handleRuntimeModeChange={noop}
        focusComposer={focusInlineComposer}
        scheduleComposerFocus={scheduleInlineComposerFocus}
        setThreadError={setThreadError}
        onExpandImage={onExpandImage}
        onFileOpen={onFileOpen}
      />
    </div>
  );
}
