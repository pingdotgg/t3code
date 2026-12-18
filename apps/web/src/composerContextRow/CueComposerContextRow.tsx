import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { FolderIcon } from "lucide-react";
import { type Ref, memo, useImperativeHandle, useRef } from "react";

import {
  type BranchToolbarHandle,
  EMPTY_PREVIOUS_WORKTREE_SEED_ATOM,
  previousWorktreeSeedAtomFamily,
} from "../components/BranchToolbar";
import {
  type EnvMode,
  type EnvironmentOption,
  resolvePreviousWorktreeLabel,
  shouldShowEnvironmentIndicator,
} from "../components/BranchToolbar.logic";
import {
  BranchToolbarBranchSelector,
  type BranchToolbarBranchSelectorHandle,
} from "../components/BranchToolbarBranchSelector";
import { BranchToolbarEnvironmentSelector } from "../components/BranchToolbarEnvironmentSelector";
import { BranchToolbarEnvModeSelector } from "../components/BranchToolbarEnvModeSelector";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useIsCompactComposerChat } from "../composerFooter/compactComposer";
import { useClaimedSidebarThreadKeys } from "../product/sidebarThreadClaims";
import { useScratchProject } from "../hooks/useScratchProject";
import { useProject, useThreadShell } from "../state/entities";
import { hasContextRowControls, resolveContextRowControls } from "./contextRowControls";
import { CONTEXT_ROW_QUIET_CONTROLS_CLASS, CONTEXT_ROW_SEPARATOR_CLASS } from "./contextRowStyles";

function formatBotFolderLabel(workspaceRoot: string): string {
  const trimmed = workspaceRoot.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const homeMatch = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)([\\/].*)?$/u.exec(
    trimmed,
  );
  if (homeMatch) {
    return `~${(homeMatch[1] ?? "").replace(/\\/g, "/")}`;
  }
  return trimmed;
}

export interface CueComposerContextRowProps {
  ref?: Ref<BranchToolbarHandle>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  isGitRepo: boolean;
  /** Several models selected: each starts in its own worktree. */
  forceNewWorktree: boolean;
  /** The thread's env mode as ChatView resolves it. */
  envMode: EnvMode;
  onEnvModeChange: (mode: EnvMode) => void;
  envLocked: boolean;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
}

function ContextRowSeparator() {
  return <span aria-hidden="true" className={CONTEXT_ROW_SEPARATOR_CLASS} />;
}

/**
 * The row under the composer, as V1 had it: upstream's checkout mode, then `|`
 * upstream's branch. The chat's projects (`ThreadHeaderProjects`) and the panel
 * toggles are in the header, as upstream's. The workspace state and actions are upstream's
 * (`BranchToolbar` decides them the same way); only the form is V1's.
 */
