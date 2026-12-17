import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { contextMenuSourceOf } from "../contextMenuSource";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useRightPanelStore } from "../rightPanelStore";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  trimAsciiWhitespace,
  WorktreeName,
  type ContextMenuItem,
  type EnvironmentId,
  type VcsRef,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var, plural, part, select } from "gt-react";
import { GitBranchIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useOptimistic,
  useRef,
  useState,
  useTransition,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from "react";

import {
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
} from "../composerDraftStore";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { readLocalApi } from "../localApi";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import { usePaginatedBranches } from "../state/queries";
import { useProjectClone } from "../state/projectClones";
import { readThreadShell, useProject, useQuietThreadShell } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { threadEnvironment, useBranchPullRequestLinkedElsewhere } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { cn } from "../lib/utils";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./chat/threadDetailsPanelStyles";
import { ThreadDetailsThreadPrRows } from "./chat/ThreadDetailsPrRows";
import { ThreadDetailsThreadIssueRows } from "./chat/ThreadDetailsIssueRows";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { getSourceControlPresentation } from "../sourceControlPresentation";
import { changeRequestTermKind } from "./pullRequest/changeRequestTerm";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  type BranchHold,
  buildBranchPickerItems,
  deriveLocalBranchNameFromRemoteRef,
  isBranchHoldCurrent,
  isWorktreeChangeBlocked,
  resolveBranchTriggerLabel,
  resolveBranchToolbarPrBranch,
  resolveBranchSelectionTarget,
  resolveBranchToolbarValue,
  resolveConfirmedSelectedRef,
  resolveDefaultWorktreeBaseBranch,
  resolveDraftEnvModeAfterBranchChange,
  resolveEffectiveEnvMode,
  resolveEnvironmentSelectionAfterBranchChange,
  resolveNewRefBase,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
  toBranchActionErrorMessage,
} from "./BranchToolbar.logic";
import {
  ThreadLinkedIssueBadgeControl,
  ThreadPullRequestBadgeControl,
  resolveDisplayedThreadPr,
  useThreadDisplayedPullRequest,
} from "./ThreadStatusIndicators";

import { ComboboxItem, ComboboxTrigger } from "./ui/combobox";
import { Button } from "./ui/button";
import { ComposerControl } from "./chat/ComposerControl";
import { MiddleTruncate } from "./ui/middle-truncate";
import { closeOpenPopups } from "./ui/open-popups";
import { PickerRowContent } from "./ui/picker-row-content";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import { DraftInput } from "./ui/draft-input";
import { stackedThreadToast, toastManager } from "./ui/toast";

export interface BranchToolbarBranchSelectorHandle {
  open: () => void;
}

interface BranchToolbarBranchSelectorProps {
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
  composerTarget?: ComposerThreadTarget | undefined;
}

const WORKTREE_CHANGE_BLOCKED_MESSAGE = msg("Stop the current turn to switch worktrees.");

// Both branch pickers for a draft share the latest selection.
const latestDraftPicks = new Map<DraftId, { token: symbol; stop: () => void }>();

// Picker checkouts by environment and checkout: null while in flight, then the branch it landed
// on. Shared because a draft thread mounts two selectors on one checkout, and the switch's own
// settle reloads refs for both.
const pickerCheckouts = new Map<string, string | null>();
const pickerCheckoutKey = (environmentId: string, cwd: string) => `${environmentId}\u0000${cwd}`;

const isWorktreeName = Schema.is(WorktreeName);

