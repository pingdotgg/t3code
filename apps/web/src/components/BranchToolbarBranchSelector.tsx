import type { ThreadRepositoryTarget } from "@t3tools/contracts";
import type { MouseEvent as ReactMouseEvent, ReactNode, Ref } from "react";
import type { DraftId } from "../composerDraftStore";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { useUiTranslation } from "../hooks/useUiTranslation";
import { contextMenuSourceOf } from "../contextMenuSource";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useRightPanelStore } from "../rightPanelStore";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadPullRequestDismissed } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  trimAsciiWhitespace,
  type ContextMenuItem,
  type EnvironmentId,
  type VcsRef,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages, plural, part, select } from "gt-react";
import { GitBranchIcon } from "lucide-react";
import {
  useEffect,
  useContext,
  useEffectEvent,
  useImperativeHandle,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { readLocalApi } from "../localApi";
import { applyAutomaticDraftWorktreeBase } from "../lib/draftWorkspaceDefaults";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import { usePaginatedBranches } from "../state/queries";
import { useProjectClone } from "../state/projectClones";
import { readThreadShell, useProject, useQuietThreadShell } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "../state/threads";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { cn } from "../lib/utils";
import { isSensitiveBranchName } from "../privacy/privacyMode";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_INLINE_ACTIONS_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { BranchIssueAssociationContext } from "./chat/branchIssueAssociation";
import { ThreadDetailsPrRows } from "./chat/ThreadDetailsPrRows";
import { ThreadDetailsThreadIssueRows } from "./chat/ThreadDetailsIssueRows";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { prStatusIndicator, useLinkedThreadPullRequest } from "./ThreadStatusIndicators";
import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { getSourceControlPresentation } from "../sourceControlPresentation";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  type BranchHold,
  deriveLocalBranchNameFromRemoteRef,
  isBranchHoldCurrent,
  isWorktreeChangeBlocked,
  recallCheckoutRefIsRemote,
  recallDefaultWorktreeBase,
  rememberCheckoutRefIsRemote,
  rememberDefaultWorktreeBase,
  resolveBranchTriggerLabel,
  resolveBranchToolbarPrBranch,
  resolveBranchSelectionTarget,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveDefaultWorktreeBaseBranch,
  resolveDraftEnvModeAfterBranchChange,
  resolveEffectiveEnvMode,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveLocalDefaultWorktreeBase,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  shouldPreserveWorktreeBaseBranch,
  toBranchActionErrorMessage,
} from "./BranchToolbar.logic";
import {
  ThreadLinkedIssueBadgeControl,
  ThreadPullRequestBadgeControl,
} from "./ThreadStatusIndicators";

import { ComboboxItem, ComboboxTrigger } from "./ui/combobox";
import { ComposerControl } from "./chat/ComposerControl";
import { MiddleTruncate } from "./ui/middle-truncate";
import { closeOpenPopups } from "./ui/open-popups";
import { PickerRowContent } from "./ui/picker-row-content";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import { stackedThreadToast, toastManager } from "./ui/toast";

export interface BranchToolbarBranchSelectorHandle {
  open: () => void;
}

