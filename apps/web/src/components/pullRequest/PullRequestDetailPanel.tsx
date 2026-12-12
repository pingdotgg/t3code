import { textDirection } from "~/textDirection";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestLinkCommit,
  resolvePullRequestReviewAnchor,
  type PullRequestAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { PULL_REQUEST_ACTIVITY_STALE_TIME_MS } from "@t3tools/client-runtime/state/pull-requests";
import {
  internPullRequestReference,
  pullRequestRefKey,
  usePullRequestDetail,
} from "./usePullRequestDetail";
import { PullRequestDetailCrumbs } from "./PullRequestDetailCrumbs";
import { PullRequestTitleEditor } from "./PullRequestTitleEditor";
import { PullRequestBaseBranch, PullRequestBaseFreshnessWarning } from "./PullRequestBaseBranch";
import {
  PullRequestCheckoutMenuItems,
  PullRequestFinishedMenuItems,
  PullRequestResolveConflictsButton,
  PullRequestApproveAction,
  PullRequestPrimaryAction,
  PullRequestPrimaryActionMenu,
  PullRequestStateBadge,
} from "./PullRequestDetailActions";
import { PullRequestActionsMenu } from "./PullRequestActionsMenu";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import { pullRequestCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { copyThreadReference } from "~/lib/copyThreadReference";
import { usePaneCommands } from "../../layout/paneCommands";
import { openPullRequestWorkspace } from "../../layout/openRules";
import { usePullRequestStack } from "~/state/usePullRequestStack";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type PullRequestAction,
  type PullRequestDetail,
  type PullRequestMergeMethod,
  type PullRequestListEntry,
  type PullRequestUpdateMethod,
  type PullRequestRef,
  type PullRequestReviewGuideStop,
  type PullRequestSummary,
  resolveEnvironmentMachineKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  CodeIcon,
  FileDiffIcon,
  HistoryIcon,
  type LucideIcon,
  PanelRightIcon,
  TextIcon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { msg, T, useGT, useMessages, select, plural, part, type Msg } from "gt-react";

import { m } from "~/i18n/messages";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { type PullRequestDetailTab, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentSettings, useScrollingWorkspacesEnabled } from "~/hooks/useSettings";
import { usePanelAnimationSettings } from "~/panelAnimations";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import type { ShortcutMatchContext } from "~/keybindings";
import {
  prepareDraftCheckout,
  usePullRequestDefaultMergeMethodResolver,
  writeHandoffToComposer,
} from "./usePullRequestActions";
import { offHeadPullRequestCheckoutToast } from "./pullRequestCheckoutToast";
import { usePreparePullRequestThreadAction } from "~/state/sourceControlActions";
import { cn } from "~/lib/utils";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { readLocalApi } from "~/localApi";
import { type ReviewCommentContext } from "~/reviewCommentContext";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { pullRequestEnvironment, usePullRequestTurnRefresh } from "~/state/pullRequests";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { PullRequestStackMenu } from "./PullRequestStackMenu";
import { pullRequestCompletionScope } from "./PullRequestMarkdownTextarea";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { PullRequestThreadLinks } from "./PullRequestThreadLinks";
import { vcsEnvironment } from "~/state/vcs";
import { RelativeTime } from "~/components/RelativeTime";
import { useUiStateStore } from "~/uiStateStore";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { PullRequestPrivateBadge } from "./PullRequestDetailLayout";
import { PullRequestDetailGhost, PullRequestTimelineGhost } from "./PullRequestGhosts";
import { PullRequestCopyableCode } from "./PullRequestCopyableCode";
import { useStableCallback } from "~/hooks/useStableCallback";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PullRequestActivityUnavailableState } from "./PullRequestActivityUnavailableState";
import { SourceControlAppAccessNotice } from "../SourceControlAppAccessNotice";
import { DiffPanelLoadingState } from "../DiffPanelShell";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { type PullRequestAgentSelectionInput } from "./PullRequestCodeTab";
import { openOnHostLabel } from "./pullRequestLinkContextMenu";
import { PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { pullRequestMarkdownExtensions } from "./pullRequestMarkdown.logic";
import { PullRequestComposer } from "./PullRequestComposer";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";
import {
  buildAddSelectionToAgentHandoff,
  buildAskAboutGuideStopHandoff,
  buildAskAboutPullRequestHandoff,
  buildExplainPullRequestHandoff,
  buildFixFindingHandoff,
  buildFixFindingsHandoff,
  buildPullRequestCommentContext,
  buildPullRequestContext,
  buildResolveConflictsPrompt,
  loadingPullRequestCheckoutCommand,
  isPullRequestNotFound,
  isStackedPullRequestBase,
  pullRequestActionNeedsHostRefresh,
  pullRequestCheckoutCommand,
  pullRequestConversationItems,
  pullRequestConversationItemComments,
  pullRequestFindingKey,
  pullRequestHandoffLabels,
  PULL_REQUEST_MERGE_METHOD_LABELS,
  checkoutFailureDescription,
  mergeHeadPin,
  seenPullRequestHead,
  latestPullRequestReviewOutcomes,
  resolvePullRequestViewerReview,
  readableFailure,
  pullRequestReferenceHostTarget,
  resolvePullRequestReferenceHost,
  resolvePullRequestPrimaryControl,
  allowedPullRequestMergeMethods,
  allowsSinglePullRequestMerge,
  canDeletePullRequestBranch,
  isPullRequestConflicting,
  resolveBaseFreshness,
  resolvePullRequestMergeMethod,
  pullRequestTabUsesActivity,
  type PullRequestChatSubject,
  type PullRequestFinding,
  shouldLoadPullRequestActivity,
  shouldRefreshPullRequestActivity,
  shouldRefreshPullRequestActivityRead,
} from "./pullRequestDetail.logic";
import { resolvePickableEnvironments } from "./pullRequestProjectAssignment.logic";
import { PullRequestReadinessCard } from "./PullRequestReadinessCard";
import {
  PullRequestActorLabel,
  pullRequestChecksState,
  pullRequestChecksStatePresentation,
  resolvePullRequestState,
  summarizePullRequestChecks,
} from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";
import { resolveFilterOptions } from "./pullRequestListOptions";
import { PullRequestGuideTab } from "./PullRequestGuideTab";
import { guideRunKey, useGuideRunStore } from "./guide/guideRunStore";
import { useReviewGuideWriter } from "./guide/useReviewGuideWriter";
import { useInlineActionConfirm } from "./useInlineActionConfirm";

import { changeRequestTermKind, type ChangeRequestTermKind } from "./changeRequestTerm";

const actionFailureLabels = (term: ChangeRequestTermKind): Record<PullRequestAction, string> => ({
  merge: m(
    msg`Could not merge this ${select(
      { term },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )}`,
  ),
  ready: m(msg("Could not mark this ready for review")),
  draft: m(msg("Could not convert this to a draft")),
  close: m(
    msg`Could not close this ${select(
      { term },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )}`,
  ),
  reopen: m(
    msg`Could not reopen this ${select(
      { term },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )}`,
  ),
  "update-branch": m(msg("Could not update this branch")),
  "enable-auto-merge": m(msg("Could not turn on auto-merge")),
  "disable-auto-merge": m(msg("Could not turn off auto-merge")),
  revert: m(
    msg`Could not open a revert ${select(
      { term },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )}`,
  ),
  "delete-branch": m(msg("Could not delete this branch")),
  "approve-workflows": m(msg("Could not approve workflows")),
});

const actionFailureHints = (term: ChangeRequestTermKind): Record<PullRequestAction, string> => ({
  merge: m(
    msg(
      "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
    ),
  ),
  ready: m(msg("The host refused it. Check that you have write access to this repository.")),
  draft: m(msg("The host refused it. Check that you have write access to this repository.")),
  close: m(msg("The host refused it. Check that you have write access, or that you opened it.")),
  reopen: m(
    msg("The host refused it. Check that you have write access, and that the branch still exists."),
  ),
  "update-branch": m(
    msg(
      "The host refused it. Check that you have write access to the branch (a fork branch also needs its author to allow edits from maintainers), and that it does not conflict with the base.",
    ),
  ),
  "enable-auto-merge": m(
    msg(
      "The host refused it. Check that this repository allows auto-merge, that you have write access, and that there is something left for it to wait on.",
    ),
  ),
  "disable-auto-merge": m(
    msg(
      "The host refused it. Check that you have write access, and that the merge has not already happened.",
    ),
  ),
  revert: m(
    msg`The host refused it. Check that you have write access and that this ${select(
      { term },
      {
        mr: "merge request",
        cr: "change request",
        other: "pull request",
      },
    )} was merged on the host.`,
  ),
  "delete-branch": m(
    msg(
      "The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.",
    ),
  ),
  "approve-workflows": m(
    msg(
      "The host refused it. Check that you have Actions write access and that these workflow runs are still awaiting approval.",
    ),
  ),
});

const AUTO_MERGE_LABELS: Record<PullRequestMergeMethod, string> = {
  merge: msg("Auto-merge (merge)"),
  squash: msg("Auto-merge (squash and merge)"),
  rebase: msg("Auto-merge (rebase and merge)"),
  "fast-forward": msg("Auto-merge (fast-forward merge)"),
};

const UPDATE_BRANCH_REBASE_FAILURE_HINT = msg(
  "The host refused it. A rebase stops at the first commit that does not apply cleanly; updating with a merge commit may still work.",
);

const TABS: ReadonlyArray<{ value: PullRequestDetailTab; label: string | Msg; icon: LucideIcon }> =
  [
    { value: "summary", label: msg({ context: "pull request tab" })`Summary`, icon: TextIcon },
    { value: "guide", label: msg({ context: "pull request tab" })`Guide`, icon: BookOpenIcon },
    {
      value: "timeline",
      label: msg({ context: "pull request tab" })`Timeline`,
      icon: HistoryIcon,
    },
    { value: "code", label: msg({ context: "pull request tab" })`Code`, icon: CodeIcon },
  ];

// Defer the diff viewer's worker pool until Code is approached.
const loadCodeTab = () => import("./PullRequestCodeTab");
const PullRequestCodeTab = lazy(loadCodeTab);

function resolvePullRequestReference(
  requestedReference: PullRequestRef,
  repositoryIdentity: Parameters<typeof resolvePullRequestReferenceHost>[1],
  supportsThreadPullRequests: boolean,
): PullRequestRef {
  return supportsThreadPullRequests
    ? resolvePullRequestReferenceHost(requestedReference, repositoryIdentity)
    : {
        projectId: requestedReference.projectId,
        repository: requestedReference.repository,
        number: requestedReference.number,
      };
}

// Takes the fields, not the detail: the detail is rebuilt whenever any of its queries changes
// state, and a new context value re-renders every markdown block in the panel.
function pullRequestMarkdownContext(
  provider: string | null,
  url: string | null,
  repository: string | null,
  threadRef: ScopedThreadRef | null,
) {
  return {
    extensions: pullRequestMarkdownExtensions(
      provider === null || url === null ? null : { provider, url },
    ),
    lineBreaks: sourceControlClients.find(provider ?? "")?.hardLineBreaks ?? false,
    threadRef,
    repository,
  };
}

function pullRequestStackReference(
  detail: Pick<PullRequestDetail, "url" | "capabilities"> | null,
  reference: PullRequestRef,
  supportsThreadPullRequests: boolean,
) {
  return detail === null || detail.capabilities.stacks !== true || !supportsThreadPullRequests
    ? null
    : {
        ...reference,
        host: reference.host ?? sourceControlClients.parseChangeRequestUrl(detail.url)?.link.host,
      };
}

function linkedTab(anchor: PullRequestAnchor | null): PullRequestDetailTab | null {
  switch (anchor?.kind) {
    case "code":
    case "diff":
      return "code";
    case "commits":
      return "timeline";
    case "timeline":
    case "checks":
    case "summary":
      return "summary";
    default:
      return null;
  }
}

// Tabs restore their scroll on remount; a header left expanded would condense over the
// restored position and its scroll compensation would move the view.
const condensedByScopeKey = new Map<string, Partial<Record<PullRequestDetailTab, boolean>>>();

export function PullRequestDetailPanel({
  environmentId,
  shortcutsEnabled,
  getShortcutContext,
  threadRef = null,
  reference: requestedReference,
  listEntry = null,
  refreshToken: forcedRefreshToken = 0,
  tabOnPage = false,
  onActed,
  onClose,
  context = "page",
  composerDraftTarget,
  onBack,
  onSelectPullRequest,
  onGuideShown,
  revealUrl,
  onRevealSettled,
  initialTab = "summary",
  onTabChange,
}: {
  environmentId: EnvironmentId;
  shortcutsEnabled: boolean;
  getShortcutContext: () => ShortcutMatchContext;
  onSelectPullRequest?: ((reference: PullRequestRef) => void) | undefined;
  threadRef?: ScopedThreadRef | null;
  reference: PullRequestRef;
  listEntry?: PullRequestListEntry | null;
  refreshToken?: number;
  /**
   * The pull requests page's panel: its tab lives in the guide run store, where a review guide
   * notification can switch it.
   */
  tabOnPage?: boolean;
  onActed?: (
    action?: PullRequestAction,
    phase?: "sent" | "done" | "failed",
    reply?: PullRequestSummary,
  ) => void;
  onClose?: () => void;
  context?: "page" | "thread";
  composerDraftTarget?: ScopedThreadRef | DraftId;
  onBack?: (() => void) | undefined;
  onGuideShown?: (() => void) | undefined;
  /** A clicked link into this pull request, waiting to be shown. */
  revealUrl?: string | undefined;
  /** Reports the link it was given shown or missing, so a newer link stays pending. */
  onRevealSettled?: ((revealUrl: string) => void) | undefined;
  initialTab?: PullRequestDetailTab;
  onTabChange?: ((tab: PullRequestDetailTab) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const environmentConfigs = useServerConfigs();
  const projects = useProjects();
  const project = projects.find(
    (project) =>
      project.id === requestedReference.projectId && project.environmentId === environmentId,
  );
  const repositoryIdentity = project?.repositoryIdentity;
  const supportsThreadPullRequests = environmentConfigs.get(environmentId) !== undefined;
  const reference = internPullRequestReference(
    resolvePullRequestReference(requestedReference, repositoryIdentity, supportsThreadPullRequests),
  );
  const loadingCheckoutCommand = loadingPullRequestCheckoutCommand(reference, repositoryIdentity);
  const referenceHost = pullRequestReferenceHostTarget(reference, repositoryIdentity);
  const unavailableHostUrl = referenceHost.url;
  const matchingListEntry =
    listEntry?.projectId === reference.projectId &&
    listEntry.repository.toLowerCase() === reference.repository.toLowerCase() &&
    (reference.host === undefined ||
      listEntry.host.toLowerCase() === reference.host.toLowerCase()) &&
    listEntry.number === reference.number
      ? listEntry
      : null;
  const linkedReference = sourceControlClients.parseChangeRequestUrl(
    matchingListEntry?.url ?? unavailableHostUrl ?? "",
  )?.link;
  useEnvironmentQuery(
    context === "page" &&
      supportsThreadPullRequests &&
      linkedReference &&
      (reference.host === undefined ||
        reference.host.toLowerCase() === linkedReference.host.toLowerCase())
      ? pullRequestEnvironment.linkedThreads({
          environmentId,
          input: { ...reference, ...normalizeThreadPullRequestKey(linkedReference) },
        })
      : null,
  );
  useEnvironmentQuery(pullRequestEnvironment.changeBreakdown({ environmentId, input: reference }));
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [openReviewRequest, setOpenReviewRequest] = useState(0);
  const backgroundThread = use(BackgroundThreadContext);
  // The panel's own window: a thread pop-out's panel must not take the main window's keys.
  const view = useOwnerWindow();
  const revealAnchor = parsePullRequestAnchor(revealUrl);
  const [selectedTab, setTab] = useState<PullRequestDetailTab>(
    () => linkedTab(revealAnchor) ?? initialTab,
  );
  const [timelineOrder, setTimelineOrder] = useState<"newest" | "oldest">("newest");
  const scrollingWorkspaces = useScrollingWorkspacesEnabled();
  const reviewGuidesEnabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.reviewGuidesEnabled,
  );
  const guideKey = guideRunKey(environmentId, reference);
  // Derived after the query hooks so React Compiler caches closures keyed on it.
  const pullRequestKey = pullRequestRefKey(reference);
  const pageTab = useGuideRunStore((state) =>
    tabOnPage ? (state.pageDetailTabs[guideKey] ?? null) : null,
  );
  const requestedTab = tabOnPage ? (pageTab ?? initialTab) : selectedTab;
  const tabScopeKey = `${environmentId}:${pullRequestKey}`;
  const effectiveTabBeforeDetail: PullRequestDetailTab =
    requestedTab === "guide" && !reviewGuidesEnabled ? "summary" : requestedTab;
  const [tabMountState, setTabMountState] = useState(() => ({
    key: tabScopeKey,
    tabs: new Set<PullRequestDetailTab>([effectiveTabBeforeDetail]),
  }));
  const [activityIntentKey, setActivityIntentKey] = useState<string | null>(null);
  const loadActivity = shouldLoadPullRequestActivity({
    activeTab: effectiveTabBeforeDetail,
    mountedTabs: tabMountState.key === tabScopeKey ? tabMountState.tabs : null,
    activityIntent: activityIntentKey === pullRequestKey,
    backgroundThread,
    hasTimelineReveal: revealAnchor?.kind === "timeline",
  });
  const {
    canWriteSourceControl,
    detailQuery,
    activityQuery,
    activity,
    sharedSummary,
    coreDetail,
    detail,
    observedAt,
  } = usePullRequestDetail(environmentId, reference, matchingListEntry, { loadActivity });
  const codeTabAvailable = detail === null || detail.capabilities.diff;
  const isTabAvailable = (value: PullRequestDetailTab) =>
    (value !== "code" || codeTabAvailable) && (value !== "guide" || reviewGuidesEnabled);
  // An unavailable tab falls back without overwriting the saved selection.
  const tab = isTabAvailable(requestedTab) ? requestedTab : "summary";
  const selectTab = (next: PullRequestDetailTab) => {
    if (tabOnPage) useGuideRunStore.getState().showPageDetailTab(guideKey, next);
    else setTab(next);
    onTabChange?.(next);
  };
  const { active: tabMotionActive, durationMs: tabMotionMs } = usePanelAnimationSettings();
  // Opened panes stay mounted and the others are hidden, so scroll positions survive a switch.
  const tabPaneProps = (value: PullRequestDetailTab) => ({
    className: cn("absolute inset-0", value !== tab && "invisible"),
  });
  const [codeToolbarContainer, setCodeToolbarContainer] = useState<HTMLDivElement | null>(null);
  const [codeCommitScope, setCodeCommitScope] = useState<{
    readonly pullRequestKey: string;
    readonly oid: string | null;
  }>(() => ({ pullRequestKey, oid: pullRequestLinkCommit(revealUrl) }));
  const selectedCodeCommitOid =
    codeCommitScope.pullRequestKey === pullRequestKey ? codeCommitScope.oid : null;
  const selectCodeCommit = (oid: string | null) => {
    setCodeCommitScope({ pullRequestKey, oid });
  };
  const openCommit = (oid: string) => {
    selectCodeCommit(oid);
    selectTab("code");
  };
  const [codeRevealRequest, setCodeRevealRequest] = useState<{
    readonly path: string;
    readonly nonce: number;
  } | null>(null);
  const openFileInCode = (path: string) => {
    selectCodeCommit(null);
    setCodeRevealRequest((previous) => ({ path, nonce: (previous?.nonce ?? 0) + 1 }));
    void loadCodeTab();
    selectTab("code");
  };
  // Cached activity can predate a linked comment, so a miss waits for one host read. `after` is
  // when that read's invalidation finished; null while it runs.
  const revealHostRead = useRef<{ readonly url: string; readonly after: number | null } | null>(
    null,
  );
  const settleReveal = (url: string) => {
    revealHostRead.current = null;
    onRevealSettled?.(url);
  };
  const followLink = useEffectEvent(() => {
    if (revealUrl === undefined) return;
    const next = linkedTab(revealAnchor);
    if (next === null) return settleReveal(revealUrl);
    if (next === "code") {
      selectCodeCommit(pullRequestLinkCommit(revealUrl));
      void loadCodeTab();
    }
    selectTab(next);
    // These name a tab, not a place in it.
    if (revealAnchor?.kind === "code" || revealAnchor?.kind === "commits") settleReveal(revealUrl);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a clicked link lives in the panel store and selects its tab even when the panel is already mounted
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- link navigation selects the PR tab and commit scope
    followLink();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each clicked link is a navigation request
  }, [revealUrl]);
  // Hidden Code tabs must not fetch later pull requests' diffs.
  const mountedTabs =
    tabMountState.key === tabScopeKey ? tabMountState.tabs : new Set<PullRequestDetailTab>([tab]);
  if (tabMountState.key !== tabScopeKey) {
    setTabMountState({ key: tabScopeKey, tabs: new Set([tab]) });
  } else if (!tabMountState.tabs.has(tab)) {
    setTabMountState({ key: tabScopeKey, tabs: new Set(tabMountState.tabs).add(tab) });
  }
  // A pointer on the Code tab reads the page it opens on; only intent costs the host a read.
  const [codeIntentKey, setCodeIntentKey] = useState<string | null>(null);
  useEnvironmentQuery(
    codeIntentKey === pullRequestKey && !mountedTabs.has("code")
      ? pullRequestEnvironment.diff({ environmentId, input: { ...reference } })
      : null,
  );
  // A pointer passing over a tab is not intent; it must rest like a list row does.
  const tabIntentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A rest timer still pending when the panel unmounts must not read for a closed panel.
  useEffect(() => () => clearTimeout(tabIntentTimer.current), []);
  // Scoped to the pull request key so query updates keep tab handlers stable
  // while a pending hover timer still targets the pull request that started it.
  const handleTabIntent = (item: PullRequestDetailTab) => {
    if (pullRequestTabUsesActivity(item)) setActivityIntentKey(pullRequestKey);
    if (item !== "code") return;
    void loadCodeTab();
    setCodeIntentKey(pullRequestKey);
  };
  const [condensedByTab, setCondensedByTab] = useState<
    Partial<Record<PullRequestDetailTab, boolean>>
  >(() => condensedByScopeKey.get(tabScopeKey) ?? {});
  const condensed = condensedByTab[tab] ?? false;
  const [scrolledByTab, setScrolledByTab] = useState<
    Partial<Record<PullRequestDetailTab, boolean>>
  >({});
  const scrollerByTab = useRef<Partial<Record<PullRequestDetailTab, HTMLElement | null>>>({});
  const [scrollerRefs] = useState(() => ({
    summary: (node: HTMLElement | null) => {
      scrollerByTab.current.summary = node;
    },
    timeline: (node: HTMLElement | null) => {
      scrollerByTab.current.timeline = node;
    },
    code: (node: HTMLElement | null) => {
      scrollerByTab.current.code = node;
    },
  }));
  const foldRef = useRef<HTMLDivElement | null>(null);
  const condensedRowRef = useRef<HTMLDivElement | null>(null);
  const compensationRef = useRef<{
    tab: PullRequestDetailTab;
    scroller: HTMLElement;
    target: number;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores the scroller's scrollTop before paint after the header condenses
  useLayoutEffect(() => {
    const compensation = compensationRef.current;
    if (compensation === null) return;
    compensationRef.current = null;
    if (
      !condensed ||
      compensation.tab !== tab ||
      scrollerByTab.current[tab] !== compensation.scroller
    )
      return;
    compensation.scroller.scrollTop = Math.max(0, compensation.target);
  }, [condensed, tab]);
  const [titleScope, setTitleScope] = useState<{
    readonly pullRequestKey: string;
    readonly text: string;
  } | null>(null);
  const titleDraft = titleScope?.pullRequestKey === pullRequestKey ? titleScope.text : null;
  const lastSelectedMergeMethod = useUiStateStore((state) => state.pullRequestMergeMethod);
  const setLastSelectedMergeMethod = useUiStateStore((state) => state.setPullRequestMergeMethod);
  const resolveProjectDefaultMergeMethod = usePullRequestDefaultMergeMethodResolver(
    environmentId,
    reference.projectId,
  );
  const projectDefaultMergeMethod = resolveProjectDefaultMergeMethod();
  const [mergeMethodSelection, setMergeMethodSelection] = useState<{
    readonly pullRequestKey: string;
    readonly method: PullRequestMergeMethod;
  } | null>(null);
  const setMergeMethod = (method: PullRequestMergeMethod) => {
    setMergeMethodSelection({ pullRequestKey, method });
  };
  const inlineConfirm = useInlineActionConfirm(pullRequestKey);
  const [handoff, setHandoff] = useState<string | null>(null);
  const turnRefresh = usePullRequestTurnRefresh(environmentId, reference);
  const handoffSummary = detail ?? sharedSummary;
  const terminology = sourceControlClients.get(
    handoffSummary?.provider ?? listEntry?.provider ?? referenceHost.provider,
  ).changeRequest;
  const { copyToClipboard: copyReference } = useCopyToClipboard<string>({
    target: {
      target: `${terminology.singular} reference`,
      unavailableMessage: msg`Clipboard API is unavailable while copying ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} reference.`,
      failureMessage: msg`Failed to copy ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} reference to the clipboard.`,
    },
    onError: (error, failureTitle) =>
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: error.message,
      }),
  });
  const copyUrl = handoffSummary?.url ?? referenceHost.url;
  usePaneCommands(
    {
      ...(copyUrl
        ? {
            "thread.copyReference": (event: KeyboardEvent) => {
              if (isCommandPaletteOpen(view)) return false;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat)
                void copyThreadReference(pullRequestCopyTarget(copyUrl, terminology.shortLabel, m));
            },
          }
        : {}),
      "pullRequest.copyNumber": (event) => {
        if (isCommandPaletteOpen(view)) return false;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat)
          copyReference(
            `#${reference.number}`,
            m(
              msg`Failed to copy ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "MR",
                  cr: "change request",
                  other: "PR",
                },
              )} number`,
            ),
          );
      },
    },
    {
      enabled: shortcutsEnabled && !backgroundThread,
      capture: true,
      context: getShortcutContext,
    },
  );
  const autoMergeKey = `${pullRequestKey}:${detail?.autoMergeMethod ?? ""}`;
  const [seenAutoMergeKey, setSeenAutoMergeKey] = useState<string | null>(null);
  if (seenAutoMergeKey !== autoMergeKey) {
    setSeenAutoMergeKey(autoMergeKey);
    if (detail?.autoMergeMethod !== undefined) setMergeMethod(detail.autoMergeMethod);
  }
  const repositoryUrl =
    detail === null
      ? null
      : (sourceControlClients.parseChangeRequestUrl(detail.url)?.link.repositoryUrl ?? null);
  const hostClient = sourceControlClients.get(detail?.provider);
  const openOnHostText = openOnHostLabel(hostClient, resolve);
  const markdownContext = pullRequestMarkdownContext(
    detail?.provider ?? null,
    detail?.url ?? null,
    detail?.repository ?? null,
    threadRef,
  );
  const authorProfileUrl =
    detail?.author && repositoryUrl !== null
      ? hostClient.authorProfileUrl(detail.author, repositoryUrl)
      : null;
  const checkoutCommand = handoffSummary
    ? pullRequestCheckoutCommand(
        handoffSummary.provider,
        handoffSummary.number,
        handoffSummary.headBranch,
        detail?.headRepositoryNameWithOwner,
        sourceControlClients.parseChangeRequestUrl(handoffSummary.url)?.link.repositoryUrl ?? null,
      )
    : loadingCheckoutCommand;
  const branchRefsQuery = useEnvironmentQuery(
    detail === null
      ? null
      : vcsEnvironment.listRefs({
          environmentId,
          input: {
            cwd: detail.workspaceRoot,
            includeMatchingRemoteRefs: true,
            limit: 2,
          },
        }),
  );
  const isStackedPullRequest =
    detail !== null &&
    isStackedPullRequestBase(detail.baseBranch, branchRefsQuery.data?.refs ?? []);
  const stackReference = pullRequestStackReference(detail, reference, supportsThreadPullRequests);
  const nativeStackQuery = usePullRequestStack(environmentId, stackReference);
  const nativeStack = nativeStackQuery.data;
  const supportsStackActions =
    supportsThreadPullRequests &&
    detail?.capabilities.stacks === true &&
    detail.capabilities.stackActions === true;
  const canMergeSinglePullRequest = allowsSinglePullRequestMerge({
    supportsStackActions,
    hasStack: nativeStack !== null,
    stackPending: !nativeStackQuery.isFresh,
    stackError: nativeStackQuery.error,
  });
  const stackOwnsMerge = supportsStackActions && nativeStack !== null;
  const stackAutoMerge = supportsStackActions && detail?.capabilities.stackAutoMerge === true;
  const mergeBlockedReason = canMergeSinglePullRequest
    ? null
    : nativeStackQuery.error
      ? gt`Couldn't check stack membership`
      : gt`Checking stack membership…`;
  const activityPending = activityQuery.isPending && activity === null;
  const activityError = activity === null ? activityQuery.error : null;
  // Reads only the refresh functions: the query views are new whenever a read starts or settles,
  // and this goes to every comment's reaction bar and resolve button.
  const { refresh: refreshDetailQuery } = detailQuery;
  const { refresh: refreshActivityQuery } = activityQuery;
  const { refresh: refreshNativeStack } = nativeStackQuery;
  const refreshDetail = () => {
    refreshDetailQuery();
    if (loadActivity) refreshActivityQuery();
    refreshNativeStack();
  };
  const [refreshToken, setRefreshToken] = useState(0);
  const seenHeadKey = `${environmentId}:${pullRequestKey}`;
  const [storedSeenHead, setSeenHead] = useState<ReturnType<typeof seenPullRequestHead> | null>(
    null,
  );
  // A stored answer paints first, so only a settled read counts as shown.
  const seenHead = seenPullRequestHead(
    storedSeenHead,
    seenHeadKey,
    detailQuery.isPending ? undefined : detail?.headSha,
  );
  if (seenHead !== storedSeenHead) setSeenHead(seenHead);
  const shownHeadSha = seenHead.sha ?? detail?.headSha;
  const unseenHeadSha =
    detail?.state === "open" && detail.headSha !== shownHeadSha ? detail.headSha : undefined;
  const [activityRevision, setActivityRevision] = useState<{
    readonly key: string;
    readonly updatedAt: string;
  } | null>(null);
  const [activityRevalidations, setActivityRevalidations] = useState(0);
  const coreUpdatedAt = coreDetail?.updatedAt ?? null;
  if (
    loadActivity &&
    coreUpdatedAt !== null &&
    (activityRevision?.key !== tabScopeKey || activityRevision.updatedAt !== coreUpdatedAt)
  ) {
    const next = { key: tabScopeKey, updatedAt: coreUpdatedAt };
    if (!shouldRefreshPullRequestActivity(activityRevision, next)) {
      setActivityRevision(next);
    } else if (!activityQuery.isPending) {
      // Interrupting a mutation's activity refresh can leave SWR displaying stale data.
      setActivityRevision(next);
      setActivityRevalidations((count) => count + 1);
      setRefreshToken((token) => token + 1);
    }
  }
  const revalidateActivity = useEffectEvent(() => {
    if (loadActivity) activityQuery.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the activity query after commit when render counts a new detail revision
  useEffect(() => {
    if (activityRevalidations > 0) revalidateActivity();
  }, [activityRevalidations]);
  useLiveRefresh(
    () => {
      detailQuery.refresh();
    },
    { key: `pull-request:${environmentId}:${pullRequestKey}` },
  );
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const [isInvalidating, setIsInvalidating] = useState(false);
  const refreshing = isInvalidating || detailQuery.isPending;
  /** Resolves whether the host cache was invalidated before the refetch. */
  const refetchFromHost = async () => {
    setIsInvalidating(true);
    // Atom commands settle without throwing, so reset always runs.
    const invalidated = await invalidate({ environmentId, input: { reference } });
    refreshDetail();
    setRefreshToken((token) => token + 1);
    setIsInvalidating(false);
    return invalidated._tag === "Success";
  };
  const refreshFromHost = async () => {
    await refetchFromHost();
  };
  const timelineAnchor =
    revealAnchor?.kind !== "timeline"
      ? null
      : detail === null
        ? revealAnchor.anchor
        : resolvePullRequestReviewAnchor(
            revealAnchor.anchor,
            detail.comments,
            detail.reviewThreads,
          );
  // Loaded activity without the linked item, keyed by load so a refetch is checked again.
  const revealMissedAt =
    timelineAnchor !== null &&
    detail !== null &&
    loadActivity &&
    !activityQuery.isPending &&
    !pullRequestConversationItems(detail.comments, detail.reviewThreads).some((item) =>
      pullRequestConversationItemComments(item).some((comment) =>
        pullRequestAnchorMatchesUrl(timelineAnchor, comment.url),
      ),
    )
      ? activityQuery.dataUpdatedAt
      : null;
  const revealReadFailed = revealMissedAt !== null && activityQuery.error !== null;
  const readHostForReveal = useEffectEvent(() => {
    if (revealUrl === undefined || revealMissedAt === null) return;
    const read = revealHostRead.current;
    if (read?.url !== revealUrl) {
      const request = { url: revealUrl, after: null };
      revealHostRead.current = request;
      void refetchFromHost().then((invalidated) => {
        if (revealHostRead.current !== request) return;
        // Without an invalidation the refetch could only repeat the cached read.
        if (!invalidated) return settleReveal(request.url);
        revealHostRead.current = { url: request.url, after: Date.now() };
      });
      return;
    }
    // A read that finished before the invalidation cannot show the item is missing. `after` is
    // stamped once the refetch was requested, so a read in that same millisecond is the new one.
    if (read.after !== null && (revealReadFailed || revealMissedAt >= read.after)) {
      settleReveal(revealUrl);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a linked comment missing from cached activity asks the host once before the link settles
  useEffect(() => {
    readHostForReveal();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each load that misses the linked item is checked against the host read
  }, [revealMissedAt, revealReadFailed, revealUrl]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a host read outliving the panel must not settle a later link
  useEffect(
    () => () => {
      revealHostRead.current = null;
    },
    [],
  );
  const refreshFromHostOnRequest = useEffectEvent(() => void refreshFromHost());
  const appliedForcedToken = useRef(forcedRefreshToken);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new forced refresh token invalidates the host cache and refetches
  useEffect(() => {
    if (appliedForcedToken.current === forcedRefreshToken) return;
    appliedForcedToken.current = forcedRefreshToken;
    refreshFromHostOnRequest();
  }, [forcedRefreshToken]);
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, {
    reportFailure: false,
  });
  const postComment = useAtomCommand(pullRequestEnvironment.comment, {
    reportFailure: false,
  });
  const [pendingAction, setPendingAction] = useState<PullRequestAction | null>(null);
  const actionPending = pendingAction !== null;

  const newThread = useNewThreadHandler();
  const { environments } = useEnvironments();
  const pickableEnvironments =
    context === "page"
      ? resolvePickableEnvironments(
          { environmentId, projectId: reference.projectId },
          projects,
          environments.map((environment) => ({
            environmentId: environment.environmentId,
            label: environment.label,
            machine: resolveEnvironmentMachineKind(environment.serverConfig),
          })),
        )
      : [];
  const [actingScope, setActingScope] = useState<{
    readonly pullRequestKey: string;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const chosenEnvironmentId =
    actingScope?.pullRequestKey === pullRequestKey ? actingScope.environmentId : environmentId;
  const acting =
    pickableEnvironments.find((entry) => entry.environmentId === chosenEnvironmentId) ?? null;
  const actingEnvironmentId = acting?.environmentId ?? environmentId;
  const checkoutRoot =
    acting?.workspaceRoot ?? detail?.workspaceRoot ?? project?.workspaceRoot ?? null;
  const canOperateThread = useEnvironmentScope(actingEnvironmentId, AuthOrchestrationOperateScope);
  const prepareThread = usePreparePullRequestThreadAction({
    environmentId: actingEnvironmentId,
    cwd: checkoutRoot,
  });

  const finishAction = async (
    action: PullRequestAction,
    method?: PullRequestMergeMethod,
    updateMethod?: PullRequestUpdateMethod,
  ) => {
    onActed?.(action, "sent");
    const result = await runAction({
      environmentId,
      input: {
        ...reference,
        action,
        ...mergeHeadPin(action, shownHeadSha),
        ...(method ? { mergeMethod: method } : {}),
        ...(updateMethod ? { updateMethod } : {}),
      },
    });
    setPendingAction(null);
    if (result._tag === "Failure") {
      // Azure DevOps provides no strategy availability; explain policy failures after the attempt.
      const failure = squashAtomCommandFailure(result);
      const hint =
        updateMethod === "rebase"
          ? m(UPDATE_BRANCH_REBASE_FAILURE_HINT)
          : actionFailureHints(changeRequestTermKind(terminology))[action];
      toastManager.add({
        type: "error",
        title: actionFailureLabels(changeRequestTermKind(terminology))[action],
        description: readableFailure(failure, hint),
      });
      // A refused merge usually means new commits, so show what the host has now.
      if (action === "merge" || action === "enable-auto-merge") refreshDetail();
      onActed?.(action, "failed");
      return false;
    }
    if (action === "revert") {
      toastManager.add({
        type: "success",
        title: m(
          msg`Revert ${select(
            { term: changeRequestTermKind(terminology) },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )} opened`,
        ),
      });
    }
    if (action === "delete-branch") {
      toastManager.add({ type: "success", title: m(msg("Branch deleted")) });
    }
    if (pullRequestActionNeedsHostRefresh(action)) {
      void refreshFromHost();
    } else {
      // The action command already showed the reply in the detail or re-read it.
      activityQuery.refresh();
      nativeStackQuery.refresh();
    }
    onActed?.(action, "done", result.value);
    return true;
  };

  const perform = async (
    action: PullRequestAction,
    method?: PullRequestMergeMethod,
    updateMethod?: PullRequestUpdateMethod,
  ) => {
    if (!canWriteSourceControl || pendingAction !== null) return false;
    setPendingAction(action);
    return finishAction(action, method, updateMethod);
  };

  const performCommentAction = async (body: string, action: "close" | "reopen") => {
    if (!canWriteSourceControl || pendingAction !== null) return { commentPosted: false };
    setPendingAction(action);
    const commentResult = await postComment({
      environmentId,
      input: { ...reference, body },
    });
    if (commentResult._tag === "Failure") {
      setPendingAction(null);
      toastManager.add({ type: "error", title: m(msg("Could not post the comment")) });
      return { commentPosted: false };
    }
    const actionSucceeded = await finishAction(action);
    // Refresh the posted comment even if the subsequent state change fails.
    if (!actionSucceeded) refreshDetail();
    return { commentPosted: true };
  };

  type ThreadTask = {
    prompt: string;
    reviewComments?: ReadonlyArray<ReviewCommentContext>;
  };

  const attachTarget = composerDraftTarget ?? null;
  const canPrepareWorktree = prepareThread.isAllowed && canOperateThread;
  const canFixFindings = attachTarget !== null || canPrepareWorktree;
  const handoffLabels = pullRequestHandoffLabels(attachTarget !== null, resolve);
  const guideWriter = useReviewGuideWriter({
    environmentId,
    reference,
    title: detail?.title ?? null,
  });
  const writeGuide = () => {
    void guideWriter.write();
    if (guideWriter.data?.guide == null) selectTab("guide");
  };

  const openThreadWithTask = async (
    projectRef: ReturnType<typeof scopeProjectRef>,
    task: ThreadTask | null,
    opened?: { draftId: DraftId },
  ): Promise<{ draftId: DraftId } | null> => {
    const session =
      opened ??
      (await newThread(projectRef).then(
        (result) => result,
        () => null,
      ));
    if (session === null) return null;
    if (task === null) return session;
    writeHandoffToComposer(session.draftId, task);
    return session;
  };

  const startAsk = async (
    kind: string,
    task: ThreadTask,
    options?: { readonly keepGuide?: boolean },
  ) => {
    if (!detail || handoff !== null) return;
    if (attachTarget !== null) {
      writeHandoffToComposer(attachTarget, task);
      toastManager.add({
        type: "success",
        title: m(msg("Added to the composer")),
        description:
          task.prompt.length > 0
            ? m(msg("The question is in the composer. Read it over, then send."))
            : m(
                msg`The ${select(
                  { term: changeRequestTermKind(terminology) },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )} is in the composer. Type your question, then send.`,
              ),
      });
      return;
    }
    setHandoff(kind);
    const projectRef = scopeProjectRef(actingEnvironmentId, acting?.projectId ?? detail.projectId);
    const opened = await openThreadWithTask(projectRef, task);
    setHandoff(null);
    if (opened !== null && options?.keepGuide === true) {
      const draft = useComposerDraftStore.getState().getDraftSession(opened.draftId);
      if (draft !== null) {
        useRightPanelStore
          .getState()
          .openPullRequest(scopeThreadRef(draft.environmentId, draft.threadId), {
            environmentId,
            projectId: reference.projectId,
            ...(reference.host === undefined ? {} : { host: reference.host }),
            repository: reference.repository,
            number: reference.number,
            url: detail.url,
            detailTab: "guide",
          });
      }
    }
    if (opened === null) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not open a thread")),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("Asked in a thread")),
      description:
        task.prompt.length > 0
          ? m(msg("The question is in the composer. Read it over, then send."))
          : m(
              msg`The ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} is in the composer. Type your question, then send.`,
            ),
    });
  };

  const startHandoff = async (
    kind: string,
    task: { prompt: string; reviewComments?: ReadonlyArray<ReviewCommentContext> } | null,
    mode: "worktree" | "local" = "worktree",
    options?: { readonly preclaimed?: boolean },
  ) => {
    const preclaimed = options?.preclaimed === true;
    const releaseClaim = () => {
      if (preclaimed) setHandoff((current) => (current === kind ? null : current));
    };
    if (!handoffSummary || (!preclaimed && handoff !== null)) {
      releaseClaim();
      return;
    }
    if (attachTarget !== null && task !== null) {
      releaseClaim();
      writeHandoffToComposer(attachTarget, task);
      toastManager.add({
        type: "success",
        title: m(msg("Added to the composer")),
        description: m(msg("The task is in the composer. Read it over, then send.")),
      });
      return;
    }
    if (checkoutRoot === null) {
      releaseClaim();
      return;
    }
    if (
      !prepareThread.isAllowed ||
      !readEnvironmentScope(actingEnvironmentId, AuthSourceControlWriteScope)
    ) {
      releaseClaim();
      return;
    }
    if (
      mode === "worktree" &&
      !readEnvironmentScope(actingEnvironmentId, AuthOrchestrationOperateScope)
    ) {
      releaseClaim();
      return;
    }
    if (!preclaimed) setHandoff(kind);
    const cancel = new AbortController();
    const toastId = toastManager.add({
      type: "loading",
      title: m(
        msg`Preparing the ${select(
          { term: changeRequestTermKind(terminology) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )} checkout...`,
      ),
      onClose: () => {
        cancel.abort();
      },
    });
    const projectRef = scopeProjectRef(
      actingEnvironmentId,
      acting?.projectId ?? handoffSummary.projectId,
    );
    // Checkout setup requires the thread to exist first.
    const opened = await newThread(projectRef).then(
      (session) => session,
      () => null,
    );
    if (cancel.signal.aborted) {
      setHandoff(null);
      return;
    }
    if (opened === null) {
      setHandoff(null);
      toastManager.update(toastId, {
        type: "error",
        title: m(msg("Could not open a thread for the checkout")),
        description: m(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    const checkout = prepareThread.run({
      reference: handoffSummary.url,
      mode,
      threadId: opened.threadId,
    });
    const prepared = await prepareDraftCheckout(
      opened.draftId,
      projectRef,
      mode,
      checkout,
      cancel.signal,
    );
    if (cancel.signal.aborted || prepared._tag === "Cancelled") {
      if (!cancel.signal.aborted) toastManager.close(toastId);
      // Dismissal frees the draft, but the server checkout runs on and a retry would race it.
      void checkout.then(
        () => setHandoff(null),
        () => setHandoff(null),
      );
      return;
    }
    setHandoff(null);
    if (prepared._tag === "Failure") {
      toastManager.update(toastId, {
        type: "error",
        title: m(
          msg`Could not prepare the ${select(
            { term: changeRequestTermKind(terminology) },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )} checkout`,
        ),
        description: checkoutFailureDescription(
          isAtomCommandInterrupted(prepared) ? undefined : squashAtomCommandFailure(prepared),
        ),
      });
      return;
    }
    if (task === null) {
      toastManager.update(
        toastId,
        prepared.value.isOnPullRequestHead
          ? {
              type: "success",
              title: mode === "local" ? m(msg("Checked out here")) : m(msg("Checked out")),
              description:
                mode === "local"
                  ? m(
                      msg`This repository is on the ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )}'s branch, with a thread open on it.`,
                    )
                  : m(
                      msg`The ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )} is in its own worktree, with a thread open on it.`,
                    ),
            }
          : offHeadPullRequestCheckoutToast(terminology),
      );
      return;
    }
    await openThreadWithTask(projectRef, task, opened);
    toastManager.update(
      toastId,
      prepared.value.isOnPullRequestHead
        ? {
            type: "success",
            title: m(msg("Checkout ready")),
            description: m(msg("The task is in the composer. Read it over, then send.")),
          }
        : offHeadPullRequestCheckoutToast(terminology),
    );
  };

  const askAboutPullRequest = () => {
    if (!detail) return;
    void startAsk("ask", {
      ...buildAskAboutPullRequestHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
      }),
    });
  };

  const explainPullRequest = () => {
    if (!detail) return;
    void startAsk("explain", {
      ...buildExplainPullRequestHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
      }),
    });
  };

  const askAboutGuideStop = (stop: PullRequestReviewGuideStop, index: number, question: string) => {
    if (!detail) return;
    void startAsk(
      `guide-stop:${index}`,
      buildAskAboutGuideStopHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        stop: {
          index,
          title: stop.title,
          summary: stop.summary,
          attention: stop.attention?.note ?? null,
          excerpts: stop.excerpts,
        },
        question,
      }),
      { keepGuide: true },
    );
  };

  const addSelectionToAgent = (
    selection: PullRequestAgentSelectionInput,
    options?: { readonly keepGuide?: boolean },
  ) => {
    if (!detail) return;
    void startAsk(
      `selection:${selection.comment.id}`,
      buildAddSelectionToAgentHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        comment: selection.comment,
        request: selection.request,
      }),
      options,
    );
  };

  /**
   * Brings a remark into the composer beside this panel, with the pull request it belongs to,
   * and nothing else: what to ask about it is the reader's to write. A remark on a line travels
   * as its whole conversation, the way fixing one does.
   */
  const addCommentToChat = (subject: PullRequestChatSubject) => {
    if (!detail || attachTarget === null) return;
    const thread =
      subject.kind === "comment"
        ? detail.reviewThreads.find((candidate) =>
            candidate.comments.some((comment) => comment.id === subject.comment.id),
          )
        : undefined;
    const comment = buildPullRequestCommentContext(
      detail,
      thread === undefined ? subject : { kind: "thread", thread },
    );
    if (comment === null) return;
    const store = useComposerDraftStore.getState();
    const reference = buildPullRequestContext({
      number: detail.number,
      title: detail.title,
      url: detail.url,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      state: detail.state,
      isDraft: detail.isDraft,
    });
    const hasReference = (store.getComposerDraft(attachTarget)?.reviewComments ?? []).some(
      (existing) => existing.pullRequest?.url === detail.url,
    );
    // The active editor may be answering a provider question rather than editing this draft.
    if (!hasReference) store.addReviewComment(attachTarget, reference, { insertAtCaret: false });
    store.addReviewComment(attachTarget, comment, { insertAtCaret: false });
    toastManager.add({ type: "success", title: m(msg("Added to the composer")) });
  };

  const startCheckout = (mode: "worktree" | "local") => {
    if (!handoffSummary) return;
    void startHandoff(`checkout:${mode}`, null, mode);
  };

  const startFixFinding = (finding: PullRequestFinding) => {
    if (!detail) return;
    void startHandoff(
      pullRequestFindingKey(finding),
      buildFixFindingHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        finding,
        inThisThread: attachTarget !== null,
      }),
    );
  };

  const findingsFetchAbortRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts an in-flight on-demand activity fetch when switching pull requests or unmounting
  useEffect(() => {
    return () => {
      findingsFetchAbortRef.current?.abort();
      findingsFetchAbortRef.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- switching pull requests cancels any pending activity fetch for the previous PR
  }, [tabScopeKey]);

  const startFixFindings = () => {
    if (!detail || handoff !== null || findingsFetchAbortRef.current !== null) return;
    const buildTask = (loadedActivity: NonNullable<typeof activity>) =>
      buildFixFindingsHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        reviewThreads: loadedActivity.reviewThreads,
        comments: loadedActivity.comments,
        checks: checksStale ? [] : detail.checks,
        commentsTruncated: loadedActivity.commentsTruncated,
        inThisThread: attachTarget !== null,
      });
    if (activity !== null) {
      void startHandoff("findings", buildTask(activity));
      return;
    }
    const controller = new AbortController();
    findingsFetchAbortRef.current = controller;
    setHandoff("findings");
    void (async () => {
      const activityAtom = pullRequestEnvironment.activity({ environmentId, input: reference });
      const fetched = await executeAtomQuery(appAtomRegistry, activityAtom, {
        refresh: shouldRefreshPullRequestActivityRead(
          appAtomRegistry.get(activityAtom),
          PULL_REQUEST_ACTIVITY_STALE_TIME_MS,
        ),
        reportFailure: false,
        signal: controller.signal,
      });
      if (findingsFetchAbortRef.current === controller) {
        findingsFetchAbortRef.current = null;
      }
      if (controller.signal.aborted) {
        setHandoff((current) => (current === "findings" ? null : current));
        return;
      }
      if (fetched._tag !== "Success") {
        setHandoff((current) => (current === "findings" ? null : current));
        toastManager.add({
          type: "error",
          title: m(
            msg`Could not load ${select(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} activity`,
          ),
          description: formatEnvironmentQueryError(fetched.cause),
        });
        return;
      }
      await startHandoff("findings", buildTask(fetched.value), "worktree", { preclaimed: true });
    })();
  };

  const startResolveConflicts = () => {
    if (!handoffSummary) return;
    void startHandoff("conflicts", {
      prompt: buildResolveConflictsPrompt({
        number: handoffSummary.number,
        url: handoffSummary.url,
        headBranch: handoffSummary.headBranch,
        baseBranch: handoffSummary.baseBranch,
        inThisThread: attachTarget !== null,
      }),
    });
  };

  const allowedMergeMethods = allowedPullRequestMergeMethods(detail);
  const currentMergeMethod =
    mergeMethodSelection?.pullRequestKey === pullRequestKey ? mergeMethodSelection.method : null;
  const selectedMergeMethod = resolvePullRequestMergeMethod(
    allowedMergeMethods,
    currentMergeMethod,
    projectDefaultMergeMethod,
    lastSelectedMergeMethod,
  );
  const selectedMergeMethodLabel = resolve(PULL_REQUEST_MERGE_METHOD_LABELS[selectedMergeMethod]);
  const pendingAutoMergeLabel = resolve(AUTO_MERGE_LABELS[selectedMergeMethod]);
  const conflicting = isPullRequestConflicting(detail);
  const autoMergeArmed = detail?.state === "open" && detail.autoMergeEnabled === true;
  const armedMergeMethod = detail?.autoMergeMethod;
  const queue = detail?.mergeQueue;
  const armedAutoMergeLabel = queue
    ? gt`Queued (#${{ position: queue.position }}, ${select({ state: queue.state }, { queued: "waiting", mergeable: "ready to merge", unmergeable: "cannot merge", locked: "locked", other: "awaiting checks" })})`
    : armedMergeMethod
      ? resolve(AUTO_MERGE_LABELS[armedMergeMethod])
      : gt`Auto-merge`;
  const workflowApprovalsRequired =
    detail?.state === "open" ? (detail.workflowApprovalsRequired ?? 0) : 0;
  const freshness = detail === null ? null : resolveBaseFreshness(detail);
  const visibleTabs = resolveFilterOptions(
    TABS.filter((item) => isTabAvailable(item.value)),
    resolve,
  );
  const can = (action: PullRequestAction) =>
    detail?.capabilities.actions.includes(action) === true &&
    detail.viewerPermissions.actions.includes(action);
  const detailChecksState = detail ? pullRequestChecksState(detail.checks) : null;
  const latestChecksState =
    sharedSummary?.checksState === undefined ? detailChecksState : sharedSummary.checksState;
  // List rollups can omit workflows awaiting approval. Only refreshed detail can clear those.
  const checksState =
    latestChecksState !== "failing" &&
    detail?.checks.some((check) => check.status === "action-required")
      ? "pending"
      : latestChecksState;
  const checksStale = checksState !== detailChecksState;
  const reviewOutcomes =
    detail && activity !== null && !detail.commentsTruncated
      ? latestPullRequestReviewOutcomes(detail.comments, detail.commits)
      : null;
  // Without full verdict history, an existing approval would read as missing or a stale one as current.
  const viewerReview =
    detail && reviewOutcomes !== null && !hostClient?.omitsReviewVerdicts
      ? resolvePullRequestViewerReview({
          viewer: detail.viewer,
          author: detail.author,
          state: detail.state,
          isDraft: detail.isDraft,
          canApprove:
            detail.capabilities.review.verdicts.includes("approve") &&
            detail.viewerPermissions.verdicts.includes("approve"),
          outcomes: reviewOutcomes,
        })
      : null;
  const primaryAction = detail
    ? resolvePullRequestPrimaryControl({
        state: detail.state,
        isDraft: detail.isDraft,
        mergeability: detail.mergeability,
        checksState,
        autoMergeEnabled: detail.autoMergeEnabled,
        hasMergeMethod: allowedMergeMethods.length > 0,
        canMerge: !stackOwnsMerge && can("merge"),
        canMarkReady: can("ready"),
        canEnableAutoMerge: !stackOwnsMerge && can("enable-auto-merge"),
      })
    : null;
  const showsDraftToggle =
    detail?.state === "open" &&
    can(detail.isDraft ? "ready" : "draft") &&
    !(detail.isDraft && primaryAction === "ready");
  const showsAutoMerge =
    canMergeSinglePullRequest &&
    detail?.state === "open" &&
    ((autoMergeArmed && can("disable-auto-merge")) ||
      (!autoMergeArmed &&
        primaryAction !== "enable-auto-merge" &&
        !detail.isDraft &&
        !conflicting &&
        can("enable-auto-merge") &&
        allowedMergeMethods.length > 0));
  const showsMergeNow =
    !queue &&
    canMergeSinglePullRequest &&
    detail?.state === "open" &&
    (primaryAction === "enable-auto-merge" || primaryAction === "auto-merge-armed") &&
    can("merge") &&
    !detail.isDraft &&
    !conflicting &&
    allowedMergeMethods.length > 0;
  const showsMergeMethods =
    !queue &&
    detail?.state === "open" &&
    can("merge") &&
    !detail.isDraft &&
    !conflicting &&
    allowedMergeMethods.length > 1;
  const statePresentation = detail
    ? resolvePullRequestState({ state: detail.state, isDraft: detail.isDraft }, resolve)
    : null;
  const showsDeleteBranch = detail !== null && canDeletePullRequestBranch(detail);
  const environmentConnected = environments.some(
    (environment) =>
      environment.environmentId === environmentId && environment.connection.phase === "connected",
  );
  const confirmDeleteBranch = async () => {
    if (detail === null) return;
    const confirmed = await readLocalApi()?.dialogs.confirm(
      [
        m(msg`Delete branch ${{ branch: detail.headBranch }}?`),
        m(
          msg`This deletes ${{ branch: detail.headBranch }} from ${{ repository: detail.headRepositoryNameWithOwner ?? detail.repository }}. Local branches and worktrees are not changed.`,
        ),
      ].join("\n"),
      { variant: "destructive" },
    );
    if (confirmed) void perform("delete-branch");
  };
  const showsApproveWorkflows =
    workflowApprovalsRequired > 0 && !checksStale && can("approve-workflows");
  const checksSummary = checksStale
    ? checksState === null
      ? gt`No checks reported`
      : pullRequestChecksStatePresentation(checksState, resolve).label
    : detail
      ? summarizePullRequestChecks(detail.checks, resolve)
      : null;

  // Checking the branch out, offered from the actions menu and the merge button's menu. Beside a
  // thread the branch is already under the reader's feet, so neither offers it there.
  const checkoutMenuItems = (
    <PullRequestCheckoutMenuItems
      handoff={handoff}
      checkoutRoot={checkoutRoot}
      canPrepareWorktree={canPrepareWorktree}
      canCheckoutHere={prepareThread.isAllowed}
      onCheckout={startCheckout}
    />
  );

  const resolveConflictsControl = (
    <PullRequestResolveConflictsButton
      handoff={handoff}
      unavailable={attachTarget === null && (checkoutRoot === null || !canPrepareWorktree)}
      onResolve={startResolveConflicts}
    />
  );

  // The summary renders every comment; these change with every query state, and a new handler
  // would re-render that whole tree. They are only called from events.
  const settleRevealStable = useStableCallback(settleReveal);
  const startFixFindingStable = useStableCallback(startFixFinding);
  const addCommentToChatStable = useStableCallback(addCommentToChat);
  const refreshFromHostStable = useStableCallback(refreshFromHost);

  const stackMenuProps =
    detail !== null && nativeStack
      ? {
          hostLabel: hostClient.label,
          terminology,
          stack: nativeStack,
          notice: nativeStackQuery.notice,
          syncedAt: nativeStackQuery.dataUpdatedAt,
          onRetry: nativeStackQuery.error ? nativeStackQuery.refresh : undefined,
          reference,
          environmentId,
          shownHeadSha,
          onSelect: onSelectPullRequest,
          mergeMethod: selectedMergeMethod,
          stale: !nativeStackQuery.isFresh,
          canMerge:
            !queue && supportsStackActions && can("merge") && allowedMergeMethods.length > 0,
          conflictsWith:
            detail.state === "open" && detail.mergeability === "conflicting"
              ? detail.baseBranch
              : null,
          canRebase: supportsStackActions && detail.viewerPermissions.stackRebase === true,
          canAutoMerge:
            !queue && stackAutoMerge && can("enable-auto-merge") && allowedMergeMethods.length > 0,
          preferAutoMerge: checksState !== null && checksState !== "passing",
          autoMergeArmed: !queue && stackAutoMerge && autoMergeArmed,
          canCancelAutoMerge: stackAutoMerge && can("disable-auto-merge"),
          onActed: () => {
            refreshDetail();
            onActed?.();
          },
        }
      : null;

  const hasPrimaryButton =
    primaryAction === "resolve" ||
    primaryAction === "ready" ||
    primaryAction === "enable-auto-merge" ||
    primaryAction === "merge";
  const hasPrimaryControl = hasPrimaryButton || primaryAction === "auto-merge-armed";
  const primaryControl = hasPrimaryControl ? (
    <PullRequestPrimaryAction
      primaryAction={primaryAction}
      mergeBlockedReason={mergeBlockedReason}
      handoff={handoff}
      unavailable={attachTarget === null && (checkoutRoot === null || !canPrepareWorktree)}
      onResolve={startResolveConflicts}
      pendingAction={pendingAction}
      perform={perform}
      inlineConfirm={inlineConfirm}
      selectedMergeMethod={selectedMergeMethod}
      selectedMergeMethodLabel={selectedMergeMethodLabel}
      pendingAutoMergeLabel={pendingAutoMergeLabel}
      armedAutoMergeLabel={armedAutoMergeLabel}
    />
  ) : null;
  const stackMergeButton =
    stackMenuProps !== null && stackMenuProps.canMerge && stackMenuProps.conflictsWith === null ? (
      <PullRequestStackMenu {...stackMenuProps} display="merge-button" />
    ) : null;
  const showsArmedNote = autoMergeArmed && primaryAction !== "auto-merge-armed";
  const noteStackMerge = hasPrimaryControl ? stackMergeButton : null;
  const updateMethods = freshness?.methods ?? [];
  const splitMenuHasItems =
    showsMergeMethods ||
    showsMergeNow ||
    showsAutoMerge ||
    updateMethods.length > 0 ||
    context === "page";
  const armedPrimary = primaryAction === "auto-merge-armed";
  const splitMenu =
    !(hasPrimaryButton || armedPrimary) || !splitMenuHasItems || detail === null ? null : (
      <PullRequestPrimaryActionMenu
        showsMergeMethods={showsMergeMethods}
        showsMergeNow={showsMergeNow}
        showsAutoMerge={showsAutoMerge}
        autoMergeArmed={autoMergeArmed}
        isQueued={!!queue}
        allowedMergeMethods={allowedMergeMethods}
        selectedMergeMethod={selectedMergeMethod}
        onSelectMergeMethod={(method) => {
          setMergeMethod(method);
          setLastSelectedMergeMethod(method);
        }}
        pendingAction={pendingAction}
        perform={perform}
        inlineConfirm={inlineConfirm}
        can={can}
        updateMethods={updateMethods}
        showCheckout={context === "page"}
        checkoutMenuItems={checkoutMenuItems}
        showsClose={detail.state === "open" && can("close")}
        singular={terminology.singular}
      />
    );
  const finishedState =
    detail?.state === "merged" || detail?.state === "closed" ? detail.state : null;
  const finishedBadge =
    detail && finishedState ? (
      <PullRequestStateBadge
        tone={finishedState === "merged" ? "merged" : "destructive"}
        icon={
          finishedState === "merged" ? (
            <PullRequestGlyph.merged aria-hidden className="size-3.5" />
          ) : (
            <PullRequestGlyph.closed aria-hidden className="size-3.5" />
          )
        }
        label={
          finishedState === "merged"
            ? gt`Merged into ${{ base: detail.baseBranch }}`
            : gt`Closed without merging`
        }
      />
    ) : null;
  const finishedMenu =
    detail && finishedState && (can("reopen") || can("revert") || showsDeleteBranch) ? (
      <PullRequestFinishedMenuItems
        state={finishedState}
        singular={terminology.singular}
        headBranch={detail.headBranch}
        canReopen={can("reopen")}
        canRevert={can("revert")}
        showsDeleteBranch={showsDeleteBranch}
        environmentConnected={environmentConnected}
        pendingAction={pendingAction}
        perform={perform}
        inlineConfirm={inlineConfirm}
        confirmDeleteBranch={confirmDeleteBranch}
      />
    ) : null;
  const readinessCard =
    detail === null ? null : (
      <TooltipProvider delay={150} closeDelay={150} timeout={400}>
        <PullRequestReadinessCard
          environmentId={environmentId}
          threadRef={threadRef}
          reference={reference}
          detail={detail}
          activityPending={activityPending}
          revealUrl={tab === "summary" ? revealUrl : undefined}
          checksState={checksState}
          checksStale={checksStale}
          checksSummary={checksSummary}
          canApproveWorkflows={showsApproveWorkflows}
          approvingWorkflows={pendingAction === "approve-workflows"}
          approveWorkflows={{
            armed: inlineConfirm.isArmed("approve-workflows"),
            ...inlineConfirm.props("approve-workflows", () => void perform("approve-workflows")),
          }}
          onRefreshChecks={() => void refreshFromHostStable()}
          pendingFinding={handoff}
          fixCheckLabel={handoffLabels.fixCheck}
          {...(canFixFindings ? { onFixFinding: startFixFindingStable } : {})}
          mergeMethodLabel={
            detail.state === "open" && allowedMergeMethods.length > 0 ? selectedMergeMethod : null
          }
          freshness={freshness}
          actionPending={actionPending}
          onUpdateBranch={(method) => void perform("update-branch", undefined, method)}
          resolveConflicts={primaryAction === "resolve" ? null : resolveConflictsControl}
          primary={primaryControl ?? finishedBadge ?? stackMergeButton}
          primaryMenu={splitMenu ?? finishedMenu}
          primaryMenuVariant={
            primaryAction === "resolve" || finishedState === "closed"
              ? "destructive-tint"
              : finishedState === "merged"
                ? "merged-tint"
                : armedPrimary
                  ? "info-tint"
                  : "default"
          }
          note={
            armedPrimary || showsArmedNote || noteStackMerge !== null ? (
              <>
                {armedPrimary ? (
                  <p>
                    <T>The host merges this once its requirements are met.</T>
                  </p>
                ) : null}
                {/* Said under the merge button, because it is the answer to why nobody has */}
                {showsArmedNote ? (
                  <p className="flex items-center gap-1.5 text-info-foreground">
                    <PullRequestGlyph.merged aria-hidden className="size-3.5" />
                    {gt`${{ label: armedAutoMergeLabel }} is on: the host merges this once its requirements are met`}
                  </p>
                ) : null}
                {noteStackMerge}
              </>
            ) : null
          }
        />
      </TooltipProvider>
    );

  const receivesChangesFrom = gt({
    context:
      "screen reader label for an arrow between the base branch, read before it, and the head branch, read after it",
  })`receives changes from`;
  // One line at every width. The head branch is placed first, from the right, at its readable
  // minimum; the base and its arrow follow only if they still fit beside it, otherwise they wrap
  // onto a clipped second line and the head branch takes their room.
  // Each header has its own: the one scrolling swaps out closes its update popover.
  const headerBranches = (hidden: boolean) =>
    detail ? (
      <span className="ml-auto flex h-4.5 min-w-0 max-w-max grow basis-[calc(18ch+--spacing(5))] flex-row-reverse flex-wrap items-center gap-y-1 overflow-clip ps-0.5 font-mono text-caption text-dim-foreground">
        <span className="ms-1.5 flex shrink-0 items-center gap-1.5">
          <PullRequestBaseBranch
            baseBranch={detail.baseBranch}
            stacked={isStackedPullRequest}
            behind={freshness !== null}
          />
          <ArrowLeftIcon aria-label={receivesChangesFrom} className="size-3 shrink-0" />
        </span>
        <span className="order-first ms-1.5 flex min-w-0 max-w-max grow basis-[calc(18ch+--spacing(3))] items-center gap-1.5">
          {freshness ? (
            <PullRequestBaseFreshnessWarning
              baseBranch={detail.baseBranch}
              freshness={freshness}
              pending={actionPending}
              onUpdate={(method) => void perform("update-branch", undefined, method)}
              hidden={hidden}
              iconClassName="size-3"
            />
          ) : null}
          <PullRequestCopyableCode
            key={detail.headBranch}
            className="rounded-kbd bg-secondary px-1.5 py-px text-muted-foreground"
            value={detail.headBranch}
            target={{
              target: "branch name",
              unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
              failureMessage: msg("Failed to copy branch name to the clipboard."),
            }}
            copyLabel={gt`Copy ${select(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} branch`}
            copiedLabel={gt`Branch name copied`}
            tooltipDetail={
              <span className="flex items-center gap-1">
                {detail.baseBranch}
                <ArrowLeftIcon aria-label={receivesChangesFrom} className="size-3 shrink-0" />
                {detail.headBranch}
              </span>
            }
          />
        </span>
      </span>
    ) : null;

  if (detailQuery.isPending && !detail) {
    return (
      <PullRequestDetailGhost
        seed={matchingListEntry}
        summary={sharedSummary}
        number={reference.number}
        tabs={visibleTabs}
        activeTab={tab}
        threadRef={threadRef}
        {...(onBack ? { onBack } : {})}
        {...(onClose ? { onClose } : {})}
      />
    );
  }

  return (
    <div
      className="relative flex h-[calc(100%+var(--surface-top-inset,0px))] min-h-0 w-full flex-col bg-(--code-surface) pt-under-header"
      data-surface-reaches-under-header=""
    >
      {threadPickerOpen && detail ? (
        <PullRequestThreadLinks
          key={`${environmentId}:${detail.url}`}
          display="picker"
          environmentId={environmentId}
          reference={reference}
          url={detail.url}
          threadRef={null}
          onPickerOpenChange={setThreadPickerOpen}
        />
      ) : null}
      <div
        className={cn(
          "@container/pr-header grid min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2",
          !detail && !onClose && "hidden",
        )}
      >
        <PullRequestDetailCrumbs
          detail={detail}
          threadRef={threadRef}
          toneClassName={statePresentation?.toneClassName ?? null}
          repositoryUrl={repositoryUrl}
          openOnHostText={openOnHostText}
          onBack={onBack}
        >
          {detail ? (
            <>
              {detail.visibility === "private" ? <PullRequestPrivateBadge /> : null}
              {/* What no longer fits wraps onto a clipped second line: the file count, then the
                  stat, then the stack. An empty first item lets the first real one wrap too. */}
              <span className="flex h-5 min-w-0 grow flex-wrap items-center gap-y-1 overflow-clip [overflow-clip-margin:2px]">
                <span aria-hidden className="h-full" />
                {stackMenuProps !== null ? (
                  <span className="me-1.5 inline-flex shrink-0 @max-2xs/pr-header:hidden">
                    <PullRequestStackMenu {...stackMenuProps} display="trigger" />
                  </span>
                ) : supportsStackActions && nativeStackQuery.error ? (
                  <span className="me-1.5 inline-flex shrink-0">
                    <Button variant="ghost" size="micro" onClick={nativeStackQuery.refresh}>
                      <T>Retry stack lookup</T>
                    </Button>
                  </span>
                ) : null}
                <span className="ml-auto flex h-lh w-min max-w-max grow flex-row-reverse flex-wrap items-baseline overflow-clip text-caption text-muted-foreground">
                  <span aria-hidden className="h-full self-start" />
                  <span
                    className="order-last me-1.5 inline-flex items-baseline gap-1 tabular-nums"
                    aria-label={gt`${plural(
                      { count: detail.changedFiles },
                      {
                        one: part`${{ formattedCount: detail.changedFiles.toLocaleString() }} changed file`,
                        other: part`${{ formattedCount: detail.changedFiles.toLocaleString() }} changed files`,
                      },
                    )}`}
                  >
                    <FileDiffIcon aria-hidden className="size-3 self-center" />
                    {detail.changedFiles.toLocaleString()}
                  </span>
                  <PullRequestChangeBreakdownStat
                    environmentId={environmentId}
                    reference={reference}
                    additions={detail.additions}
                    deletions={detail.deletions}
                    className="shrink-0 font-mono text-caption"
                    eager
                  />
                </span>
              </span>
            </>
          ) : null}
        </PullRequestDetailCrumbs>
        <div className="mt-2 mr-3 flex h-6 shrink-0 select-none items-center justify-end gap-1">
          {viewerReview !== null ? (
            <PullRequestApproveAction
              key={pullRequestKey}
              environmentId={environmentId}
              reference={reference}
              pullRequestKey={pullRequestKey}
              headSha={shownHeadSha}
              term={changeRequestTermKind(terminology)}
              viewerReview={viewerReview}
              reviewsReadAt={activityQuery.dataUpdatedAt}
              emphasized={
                !stackOwnsMerge &&
                primaryAction !== "merge" &&
                primaryAction !== "enable-auto-merge"
              }
              onFinishReview={() => setOpenReviewRequest((count) => count + 1)}
              onApproved={refreshDetail}
            />
          ) : null}
          {detail && context === "page" ? (
            <TooltipProvider delay={150} closeDelay={150} timeout={400}>
              <PullRequestThreadLinks
                display="count"
                environmentId={environmentId}
                reference={reference}
                url={detail.url}
                threadRef={null}
              />
            </TooltipProvider>
          ) : null}
          {detail ? (
            <PullRequestActionsMenu
              environmentId={environmentId}
              reference={reference}
              pullRequestKey={pullRequestKey}
              detail={detail}
              observedAt={observedAt}
              terminology={terminology}
              threadRef={threadRef}
              linkThreadRef={
                threadRef ?? (typeof composerDraftTarget === "object" ? composerDraftTarget : null)
              }
              onOpenAsWorkspace={
                threadRef !== null && context !== "page" && scrollingWorkspaces
                  ? () => openPullRequestWorkspace(threadRef, reference.number)
                  : undefined
              }
              onThreadPickerOpenChange={setThreadPickerOpen}
              refreshing={refreshing}
              refreshFromHost={refreshFromHost}
              timelineOrder={tab === "timeline" ? timelineOrder : null}
              onToggleTimelineOrder={() =>
                setTimelineOrder((order) => (order === "newest" ? "oldest" : "newest"))
              }
              handoff={handoff}
              attachesToComposer={attachTarget !== null}
              askAboutPullRequest={askAboutPullRequest}
              explainPullRequest={explainPullRequest}
              canFixFindings={canFixFindings}
              startFixFindings={startFixFindings}
              handoffLabels={handoffLabels}
              canWriteGuide={reviewGuidesEnabled && guideWriter.canWrite}
              guideRunning={guideWriter.running}
              guideWritten={guideWriter.data?.guide != null}
              writeGuide={writeGuide}
              pickableEnvironments={pickableEnvironments}
              actingEnvironmentId={actingEnvironmentId}
              onActingEnvironmentChange={(next) =>
                setActingScope({ pullRequestKey, environmentId: next })
              }
              can={can}
              autoMergeArmed={autoMergeArmed}
              showsDraftToggle={showsDraftToggle}
              showsMergeNow={showsMergeNow}
              showsAutoMerge={showsAutoMerge}
              showsMergeMethods={showsMergeMethods}
              allowedMergeMethods={allowedMergeMethods}
              selectedMergeMethod={selectedMergeMethod}
              onSelectMergeMethod={(method) => {
                setMergeMethod(method);
                setLastSelectedMergeMethod(method);
              }}
              showsDeleteBranch={showsDeleteBranch}
              environmentConnected={environmentConnected}
              canWriteSourceControl={canWriteSourceControl}
              onMaintainerEditsSaved={refreshDetail}
              confirmDeleteBranch={confirmDeleteBranch}
              pendingAction={pendingAction}
              perform={perform}
              openOnHostText={openOnHostText}
              copyReference={copyReference}
              inlineConfirm={inlineConfirm}
              showCheckout={context === "page"}
              checkoutMenuItems={checkoutMenuItems}
              onEditTitle={() => {
                scrollerByTab.current[tab]?.scrollTo({ top: 0 });
                setCondensedByTab((previous) => ({ ...previous, [tab]: false }));
                setTitleScope({ pullRequestKey, text: detail.title });
              }}
              repositoryUrl={repositoryUrl}
              checkoutCommand={checkoutCommand}
            />
          ) : null}
          {onClose ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Collapse ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} panel`}
              onClick={onClose}
            >
              <PanelRightIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>

        <div
          className={cn(
            "col-span-2 grid",
            condensed
              ? "grid-rows-[1fr]"
              : "grid-rows-[0fr] transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          )}
        >
          <div
            ref={condensedRowRef}
            className={cn(
              "min-h-0 overflow-hidden transition-[opacity,transform] duration-150 ease-out motion-reduce:transform-none motion-reduce:transition-none",
              condensed
                ? "translate-y-0 opacity-100 delay-50"
                : "translate-y-1 opacity-0 duration-100",
            )}
            inert={!condensed}
            data-workspace-scroll-swap
          >
            {detail ? (
              <div className="flex min-w-0 items-center gap-2 px-4 pt-1 pb-1 text-meta text-muted-foreground">
                <PullRequestActorLabel
                  actor={detail.author}
                  profileUrl={authorProfileUrl}
                  threadRef={threadRef}
                  variant="avatar"
                  className="shrink-0"
                />
                <SharedTooltipTrigger
                  render={
                    <span
                      className="min-w-0 flex-1 truncate font-medium text-foreground"
                      dir={textDirection(detail.title)}
                    >
                      {detail.title}
                    </span>
                  }
                  label={detail.title}
                />
                <span className="shrink-0">
                  <RelativeTime timestamp={detail.updatedAt} />
                </span>
                <span className="hidden min-w-0 flex-1 items-center @2xl/pr-header:flex">
                  {headerBranches(!condensed)}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        <div
          className={cn(
            "col-span-2 grid",
            condensed
              ? "grid-rows-[0fr]"
              : "grid-rows-[1fr] transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          )}
        >
          <div
            ref={foldRef}
            className={cn(
              "min-h-0 overflow-hidden transition-[opacity,transform] duration-150 ease-out motion-reduce:transform-none motion-reduce:transition-none",
              condensed
                ? "-translate-y-1 opacity-0 duration-100"
                : "translate-y-0 opacity-100 delay-50",
            )}
            inert={condensed}
            data-workspace-scroll-swap
          >
            {detail ? (
              <div className="col-span-2 flex min-w-0 flex-col gap-1.5 px-4 pt-1.5 pb-2.5">
                <PullRequestTitleEditor
                  environmentId={environmentId}
                  reference={reference}
                  detail={detail}
                  canWriteSourceControl={canWriteSourceControl}
                  value={titleDraft}
                  onValueChange={(text) =>
                    setTitleScope(text === null ? null : { pullRequestKey, text })
                  }
                />
                {/* One line at every width. Room goes first to the author, then the age, then the
                    branches, by grow factor; the age wraps onto a clipped line when it no longer fits. */}
                <div className="flex min-h-5 min-w-0 items-center text-meta text-muted-foreground">
                  <PullRequestActorLabel
                    actor={detail.author}
                    profileUrl={authorProfileUrl}
                    threadRef={threadRef}
                    className="min-w-4 max-w-max shrink-0 basis-0 grow-[1000000]"
                    tooltipDetail={<RelativeTime timestamp={detail.updatedAt} />}
                  />
                  <span className="flex h-5 min-w-0 max-w-max basis-0 grow-[1000] flex-wrap items-center overflow-clip">
                    <span aria-hidden className="h-full" />
                    <span className="ms-2 shrink-0">
                      <RelativeTime timestamp={detail.updatedAt} />
                    </span>
                  </span>
                  {headerBranches(condensed)}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {unseenHeadSha !== undefined && shownHeadSha !== undefined ? (
          <div className="col-span-2 px-4 pb-2">
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertDescription>
                {gt`New commits were pushed. A merge or review still applies to ${{ sha: shownHeadSha.slice(0, 7) }}.`}
              </AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={isInvalidating}
                  onClick={() => {
                    // The pin moves once the host read that reloads the diff has been asked for.
                    void refetchFromHost().then(() =>
                      setSeenHead({ key: seenHeadKey, sha: unseenHeadSha }),
                    );
                  }}
                >
                  {gt`Load new commits`}
                </Button>
              </AlertAction>
            </Alert>
          </div>
        ) : null}
        {detail ? (
          <nav
            className="col-span-2 flex min-w-0 items-center px-4 pt-1.5 pb-3"
            aria-label={gt`${select(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} tabs`}
          >
            <ToggleGroup
              className="relative w-full"
              size="segmented-wide"
              variant="segmented-slide"
              value={[tab]}
              onValueChange={(next) => {
                const nextTab = visibleTabs.find((item) => item.value === next[0])?.value;
                if (nextTab) selectTab(nextTab);
              }}
            >
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute top-px left-px h-6 rounded-md surface-raised",
                  tabMotionActive && "transition-transform ease-out",
                )}
                style={{
                  width: `calc((100% - 2px - ${visibleTabs.length - 1} * 0.125rem) / ${visibleTabs.length})`,
                  transform: `translateX(calc(${Math.max(
                    0,
                    visibleTabs.findIndex((item) => item.value === tab),
                  )} * (100% + 0.125rem)))`,
                  ...(tabMotionActive ? { transitionDuration: `${tabMotionMs}ms` } : {}),
                }}
              />
              {visibleTabs.map((item) => (
                <Toggle
                  key={item.value}
                  value={item.value}
                  className="@container/pr-tab flex-1"
                  onPointerEnter={
                    item.value === "code" || pullRequestTabUsesActivity(item.value)
                      ? () => {
                          clearTimeout(tabIntentTimer.current);
                          tabIntentTimer.current = setTimeout(
                            () => handleTabIntent(item.value),
                            150,
                          );
                        }
                      : undefined
                  }
                  onPointerLeave={
                    item.value === "code" || pullRequestTabUsesActivity(item.value)
                      ? () => clearTimeout(tabIntentTimer.current)
                      : undefined
                  }
                  onFocus={
                    item.value === "code" || pullRequestTabUsesActivity(item.value)
                      ? () => handleTabIntent(item.value)
                      : undefined
                  }
                >
                  <item.icon aria-hidden className="hidden @max-[4.25em]/pr-tab:block" />
                  <span className="@max-[4.25em]/pr-tab:sr-only">{item.label}</span>
                </Toggle>
              ))}
            </ToggleGroup>
          </nav>
        ) : null}
      </div>
      <div
        className={cn(
          "grid shrink-0",
          tab === "code" && detail ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0 overflow-hidden" inert={tab !== "code" || !detail}>
          <div ref={setCodeToolbarContainer} className="flex px-4 pt-1 pb-2.5" />
        </div>
      </div>

      <SourceControlAppAccessNotice
        environmentId={environmentId}
        provider={detail?.provider ?? referenceHost.provider}
        host={reference.host}
        repository={reference.repository}
        className="border-b border-(--detail-separator)"
      />
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col overflow-hidden border-t",
          detail && scrolledByTab[tab] ? "border-(--detail-separator)" : "border-transparent",
        )}
        onScrollCapture={(event) => {
          const scroller = scrollerByTab.current[tab];
          if (event.target !== scroller || scroller === null || scroller === undefined) return;
          const top = scroller.scrollTop;
          if (top > 0 !== (scrolledByTab[tab] ?? false)) {
            setScrolledByTab({ ...scrolledByTab, [tab]: top > 0 });
          }
          const previous = condensedByTab[tab] ?? false;
          const foldHeight = foldRef.current?.scrollHeight ?? 0;
          let next = previous;
          if (previous) {
            if (top < 4 && foldHeight > 0) next = false;
          } else if (foldHeight > 0 && top > foldHeight + 32) {
            const chromeDelta = foldHeight - (condensedRowRef.current?.scrollHeight ?? 0);
            compensationRef.current = { tab, scroller, target: top - chromeDelta };
            next = true;
          }
          if (next === previous) return;
          const nextByTab = { ...condensedByTab, [tab]: next };
          condensedByScopeKey.set(tabScopeKey, nextByTab);
          setCondensedByTab(nextByTab);
        }}
      >
        {detailQuery.error && !detail ? (
          <PullRequestsUnavailableState
            {...(isPullRequestNotFound(detailQuery.failure)
              ? {
                  title: gt`${select(
                    { term: changeRequestTermKind(terminology) },
                    {
                      mr: "Merge request",
                      cr: "Change request",
                      other: "Pull request",
                    },
                  )} #${{ number: reference.number }} not found`,
                  error: gt`It may be an issue rather than a ${select(
                    { term: changeRequestTermKind(terminology) },
                    {
                      mr: "merge request",
                      cr: "change request",
                      other: "pull request",
                    },
                  )}, or this account can't see it.`,
                }
              : { error: detailQuery.error })}
            refreshing={detailQuery.isPending}
            onRetry={refreshDetail}
            {...(unavailableHostUrl
              ? {
                  host: {
                    url: unavailableHostUrl,
                    threadRef,
                    openLabel: openOnHostLabel(
                      sourceControlClients.get(referenceHost.provider),
                      resolve,
                    ),
                  },
                }
              : {})}
          />
        ) : detail ? (
          <PullRequestMarkdownContext value={markdownContext}>
            {mountedTabs.has("summary") ? (
              <div {...tabPaneProps("summary")}>
                <PullRequestSummaryTab
                  scrollerRef={scrollerRefs.summary}
                  readiness={readinessCard}
                  revealUrl={tab === "summary" ? revealUrl : undefined}
                  onRevealSettled={settleRevealStable}
                  environmentId={environmentId}
                  threadRef={threadRef}
                  reference={reference}
                  detail={detail}
                  observedAt={observedAt}
                  activityPending={activityPending}
                  activityError={activityError}
                  pendingFinding={handoff}
                  fixFindingLabel={handoffLabels.fixFinding}
                  {...(canFixFindings ? { onFixFinding: startFixFindingStable } : {})}
                  {...(attachTarget === null ? {} : { onAddToChat: addCommentToChatStable })}
                  onRefresh={refreshDetail}
                />
              </div>
            ) : null}
            {mountedTabs.has("guide") ? (
              <div
                {...tabPaneProps("guide")}
                // Read by the guide run notifier, which stays quiet for a guide on screen.
                data-guide-shown={tab === "guide" ? guideKey : undefined}
              >
                <PullRequestGuideTab
                  environmentId={environmentId}
                  reference={reference}
                  active={tab === "guide"}
                  title={detail.title}
                  workspaceRoot={detail.workspaceRoot}
                  canComment={
                    detail.capabilities.review.inlineComment && detail.viewerPermissions.comment
                  }
                  rangeComments={detail.capabilities.review.rangeComment === true}
                  completionScope={pullRequestCompletionScope(detail, environmentId, reference)}
                  onAskAboutLines={(comment, request) =>
                    addSelectionToAgent({ comment, request }, { keepGuide: true })
                  }
                  onAskAboutStop={askAboutGuideStop}
                  onFinishReview={
                    detail.capabilities.review.verdicts.some((verdict) =>
                      detail.viewerPermissions.verdicts.includes(verdict),
                    )
                      ? () => setOpenReviewRequest((count) => count + 1)
                      : null
                  }
                  onOpenFile={openFileInCode}
                  onTourShown={onGuideShown}
                />
              </div>
            ) : null}
            {mountedTabs.has("timeline") ? (
              <div {...tabPaneProps("timeline")}>
                {activityPending ? (
                  <div tabIndex={-1} data-workspace-focus-default className="h-full outline-none">
                    <PullRequestTimelineGhost />
                  </div>
                ) : activityError ? (
                  <PullRequestActivityUnavailableState
                    error={activityError}
                    term={changeRequestTermKind(terminology)}
                    onRetry={activityQuery.refresh}
                  />
                ) : (
                  <PullRequestTimelineTab
                    scrollerRef={scrollerRefs.timeline}
                    detail={detail}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    order={timelineOrder}
                    onOpenCommit={openCommit}
                    {...(attachTarget === null ? {} : { onAddToChat: addCommentToChat })}
                    onOpenCode={openFileInCode}
                  />
                )}
              </div>
            ) : null}
            {mountedTabs.has("code") ? (
              <div {...tabPaneProps("code")}>
                <Suspense
                  fallback={
                    // Loading placeholders hold panel focus until the tab's scroller replaces them.
                    <div tabIndex={-1} data-workspace-focus-default className="h-full outline-none">
                      <DiffPanelLoadingState
                        label={gt`Loading ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )} diff...`}
                      />
                    </div>
                  }
                >
                  <PullRequestCodeTab
                    scrollerRef={scrollerRefs.code}
                    toolbarContainer={codeToolbarContainer}
                    onAddToAgentSelection={addSelectionToAgent}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    reference={reference}
                    detail={detail}
                    selectedCommitOid={selectedCodeCommitOid}
                    onSelectedCommitChange={selectCodeCommit}
                    pendingFinding={handoff}
                    fixFindingLabel={handoffLabels.fixFinding}
                    {...(canFixFindings ? { onFixFinding: startFixFinding } : {})}
                    {...(attachTarget === null ? {} : { onAddToChat: addCommentToChat })}
                    onRefresh={refreshDetail}
                    refreshToken={refreshToken}
                    backgroundRefreshToken={turnRefresh ?? 0}
                    revealRequest={codeRevealRequest}
                    revealUrl={tab === "code" ? revealUrl : undefined}
                    onRevealSettled={settleReveal}
                  />
                </Suspense>
              </div>
            ) : null}
          </PullRequestMarkdownContext>
        ) : null}
      </div>

      {/* Float over the content; do not reserve a footer or padding in the PR tabs. Inset 16 on
          both sides: the content's right line and its bottom padding. */}
      {detail ? (
        <div className="absolute right-4 bottom-4 z-20">
          <PullRequestComposer
            key={JSON.stringify([
              environmentId,
              reference.projectId,
              reference.host,
              reference.repository,
              reference.number,
            ])}
            environmentId={environmentId}
            reference={reference}
            detail={detail}
            shownHeadSha={shownHeadSha}
            actionPending={actionPending}
            onCommentAction={performCommentAction}
            onCommented={refreshDetail}
            onReviewSubmitted={refreshDetail}
            openReviewRequest={openReviewRequest}
          />
        </div>
      ) : null}
    </div>
  );
}
