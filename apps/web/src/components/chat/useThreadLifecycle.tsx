import { type M, msg, useGT, useMessages } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  errorDisplayMessage,
  gitCommandErrorDetail,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { Dispatch } from "react";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import {
  isThreadWokeUnseen,
  branchMismatchKey,
  isBranchMismatchDismissedForSession,
  shouldShowBranchMismatchBanner,
  chatActionErrorMessage,
  makeThreadErrorSetter,
} from "../ChatView.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useDeadlinePassed, useNowAfter } from "../../hooks/useDeadline";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  type BackgroundWorkStopRequest,
  isBackgroundWorkStopPending,
} from "@t3tools/client-runtime/state/thread-execution";
import { useMarkThreadVisited, useThreadActions } from "../../hooks/useThreadActions";
import { settleAndAdvance } from "../../settleAndAdvance";
import type { ChatShortcutCommands } from "./useChatShortcuts";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "./composerFocusRedirect";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { canMarkLatestRunUnread } from "../threadActionMenu.logic";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type SetStateAction, use, useEffect, useRef, useState } from "react";
import { HiddenThreadContext } from "./backgroundThread";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useUiStateStore } from "../../uiStateStore";
import { type ChatMessage, DEFAULT_INTERACTION_MODE } from "../../types";
import { AlarmClockIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { titleRegenerationToast } from "../threadTitleRegenerationToast";
import { newMessageId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { getClientSettings } from "../../hooks/useSettings";
import { eventDocument, useOwnerWindow } from "../../lib/ownerWindow";
import { popOutThread, useReturnToMainWindow } from "../../threadPopoutActions";
import { threadPopoutsSupported } from "../../threadPopoutStore";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "~/state/session";
import { readLinkedThreadOpen } from "../../state/linkedThreadView";
import { threadTitlesRead } from "../../state/orchestration";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { threadEnvironment } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import {
  useChildThreadInputs,
  readProjects,
  readThreadShell,
  waitForThreadShell,
} from "../../state/entities";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { buildPhysicalToLogicalProjectKeyMap } from "../../sidebarProjectGrouping";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import {
  SettledThreadStatusLine,
  SnoozedThreadStatusLine,
  ThreadStatusLine,
} from "./ThreadStatusLine";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  threadTriagePermitted,
  useOrchestrationCommand,
} from "../../state/use-orchestration-command";
import {
  backgroundWorkNowItems,
  childInputNowItem,
  goalNowItem,
  runStopNowItem,
} from "./ThreadActivityBanners";
import { useForceStopThread } from "./useForceStopThread";
import { useAtomValue } from "@effect/atom-react";
import type { RunStopPresentation } from "@t3tools/client-runtime/state/thread-execution";
import * as Atom from "effect/reactivity/Atom";
import { environmentThreadDetails } from "../../state/threads";
import { type SideThreadOpenIntent, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import type { useLocalDispatchState } from "./useLocalDispatchState";
const RELATED_THREAD_SHELL_WAIT_MS = 1_000;

function actionErrorMessage(error: unknown, m: M): string {
  return (
    gitCommandErrorDetail(error) ??
    errorDisplayMessage(error, m) ??
    chatActionErrorMessage(error, m)
  );
}
const NO_RUN_STOP_ATOM = Atom.make<RunStopPresentation | null>(null).pipe(
  Atom.withLabel("web-thread-run-stop:empty"),
);

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;

interface ThreadLifecycleInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly canOperateThread: boolean;
  readonly clientSettingsHydrated: boolean;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  readonly threadDetailRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  /** The driver of the started thread's provider, which decides its goal controls. */
  readonly threadDriver: ProviderDriverKind | null;
  /** The usage-limit recovery banner shows this snooze and its Wake now. */
  readonly limitRecoveryHoldsSnooze: boolean;
  readonly activeLatestRun: EnvironmentThreadShell["latestRun"];
  readonly activeProjectCwd: string | null;
  readonly serverConfig: EnvironmentServerConfig | null;
  readonly runtimeMode: RuntimeMode;
  readonly isWorking: boolean;
  /** Also true while the server prepares, starts, or queues a run this client did not send. */
  readonly runIsLive: boolean;
  readonly pendingBackgroundTasks: Parameters<typeof backgroundWorkNowItems>[0]["tasks"];
  readonly turnItems: Parameters<typeof backgroundWorkNowItems>[0]["turnItems"];
  readonly activePendingApproval: PendingThreadRequests["activePendingApproval"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly localCheckoutBranchMismatch: {
    readonly threadBranch: string;
    readonly currentBranch: string;
  } | null;
  readonly gitStatusQuery: { readonly refresh: () => void };
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly sendInFlightRef: { current: boolean };
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly clearUsageLimitsFor: (threadKey: string) => void;
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly scrollToEnd: (animated?: boolean) => void;
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
}

/**
 * Thread state the chat shows and changes outside a normal send: snooze and settle with
 * their status line, the local checkout's branch, background work, child-thread and goal
 * banners, opening related threads, and standalone slash commands.
 */
export function useThreadLifecycle(input: ThreadLifecycleInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef,
    activeThreadKey,
    activeThreadShell,
    threadDriver,
    activeLatestRun,
    limitRecoveryHoldsSnooze,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    runIsLive,
    pendingBackgroundTasks,
    turnItems,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const router = useRouter();
  const { settleThread, pinThread, confirmAndUnpinThread, markThreadUnread } = useThreadActions();
  const returnToMainWindow = useReturnToMainWindow();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const canTriageThread = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const switchGitRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });

  const serverConfigLoaded = serverConfig !== null;
  const hidden = use(HiddenThreadContext);
  const showTitleFailure = useStableCallback((retry: () => Promise<boolean>) => {
    if (!activeThreadRef || view.document.hidden) return;
    const openSettings = () => {
      const machine = activeThreadRef.environmentId;
      const checkout =
        activeThreadShell &&
        activeProjectCwd &&
        serverConfig?.settings.projectSettingsOverrides[activeThreadShell.projectId]
          ?.textGenerationModelSelection
          ? derivePhysicalProjectKeyFromPath(machine, activeProjectCwd)
          : undefined;
      const project =
        checkout &&
        buildPhysicalToLogicalProjectKeyMap({
          projects: readProjects(),
          settings: getClientSettings(),
          primaryEnvironmentId: readPrimaryEnvironmentId(),
        }).get(checkout);
      void navigate({
        to: "/settings/threads",
        search: { machine, project, checkout },
        hash: "text-generation-model",
      });
    };
    const regenerate = async () => {
      if (!readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope))
        return;
      if (await retry()) return;
      toastManager.add({
        type: "error",
        title: messages(msg("Failed to regenerate thread title")),
        data: { threadRef: activeThreadRef },
        actionProps: { children: messages(msg("Text generation model")), onClick: openSettings },
      });
    };
    const id = toastManager.add({
      type: "warning",
      title: messages(msg("Title generation failed.")),
      data: { threadRef: activeThreadRef },
      timeout: 10_000,
      actionProps: {
        children: messages(msg("Regenerate title")),
        onClick: () => void regenerate(),
      },
    });
    return () => toastManager.close(id);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the active thread owns its title failure toast
  useEffect(() => {
    if (!activeThreadId || hidden || !canOperateThread) return;
    return threadEnvironment.watchInitialTitleFailure(
      appAtomRegistry,
      { environmentId, threadId: activeThreadId },
      showTitleFailure,
    );
  }, [activeThreadId, canOperateThread, environmentId, hidden, showTitleFailure]);
  const activeThreadPinned = serverConfigLoaded && activeThreadShell?.pinnedAt != null;
  // A clock read in render would stay frozen in the compiler's cache, so the
  // snooze checks read a snapshot that moves when the wake time changes or passes.
  const snoozeClock = new Date(
    useNowAfter(Date.parse(activeThreadShell?.snoozedUntil ?? "") || null),
  ).toISOString();
  const activeThreadSnoozed =
    activeThreadShell !== null &&
    serverConfigLoaded &&
    effectiveSnoozed(activeThreadShell, { now: snoozeClock });
  const activeThreadWokeAt =
    activeThreadShell !== null && serverConfigLoaded
      ? threadWokeAt(activeThreadShell, { now: snoozeClock })
      : null;
  const markThreadVisited = useMarkThreadVisited();
  const acknowledgeActiveThreadWoke = () => {
    if (activeThreadRef === null || activeThreadWokeAt === null) return;
    markThreadVisited(activeThreadRef, activeThreadWokeAt);
  };
  const acknowledgeActiveThreadWokeStable = useStableCallback(acknowledgeActiveThreadWoke);
  const activeThreadLocalVisitedAt = useUiStateStore((store) =>
    activeThreadKey === null ? undefined : store.threadLastVisitedAtById[activeThreadKey],
  );
  const activeThreadLastVisitedAt = resolveThreadLastVisitedAt(
    activeThreadShell?.lastVisitedAt,
    activeThreadLocalVisitedAt,
  );
  const activeThreadWokeVisible = isThreadWokeUnseen({
    wokeAt: activeThreadWokeAt,
    settled: activeThreadShell?.settledOverride === "settled",
    lastVisitedAt: activeThreadLastVisitedAt,
    latestRunCompletedAt: activeLatestRun?.completedAt ?? null,
  });
  const activeThreadSettled =
    serverConfigLoaded && activeThreadShell?.settledOverride === "settled";
  const unsettleThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsettle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const [unsettlingThreadKey, setUnsettlingThreadKey] = useState<string | null>(null);
  const isUnsettling = unsettlingThreadKey !== null && unsettlingThreadKey === activeThreadKey;
  const handleUnsettleActiveThread = async () => {
    if (!activeThreadRef || !threadTriagePermitted(activeThreadRef.environmentId)) return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsettlingThreadKey(threadKey);
    // Commands settle into a result, so this always runs.
    const result = await unsettleThreadMutation({
      environmentId: activeThreadRef.environmentId,
      input: { threadId: activeThreadRef.threadId, reason: "user" },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Failed to un-settle thread")),
          description: thrownErrorMessage(error, messages) ?? messages(msg("An error occurred.")),
        }),
      );
    }
    setUnsettlingThreadKey((current) => (current === threadKey ? null : current));
  };
  const handleUnsettleActiveThreadStable = useStableCallback(handleUnsettleActiveThread);
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const [unsnoozingThreadKey, setUnsnoozingThreadKey] = useState<string | null>(null);
  const isUnsnoozing = unsnoozingThreadKey !== null && unsnoozingThreadKey === activeThreadKey;
  const handleUnsnoozeActiveThread = async () => {
    if (!activeThreadRef || !threadTriagePermitted(activeThreadRef.environmentId)) return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsnoozingThreadKey(threadKey);
    // Commands settle into a result, so this always runs.
    const recovery = activeThreadShell?.limitRecovery;
    const recoveryOwnsSnooze =
      recovery?.snooze === true &&
      recovery.runId === activeThreadShell?.latestRun?.runId &&
      activeThreadShell?.snoozedUntil != null &&
      Date.parse(activeThreadShell.snoozedUntil) === Date.parse(recovery.resetAt);
    const result = recoveryOwnsSnooze
      ? await updateThreadMetadata({
          environmentId: activeThreadRef.environmentId,
          input: {
            threadId: activeThreadRef.threadId,
            limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, snooze: false },
          },
        })
      : await unsnoozeThreadMutation({
          environmentId: activeThreadRef.environmentId,
          input: { threadId: activeThreadRef.threadId, reason: "user" },
        });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Failed to wake thread")),
          description: thrownErrorMessage(error, messages) ?? messages(msg("An error occurred.")),
        }),
      );
    }
    setUnsnoozingThreadKey((current) => (current === threadKey ? null : current));
  };
  const handleUnsnoozeActiveThreadStable = useStableCallback(handleUnsnoozeActiveThread);
  const [restoringBranchThreadKeys, setRestoringBranchThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const isRestoringThreadBranch =
    activeThreadKey !== null && restoringBranchThreadKeys.has(activeThreadKey);
  const [revealedBranchMismatchKey, setRevealedBranchMismatchKey] = useState<string | null>(null);
  const [, setBranchMismatchDismissTick] = useState(0);
  const activeBranchMismatchKey = branchMismatchKey(
    activeThread?.id ?? null,
    localCheckoutBranchMismatch,
  );
  const needsDraftContentForMismatch =
    localCheckoutBranchMismatch !== null &&
    !isBranchMismatchDismissedForSession(activeBranchMismatchKey) &&
    revealedBranchMismatchKey !== activeBranchMismatchKey;
  const composerHasDraftContent = useComposerDraftStore((store) =>
    needsDraftContentForMismatch
      ? composerDraftHasUserContent(store.getComposerDraft(composerDraftTarget))
      : false,
  );
  const showBranchMismatchBanner = shouldShowBranchMismatchBanner({
    hasMismatch: localCheckoutBranchMismatch !== null,
    isDismissed: isBranchMismatchDismissedForSession(activeBranchMismatchKey),
    composerHasContent: composerHasDraftContent,
    wasShownForCurrentMismatch:
      revealedBranchMismatchKey !== null && revealedBranchMismatchKey === activeBranchMismatchKey,
  });
  const nextRevealedBranchMismatchKey = showBranchMismatchBanner
    ? activeBranchMismatchKey
    : revealedBranchMismatchKey !== activeBranchMismatchKey
      ? null
      : revealedBranchMismatchKey;
  if (nextRevealedBranchMismatchKey !== revealedBranchMismatchKey) {
    setRevealedBranchMismatchKey(nextRevealedBranchMismatchKey);
  }
  const handleSwitchCheckoutToThread = async () => {
    if (!canWriteSourceControl) return;
    if (
      !activeProjectCwd ||
      !activeThread ||
      !localCheckoutBranchMismatch ||
      isRestoringThreadBranch
    ) {
      return;
    }
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, activeThread.id));
    const finishRestore = () =>
      setRestoringBranchThreadKeys((current) => {
        const next = new Set(current);
        next.delete(threadKey);
        return next;
      });
    setRestoringBranchThreadKeys((current) => new Set(current).add(threadKey));
    const checkoutResult = await switchGitRef({
      environmentId,
      input: {
        cwd: activeProjectCwd,
        refName: localCheckoutBranchMismatch.threadBranch,
      },
    });
    if (checkoutResult._tag === "Failure") {
      finishRestore();
      if (!isAtomCommandInterrupted(checkoutResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: messages(msg("Failed to switch checkout")),
            description: actionErrorMessage(squashAtomCommandFailure(checkoutResult), messages),
          }),
        );
      }
      return;
    }

    if (!readEnvironmentScope(environmentId, AuthSourceControlWriteScope)) {
      finishRestore();
      return;
    }
    const nextBranch = checkoutResult.value.refName ?? localCheckoutBranchMismatch.threadBranch;
    if (nextBranch !== activeThread.branch) {
      const updateResult = await updateThreadMetadata({
        environmentId,
        input: { threadId: activeThread.id, branch: nextBranch, worktreePath: null },
      });
      if (updateResult._tag === "Failure") {
        finishRestore();
        if (!isAtomCommandInterrupted(updateResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: messages(msg("Checkout switched, but the thread could not be updated")),
              description: actionErrorMessage(squashAtomCommandFailure(updateResult), messages),
            }),
          );
        }
        gitStatusQuery.refresh();
        return;
      }
    }
    gitStatusQuery.refresh();
    finishRestore();
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      window.requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const handleSwitchCheckoutToThreadStable = useStableCallback(() => {
    void handleSwitchCheckoutToThread();
  });
  const activeBackgroundTasks = activeThread ? pendingBackgroundTasks : [];
  const [backgroundWorkStops, setBackgroundWorkStops] = useState<
    Record<string, BackgroundWorkStopRequest | undefined>
  >({});
  const backgroundWorkStop = backgroundWorkStops[`${environmentId}:${activeThreadId}`] ?? null;
  const isStoppingBackgroundWork = isBackgroundWorkStopPending(
    backgroundWorkStop,
    `${environmentId}:${activeThreadId}`,
    pendingBackgroundTasks,
    useDeadlinePassed(backgroundWorkStop?.retryAt ?? null),
  );
  const handleStopBackgroundWork = async () => {
    if (
      isStoppingBackgroundWork ||
      !activeThread ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const request: BackgroundWorkStopRequest = {
      threadKey: `${environmentId}:${activeThread.id}`,
      taskIds: pendingBackgroundTasks.map((task) => task.taskId),
      retryAt: null,
    };
    setBackgroundWorkStops((current) => ({ ...current, [request.threadKey]: request }));
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    setBackgroundWorkStops((current) =>
      current[request.threadKey] !== request
        ? current
        : {
            ...current,
            [request.threadKey]:
              result._tag === "Failure"
                ? undefined
                : { ...request, retryAt: Date.now() + BACKGROUND_WORK_STOP_RETRY_AFTER_MS },
          },
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, messages) ?? messages(msg("Failed to stop background work.")),
        );
      }
    }
  };
  const handleStopBackgroundWorkStable = useStableCallback(handleStopBackgroundWork);
  const openRelatedThreadGenerationRef = useRef(0);
  const readThreadTitles = useAtomCommand(threadTitlesRead, { reportFailure: false });
  // A task delegated to a linked environment opens there; the default is this thread's own.
  // `intent` comes from the rows that open a subagent, and says the thread is one. Without it the
  // link leads to any thread, such as where a message came from, which may be out of reach or gone.
  const onOpenRelatedThread = async (
    threadId: ThreadId,
    threadEnvironmentId: EnvironmentId = environmentId,
    intent?: SideThreadOpenIntent,
  ) => {
    const generation = ++openRelatedThreadGenerationRef.current;
    const threadRef = scopeThreadRef(threadEnvironmentId, threadId);
    const location = router.latestLocation;
    const superseded = () =>
      generation !== openRelatedThreadGenerationRef.current ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      router.latestLocation !== location;
    if (intent === undefined) {
      const open = await readLinkedThreadOpen(environmentId, threadEnvironmentId);
      if (superseded()) return;
      // Work from there took a link from there to here, which never promised one back.
      const detail =
        threadDetailRef === null
          ? null
          : appAtomRegistry.get(environmentThreadDetails.threadAtom(threadDetailRef))?.projection;
      const cameFromThere = [
        activeThread?.delegatedFrom,
        detail?.thread.launchedFrom,
        ...(detail?.messages.map((message) => message.linkedSender) ?? []),
      ].some((from) => from?.environmentId === threadEnvironmentId && from.threadId === threadId);
      if (open === "linked" || (open === "unavailable" && !cameFromThere)) {
        void navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams({ viaEnvironmentId: environmentId, ...threadRef }),
        });
        return;
      }
    }
    const isEnvironmentLive = () =>
      appAtomRegistry.get(environmentShell.stateValueAtom(threadEnvironmentId)).status === "live";
    // The shell can leave idle subagent children out, so absence is not deletion there: the
    // route decides from the thread's own detail.
    const shellOmitsChildren =
      appAtomRegistry.get(serverEnvironment.configValueAtom(threadEnvironmentId))
        ?.shellThreadFamilies === true;
    // A just-launched child can reach this timeline before its shell syncs.
    if (!shellOmitsChildren && isEnvironmentLive() && readThreadShell(threadRef) === null) {
      await waitForThreadShell(threadRef, RELATED_THREAD_SHELL_WAIT_MS);
      if (superseded()) return;
    }
    const shell = readThreadShell(threadRef);
    let missing =
      shell === null ? !shellOmitsChildren && isEnvironmentLive() : shell.deletedAt != null;
    // Shells leave archived threads out too, so any thread they lack is asked for.
    if (shell === null && intent === undefined && isEnvironmentLive()) {
      const titles = await readThreadTitles({
        environmentId: threadEnvironmentId,
        input: { threadIds: [threadId] },
      });
      if (superseded()) return;
      // Deleted and unknown threads are absent from the titles; a failed read says nothing.
      missing = titles._tag === "Success" && titles.value[threadId] === undefined;
    }
    if (missing) {
      toastManager.add({
        type: "info",
        title: messages(msg("This thread is no longer available")),
      });
      return;
    }
    // A subagent or side chat opens beside this thread or in its place; its own parent, like any
    // other thread, only in its place.
    if (
      (intent !== undefined || sideThreadKindOf(shell) !== null) &&
      activeThread?.lineage?.parentThreadId !== threadId
    ) {
      openSideThread({
        threadRef,
        panelRef: activeThreadRef,
        intent: intent ?? "primary",
        navigate: (ref) =>
          void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
      });
      return;
    }
    const routeRef = resolveThreadOpenRoute(threadRef, shell, view !== window);
    if (scopedThreadKey(routeRef) === routeThreadKey) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(routeRef),
    });
  };
  const onOpenRelatedThreadStable = useStableCallback(onOpenRelatedThread);
  const childThreadInputs = useChildThreadInputs(activeThreadRef);
  const childInputNow = childInputNowItem(
    {
      childThreadInputs,
      parentAwaitingUser: Boolean(
        activePendingApproval || activePendingUserInput || activeThreadShell?.hasPendingUserInput,
      ),
      onOpenThread: onOpenRelatedThreadStable,
    },
    messages,
  );

  const sendStandaloneCommand = async (text: string, failureMessage: string) => {
    if (!activeThread || !clientSettingsHydrated || sendInFlightRef.current) return;
    const context = composerRef.current?.getSendContext();
    if (!context?.providerAvailable) return;

    const threadId = activeThread.id;
    const messageId = newMessageId();
    const createdAt = new Date().toISOString();
    sendInFlightRef.current = true;
    beginLocalDispatch();
    setThreadError(threadId, null);
    setOptimisticUserMessages((messages) => [
      ...messages,
      {
        id: messageId,
        role: "user",
        text,
        runId: null,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    ]);
    scrollToEnd();
    // Commands settle into a result, so this always runs.
    const settingsResult = await persistThreadSettingsForNextTurn({
      threadId,
      createdAt,
      ...(localCheckoutBranchMismatch ? { branch: localCheckoutBranchMismatch.currentBranch } : {}),
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    });
    const result =
      settingsResult._tag === "Failure"
        ? settingsResult
        : await startThreadTurn({
            environmentId,
            input: {
              threadId,
              message: { messageId, role: "user", text, attachments: [] },
              modelSelection: context.selectedModelSelection,
              runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              createdAt,
            },
          });
    if (result._tag === "Failure") {
      setOptimisticUserMessages((messages) =>
        messages.filter((message) => message.id !== messageId),
      );
      // ChatView stays mounted across threads, so this state may now be another thread's send.
      if (currentRouteThreadKeyRef.current === routeThreadKey) resetLocalDispatch();
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(threadId, thrownErrorMessage(error, messages) ?? failureMessage);
      }
    } else {
      clearUsageLimitsFor(routeThreadKey);
    }
    sendInFlightRef.current = false;
  };
  const sendStandaloneCommandStable = useStableCallback(sendStandaloneCommand);
  const activeGoal = activeThreadShell?.goal ?? null;
  const goalNow =
    activeThread && activeGoal !== null
      ? goalNowItem(
          {
            threadId: activeThread.id,
            goal: activeGoal,
            driver: threadDriver,
            isWorking,
            onSendCommand: sendStandaloneCommandStable,
            locale,
          },
          messages,
        )
      : null;

  const forceStop = useForceStopThread(environmentId);
  const anyRunStop = useAtomValue(
    threadDetailRef ? environmentThreadDetails.runStopAtom(threadDetailRef) : NO_RUN_STOP_ATOM,
  );
  // A background Stop matters only while that work is still pending.
  const runStop = anyRunStop?.background && activeBackgroundTasks.length === 0 ? null : anyRunStop;
  const runStopNow =
    activeThread && runStop !== null
      ? runStopNowItem({
          resolve: messages,
          locale,
          environmentId,
          threadId: activeThread.id,
          stop: runStop,
          canForceStop: forceStop.canForceStop,
          forceStopping: forceStop.stoppingThreadId === activeThread.id,
          onForceStop: () => void forceStop.forceStopThread(activeThread.id, runStop.runId),
        })
      : null;
  const backgroundWorkNow = activeThread
    ? backgroundWorkNowItems(
        {
          environmentId,
          threadId: activeThread.id,
          tasks: activeBackgroundTasks,
          turnItems,
          locale,
          // Interrupt stops the active run first, not this work; the composer owns that Stop.
          stopDisabled: runIsLive || !canOperateThread || isStoppingBackgroundWork,
          stopping: isStoppingBackgroundWork,
          onStop: handleStopBackgroundWorkStable,
          onOpenThread: onOpenRelatedThreadStable,
        },
        messages,
      )
    : null;
  const snoozedUntil = activeThreadShell?.snoozedUntil ?? null;
  const settledAt = activeThreadShell?.settledAt ?? null;
  const threadStatusLine = activeThreadSnoozed ? (
    limitRecoveryHoldsSnooze ? null : (
      <SnoozedThreadStatusLine
        snoozedUntil={snoozedUntil}
        isUnsnoozing={isUnsnoozing}
        actionDisabled={!canTriageThread || isUnsnoozing}
        onAction={() => void handleUnsnoozeActiveThreadStable()}
      />
    )
  ) : activeThreadSettled ? (
    <SettledThreadStatusLine
      settledAt={settledAt}
      isUnsettling={isUnsettling}
      actionDisabled={!canTriageThread || isUnsettling}
      onAction={() => void handleUnsettleActiveThreadStable()}
    />
  ) : activeThreadWokeVisible ? (
    <ThreadStatusLine
      icon={<AlarmClockIcon />}
      label={gt`Woke from snooze`}
      actionLabel={gt`Dismiss`}
      onAction={acknowledgeActiveThreadWokeStable}
    />
  ) : null;
  const toastThreadActionFailure =
    (title: string) => (result: AtomCommandResult<unknown, unknown>) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: thrownErrorMessage(error, messages) ?? messages(msg("An error occurred.")),
        }),
      );
    };
  const shortcuts = {
    "thread.toggleRead": ({ event }) => {
      if (
        activeThreadRef === null ||
        eventDocument(event).querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null
      ) {
        return false;
      }
      const thread = readThreadShell(activeThreadRef);
      if (
        !thread ||
        (thread.lastVisitedAt !== undefined &&
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) ||
        !canMarkLatestRunUnread(thread.latestRun) ||
        !threadRuntimeCanArchive(thread.runtime) ||
        thread.source.latestRunQuiet === true
      ) {
        return false;
      }
      if (event.repeat) return;
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        useUiStateStore.getState().threadLastVisitedAtById[scopedThreadKey(activeThreadRef)],
      );
      if (hasUnseenCompletion({ ...thread, lastVisitedAt })) {
        const completedAt = thread.latestRun?.completedAt ?? thread.updatedAt;
        const visitedAt =
          Date.parse(thread.updatedAt) > Date.parse(completedAt) ? thread.updatedAt : completedAt;
        markThreadVisited(activeThreadRef, visitedAt);
      } else {
        markThreadUnread(activeThreadRef);
      }
    },
    "thread.settle": ({ event }) => {
      if (eventDocument(event).querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null)
        return false;
      if (!threadTriagePermitted(environmentId)) return false;
      // A held key would toggle back on every repeat; act on the first press only.
      if (event.repeat || !activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      if (activeThreadSettled) {
        void handleUnsettleActiveThread();
        return;
      }
      if (settleAndAdvance(activeThreadRef)) return;
      void settleThread(activeThreadRef).then(
        toastThreadActionFailure(messages(msg("Failed to settle thread"))),
      );
    },
    "thread.pin": ({ event }) => {
      if (eventDocument(event).querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null)
        return false;
      // An open project list pins its highlighted project with this key instead.
      if (
        event.target instanceof Element &&
        event.target.closest('[role="combobox"][aria-expanded="true"]') !== null
      ) {
        return false;
      }
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (event.repeat || !activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      void (
        activeThreadPinned ? confirmAndUnpinThread(activeThreadRef) : pinThread(activeThreadRef)
      ).then(
        toastThreadActionFailure(
          activeThreadPinned
            ? messages(msg("Failed to unpin thread"))
            : messages(msg("Failed to pin thread")),
        ),
      );
    },
    // In the main window it opens the thread's own window; in that window it is the way back.
    "thread.popout": ({ event }) => {
      if (eventDocument(event).querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null)
        return false;
      // An unsent draft has no thread to move.
      if (!threadPopoutsSupported || !activeThreadShell || !activeThreadRef) return false;
      if (returnToMainWindow === null && !getClientSettings().threadPopoutWindowsEnabled)
        return false;
      if (event.repeat) return;
      if (returnToMainWindow) returnToMainWindow();
      else popOutThread(activeThreadRef, messages);
    },
    "thread.regenerateTitle": ({ event }) => {
      if (eventDocument(event).querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null)
        return false;
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
      if (event.repeat || !activeThreadShell || !activeThreadRef || !serverConfigLoaded) return;
      if (activeThreadShell.titleRegeneration != null) return;
      void regenerateThreadTitle({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId },
      }).then((result) => {
        const toast = titleRegenerationToast([result], messages);
        if (toast) toastManager.add(toast);
      });
    },
  } satisfies ChatShortcutCommands;
  return {
    shortcuts,
    acknowledgeActiveThreadWoke,
    activeBranchMismatchKey,
    // A Stop that went unanswered needs the user; one in progress is the thread's work.
    attentionNow:
      runStop?.state === "unresponsive"
        ? runStopNow
        : (backgroundWorkNow?.userAction ?? childInputNow),
    workNow: runStop?.state === "stopping" ? runStopNow : (backgroundWorkNow?.background ?? null),
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThread,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
  };
}