export const CueComposerContextRow = memo(function CueComposerContextRow({
  ref,
  environmentId,
  threadId,
  draftId,
  isGitRepo,
  forceNewWorktree,
  envMode,
  onEnvModeChange,
  envLocked,
  activeThreadBranchOverride,
  onActiveThreadBranchOverrideChange,
  startFromOrigin,
  onStartFromOriginChange,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  availableEnvironments,
  onEnvironmentChange,
  autoEnvironmentLabel,
  onAutoEnvironment,
}: CueComposerContextRowProps) {
  const branchSelectorRef = useRef<BranchToolbarBranchSelectorHandle>(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const draftThread = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : store.getDraftThreadByRef(threadRef),
  );
  const serverThread = useThreadShell(threadRef);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const activeProjectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const { scratchWorkspaceRootFor } = useScratchProject();

  // The workspace state, decided as upstream's BranchToolbar decides it.
  const activeWorktreePath = forceNewWorktree
    ? null
    : (serverThread?.worktreePath ?? draftThread?.worktreePath ?? null);
  const effectiveEnvMode = forceNewWorktree ? "worktree" : envMode;
  const envModeLocked = envLocked || (serverThread !== null && activeWorktreePath !== null);
  const canUsePreviousWorktree =
    draftThread !== null && serverThread === null && !envModeLocked && !forceNewWorktree;
  const previousWorktreeSeed = useAtomValue(
    canUsePreviousWorktree && activeProjectRef
      ? previousWorktreeSeedAtomFamily(
          JSON.stringify([
            activeProjectRef.environmentId,
            activeProjectRef.projectId,
            activeWorktreePath,
          ]),
        )
      : EMPTY_PREVIOUS_WORKTREE_SEED_ATOM,
  );
  const previousWorktreeLabel = previousWorktreeSeed
    ? resolvePreviousWorktreeLabel(previousWorktreeSeed)
    : null;
  const onUsePreviousWorktree = () => {
    if (!previousWorktreeSeed || !activeProjectRef) return;
    setDraftThreadContext(draftId ?? threadRef, {
      branch: previousWorktreeSeed.branch,
      worktreePath: previousWorktreeSeed.worktreePath,
      envMode: "worktree",
      projectRef: activeProjectRef,
    });
  };

  const isBotChatFromHeader = useIsCompactComposerChat(environmentId, threadId);
  const claimedSidebarThreads = useClaimedSidebarThreadKeys();
  const isBotChat =
    isBotChatFromHeader ||
    threadId.startsWith("bot-chat:") ||
    threadId.startsWith("bot-chat-") ||
    claimedSidebarThreads.has(scopedThreadKey(threadRef));
  const isScratch =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));
  const botFolderLabel =
    isBotChat && !isScratch && activeProject?.workspaceRoot
      ? formatBotFolderLabel(activeProject.workspaceRoot)
      : "";
  const showEnvironmentPicker = Boolean(
    availableEnvironments && availableEnvironments.length > 1 && onEnvironmentChange,
  );
  const controls = resolveContextRowControls({
    isGitRepo: isBotChat ? false : isGitRepo,
    isScratch,
    showEnvironmentIndicator: shouldShowEnvironmentIndicator({
      activeEnvironment:
        availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null,
      canPickEnvironment: showEnvironmentPicker,
    }),
  });
  const showEnvironmentIndicator = controls.environment;
  const showGitControls = controls.git;
  const showBotFolder = isBotChat && botFolderLabel.length > 0;

  useImperativeHandle(
    ref,
    () => ({
      openBranchPicker: () => branchSelectorRef.current?.open(),
      usePreviousWorktree: () => {
        if (!showGitControls || !canUsePreviousWorktree || !previousWorktreeSeed) return;
        onUsePreviousWorktree();
        onComposerFocusRequest?.();
      },
    }),
    [
      canUsePreviousWorktree,
      onComposerFocusRequest,
      onUsePreviousWorktree,
      previousWorktreeSeed,
      showGitControls,
    ],
  );

  if (
    (serverThread === null && draftThread === null) ||
    !activeProject ||
    (!hasContextRowControls(controls) && !showBotFolder)
  ) {
    return null;
  }

  return (
    <div
      // V1's context bar spacing.
      className="flex w-full min-w-0 items-center justify-between gap-2 ps-3 pe-4 pt-1 pb-1"
      data-composer-context-row=""
    >
      <div className="flex min-w-0 flex-1 items-center overflow-hidden">
        <div className={CONTEXT_ROW_QUIET_CONTROLS_CLASS} data-context-row-workspace="">
          {showEnvironmentIndicator && availableEnvironments ? (
            <>
              <BranchToolbarEnvironmentSelector
                autoEnvironmentLabel={autoEnvironmentLabel}
                onAutoEnvironment={onAutoEnvironment}
                envLocked={envLocked}
                environmentId={environmentId}
                availableEnvironments={availableEnvironments}
                {...(showEnvironmentPicker && onEnvironmentChange ? { onEnvironmentChange } : {})}
              />
              {showGitControls || showBotFolder ? <ContextRowSeparator /> : null}
            </>
          ) : null}
          {showBotFolder ? (
            <span
              className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground/85 text-xs"
              data-bot-folder=""
            >
              <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
              <span className="truncate font-mono">{botFolderLabel}</span>
            </span>
          ) : null}
          {showGitControls ? (
            <>
              <BranchToolbarEnvModeSelector
                forceNewWorktree={forceNewWorktree}
                envLocked={envModeLocked}
                effectiveEnvMode={effectiveEnvMode}
                activeWorktreePath={activeWorktreePath}
                onEnvModeChange={onEnvModeChange}
                previousWorktreeLabel={previousWorktreeLabel}
                previousWorktreeBranch={previousWorktreeSeed?.branch ?? null}
                onUsePreviousWorktree={onUsePreviousWorktree}
              />
              <ContextRowSeparator />
              <BranchToolbarBranchSelector
                forceNewWorktree={forceNewWorktree}
                ref={branchSelectorRef}
                className="min-w-0"
                showPullRequestBadge={false}
                environmentId={environmentId}
                threadId={threadId}
                {...(draftId ? { draftId } : {})}
                envLocked={envLocked}
                effectiveEnvModeOverride={effectiveEnvMode}
                {...(activeThreadBranchOverride !== undefined
                  ? { activeThreadBranchOverride }
                  : {})}
                {...(onActiveThreadBranchOverrideChange
                  ? { onActiveThreadBranchOverrideChange }
                  : {})}
                startFromOrigin={startFromOrigin}
                onStartFromOriginChange={onStartFromOriginChange}
                {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
                {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
              />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
});