interface BranchToolbarBranchSelectorProps {
  repository?: { target: ThreadRepositoryTarget; cwd: string };
  forceNewWorktree?: boolean;
  ref?: Ref<BranchToolbarBranchSelectorHandle>;
  className?: string;
  displayMode?: "toolbar" | "panel";
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  envLocked: boolean;
  effectiveEnvModeOverride?: "local" | "worktree";
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (refName: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  panelActions?: ReactNode;
}

const WORKTREE_CHANGE_BLOCKED_MESSAGE = msg("Stop the current turn to switch worktrees.");

// Both branch pickers for a draft share the latest selection.
const latestDraftPicks = new Map<DraftId, { token: symbol; stop: () => void }>();

// Picker checkouts by environment and checkout: null while in flight, then the branch it landed
// on. Shared because a draft thread mounts two selectors on one checkout, and the switch's own
// settle reloads refs for both.
const pickerCheckouts = new Map<string, string | null>();
const pickerCheckoutKey = (environmentId: string, cwd: string) => `${environmentId}\u0000${cwd}`;

export function BranchToolbarBranchSelector({
  repository: requestedRepository,
  forceNewWorktree = false,
  ref,
  className,
  displayMode = "toolbar",
  environmentId,
  threadId,
  draftId,
  envLocked,
  effectiveEnvModeOverride,
  activeThreadBranchOverride,
  onActiveThreadBranchOverrideChange,
  startFromOrigin,
  onStartFromOriginChange,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  panelActions,
}: BranchToolbarBranchSelectorProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canBindWorkspaceCheckout = useAtomValue(
    serverEnvironment.workspaceCheckout.permissionAtom(environmentId),
  );
  const bindWorkspaceCheckout = useAtomCommand(
    serverEnvironment.workspaceCheckout,
    "thread checkout binding",
  );
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, "thread session stop");
  const updateThreadMetadata = useAtomCommand(
    threadEnvironment.updateMetadata,
    "thread metadata update",
  );
  const updateEmptyThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, {
    reportFailure: false,
  });
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, {
    reportFailure: false,
  });
  const refreshLocalStatusForPicker = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const createRefMutation = useAtomCommand(vcsEnvironment.createRef, {
    reportFailure: false,
  });
  const threadRef = scopeThreadRef(environmentId, threadId);
  const serverThread = useQuietThreadShell(threadRef);
  const primaryResource = serverThread?.workspace?.resources.find(
    (resource) =>
      resource.id ===
      serverThread.workspace?.bindings.find(
        (binding) => binding.rootId === serverThread.workspace?.primaryRootId,
      )?.resourceId,
  );
  const repository =
    requestedRepository ??
    (serverThread?.workspace && primaryResource
      ? {
          cwd: primaryResource.checkoutRoot,
          target: {
            threadId,
            workspaceRevisionId: serverThread.workspace.id,
            resourceId: primaryResource.id,
          },
        }
      : undefined);
  const serverSession = serverThread?.runtime ?? null;
  const draftThread = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : store.getDraftThreadByRef(threadRef),
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);

  const activeProjectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const mainBranchOnly = useEnvironmentSettings(
    environmentId,
    (settings) =>
      resolveProjectSettings(settings, activeProject?.id ?? null).settings
        .newWorktreesMainBranchOnly,
  );

  const activeThreadId = serverThread?.id ?? (draftThread ? threadId : undefined);
  const activeThreadBranch =
    activeThreadBranchOverride !== undefined
      ? activeThreadBranchOverride
      : repository === undefined
        ? (serverThread?.branch ?? draftThread?.branch ?? null)
        : null;
  const activeWorktreePath =
    repository?.cwd ??
    (forceNewWorktree ? null : (serverThread?.worktreePath ?? draftThread?.worktreePath ?? null));
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const branchCwd = activeWorktreePath ?? activeProjectCwd;
  const issueAssociation = useContext(BranchIssueAssociationContext);
  const hasServerThread = serverThread !== null;
  const checkoutBusy =
    threadRuntimeIsActive(serverThread?.runtime) ||
    serverThread?.source.pendingRuntimeRequest != null;
  const canUpdateThreadBranch =
    !hasServerThread || (canOperateThread && canBindWorkspaceCheckout && !checkoutBusy);
  const canChangeThreadBranch = canWriteSourceControl && canUpdateThreadBranch;
  const effectiveEnvMode =
    effectiveEnvModeOverride ??
    resolveEffectiveEnvMode({
      activeWorktreePath,
      hasServerThread,
      draftThreadEnvMode: draftThread?.envMode,
    });

  const readLatestThreadState = () =>
    readThreadShell(threadRef) ??
    serverThread ?? { runtime: null, worktreePath: activeWorktreePath };

  const setThreadBranch = (
    branch: string | null,
    worktreePath: string | null,
    automatic = false,
    onMetadataFailure?: () => void,
    remoteBase = false,
  ) => {
    if (repository !== undefined) return;
    if (
      !activeThreadId ||
      !activeProject ||
      (hasServerThread && !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
    )
      return false;
    const latest = readLatestThreadState();
    if (automatic && (latest.runtime || latest.worktreePath)) return false;
    if (
      isWorktreeChangeBlocked({
        runtime: latest.runtime,
        currentWorktreePath: latest.worktreePath,
        nextWorktreePath: worktreePath,
      })
    ) {
      toastManager.add(
        stackedThreadToast({ type: "warning", title: messages(WORKTREE_CHANGE_BLOCKED_MESSAGE) }),
      );
      return false;
    }
    if (latest.runtime && worktreePath !== latest.worktreePath) {
      void stopThreadSession({
        environmentId,
        input: { threadId: activeThreadId },
      });
    }
    if (hasServerThread) {
      void (automatic ? updateEmptyThreadMetadata : updateThreadMetadata)({
        environmentId,
        input: {
          threadId: activeThreadId,
          branch,
          worktreePath,
          ...(automatic ? { expectedEmpty: true } : {}),
        },
      }).then((result) => {
        if (result._tag !== "Success") onMetadataFailure?.();
      });
    }
    if (hasServerThread) {
      onActiveThreadBranchOverrideChange?.(branch);
      return true;
    }
    const nextDraftEnvMode = resolveDraftEnvModeAfterBranchChange({
      nextWorktreePath: worktreePath,
      currentWorktreePath: activeWorktreePath,
      effectiveEnvMode,
    });
    const updateDraft = () =>
      setDraftThreadContext(draftId ?? threadRef, {
        branch,
        worktreePath,
        envMode: nextDraftEnvMode,
        environmentSelection: resolveEnvironmentSelectionAfterBranchChange({
          automatic,
          remoteBase,
          current: draftThread?.environmentSelection,
        }),
        projectRef: scopeProjectRef(environmentId, activeProject.id),
      });
    const automaticDraftId = automatic
      ? (draftId ?? useComposerDraftStore.getState().getDraftIdByRef(threadRef))
      : null;
    if (automaticDraftId === null) updateDraft();
    else applyAutomaticDraftWorktreeBase(automaticDraftId, updateDraft);
    return true;
  };

  const [isBranchMenuOpen, setIsBranchMenuOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  // The server sets started threads' branches; defaulting here would detach the agent from its worktree.
  const threadStarted = serverSession !== null;
  const needsDefaultWorktreeBaseBranch =
    !threadStarted && effectiveEnvMode === "worktree" && !activeWorktreePath && !activeThreadBranch;
  const needsLocalDefaultLookup =
    needsDefaultWorktreeBaseBranch && !isBranchMenuOpen && branchCwd !== null;
  const localDefaultRefQuery = useEnvironmentQuery(
    needsLocalDefaultLookup
      ? vcsEnvironment.listRefs({
          environmentId,
          input: {
            cwd: branchCwd,
            refKind: "local",
            ...(repository === undefined ? {} : { repositoryTarget: repository.target }),
            limit: 100,
          },
        })
      : null,
  );
  const localDefaultResolution = needsLocalDefaultLookup
    ? resolveLocalDefaultWorktreeBase({
        data: localDefaultRefQuery.data,
        mainBranchOnly,
      })
    : null;
  const shouldLoadBranches =
    isBranchMenuOpen || localDefaultResolution?.status === "needs-remote-fallback";

  const branchStatusQuery = useEnvironmentQuery(
    branchCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: branchCwd },
        }),
  );
  const projectStatusQuery = useEnvironmentQuery(
    activeProjectCwd !== null && (isBranchMenuOpen || activeProjectCwd === branchCwd)
      ? vcsEnvironment.status({ environmentId, input: { cwd: activeProjectCwd } })
      : null,
  );
  const activeProjectCheckoutRoot = projectStatusQuery.data?.workingTree.rootPath;
  const trimmedBranchQuery = trimAsciiWhitespace(branchQuery);
  const branchRefState = usePaginatedBranches(
    {
      environmentId,
      cwd: shouldLoadBranches ? branchCwd : null,
      ...(repository === undefined ? {} : { repositoryTarget: repository.target }),
      // Substring search needs sanitized names to detect new-branch collisions; refs cannot contain ASCII
      // spaces.
      query: sanitizeNewRefName(trimmedBranchQuery),
    },
    messages,
  );
  const isSelectingWorktreeBase =
    effectiveEnvMode === "worktree" && !envLocked && !activeWorktreePath;
  const refs =
    isSelectingWorktreeBase && mainBranchOnly
      ? branchRefState.refs.filter((ref) =>
          isMainOrMasterBranch(ref.name, ref.isRemote ? ref.remoteName : undefined),
        )
      : branchRefState.refs;
  const branchByName = new Map(refs.map((refName) => [refName.name, refName] as const));
  const normalizedBranchQuery = trimmedBranchQuery.toLowerCase();
  const prReference = parsePullRequestReference(trimmedBranchQuery);
  const isWorktreeChangeBlockedForRef = (refName: VcsRef) =>
    activeProjectCwd !== null &&
    isWorktreeChangeBlocked({
      runtime: serverSession,
      currentWorktreePath: serverThread ? serverThread.worktreePath : activeWorktreePath,
      nextWorktreePath: isSelectingWorktreeBase
        ? null
        : resolveBranchSelectionTarget({
            activeProjectCwd,
            activeProjectCheckoutRoot,
            activeWorktreePath,
            refName,
          }).nextWorktreePath,
    });
  const checkoutPullRequestItemValue =
    canChangeThreadBranch && prReference && onCheckoutPullRequestRequest
      ? `__checkout_pull_request__:${prReference}`
      : null;
  const canCreateBranch =
    canChangeThreadBranch && !isSelectingWorktreeBase && trimmedBranchQuery.length > 0;
  const newRefName = sanitizeNewRefName(trimmedBranchQuery);
  const hasExactBranchMatch = branchByName.has(newRefName);
  const createBranchItemValue = canCreateBranch
    ? `__create_new_branch__:${trimmedBranchQuery}`
    : null;
  const pickerCreateBranchItemValue = hasExactBranchMatch ? null : createBranchItemValue;
  const branchPickerItems = [
    ...(checkoutPullRequestItemValue ? [checkoutPullRequestItemValue] : []),
    ...refs.map((refName) => refName.name),
    ...(pickerCreateBranchItemValue ? [pickerCreateBranchItemValue] : []),
  ];
  const filteredBranchPickerItems =
    normalizedBranchQuery.length === 0
      ? branchPickerItems
      : branchPickerItems.filter((itemValue) =>
          shouldIncludeBranchPickerItem({
            itemValue,
            normalizedQuery: normalizedBranchQuery,
            createBranchItemValue: pickerCreateBranchItemValue,
            checkoutPullRequestItemValue,
          }),
        );
  const hasNextPage =
    branchRefState.data?.nextCursor !== null && branchRefState.data?.nextCursor !== undefined;
  const isFetchingNextPage = branchRefState.isFetchingNextPage;
  const isInitialBranchesLoadPending = branchRefState.isPending && branchRefState.data === null;
  const currentGitBranch = branchStatusQuery.data?.isRepo
    ? branchStatusQuery.data.refName
    : (refs.find((refName) => refName.current)?.name ??
      localDefaultRefQuery.data?.refs.find((refName) => refName.current)?.name);
  const sourceControlPresentation = getSourceControlPresentation(
    branchStatusQuery.data?.sourceControlProvider,
  );
  const SourceControlIcon = sourceControlPresentation.Icon;
  const rememberedDefaultWorktreeBase =
    !threadStarted && effectiveEnvMode === "worktree" && !activeWorktreePath && !activeThreadBranch
      ? recallDefaultWorktreeBase(environmentId, branchCwd, mainBranchOnly)
      : undefined;
  const canonicalActiveBranch = resolveBranchToolbarValue({
    envMode: effectiveEnvMode,
    activeWorktreePath,
    activeThreadBranch,
    currentGitBranch,
    rememberedWorktreeBaseBranch: rememberedDefaultWorktreeBase?.branch,
  });
  const [branchHold, setBranchHold] = useState<BranchHold | null>(null);
  const branchHoldCurrent =
    branchHold !== null &&
    isBranchHoldCurrent(branchHold, {
      canonicalBranch: canonicalActiveBranch,
      environmentId,
      cwd: branchCwd,
    });
  if (branchHold !== null && !branchHoldCurrent) setBranchHold(null);
  const [resolvedActiveBranch, setOptimisticBranch] = useOptimistic(
    branchHoldCurrent ? branchHold.branch : canonicalActiveBranch,
    (_currentBranch: string | null, optimisticBranch: string | null) => optimisticBranch,
  );
  const listedActiveBranch =
    resolvedActiveBranch === null
      ? null
      : (branchByName.get(resolvedActiveBranch) ??
        localDefaultRefQuery.data?.refs.find((refName) => refName.name === resolvedActiveBranch) ??
        null);
  const recalledActiveBranchIsRemote = recallCheckoutRefIsRemote(
    environmentId,
    branchCwd,
    resolvedActiveBranch,
  );
  const needsRemoteBranchCheck =
    branchCwd !== null &&
    resolvedActiveBranch !== null &&
    listedActiveBranch === null &&
    !(shouldLoadBranches && branchRefState.isLoadingFirstPage) &&
    !(
      needsLocalDefaultLookup &&
      localDefaultRefQuery.isPending &&
      localDefaultRefQuery.data === null
    ) &&
    (recalledActiveBranchIsRemote === undefined ||
      (mainBranchOnly && resolvedActiveBranch.includes("/"))) &&
    effectiveEnvMode === "worktree" &&
    !activeWorktreePath &&
    startFromOrigin;
  const remoteCheckLocalOnly =
    resolvedActiveBranch !== null && (!mainBranchOnly || !resolvedActiveBranch.includes("/"));
  const activeBranchRefQuery = useEnvironmentQuery(
    needsRemoteBranchCheck
      ? vcsEnvironment.listRefs({
          environmentId,
          input: {
            cwd: branchCwd,
            query: resolvedActiveBranch,
            ...(remoteCheckLocalOnly ? { refKind: "local" as const } : {}),
            ...(repository === undefined ? {} : { repositoryTarget: repository.target }),
            limit: 10,
          },
        })
      : null,
  );
  const queriedActiveBranch = activeBranchRefQuery.data?.refs.find(
    (refName) => refName.name === resolvedActiveBranch,
  );
  const resolvedActiveBranchIsRemote =
    listedActiveBranch !== null
      ? listedActiveBranch.isRemote === true
      : queriedActiveBranch
        ? queriedActiveBranch.isRemote === true
        : recalledActiveBranchIsRemote !== undefined
          ? recalledActiveBranchIsRemote
          : null;
  const [isBranchActionPending, startBranchActionTransition] = useTransition();
  const totalBranchCount = branchRefState.data?.totalCount ?? 0;
  const branchStatusText = branchRefState.isLoadingFirstPage
    ? gt`Loading refs...`
    : isFetchingNextPage
      ? gt`Loading more refs...`
      : hasNextPage
        ? gt`${plural(
            { total: totalBranchCount },
            {
              one: part`Showing ${{ shown: refs.length }} of ${{ total: totalBranchCount }} refs`,
              other: part`Showing ${{ shown: refs.length }} of ${{ total: totalBranchCount }} refs`,
            },
          )}`
        : null;

  const copyBranchName = (branchName: string) => {
    void writeTextToClipboard(branchName, {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    }).then(undefined, (error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy branch name`,
          description: toBranchActionErrorMessage(error, messages),
        }),
      );
    });
  };

  const handleBranchContextMenu = (event: ReactMouseEvent, branchName: string | null) => {
    if (!branchName) return;
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    event.stopPropagation();
    const items: ContextMenuItem<"copy-branch-name">[] = [
      { id: "copy-branch-name", label: gt`Copy branch name`, icon: "copy" },
    ];
    void api.contextMenu
      .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
      .then((action) => {
        if (action === "copy-branch-name") copyBranchName(branchName);
      });
  };

  const runBranchAction = (action: () => Promise<void>) => {
    if (checkoutBusy) return;
    if (
      !readEnvironmentScope(environmentId, AuthSourceControlWriteScope) ||
      (hasServerThread && !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Action unavailable`,
          description: gt`This connection cannot change the thread's branch.`,
        }),
      );
      return;
    }
    startBranchActionTransition(async () => {
      await action();
      branchRefState.refresh();
    });
  };

  const bindThreadCheckout = async (
    cwd: string,
    branch: string | null,
    worktreePath: string | null,
  ) => {
    if (!serverThread) {
      const applied = setThreadBranch(branch, worktreePath);
      if (applied) setOptimisticBranch(branch);
      return applied === true;
    }
    const result = await bindWorkspaceCheckout({
      environmentId,
      input: {
        threadId: serverThread.id,
        cwd,
        expectedWorktreePath: serverThread.worktreePath,
        expectedWorkspaceRevisionId: repository?.target.workspaceRevisionId ?? null,
        ...(repository === undefined ? {} : { resourceId: repository.target.resourceId }),
      },
    });
    if (result._tag === "Success") {
      setOptimisticBranch(result.value.branch);
      onActiveThreadBranchOverrideChange?.(result.value.branch);
      return true;
    }
    return false;
  };

  const latestSelectionRef = useRef<symbol | null>(null);
  const beginBranchPick = () => {
    const token = Symbol();
    latestSelectionRef.current = token;
    if (hasServerThread) return () => latestSelectionRef.current === token;
    const store = useComposerDraftStore.getState();
    const target = draftId ?? threadRef;
    const targetId = draftId ?? store.getDraftIdByRef(threadRef);
    if (!targetId) return () => latestSelectionRef.current === token;
    latestDraftPicks.get(targetId)?.stop();
    // Watches the draft for the pick's own lifetime, not the selector's: closing Thread Details
    // must not drop a checkout that lands later, but any workspace change in between must.
    let previous = store.getDraftThread(target);
    const stop = useComposerDraftStore.subscribe((state) => {
      const current = state.getDraftThread(target);
      if (
        current?.environmentId !== previous?.environmentId ||
        current?.projectId !== previous?.projectId ||
        current?.envMode !== previous?.envMode ||
        current?.worktreePath !== previous?.worktreePath ||
        current?.promotedTo !== previous?.promotedTo
      ) {
        stop();
        if (latestDraftPicks.get(targetId)?.token === token) latestDraftPicks.delete(targetId);
      }
      previous = current;
    });
    latestDraftPicks.set(targetId, { token, stop });
    return () => latestDraftPicks.get(targetId)?.token === token;
  };

  // The picker's list, and the server's coalesced ref listing, can predate a checkout an agent
  // ran itself. Only the claimed worktree's live HEAD confirms the claim; an unconfirmed one
  // falls back to a real checkout, which Git refuses if the branch is checked out elsewhere.
  const readSelectedRef = async (worktreePath: string, listedRef: VcsRef): Promise<VcsRef> => {
    const result = await readRefs({
      environmentId,
      input: { cwd: worktreePath, query: listedRef.name, refKind: "local", limit: 1 },
    });
    return resolveConfirmedSelectedRef(listedRef, result._tag === "Success" ? result.value : null);
  };

  const selectBranch = async (listedRef: VcsRef) => {
    if (!canUpdateThreadBranch || !branchCwd || !activeProjectCwd || isBranchActionPending) return;
    const isCurrentPick = beginBranchPick();
    const projectCheckoutRoot = activeProjectCheckoutRoot;
    const projectRefName = projectStatusQuery.data?.refName ?? null;

    let latest = readLatestThreadState();
    if (isSelectingWorktreeBase) {
      if (latest.worktreePath) return;
      setThreadBranch(listedRef.name, null, false, undefined, listedRef.isRemote === true);
      handleOpenChange(false);
      onComposerFocusRequest?.();
      return;
    }

    handleOpenChange(false);
    onComposerFocusRequest?.();

    const refName = listedRef.worktreePath
      ? await readSelectedRef(listedRef.worktreePath, listedRef)
      : listedRef;
    // A later pick made while this one was confirming its worktree wins.
    if (!isCurrentPick()) return;
    latest = readLatestThreadState();
    const selectionTarget = resolveBranchSelectionTarget({
      activeProjectCwd,
      activeProjectCheckoutRoot: projectCheckoutRoot,
      activeWorktreePath: latest.worktreePath,
      refName,
    });

    if (
      isWorktreeChangeBlocked({
        runtime: latest.runtime,
        currentWorktreePath: latest.worktreePath,
        nextWorktreePath: selectionTarget.nextWorktreePath,
      })
    )
      return;

    if (
      selectionTarget.reuseExistingWorktree &&
      !(selectionTarget.staysInActiveCheckout && canWriteSourceControl)
    ) {
      runBranchAction(async () => {
        if (!hasServerThread && !isCurrentPick()) return;
        await bindThreadCheckout(
          selectionTarget.checkoutCwd,
          refName.name,
          selectionTarget.nextWorktreePath,
        );
      });
      return;
    }

    const selectedBranchName = refName.isRemote
      ? deriveLocalBranchNameFromRemoteRef(refName.name, refName.remoteName)
      : refName.name;

    runBranchAction(async () => {
      const previousBranch = resolvedActiveBranch;
      setOptimisticBranch(selectedBranchName);
      const checkoutKey = pickerCheckoutKey(environmentId, selectionTarget.checkoutCwd);
      pickerCheckouts.set(checkoutKey, null);
      const checkoutResult = await switchRef({
        environmentId,
        input: {
          cwd: repository?.cwd ?? selectionTarget.checkoutCwd,
          ...(repository === undefined ? {} : { repositoryTarget: repository.target }),
          refName: refName.name,
        },
      });
      if (checkoutResult._tag === "Success") {
        const nextBranchName = refName.isRemote
          ? (checkoutResult.value.refName ?? selectedBranchName)
          : selectedBranchName;
        pickerCheckouts.set(checkoutKey, nextBranchName);
        const applied =
          (hasServerThread || isCurrentPick()) &&
          (await bindThreadCheckout(
            repository?.cwd ?? selectionTarget.checkoutCwd,
            nextBranchName,
            selectionTarget.nextWorktreePath,
          ));
        if (applied)
          setBranchHold({
            branch: nextBranchName,
            environmentId,
            checkouts: [
              { cwd: branchCwd, replaces: canonicalActiveBranch },
              ...(selectionTarget.checkoutCwd !== branchCwd
                ? [
                    {
                      cwd: selectionTarget.checkoutCwd,
                      replaces: projectRefName,
                    },
                  ]
                : []),
            ],
          });
        setOptimisticBranch(applied ? nextBranchName : previousBranch);
        return;
      }
      pickerCheckouts.delete(checkoutKey);
      setOptimisticBranch(previousBranch);
      if (!isAtomCommandInterrupted(checkoutResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to switch ref.`,
            description: toBranchActionErrorMessage(
              squashAtomCommandFailure(checkoutResult),
              messages,
            ),
          }),
        );
      }
    });
  };

  const createRef = (rawName: string) => {
    if (!canChangeThreadBranch) return;
    const name = sanitizeNewRefName(rawName);
    if (!branchCwd || !name || isBranchActionPending) return;
    const isCurrentPick = beginBranchPick();

    handleOpenChange(false);
    onComposerFocusRequest?.();

    runBranchAction(async () => {
      const previousBranch = resolvedActiveBranch;
      setOptimisticBranch(name);
      const checkoutKey = pickerCheckoutKey(environmentId, branchCwd);
      pickerCheckouts.set(checkoutKey, null);
      const createBranchResult = await createRefMutation({
        environmentId,
        input: {
          cwd: branchCwd,
          ...(repository === undefined ? {} : { repositoryTarget: repository.target }),
          refName: name,
          switchRef: true,
        },
      });
      if (createBranchResult._tag === "Success") {
        const nextBranchName = createBranchResult.value.refName;
        pickerCheckouts.set(checkoutKey, nextBranchName);
        const applied =
          (hasServerThread || isCurrentPick()) &&
          (await bindThreadCheckout(branchCwd, nextBranchName, activeWorktreePath));
        if (applied)
          setBranchHold({
            branch: nextBranchName,
            environmentId,
            checkouts: [{ cwd: branchCwd, replaces: canonicalActiveBranch }],
          });
        setOptimisticBranch(applied ? nextBranchName : previousBranch);
        return;
      }
      pickerCheckouts.delete(checkoutKey);
      setOptimisticBranch(previousBranch);
      if (!isAtomCommandInterrupted(createBranchResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to create and switch ref.`,
            description: toBranchActionErrorMessage(
              squashAtomCommandFailure(createBranchResult),
              messages,
            ),
          }),
        );
      }
    });
  };

  const resolvedFullBaseBranchName = isInitialBranchesLoadPending
    ? null
    : (resolveDefaultWorktreeBaseBranch(refs) ??
      (isSelectingWorktreeBase && mainBranchOnly ? (refs[0]?.name ?? null) : null));
  const worktreeBaseBranchCandidateRef =
    localDefaultResolution?.status === "resolved"
      ? localDefaultResolution.ref
      : resolvedFullBaseBranchName === null
        ? null
        : (branchByName.get(resolvedFullBaseBranchName) ?? null);
  const worktreeBaseBranchCandidate = worktreeBaseBranchCandidateRef?.name ?? null;
  const liveActiveBranchRef = listedActiveBranch ?? queriedActiveBranch ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records resolved checkout ref metadata in session memory so newly opened drafts render their base branch without flashing
  useEffect(() => {
    if (branchCwd === null) return;
    if (worktreeBaseBranchCandidateRef !== null) {
      rememberDefaultWorktreeBase(environmentId, branchCwd, mainBranchOnly, {
        branch: worktreeBaseBranchCandidateRef.name,
        isRemote: worktreeBaseBranchCandidateRef.isRemote === true,
      });
    }
    if (liveActiveBranchRef !== null) {
      rememberCheckoutRefIsRemote(
        environmentId,
        branchCwd,
        liveActiveBranchRef.name,
        liveActiveBranchRef.isRemote === true,
      );
    }
  }, [
    branchCwd,
    environmentId,
    liveActiveBranchRef,
    mainBranchOnly,
    worktreeBaseBranchCandidateRef,
  ]);

  const projectCloneDone = useProjectClone(activeProjectRef)?.phase === "done";
  const refreshStaleRefs = useEffectEvent(() => {
    if (branchCwd === null || (!shouldLoadBranches && !needsLocalDefaultLookup)) return;
    void refreshLocalStatusForPicker({
      environmentId,
      input: { cwd: branchCwd },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refs listed while the project was cloning are empty; reload them past the server's snapshot when the clone finishes
  useEffect(() => {
    if (projectCloneDone) refreshStaleRefs();
  }, [projectCloneDone]);
  const activeWorktreeBaseAllowed =
    !mainBranchOnly ||
    (activeThreadBranch !== null &&
      isMainOrMasterBranch(
        activeThreadBranch,
        listedActiveBranch?.remoteName ?? queriedActiveBranch?.remoteName,
      ));
  // A checkout made outside T3 Code, such as a clone finishing, leaves refs listed before it.
  const statusBranch = branchStatusQuery.data?.refName ?? null;
  const refreshRefsMissingStatusBranch = useEffectEvent((branch: string | null) => {
    if (branch === null || branchCwd === null) return;
    // Kept until the checkout reports another branch, so every selector on it skips the refresh.
    const checkoutKey = pickerCheckoutKey(environmentId, branchCwd);
    if (pickerCheckouts.has(checkoutKey)) {
      const pickerBranch = pickerCheckouts.get(checkoutKey);
      if (pickerBranch === null || pickerBranch === branch) return;
      pickerCheckouts.delete(checkoutKey);
    }
    if (shouldLoadBranches) {
      if (isInitialBranchesLoadPending) return;
      if (branchByName.get(branch)?.current !== true) refreshStaleRefs();
      return;
    }
    if (needsLocalDefaultLookup && localDefaultRefQuery.data !== null) {
      if (
        localDefaultRefQuery.data.refs.find((refName) => refName.name === branch)?.current !== true
      ) {
        refreshStaleRefs();
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads refs from the server once per branch live status reports that they do not list as checked out
  useEffect(() => {
    refreshRefsMissingStatusBranch(statusBranch);
  }, [statusBranch]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a default base branch to the server thread or draft once branches load for a new worktree thread
  useEffect(() => {
    if (
      threadStarted ||
      effectiveEnvMode !== "worktree" ||
      activeWorktreePath ||
      shouldPreserveWorktreeBaseBranch({
        branch: activeThreadBranch,
        allowed: activeWorktreeBaseAllowed,
        lookupPending: activeBranchRefQuery.isPending,
        lookupHasData: activeBranchRefQuery.data !== null,
      }) ||
      !worktreeBaseBranchCandidate
    ) {
      return;
    }
    setThreadBranch(worktreeBaseBranchCandidate, null, true);
  }, [
    activeThreadBranch,
    activeWorktreeBaseAllowed,
    activeBranchRefQuery.isPending,
    activeBranchRefQuery.data,
    activeWorktreePath,
    effectiveEnvMode,
    setThreadBranch,
    threadStarted,
    worktreeBaseBranchCandidate,
  ]);

  const handleOpenChange = (open: boolean) => {
    setIsBranchMenuOpen(open);
    if (open && !isBranchMenuOpen && branchCwd !== null) {
      void refreshLocalStatusForPicker({
        environmentId,
        input: { cwd: branchCwd },
      });
    }
    if (!open) {
      setBranchQuery("");
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      open: () => {
        if (isBranchActionPending || isBranchMenuOpen) return;
        closeOpenPopups();
        handleOpenChange(true);
      },
    }),
    [handleOpenChange, isBranchActionPending, isBranchMenuOpen],
  );

  const triggerLabel = resolveBranchTriggerLabel(
    {
      activeWorktreePath,
      effectiveEnvMode,
      resolvedActiveBranch,
      resolvedActiveBranchIsRemote,
      startFromOrigin,
    },
    t,
  );

  const branchPrBranch = resolveBranchToolbarPrBranch({
    activeThreadBranch,
    resolvedActiveBranch,
  });
  const branchPr =
    branchPrBranch !== null &&
    branchStatusQuery.data?.refName === branchPrBranch &&
    branchStatusQuery.data.pr !== null &&
    !isThreadPullRequestDismissed(serverThread?.pullRequests ?? [], branchStatusQuery.data.pr.url)
      ? branchStatusQuery.data.pr
      : null;
  const repositoryLink = branchPr?.url
    ? sourceControlClients.parseChangeRequestUrl(branchPr.url)?.link
    : undefined;
  const repositoryLinks =
    repository === undefined
      ? (serverThread?.pullRequests ?? [])
      : (serverThread?.pullRequests ?? []).filter(
          (link) =>
            repositoryLink !== undefined &&
            link.host === repositoryLink.host &&
            link.repository === repositoryLink.repository,
        );
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(environmentId);
  const linkedStatus = useLinkedThreadPullRequest(
    environmentId,
    repository === undefined ? serverThread?.linkedPullRequest : undefined,
    true,
    repository === undefined ? serverThread?.pullRequests : undefined,
    repository === undefined ? serverThread?.branchPullRequest : undefined,
    serverThread?.projectId,
  );
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(repositoryLinks)
    : null;
  const prBadge = useSharedThreadPullRequestBadge(
    environmentId,
    serverThread?.projectId,
    supportsMultiplePullRequests ? repositoryLinks : undefined,
  );
  const displayedPr = linkedStatus?.pr ?? (currentLinkedPr === null ? branchPr : null);
  const displayedPrStatus = prStatusIndicator(
    displayedPr,
    linkedStatus?.sourceControlProvider ?? branchStatusQuery.data?.sourceControlProvider,
    messages,
  );
  const prNumber = currentLinkedPr?.number ?? displayedPr?.number;
  const prUrl = currentLinkedPr?.url ?? displayedPr?.url;
  const openPrLink = useOpenPrLink(threadRef);
  const linkedIssues = serverThread?.issues ?? [];

  function selectPickerItem(itemValue: string) {
    if (itemValue === checkoutPullRequestItemValue && prReference && onCheckoutPullRequestRequest) {
      beginBranchPick();
      handleOpenChange(false);
      onCheckoutPullRequestRequest(prReference);
    } else if (itemValue === createBranchItemValue) {
      createRef(trimmedBranchQuery);
    } else {
      const refName = branchByName.get(itemValue);
      if (refName) void selectBranch(refName);
    }
  }

  function renderPickerItem(itemValue: string, index: number) {
    if (checkoutPullRequestItemValue && itemValue === checkoutPullRequestItemValue) {
      return (
        <ComboboxItem
          hideIndicator
          key={itemValue}
          index={index}
          value={itemValue}
          onClick={() => selectPickerItem(itemValue)}
        >
          <PickerRowContent
            className="my-1"
            icon={<SourceControlIcon className="size-3.5 shrink-0 text-muted-foreground" />}
            title={
              <span className="truncate font-medium">
                {gt`Checkout ${select(
                  { term: changeRequestTermKind(sourceControlPresentation.terminology) },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )}`}
              </span>
            }
            description={
              <span data-privacy="title" className="truncate text-muted-foreground text-xs">
                {prReference}
              </span>
            }
          />
        </ComboboxItem>
      );
    }
    if (createBranchItemValue && itemValue === createBranchItemValue) {
      return (
        <ComboboxItem
          hideIndicator
          key={itemValue}
          index={index}
          value={itemValue}
          onClick={() => selectPickerItem(itemValue)}
        >
          <span className="truncate">{t('Create new ref "{name}"', { name: newRefName })}</span>
        </ComboboxItem>
      );
    }

    const refName = branchByName.get(itemValue);
    if (!refName) return null;

    return (
      <BranchPickerRefItem
        branch={refName}
        projectCwd={activeProjectCwd}
        index={index}
        value={itemValue}
        disabled={
          !canUpdateThreadBranch ||
          (!canWriteSourceControl &&
            !isSelectingWorktreeBase &&
            (!activeProjectCwd ||
              !resolveBranchSelectionTarget({
                activeProjectCwd,
                activeProjectCheckoutRoot,
                activeWorktreePath,
                refName,
              }).reuseExistingWorktree)) ||
          isWorktreeChangeBlockedForRef(refName)
        }
        onClick={() => selectPickerItem(itemValue)}
        onContextMenu={(event) => handleBranchContextMenu(event, itemValue)}
      />
    );
  }

  const branchTrigger = (
    <span
      className={cn(
        "flex min-w-0 rounded-lg",
        displayMode === "panel" && panelActions && "flex-1",
        displayMode === "panel" &&
          issueAssociation?.target?.environmentId === environmentId &&
          issueAssociation.target.cwd === branchCwd &&
          issueAssociation.target.branch === resolvedActiveBranch &&
          "bg-primary/10 ring-1 ring-primary",
      )}
      onMouseDownCapture={(event) => {
        if (event.button !== 0 || event.ctrlKey) {
          event.stopPropagation();
        }
      }}
      onContextMenu={(event) => handleBranchContextMenu(event, resolvedActiveBranch)}
    >
      <ComboboxTrigger
        render={
          displayMode === "panel" ? (
            <ThreadDetailsControl part="row" />
          ) : (
            <ComposerControl size="xs" />
          )
        }
        className={cn("min-w-0 max-w-full active:scale-100", displayMode !== "panel" && "shrink")}
        disabled={isBranchActionPending}
        // NVDA browse mode re-reads a combobox when its attributes change, not when its text does.
        aria-label={t("Branch: {branch}", { branch: triggerLabel })}
      >
        <GitBranchIcon
          className={cn(
            "size-3 shrink-0",
            displayMode === "panel" && THREAD_DETAILS_PANEL_ICON_CLASS,
          )}
        />
        <ComposerContextLabel displayMode={displayMode}>
          <MiddleTruncate
            data-privacy={isSensitiveBranchName(resolvedActiveBranch) ? "title" : undefined}
            value={triggerLabel}
            variant="cap-aligned"
            className="w-full"
            aria-hidden
          />
        </ComposerContextLabel>
      </ComboboxTrigger>
    </span>
  );

  return (
    <BranchPicker
      items={branchPickerItems}
      filteredItems={filteredBranchPickerItems}
      open={isBranchMenuOpen}
      onOpenChange={handleOpenChange}
      onSelectItem={selectPickerItem}
      value={resolvedActiveBranch}
      query={branchQuery}
      onQueryChange={setBranchQuery}
      hasNextPage={hasNextPage}
      isFetchingNextPage={isFetchingNextPage}
      onLoadNext={branchRefState.loadNext}
      statusText={branchStatusText}
      isLoadingRefs={branchRefState.isLoadingFirstPage}
      notice={
        refs.some((refName) => isWorktreeChangeBlockedForRef(refName))
          ? messages(WORKTREE_CHANGE_BLOCKED_MESSAGE)
          : null
      }
      renderItem={renderPickerItem}
      getItemType={(item) =>
        item === checkoutPullRequestItemValue
          ? "checkout-pull-request"
          : item === createBranchItemValue
            ? "create-branch"
            : "branch"
      }
      originControl={
        isSelectingWorktreeBase
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{
        align: displayMode === "panel" ? "start" : "end",
        side: displayMode === "panel" ? "bottom" : "top",
        className:
          displayMode === "panel"
            ? "flex w-(--thread-details-panel-menu-width) max-w-(--available-width) flex-col"
            : "flex w-80 max-w-(--available-width) flex-col",
        ...(displayMode === "toolbar" ? composerFloatingLayerProps : {}),
      }}
    >
      <div
        className={cn(
          "flex min-w-0",
          displayMode === "panel" ? "w-full flex-col items-stretch" : "items-center gap-1",
          className,
        )}
      >
        {displayMode !== "panel" ? (
          <ThreadPullRequestBadgeControl
            render={<ComposerControl size="xs" />}
            badge={prBadge}
            environmentId={environmentId}
            projectId={serverThread?.projectId ?? null}
            pullRequests={repositoryLinks}
            number={prNumber}
            url={prUrl}
            status={displayedPrStatus}
            onOpenList={() => useRightPanelStore.getState().open(threadRef, "pull-requests")}
            onOpenPullRequest={(event, targetUrl = prUrl) => {
              if (targetUrl) openPrLink(event, targetUrl);
            }}
          />
        ) : null}
        {displayMode !== "panel" && linkedIssues.length > 0 ? (
          <ThreadLinkedIssueBadgeControl
            render={<ComposerControl size="xs" className="min-w-0 max-w-28 shrink" />}
            environmentId={environmentId}
            threadRef={threadRef}
            issues={linkedIssues}
            onOpenList={() => useRightPanelStore.getState().open(threadRef, "pull-requests")}
          />
        ) : null}
        {displayMode === "panel" && panelActions ? (
          <div className="flex min-w-0 items-center">
            {branchTrigger}
            <div className={THREAD_DETAILS_PANEL_INLINE_ACTIONS_CLASS}>{panelActions}</div>
          </div>
        ) : (
          branchTrigger
        )}
        {displayMode === "panel" && prNumber !== undefined && prUrl !== undefined ? (
          <ThreadDetailsPrRows
            threadRef={threadRef}
            links={repositoryLinks}
            currentLink={currentLinkedPr}
            onOpenLink={openPrLink}
            environmentId={environmentId}
            pr={displayedPr}
            number={prNumber}
            reference={currentLinkedPr}
            status={displayedPrStatus}
            project={activeProject}
            label={`#${prNumber}${displayedPr?.title.trim() ? `: ${displayedPr.title}` : ""}`}
            onOpen={(event) => openPrLink(event, prUrl)}
            onActed={() => branchStatusQuery.refresh()}
          />
        ) : null}
        {displayMode === "panel" && !requestedRepository ? (
          <ThreadDetailsThreadIssueRows threadRef={threadRef} />
        ) : null}
      </div>
    </BranchPicker>
  );
}