export function BranchToolbarBranchSelector({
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
  composerTarget,
}: BranchToolbarBranchSelectorProps) {
  const gt = useGT();
  const messages = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const worktreeNameInputId = useId();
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

  const activeThreadId = serverThread?.id ?? (draftThread ? threadId : undefined);
  const activeThreadBranch =
    activeThreadBranchOverride !== undefined
      ? activeThreadBranchOverride
      : (serverThread?.branch ?? draftThread?.branch ?? null);
  const activeWorktreePath = forceNewWorktree
    ? null
    : serverThread
      ? serverThread.worktreePath
      : (draftThread?.worktreePath ?? null);
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const branchCwd = activeWorktreePath ?? activeProjectCwd;
  const hasServerThread = serverThread !== null;
  const canUpdateThreadBranch = !hasServerThread || canOperateThread;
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
    return true;
  };

  const [isBranchMenuOpen, setIsBranchMenuOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  // The server sets started threads' branches; defaulting here would detach the agent from its worktree.
  const threadStarted = serverSession !== null;
  const needsDefaultWorktreeBaseBranch =
    !threadStarted && effectiveEnvMode === "worktree" && !activeWorktreePath && !activeThreadBranch;
  const shouldLoadBranches = isBranchMenuOpen || needsDefaultWorktreeBaseBranch;
  const [pendingNewRefName, setPendingNewRefName] = useState<string | null>(null);
  const [selectedNewRefBase, setSelectedNewRefBase] = useState<string | null>(null);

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
      // Substring search needs sanitized names to detect new-branch collisions; refs cannot contain ASCII
      // spaces.
      query: sanitizeNewRefName(trimmedBranchQuery),
    },
    messages,
  );
  const refs = branchRefState.refs;
  const branchByName = new Map(refs.map((refName) => [refName.name, refName] as const));
  const normalizedBranchQuery = trimmedBranchQuery.toLowerCase();
  const prReference = parsePullRequestReference(trimmedBranchQuery);
  const isSelectingWorktreeBase =
    effectiveEnvMode === "worktree" && !envLocked && !activeWorktreePath;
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
  const worktreeBranch = draftThread?.worktreeBranch ?? null;
  const worktreeName = draftThread?.worktreeName ?? null;
  const checkoutPullRequestItemValue =
    pendingNewRefName === null &&
    canChangeThreadBranch &&
    prReference &&
    onCheckoutPullRequestRequest
      ? `__checkout_pull_request__:${prReference}`
      : null;
  const canCreateBranch =
    pendingNewRefName === null &&
    canChangeThreadBranch &&
    (!isSelectingWorktreeBase || draftThread !== null) &&
    trimmedBranchQuery.length > 0;
  // The ref is created under its sanitized name, so the collision check has to
  // use that name too. Matching on the raw query would offer to create a ref
  // that already exists whenever sanitizing changes the name.
  const newRefName = sanitizeNewRefName(trimmedBranchQuery);
  const hasExactBranchMatch = branchByName.has(newRefName);
  const createBranchItemValue = canCreateBranch
    ? `__create_new_branch__:${trimmedBranchQuery}`
    : null;
  const pickerCreateBranchItemValue = hasExactBranchMatch ? null : createBranchItemValue;
  const branchPickerItems = buildBranchPickerItems({
    branchNames: refs.map((ref) => ref.name),
    checkoutPullRequestItemValue,
    createBranchItemValue,
    hasExactBranchMatch,
  });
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
    : refs.find((refName) => refName.current)?.name;
  // Keep the default independent of the search used to choose a different base.
  const newRefDefaultsQuery = useEnvironmentQuery(
    pendingNewRefName !== null && branchCwd !== null
      ? vcsEnvironment.listRefs({ environmentId, input: { cwd: branchCwd, limit: 100 } })
      : null,
  );
  const newRefBase =
    selectedNewRefBase ??
    (newRefDefaultsQuery.data
      ? resolveNewRefBase(newRefDefaultsQuery.data.refs, currentGitBranch ?? null)
      : null);
  const sourceControlPresentation = getSourceControlPresentation(
    branchStatusQuery.data?.sourceControlProvider,
  );
  const SourceControlIcon = sourceControlPresentation.Icon;
  const canonicalActiveBranch = resolveBranchToolbarValue({
    envMode: effectiveEnvMode,
    activeWorktreePath,
    activeThreadBranch,
    currentGitBranch,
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
    resolvedActiveBranch === null ? null : (branchByName.get(resolvedActiveBranch) ?? null);
  const needsRemoteBranchCheck =
    branchCwd !== null &&
    resolvedActiveBranch !== null &&
    listedActiveBranch === null &&
    effectiveEnvMode === "worktree" &&
    !activeWorktreePath &&
    startFromOrigin;
  const activeBranchRefQuery = useEnvironmentQuery(
    needsRemoteBranchCheck
      ? vcsEnvironment.listRefs({
          environmentId,
          input: {
            cwd: branchCwd,
            query: resolvedActiveBranch,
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
        : null;
  const resolvedActiveBranchRef = listedActiveBranch ?? queriedActiveBranch ?? null;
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
      setThreadBranch(refName.name, selectionTarget.nextWorktreePath);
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
          cwd: selectionTarget.checkoutCwd,
          refName: refName.name,
        },
      });
      if (checkoutResult._tag === "Success") {
        const nextBranchName = refName.isRemote
          ? (checkoutResult.value.refName ?? selectedBranchName)
          : selectedBranchName;
        pickerCheckouts.set(checkoutKey, nextBranchName);
        const movesCheckout = selectionTarget.checkoutCwd !== branchCwd;
        let hold: BranchHold | null = null;
        const applied =
          (hasServerThread || isCurrentPick()) &&
          setThreadBranch(
            nextBranchName,
            selectionTarget.nextWorktreePath,
            false,
            // A failed move leaves the thread in its old checkout, which never had the new branch.
            movesCheckout
              ? () => setBranchHold((current) => (current === hold ? null : current))
              : undefined,
          );
        if (applied) {
          hold = {
            branch: nextBranchName,
            environmentId,
            // The thread keeps its old checkout until the metadata update moves it to the new one.
            checkouts: [
              { cwd: branchCwd, replaces: canonicalActiveBranch },
              ...(movesCheckout
                ? [
                    {
                      cwd: selectionTarget.checkoutCwd,
                      replaces: projectRefName,
                    },
                  ]
                : []),
            ],
          };
          setBranchHold(hold);
        }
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

  const createRef = (rawName: string, baseRefName: string) => {
    if (!canChangeThreadBranch) return;
    const name = sanitizeNewRefName(rawName);
    if (!branchCwd || !name || isBranchActionPending) return;
    const isCurrentPick = beginBranchPick();

    if (isSelectingWorktreeBase && draftThread) {
      setThreadBranch(baseRefName, null);
      setDraftThreadContext(draftId ?? threadRef, { worktreeBranch: name });
      setPendingNewRefName(null);
      setSelectedNewRefBase(null);
      setBranchQuery("");
      return;
    }

    setIsBranchMenuOpen(false);
    setPendingNewRefName(null);
    setSelectedNewRefBase(null);
    setBranchQuery("");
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
          refName: name,
          baseRefName,
          switchRef: true,
        },
      });
      if (createBranchResult._tag === "Success") {
        const nextBranchName = createBranchResult.value.refName;
        pickerCheckouts.set(checkoutKey, nextBranchName);
        const applied =
          (hasServerThread || isCurrentPick()) &&
          setThreadBranch(nextBranchName, activeWorktreePath);
        if (applied) {
          setBranchHold({
            branch: nextBranchName,
            environmentId,
            checkouts: [{ cwd: branchCwd, replaces: canonicalActiveBranch }],
          });
        }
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

  const worktreeBaseBranchCandidate = isInitialBranchesLoadPending
    ? null
    : resolveDefaultWorktreeBaseBranch(refs);

  const projectCloneDone = useProjectClone(activeProjectRef)?.phase === "done";
  const refreshStaleRefs = useEffectEvent(() => {
    if (branchCwd === null || !shouldLoadBranches) return;
    void refreshLocalStatusForPicker({
      environmentId,
      input: { cwd: branchCwd },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refs listed while the project was cloning are empty; reload them past the server's snapshot when the clone finishes
  useEffect(() => {
    if (projectCloneDone) refreshStaleRefs();
  }, [projectCloneDone]);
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
    if (!shouldLoadBranches || isInitialBranchesLoadPending) return;
    if (branchByName.get(branch)?.current !== true) refreshStaleRefs();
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
      activeThreadBranch ||
      !worktreeBaseBranchCandidate
    ) {
      return;
    }
    setThreadBranch(worktreeBaseBranchCandidate, null, true);
  }, [
    activeThreadBranch,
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
      setPendingNewRefName(null);
      setSelectedNewRefBase(null);
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      open: () => {
        if (isInitialBranchesLoadPending || isBranchActionPending || isBranchMenuOpen) return;
        closeOpenPopups();
        handleOpenChange(true);
      },
    }),
    [handleOpenChange, isBranchActionPending, isBranchMenuOpen, isInitialBranchesLoadPending],
  );

  const triggerLabel = resolveBranchTriggerLabel(
    {
      activeWorktreePath,
      effectiveEnvMode,
      resolvedActiveBranch,
      resolvedActiveBranchIsRemote,
      startFromOrigin,
      worktreeBranch,
      reuseSelectedBranch:
        isSelectingWorktreeBase &&
        !startFromOrigin &&
        !worktreeBranch &&
        resolvedActiveBranchRef?.isRemote === false &&
        resolvedActiveBranchRef.worktreePath === null,
    },
    messages,
  );

  const branchPrBranch = resolveBranchToolbarPrBranch({
    activeThreadBranch,
    resolvedActiveBranch,
  });
  const detectedBranchPr = resolveDisplayedThreadPr({
    threadBranch: branchPrBranch,
    gitStatus: branchStatusQuery.data,
    pullRequests: serverThread?.pullRequests,
  });
  const branchPr = useBranchPullRequestLinkedElsewhere(
    environmentId,
    serverThread ??
      (draftThread
        ? { projectId: draftThread.projectId, worktreePath: activeWorktreePath, pullRequests: [] }
        : null),
    detectedBranchPr,
  )
    ? null
    : detectedBranchPr;
  const {
    badge: prBadge,
    number: prNumber,
    url: prUrl,
    status: prStatus,
  } = useThreadDisplayedPullRequest(
    environmentId,
    serverThread,
    branchPr,
    branchStatusQuery.data?.sourceControlProvider,
  );
  const openPrLink = useOpenPrLink(threadRef);
  const linkedIssues = serverThread?.issues ?? [];

  function selectPickerItem(itemValue: string) {
    if (itemValue === checkoutPullRequestItemValue && prReference && onCheckoutPullRequestRequest) {
      beginBranchPick();
      handleOpenChange(false);
      onCheckoutPullRequestRequest(prReference);
    } else if (itemValue === createBranchItemValue) {
      setPendingNewRefName(sanitizeNewRefName(trimmedBranchQuery));
      setSelectedNewRefBase(null);
      setBranchQuery("");
    } else {
      const refName = branchByName.get(itemValue);
      if (refName) {
        if (pendingNewRefName !== null) setSelectedNewRefBase(refName.name);
        else void selectBranch(refName);
      }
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
              <span className="truncate text-muted-foreground text-xs">{prReference}</span>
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
          <span className="block min-w-0 truncate">
            {isSelectingWorktreeBase ? (
              <T>
                Create worktree branch &quot;<Var>{newRefName}</Var>&quot;
              </T>
            ) : (
              <T>
                Create new ref &quot;<Var>{newRefName}</Var>&quot;
              </T>
            )}
          </span>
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

  return (
    <BranchPicker
      items={branchPickerItems}
      filteredItems={filteredBranchPickerItems}
      open={isBranchMenuOpen}
      onOpenChange={handleOpenChange}
      onSelectItem={selectPickerItem}
      keepOpenOnItemPress={true}
      value={pendingNewRefName !== null ? newRefBase : resolvedActiveBranch}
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
      extraControls={
        pendingNewRefName !== null ? (
          <div className="space-y-2 border-t border-border/60 px-3 py-2">
            <p className="break-all text-sm font-medium">
              Create {isSelectingWorktreeBase ? "worktree branch" : "ref"} &quot;{pendingNewRefName}
              &quot;
            </p>
            <p className="break-all text-xs text-muted-foreground">
              Choose a base ref.{" "}
              {newRefBase
                ? `Based on ${newRefBase}`
                : (newRefDefaultsQuery.error ?? "Loading default ref...")}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setBranchQuery(pendingNewRefName);
                  setPendingNewRefName(null);
                  setSelectedNewRefBase(null);
                }}
              >
                Back
              </Button>
              <Button
                size="sm"
                disabled={!canChangeThreadBranch || newRefBase === null || isBranchActionPending}
                onClick={() => {
                  if (newRefBase !== null) createRef(pendingNewRefName, newRefBase);
                }}
              >
                Create {isSelectingWorktreeBase ? "worktree branch" : "ref"}
              </Button>
            </div>
          </div>
        ) : isSelectingWorktreeBase ? (
          <div className="border-t border-border/60 px-3 py-2">
            <label htmlFor={worktreeNameInputId} className="text-xs text-muted-foreground">
              Worktree name
            </label>
            <DraftInput
              id={worktreeNameInputId}
              size="compact"
              value={worktreeName ?? ""}
              placeholder={worktreeBranch?.split("/").at(-1) ?? "Derived from branch"}
              aria-label="Worktree name"
              disabled={!canChangeThreadBranch}
              onKeyDown={(event) => event.stopPropagation()}
              onCommit={(value) => {
                const name = value.trim();
                if (name && !isWorktreeName(name)) {
                  toastManager.add({
                    type: "error",
                    title: "Invalid worktree name",
                    description: "Use one directory name without slashes or control characters.",
                  });
                  return;
                }
                setDraftThreadContext(draftId ?? threadRef, { worktreeName: name || null });
              }}
            />
            {worktreeBranch ? (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setDraftThreadContext(draftId ?? threadRef, { worktreeBranch: null });
                  setIsBranchMenuOpen(false);
                  onComposerFocusRequest?.();
                }}
              >
                Reuse selected branch when available
              </Button>
            ) : null}
          </div>
        ) : null
      }
      originControl={
        pendingNewRefName === null && isSelectingWorktreeBase
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{
        align: displayMode === "panel" ? "start" : "end",
        side: displayMode === "panel" ? "bottom" : "top",
        className: cn("flex flex-col", displayMode === "panel" ? "w-(--anchor-width)" : "w-80"),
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
            pullRequests={serverThread?.pullRequests ?? []}
            number={prNumber}
            url={prUrl}
            status={prStatus}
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
        <span
          className="flex min-w-0"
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
                <ThreadDetailsControl part="select" />
              ) : (
                <ComposerControl size="xs" />
              )
            }
            className="min-w-0 max-w-full active:scale-100"
            disabled={isInitialBranchesLoadPending || isBranchActionPending}
            // NVDA browse mode re-reads a combobox when its attributes change, not when its text does.
            aria-label={gt`Branch: ${{ branch: triggerLabel }}`}
          >
            <GitBranchIcon
              className={cn(
                "size-3 shrink-0",
                displayMode === "panel" && THREAD_DETAILS_PANEL_ICON_CLASS,
              )}
            />
            <ComposerContextLabel displayMode={displayMode}>
              <MiddleTruncate
                value={triggerLabel}
                variant="cap-aligned"
                className="w-full"
                aria-hidden
              />
            </ComposerContextLabel>
          </ComboboxTrigger>
        </span>
        {displayMode === "panel" ? (
          <ThreadDetailsThreadPrRows
            threadRef={threadRef}
            project={activeProject}
            branchPr={branchPr}
            branchSourceControlProvider={branchStatusQuery.data?.sourceControlProvider}
            onActed={() => branchStatusQuery.refresh()}
            composerTarget={composerTarget}
          />
        ) : null}
        {displayMode === "panel" ? <ThreadDetailsThreadIssueRows threadRef={threadRef} /> : null}
      </div>
    </BranchPicker>
  );
}
