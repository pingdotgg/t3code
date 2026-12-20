import { useReviewGuideWriter } from "./guide/useReviewGuideWriter";
import { PullRequestActivityUnavailableState } from "./PullRequestActivityUnavailableState";
import {
  parsePullRequestAnchor,
  pullRequestLinkCommit,
  resolvePullRequestReviewAnchor,
  type PullRequestAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { PULL_REQUEST_ACTIVITY_STALE_TIME_MS } from "@t3tools/client-runtime/state/pull-requests";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import { useAtomValue } from "@effect/atom-react";
import { usePullRequestStack } from "~/state/usePullRequestStack";
import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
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
  type PullRequestReviewThread,
  type PullRequestThreadComment,
  resolveEnvironmentMachineKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  ArrowDownUpIcon,
  GitCommitHorizontalIcon,
  MessageSquareIcon,
  CircleDotIcon,
  FileDiffIcon,
  FileTextIcon,
  ListOrderedIcon,
  DiffIcon,
  PackageIcon,
  PanelRightIcon,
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
  type ReactNode,
} from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages, Var, select, plural, part, type Msg } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import type { MessageResolver } from "~/i18n/messages";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { type PullRequestDetailTab, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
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
import type { ReviewCommentContext } from "~/reviewCommentContext";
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
import {
  pullRequestAuthenticationSettingsProvider,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { PullRequestMergeControl } from "./PullRequestMergeControl";
import { PullRequestThreadLinks } from "./PullRequestThreadLinks";
import { vcsEnvironment } from "~/state/vcs";
import { RelativeTime } from "~/components/RelativeTime";
import { useUiStateStore } from "~/uiStateStore";

import { BackgroundThreadContext } from "../chat/backgroundThread";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { MiddleTruncate } from "../ui/middle-truncate";
import {
  PullRequestChecksStatusLine,
  PullRequestDetailHeaderBody,
  PullRequestPrivateBadge,
  PullRequestDetailTabBar,
} from "./PullRequestDetailLayout";
import { PullRequestDetailGhost, PullRequestConversationGhost } from "./PullRequestGhosts";
import { PullRequestCopyableCode } from "./PullRequestCopyableCode";
import { useStableCallback } from "~/hooks/useStableCallback";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  internPullRequestReference,
  pullRequestRefKey,
  usePullRequestDetail,
} from "./usePullRequestDetail";
import { PullRequestActionsMenu } from "./PullRequestActionsMenu";
import {
  PullRequestApproveWorkflowsButton,
  PullRequestCheckoutMenu,
  PullRequestApproveAction,
  PullRequestPrimaryAction,
  PullRequestResolveConflictsButton,
} from "./PullRequestDetailActions";
import { PullRequestBaseBranch } from "./PullRequestBaseBranch";
import { PullRequestDetailCrumbs } from "./PullRequestDetailCrumbs";
import { PullRequestTitleEditor } from "./PullRequestTitleEditor";
import { SourceControlAppAccessNotice } from "../SourceControlAppAccessNotice";
import { DiffPanelLoadingState } from "../DiffPanelShell";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import type { PullRequestAgentSelectionInput } from "./PullRequestCodeTab";
import { openOnHostLabel } from "./pullRequestLinkContextMenu";
import { PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { pullRequestMarkdownExtensions } from "./pullRequestMarkdown.logic";
import { PullRequestComposer } from "./PullRequestComposer";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import { PullRequestCommentsPopover } from "./PullRequestCommentsPopover";
import { getReviewPositionAnchor } from "./PullRequestReviewAnnotation";
import type { PendingReviewComment } from "./pullRequestReviewStore";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";
import {
  latestPullRequestReviewOutcomes,
  buildExplainPullRequestHandoff,
  buildAddSelectionToAgentHandoff,
  buildAskAboutGuideStopHandoff,
  buildAskAboutPullRequestHandoff,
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
  pullRequestTimelineEventMatches,
  buildPullRequestTimeline,
  pullRequestFindingKey,
  pullRequestHandoffLabels,
  PULL_REQUEST_MERGE_METHOD_LABELS,
  checkoutFailureDescription,
  mergeHeadPin,
  seenPullRequestHead,
  readableFailure,
  resolvePullRequestReferenceHost,
  resolvePullRequestPrimaryControl,
  resolvePullRequestViewerReview,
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
import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import {
  pullRequestReviewOutcomeToneClassName,
  PullRequestActorLabel,
  PullRequestMetaLine,
  PullRequestReviewDecisionGlyph,
  PullRequestReviewOutcomeIcon,
  pullRequestChecksState,
  pullRequestChecksStatePresentation,
  resolvePullRequestState,
  summarizePullRequestChecks,
} from "./pullRequestPresentation";
import { resolveFilterOptions } from "./pullRequestListOptions";
import { PullRequestGuideTab } from "./PullRequestGuideTab";
import { guideRunKey, useGuideRunStore } from "./guide/guideRunStore";

import { changeRequestTermKind, type ChangeRequestTermKind } from "./changeRequestTerm";

const actionFailureLabels = (
  term: ChangeRequestTermKind,
  m: MessageResolver,
): Record<PullRequestAction, string> => ({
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
  ready: m(msg`Could not mark this ready for review`),
  draft: m(msg`Could not convert this to a draft`),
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
  "update-branch": m(msg`Could not update this branch`),
  "enable-auto-merge": m(msg`Could not turn on auto-merge`),
  "disable-auto-merge": m(msg`Could not turn off auto-merge`),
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
  "delete-branch": m(msg`Could not delete this branch`),
  "approve-workflows": m(msg`Could not approve workflows`),
});

const actionFailureHints = (
  term: ChangeRequestTermKind,
  m: MessageResolver,
): Record<PullRequestAction, string> => ({
  merge: m(
    msg`The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.`,
  ),
  ready: m(msg`The host refused it. Check that you have write access to this repository.`),
  draft: m(msg`The host refused it. Check that you have write access to this repository.`),
  close: m(msg`The host refused it. Check that you have write access, or that you opened it.`),
  reopen: m(
    msg`The host refused it. Check that you have write access, and that the branch still exists.`,
  ),
  "update-branch": m(
    msg`The host refused it. Check that you have write access to the branch (a fork branch also needs its author to allow edits from maintainers), and that it does not conflict with the base.`,
  ),
  "enable-auto-merge": m(
    msg`The host refused it. Check that this repository allows auto-merge, that you have write access, and that there is something left for it to wait on.`,
  ),
  "disable-auto-merge": m(
    msg`The host refused it. Check that you have write access, and that the merge has not already happened.`,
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
    msg`The host refused it. Check that you have write access to the source repository and that the branch has not moved since this page loaded.`,
  ),
  "approve-workflows": m(
    msg`The host refused it. Check that you have Actions write access and that these workflow runs are still awaiting approval.`,
  ),
});

const AUTO_MERGE_LABELS: Record<PullRequestMergeMethod, string | Msg> = {
  merge: msg`Auto-merge (merge)`,
  squash: msg`Auto-merge (squash and merge)`,
  rebase: msg`Auto-merge (rebase and merge)`,
  "fast-forward": msg`Auto-merge (fast-forward merge)`,
};

const UPDATE_BRANCH_REBASE_FAILURE_HINT = msg`The host refused it. A rebase stops at the first commit that does not apply cleanly; updating with a merge commit may still work.`;

const TABS: ReadonlyArray<{ value: PullRequestDetailTab; label: string | Msg; icon: ReactNode }> = [
  {
    value: "summary",
    label: msg({ context: "pull request tab" })`Overview`,
    icon: <FileTextIcon aria-hidden />,
  },
  {
    value: "guide",
    label: msg({ context: "pull request tab" })`Guide`,
    icon: <ListOrderedIcon aria-hidden />,
  },
  {
    value: "code",
    label: msg({ context: "pull request tab" })`Code`,
    icon: <DiffIcon aria-hidden />,
  },
  {
    value: "artifacts",
    label: msg({ context: "pull request tab" })`Artifacts`,
    icon: <PackageIcon aria-hidden />,
  },
];

// Defer the diff viewer's worker pool until Code is approached.
const loadCodeTab = () => import("./PullRequestCodeTab");
const PullRequestCodeTab = lazy(loadCodeTab);
const PullRequestArtifactsTab = lazy(() => import("./PullRequestArtifactsTab"));

function reportCheckoutCommandError(error: Error, m: MessageResolver) {
  toastManager.add({
    type: "error",
    title: m(msg("Could not copy checkout command")),
    description: thrownErrorMessage(error, m),
  });
}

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
    case "timeline":
      return "timeline";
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
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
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
  const hostClient = sourceControlClients.get(detail?.provider);
  const artifactsUrl = detail?.capabilities.artifacts
    ? hostClient.changeRequestArtifactsUrl?.(detail.url)
    : null;
  const isTabAvailable = (value: PullRequestDetailTab) =>
    (value !== "code" || codeTabAvailable) &&
    (value !== "guide" || reviewGuidesEnabled) &&
    (value !== "artifacts" || !!artifactsUrl);
  // An unavailable tab falls back without overwriting the saved selection.
  const tab =
    detail === null || isTabAvailable(effectiveTabBeforeDetail)
      ? effectiveTabBeforeDetail
      : "summary";
  const [viewControlsTarget, setViewControlsTarget] = useState<HTMLDivElement | null>(null);
  const selectTab = (next: PullRequestDetailTab) => {
    if (tabOnPage) useGuideRunStore.getState().showPageDetailTab(guideKey, next);
    else setTab(next);
    onTabChange?.(next);
  };
  const [timelineOrder, setTimelineOrder] = useState<"newest" | "oldest">("newest");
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
    readonly line?: number | null;
    readonly side?: "left" | "right";
    readonly threadId?: string;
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
  const openCommentInCode = (location: {
    path: string;
    line: number | null;
    side: "left" | "right";
    threadId?: string;
  }) => {
    selectCodeCommit(null);
    setCodeRevealRequest((previous) => ({ ...location, nonce: (previous?.nonce ?? 0) + 1 }));
    void loadCodeTab();
    selectTab("code");
  };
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
  // Scoped to the pull request key so query updates keep tab handlers stable
  // while a pending hover timer still targets the pull request that started it.
  const handleTabIntent = (item: PullRequestDetailTab) => {
    if (pullRequestTabUsesActivity(item)) setActivityIntentKey(pullRequestKey);
    if (item !== "code") return;
    void loadCodeTab();
    setCodeIntentKey(pullRequestKey);
  };
  // Each tab restores the condensed state its own scrolling left behind.
  const [condensedByTab, setCondensedByTab] = useState<
    Partial<Record<PullRequestDetailTab, boolean>>
  >(() => condensedByScopeKey.get(tabScopeKey) ?? {});
  const condensed = condensedByTab[tab] ?? false;
  const scrollerByTab = useRef<Partial<Record<PullRequestDetailTab, HTMLElement | null>>>({});
  // Fresh ref callbacks would detach and reattach every scroller on each render.
  const [scrollerRefs] = useState(() => ({
    summary: (node: HTMLElement | null) => {
      scrollerByTab.current.summary = node;
    },
    timeline: (node: HTMLElement | null) => {
      scrollerByTab.current.timeline = node;
    },
    guide: (node: HTMLDivElement | null) => {
      scrollerByTab.current.guide = node;
    },
    code: (node: HTMLElement | null) => {
      scrollerByTab.current.code = node;
    },
  }));
  const foldRef = useRef<HTMLDivElement | null>(null);
  const condensedRowRef = useRef<HTMLDivElement | null>(null);
  // Save the target before collapse: the browser may clamp scrollTop as the viewport grows,
  // so applying a delta afterward would compensate twice.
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
  const [handoff, setHandoff] = useState<string | null>(null);
  const turnRefresh = usePullRequestTurnRefresh(environmentId, reference);
  const handoffSummary = detail ?? sharedSummary;
  const terminology = sourceControlClients.get(
    handoffSummary?.provider ?? listEntry?.provider ?? referenceHost.provider,
  ).changeRequest;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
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
        description: thrownErrorMessage(error, resolve),
      }),
  });
  const copyFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (
      !shortcutsEnabled ||
      backgroundThread ||
      event.defaultPrevented ||
      isCommandPaletteOpen(view) ||
      (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
    )
      return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: getShortcutContext(),
    });
    if (command !== "pullRequest.copyNumber") return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat)
      copyReference(
        `#${reference.number}`,
        resolve(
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
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown capture listener for the copy-number shortcut
  useEffect(() => {
    if (!shortcutsEnabled || backgroundThread) return;
    const onKeyDown = (event: KeyboardEvent) => copyFromShortcut(event);
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [backgroundThread, shortcutsEnabled, view]);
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
  const refreshArtifacts = useRef<(() => void) | null>(null);
  const refreshFromHost = async () => {
    await refetchFromHost();
    refreshArtifacts.current?.();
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
    !buildPullRequestTimeline(detail, resolve).some((event) =>
      pullRequestTimelineEventMatches(event, timelineAnchor),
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
    adminOverride = false,
    expectedHeadSha?: string,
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
        ...(adminOverride ? { adminOverride: true } : {}),
        ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
      },
    });
    setPendingAction(null);
    if (result._tag === "Failure") {
      // Azure DevOps provides no strategy availability; explain policy failures after the attempt.
      const failure = squashAtomCommandFailure(result);
      const hint =
        updateMethod === "rebase"
          ? resolve(UPDATE_BRANCH_REBASE_FAILURE_HINT)
          : actionFailureHints(changeRequestTermKind(terminology), resolve)[action];
      toastManager.add({
        type: "error",
        title: actionFailureLabels(changeRequestTermKind(terminology), resolve)[action],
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
        title: resolve(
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
      toastManager.add({ type: "success", title: resolve(msg("Branch deleted")) });
    }
    if (pullRequestActionNeedsHostRefresh(action)) {
      void refetchFromHost();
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
    adminOverride = false,
    expectedHeadSha?: string,
  ) => {
    if (!canWriteSourceControl || pendingAction !== null) return false;
    setPendingAction(action);
    return finishAction(action, method, updateMethod, adminOverride, expectedHeadSha);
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
      toastManager.add({ type: "error", title: resolve(msg("Could not post the comment")) });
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
        title: resolve(msg("Added to the composer")),
        description:
          task.prompt.length > 0
            ? resolve(msg("The question is in the composer. Read it over, then send."))
            : resolve(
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
        title: resolve(msg("Could not open a thread")),
        description: resolve(msg("Try again from the project, or open a thread first.")),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: resolve(msg("Asked in a thread")),
      description:
        task.prompt.length > 0
          ? resolve(msg("The question is in the composer. Read it over, then send."))
          : resolve(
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
        title: resolve(msg("Added to the composer")),
        description: resolve(msg("The task is in the composer. Read it over, then send.")),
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
      title: resolve(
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
        title: resolve(msg("Could not open a thread for the checkout")),
        description: resolve(msg("Try again from the project, or open a thread first.")),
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
        title: resolve(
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
          resolve,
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
              title:
                mode === "local" ? resolve(msg("Checked out here")) : resolve(msg("Checked out")),
              description:
                mode === "local"
                  ? resolve(
                      msg`This repository is on the ${select(
                        { term: changeRequestTermKind(terminology) },
                        {
                          mr: "merge request",
                          cr: "change request",
                          other: "pull request",
                        },
                      )}'s branch, with a thread open on it.`,
                    )
                  : resolve(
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
          : offHeadPullRequestCheckoutToast(terminology, resolve),
      );
      return;
    }
    await openThreadWithTask(projectRef, task, opened);
    toastManager.update(
      toastId,
      prepared.value.isOnPullRequestHead
        ? {
            type: "success",
            title: resolve(msg("Checkout ready")),
            description: resolve(msg("The task is in the composer. Read it over, then send.")),
          }
        : offHeadPullRequestCheckoutToast(terminology, resolve),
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
    toastManager.add({ type: "success", title: resolve(msg("Added to the composer")) });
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
  const addThreadCommentToComposer = (
    thread: PullRequestReviewThread,
    comment: PullRequestThreadComment,
  ) => {
    if (!detail) return;
    const task = buildFixFindingHandoff({
      number: detail.number,
      title: detail.title,
      url: detail.url,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      state: detail.state,
      isDraft: detail.isDraft,
      finding: { kind: "thread", thread: { ...thread, comments: [comment] } },
    });
    void startAsk(
      `comment:${comment.id}`,
      {
        ...task,
        prompt: "",
        reviewComments: task.reviewComments.map((context) => ({
          ...context,
          id: `pull-request-comment:${comment.id}`,
          text: comment.body,
          startIndex: Math.max(0, (thread.startLine ?? thread.line ?? 1) - 1),
        })),
      },
      { keepGuide: true },
    );
  };
  const addPendingToComposer = (comment: PendingReviewComment) => {
    const anchor = getReviewPositionAnchor(comment.position);
    const start = comment.startPosition ? getReviewPositionAnchor(comment.startPosition) : null;
    void startAsk(
      `comment:${comment.id}`,
      {
        prompt: "",
        reviewComments: [
          {
            id: comment.id,
            sectionId: `pull-request:${reference.number}`,
            // oxlint-disable-next-line t3code/no-untranslated-copy -- Stored in the review comment record sent to the agent; localized when displayed.
            sectionTitle: `PR #${reference.number} review`,
            filePath: comment.path,
            startIndex: (start?.line ?? anchor.line) - 1,
            endIndex: anchor.line - 1,
            rangeLabel: `${start ? `L${start.line} to ` : ""}L${anchor.line}${anchor.side === "left" ? " (before)" : ""}`,
            text: comment.body,
            diff: "",
          },
        ],
      },
      { keepGuide: true },
    );
  };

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
          title: resolve(
            msg`Could not load ${select(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} activity`,
          ),
          description: formatEnvironmentQueryError(fetched.cause, resolve),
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

  const selectMergeMethod = (method: PullRequestMergeMethod) => {
    setMergeMethod(method);
    setLastSelectedMergeMethod(method);
  };
  const selectActingEnvironment = (next: EnvironmentId) =>
    setActingScope({ pullRequestKey, environmentId: next });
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
  const canAdminOverride =
    canMergeSinglePullRequest &&
    detail?.viewerPermissions.adminMerge === true &&
    can("merge") &&
    canWriteSourceControl &&
    !detail.isDraft &&
    !conflicting;
  const renderMergeControl = (autoMerge: boolean) =>
    detail ? (
      <PullRequestMergeControl
        key={`${pullRequestKey}:${detail.headSha}:${autoMerge}:${canAdminOverride}`}
        label={autoMerge ? pendingAutoMergeLabel : selectedMergeMethodLabel}
        methodLabel={selectedMergeMethodLabel}
        baseBranch={detail.baseBranch}
        autoMerge={autoMerge}
        canAdminOverride={canAdminOverride}
        pending={actionPending}
        blockedReason={mergeBlockedReason}
        onConfirm={(adminOverride) =>
          perform(
            autoMerge && !adminOverride ? "enable-auto-merge" : "merge",
            selectedMergeMethod,
            undefined,
            adminOverride,
            adminOverride ? (detail.headSha ?? undefined) : undefined,
          )
        }
      />
    ) : null;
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
        resolve(msg`Delete branch ${{ branch: detail.headBranch }}?`),
        resolve(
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
  const reviewOutcomes =
    detail && activity !== null && !detail.commentsTruncated
      ? latestPullRequestReviewOutcomes(detail.comments, detail.commits)
      : null;
  const approvalCount =
    reviewOutcomes?.filter((entry) => entry.outcome === "approved" && !entry.stale).length ?? 0;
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
  const approvalAdvisory = detail?.viewerPermissions.approvalAdvisory === true;

  const checkoutControl =
    context === "page" ? (
      <PullRequestCheckoutMenu
        term={changeRequestTermKind(terminology)}
        handoff={handoff}
        checkoutRoot={checkoutRoot}
        canPrepareWorktree={canPrepareWorktree}
        canCheckoutHere={prepareThread.isAllowed}
        onCheckout={startCheckout}
        pickableEnvironments={pickableEnvironments}
        actingEnvironmentId={actingEnvironmentId}
        onActingEnvironmentChange={selectActingEnvironment}
      />
    ) : null;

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

  if (detailQuery.isPending && !detail) {
    return (
      <PullRequestDetailGhost
        seed={matchingListEntry}
        summary={sharedSummary}
        checkoutCommand={checkoutCommand}
        onCheckoutError={(error) => reportCheckoutCommandError(error, resolve)}
        number={reference.number}
        tabs={visibleTabs}
        activeTab={tab}
        threadRef={threadRef}
        {...(onBack ? { onBack } : {})}
        {...(onClose ? { onClose } : {})}
        actions={
          handoffSummary ? (
            <>
              {handoffSummary.state === "open" && handoffSummary.mergeability === "conflicting"
                ? resolveConflictsControl
                : null}
              {showsMergeNow ? renderMergeControl(false) : null}
              {checkoutControl}
            </>
          ) : undefined
        }
      />
    );
  }

  const detailFailure = detailQuery.failure;
  const settingsProvider = pullRequestAuthenticationSettingsProvider(detailFailure);

  return (
    <div
      data-pull-request-panel
      className="relative flex h-full min-h-0 w-full flex-col bg-background"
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
          detail && "border-b border-border/60",
          !detail && !onClose && "hidden",
        )}
      >
        <PullRequestDetailCrumbs
          detail={detail}
          threadRef={threadRef}
          toneClassName={statePresentation?.toneClassName ?? null}
          condensed={condensed}
          repositoryUrl={repositoryUrl}
          openOnHostText={openOnHostText}
          onBack={onBack}
        />
        <div className="mr-4 flex h-7 shrink-0 select-none items-center justify-end gap-1">
          {detail ? (
            <>
              {detail.visibility === "private" ? <PullRequestPrivateBadge /> : null}
              {context === "page" ? (
                <PullRequestThreadLinks
                  display="count"
                  environmentId={environmentId}
                  reference={reference}
                  url={detail.url}
                  threadRef={null}
                />
              ) : null}
              {!nativeStack && supportsStackActions && nativeStackQuery.error ? (
                <Button variant="ghost" size="xs" onClick={nativeStackQuery.refresh}>
                  <T>Retry stack lookup</T>
                </Button>
              ) : null}
              {nativeStack ? (
                <PullRequestStackMenu
                  hostLabel={hostClient.label}
                  terminology={terminology}
                  stack={nativeStack}
                  notice={nativeStackQuery.notice}
                  onRetry={nativeStackQuery.error ? nativeStackQuery.refresh : undefined}
                  reference={reference}
                  environmentId={environmentId}
                  shownHeadSha={shownHeadSha}
                  onSelect={onSelectPullRequest}
                  mergeMethod={selectedMergeMethod}
                  stale={!nativeStackQuery.isFresh}
                  canMerge={
                    !queue && supportsStackActions && can("merge") && allowedMergeMethods.length > 0
                  }
                  canRebase={supportsStackActions && detail.viewerPermissions.stackRebase === true}
                  canAutoMerge={
                    !queue &&
                    stackAutoMerge &&
                    can("enable-auto-merge") &&
                    allowedMergeMethods.length > 0
                  }
                  preferAutoMerge={checksState !== null && checksState !== "passing"}
                  autoMergeArmed={!queue && stackAutoMerge && autoMergeArmed}
                  canCancelAutoMerge={stackAutoMerge && can("disable-auto-merge")}
                  onActed={() => {
                    refreshDetail();
                    onActed?.();
                  }}
                />
              ) : null}
              {viewerReview !== null ? (
                <PullRequestApproveAction
                  key={pullRequestKey}
                  environmentId={environmentId}
                  reference={reference}
                  pullRequestKey={pullRequestKey}
                  headSha={shownHeadSha}
                  viewerReview={viewerReview}
                  reviewsReadAt={activityQuery.dataUpdatedAt}
                  emphasized={
                    !approvalAdvisory &&
                    !stackOwnsMerge &&
                    primaryAction !== "merge" &&
                    primaryAction !== "enable-auto-merge"
                  }
                  approvalAdvisory={approvalAdvisory}
                  onFinishReview={() => setOpenReviewRequest((count) => count + 1)}
                  onApproved={refreshDetail}
                />
              ) : null}
              <PullRequestPrimaryAction
                primaryAction={primaryAction}
                autoMergeArmed={autoMergeArmed}
                armedAutoMergeLabel={armedAutoMergeLabel}
                statePresentation={statePresentation}
                pendingAction={pendingAction}
                perform={perform}
                resolveConflicts={resolveConflictsControl}
                mergeControl={renderMergeControl}
              />
              {/* Keep checkout beside the menu so host actions arriving on its left cannot
                  move a different action under the reader's pointer. */}
              {showsMergeNow ? renderMergeControl(false) : null}
              {checkoutControl}
              <PullRequestActionsMenu
                environmentId={environmentId}
                reference={reference}
                pullRequestKey={pullRequestKey}
                detail={detail}
                observedAt={observedAt}
                terminology={terminology}
                threadRef={threadRef}
                linkThreadRef={
                  threadRef ??
                  (typeof composerDraftTarget === "object" ? composerDraftTarget : null)
                }
                onThreadPickerOpenChange={setThreadPickerOpen}
                refreshing={refreshing}
                refreshFromHost={refreshFromHost}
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
                onActingEnvironmentChange={selectActingEnvironment}
                can={can}
                autoMergeArmed={autoMergeArmed}
                showsDraftToggle={showsDraftToggle}
                showsMergeNow={showsMergeNow}
                showsAutoMerge={showsAutoMerge}
                showsMergeMethods={showsMergeMethods}
                allowedMergeMethods={allowedMergeMethods}
                selectedMergeMethod={selectedMergeMethod}
                onSelectMergeMethod={selectMergeMethod}
                showsDeleteBranch={showsDeleteBranch}
                environmentConnected={environmentConnected}
                canWriteSourceControl={canWriteSourceControl}
                onMaintainerEditsSaved={refreshDetail}
                confirmDeleteBranch={confirmDeleteBranch}
                pendingAction={pendingAction}
                perform={perform}
                openOnHostText={openOnHostText}
                copyReference={copyReference}
              />
            </>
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
              <div className="col-span-2 min-w-0 px-4 pb-2 pt-1">
                <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <span className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden text-xs text-muted-foreground">
                    <PullRequestActorLabel
                      actor={detail.author}
                      profileUrl={authorProfileUrl}
                      threadRef={threadRef}
                      variant="avatar"
                      className="shrink-0"
                    />
                    <span className="shrink-0">
                      <RelativeTime timestamp={detail.updatedAt} />
                    </span>
                  </span>
                  <span aria-hidden className="h-3 w-px shrink-0 bg-border/70" />
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-2xs text-muted-foreground/65">
                    <PullRequestBaseBranch
                      baseBranch={detail.baseBranch}
                      freshness={freshness}
                      stacked={isStackedPullRequest}
                      pending={actionPending}
                      onUpdate={(method) => void perform("update-branch", undefined, method)}
                      hidden={!condensed}
                      iconClassName="size-3"
                    />
                    <ArrowLeftIcon
                      aria-label={gt({
                        context:
                          "screen reader label for an arrow between the base branch, read before it, and the head branch, read after it",
                      })`receives changes from`}
                      className="size-3 shrink-0 opacity-60"
                    />
                    <SharedTooltipTrigger
                      render={
                        <code className="flex min-w-0 flex-1">
                          <MiddleTruncate value={detail.headBranch} showTitle={false} />
                        </code>
                      }
                      label={detail.headBranch}
                    />
                  </span>
                  <span className="ml-auto inline-flex shrink-0 items-baseline justify-end gap-2 text-2xs">
                    <span
                      className="inline-flex items-baseline gap-1 tabular-nums"
                      aria-label={gt`${plural(
                        { count: detail.changedFiles },
                        {
                          one: part`${{ formatted: formatCount(detail.changedFiles) }} changed file`,
                          other: part`${{ formatted: formatCount(detail.changedFiles) }} changed files`,
                        },
                      )}`}
                    >
                      <FileDiffIcon aria-hidden className="size-3 self-center" />
                      {formatCount(detail.changedFiles)}
                    </span>
                    <PullRequestChangeBreakdownStat
                      environmentId={environmentId}
                      reference={reference}
                      additions={detail.additions}
                      deletions={detail.deletions}
                      formatCount={formatCount}
                      className="shrink-0 font-mono text-2xs"
                      eager
                    />
                  </span>
                </div>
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
              <PullRequestDetailHeaderBody
                title={
                  <PullRequestTitleEditor
                    environmentId={environmentId}
                    reference={reference}
                    pullRequestKey={pullRequestKey}
                    detail={detail}
                    canWriteSourceControl={canWriteSourceControl}
                  />
                }
                author={
                  <PullRequestActorLabel
                    actor={detail.author}
                    profileUrl={authorProfileUrl}
                    threadRef={threadRef}
                  />
                }
                updated={
                  <span>
                    <T context="followed by a relative time such as 5m ago or just now">
                      updated{" "}
                      <Var>
                        <RelativeTime timestamp={detail.updatedAt} />
                      </Var>
                    </T>
                  </span>
                }
                checkout={
                  checkoutCommand ? (
                    <PullRequestCopyableCode
                      key={checkoutCommand}
                      value={checkoutCommand}
                      target={{
                        target: `${terminology.singular} checkout command`,
                        unavailableMessage: msg`Clipboard API is unavailable while copying ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )} checkout command.`,
                        failureMessage: msg`Failed to copy ${select(
                          { term: changeRequestTermKind(terminology) },
                          {
                            mr: "merge request",
                            cr: "change request",
                            other: "pull request",
                          },
                        )} checkout command to the clipboard.`,
                      }}
                      copyLabel={gt`Copy checkout command`}
                      copiedLabel={gt`Checkout command copied`}
                      className="ml-auto font-mono"
                      tooltipSide="bottom"
                      onError={(error) => reportCheckoutCommandError(error, resolve)}
                    />
                  ) : null
                }
                base={
                  <PullRequestBaseBranch
                    baseBranch={detail.baseBranch}
                    freshness={freshness}
                    stacked={isStackedPullRequest}
                    pending={actionPending}
                    onUpdate={(method) => void perform("update-branch", undefined, method)}
                    hidden={condensed}
                  />
                }
                head={
                  <PullRequestCopyableCode
                    key={detail.headBranch}
                    value={detail.headBranch}
                    target={{
                      target: "branch name",
                      unavailableMessage: msg`Clipboard API is unavailable while copying branch name.`,
                      failureMessage: msg`Failed to copy branch name to the clipboard.`,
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
                  />
                }
                files={gt`${plural(
                  { count: detail.changedFiles },
                  {
                    one: part`${{ formatted: formatCount(detail.changedFiles) }} file`,
                    other: part`${{ formatted: formatCount(detail.changedFiles) }} files`,
                  },
                )}`}
                diffStat={
                  <PullRequestChangeBreakdownStat
                    environmentId={environmentId}
                    reference={reference}
                    additions={detail.additions}
                    deletions={detail.deletions}
                    formatCount={formatCount}
                    className="shrink-0 font-mono text-xs"
                    eager
                  />
                }
              />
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
                  variant="outline"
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
          <PullRequestDetailTabBar
            tabs={visibleTabs}
            value={tab}
            onValueChange={selectTab}
            onTabIntent={handleTabIntent}
          >
            {tab === "summary" ? (
              showsApproveWorkflows ? (
                <PullRequestApproveWorkflowsButton
                  pullRequestKey={pullRequestKey}
                  pendingAction={pendingAction}
                  perform={perform}
                />
              ) : (
                <PullRequestChecksStatusLine
                  className="text-muted-foreground"
                  aria-label={
                    checksSummary
                      ? gt`Checks: ${{ summary: checksSummary }}`
                      : gt({ context: "CI checks section" })`Checks`
                  }
                  icon={
                    checksState !== null ? (
                      <PullRequestChecksPopover
                        checks={detail.checks}
                        stale={checksStale}
                        checksState={checksState}
                        threadRef={threadRef}
                      />
                    ) : (
                      <CircleDotIcon aria-hidden className="size-3.5" />
                    )
                  }
                  label={checksSummary}
                />
              )
            ) : tab === "timeline" ? (
              <div className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                <PullRequestMetaLine
                  className={cn(
                    "whitespace-nowrap text-2xs transition-opacity",
                    (activityPending || activityError) && "opacity-35",
                  )}
                >
                  <span
                    className="inline-flex items-center gap-1"
                    aria-label={
                      activityError
                        ? gt`Comments unavailable`
                        : gt`${plural(
                            { count: detail.commentCount },
                            {
                              one: part`${{ formatted: formatCount(detail.commentCount) }} comment`,
                              other: part`${{ formatted: formatCount(detail.commentCount) }} comments`,
                            },
                          )}`
                    }
                  >
                    <MessageSquareIcon aria-hidden className="size-3" />
                    {activityError ? "-" : activityPending ? "…" : formatCount(detail.commentCount)}
                  </span>
                  <span
                    className="inline-flex items-center gap-1"
                    aria-label={
                      activityError
                        ? gt`Commits unavailable`
                        : gt`${plural(
                            { count: detail.commits.length },
                            {
                              one: part`${{ formatted: formatCount(detail.commits.length) }} commit`,
                              other: part`${{ formatted: formatCount(detail.commits.length) }} commits`,
                            },
                          )}`
                    }
                  >
                    <GitCommitHorizontalIcon aria-hidden className="size-3" />
                    {activityError
                      ? "-"
                      : activityPending
                        ? "…"
                        : formatCount(detail.commits.length)}
                  </span>
                  {detail.reviewDecision ? (
                    <PullRequestReviewDecisionGlyph decision={detail.reviewDecision} labeled />
                  ) : approvalCount > 0 ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1",
                        pullRequestReviewOutcomeToneClassName("approved"),
                      )}
                    >
                      <PullRequestReviewOutcomeIcon outcome="approved" className="size-3" />
                      <span aria-hidden>{formatCount(approvalCount)}</span>
                      <span className="sr-only">
                        {gt`${plural(
                          { count: approvalCount },
                          {
                            one: part`${{ formatted: formatCount(approvalCount) }} approval`,
                            other: part`${{ formatted: formatCount(approvalCount) }} approvals`,
                          },
                        )}`}
                      </span>
                    </span>
                  ) : null}
                </PullRequestMetaLine>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={
                    timelineOrder === "newest"
                      ? gt`Show oldest activity first`
                      : gt`Show newest activity first`
                  }
                  onClick={() =>
                    setTimelineOrder((value) => (value === "newest" ? "oldest" : "newest"))
                  }
                >
                  <ArrowDownUpIcon aria-hidden className="size-3" />
                  {timelineOrder === "newest" ? gt`Newest first` : gt`Oldest first`}
                </Button>
              </div>
            ) : null}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <div ref={setViewControlsTarget} />
              <PullRequestMarkdownContext value={markdownContext}>
                <PullRequestCommentsPopover
                  environmentId={environmentId}
                  reference={reference}
                  detail={detail}
                  onRefresh={refreshDetail}
                  onOpenComment={openCommentInCode}
                  onAddThreadCommentToComposer={
                    attachTarget === null ? undefined : addThreadCommentToComposer
                  }
                  onAddPendingToComposer={attachTarget === null ? undefined : addPendingToComposer}
                />
              </PullRequestMarkdownContext>
            </div>
          </PullRequestDetailTabBar>
        ) : null}
      </div>

      <SourceControlAppAccessNotice
        environmentId={environmentId}
        provider={detail?.provider ?? referenceHost.provider}
        host={reference.host}
        repository={reference.repository}
        className="border-b border-border/60"
      />
      <div
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        onScrollCapture={(event) => {
          const scroller = scrollerByTab.current[tab];
          if (event.target !== scroller || scroller === null || scroller === undefined) return;
          const top = scroller.scrollTop;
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
            {...(isPullRequestNotFound(detailFailure)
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
            {...(settingsProvider === undefined ? {} : { settingsEnvironmentId: environmentId })}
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
            {mountedTabs.has("artifacts") && artifactsUrl && !backgroundThread ? (
              <Suspense
                fallback={tab === "artifacts" && <DiffPanelLoadingState label={gt`Loading…`} />}
              >
                <PullRequestArtifactsTab
                  key={`${tabScopeKey}:${shownHeadSha}`}
                  active={tab === "artifacts"}
                  refreshRef={refreshArtifacts}
                  environmentId={environmentId}
                  reference={reference}
                  headSha={shownHeadSha}
                  cwd={detail.workspaceRoot}
                  host={{ url: artifactsUrl, openLabel: openOnHostText, threadRef }}
                />
              </Suspense>
            ) : null}
            {mountedTabs.has("summary") ? (
              <div className={cn("absolute inset-0", tab !== "summary" && "invisible")}>
                <PullRequestSummaryTab
                  scrollerRef={scrollerRefs.summary}
                  revealUrl={tab === "summary" ? revealUrl : undefined}
                  onRevealSettled={settleRevealStable}
                  environmentId={environmentId}
                  threadRef={threadRef}
                  reference={reference}
                  detail={detail}
                  observedAt={observedAt}
                  activityPending={activityPending}
                  checksStale={checksStale}
                  activityError={activityError}
                  pendingFinding={handoff}
                  fixFindingLabel={handoffLabels.fixFinding}
                  fixCheckLabel={handoffLabels.fixCheck}
                  {...(canFixFindings ? { onFixFinding: startFixFindingStable } : {})}
                  {...(attachTarget === null ? {} : { onAddToChat: addCommentToChatStable })}
                  onRefresh={refreshDetail}
                  onRefreshChecks={refreshFromHostStable}
                />
              </div>
            ) : null}
            {mountedTabs.has("guide") ? (
              <div
                className={cn("absolute inset-0", tab !== "guide" && "invisible")}
                // Read by the guide run notifier, which stays quiet for a guide on screen.
                data-guide-shown={tab === "guide" ? guideKey : undefined}
              >
                <PullRequestGuideTab
                  environmentId={environmentId}
                  reference={reference}
                  active={tab === "guide"}
                  viewControlsTarget={tab === "guide" ? viewControlsTarget : null}
                  title={detail.title}
                  detail={detail}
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
                  renderFallback={(status) => (
                    <Suspense
                      fallback={<DiffPanelLoadingState label={gt`Loading pull request diff...`} />}
                    >
                      <PullRequestCodeTab
                        guideFallback
                        guideStatus={status}
                        viewControlsTarget={tab === "guide" ? viewControlsTarget : null}
                        scrollerRef={scrollerRefs.guide}
                        onAddToAgentSelection={(input) =>
                          addSelectionToAgent(input, { keepGuide: true })
                        }
                        environmentId={environmentId}
                        reference={reference}
                        detail={detail}
                        selectedCommitOid={null}
                        onSelectedCommitChange={selectCodeCommit}
                        onRefresh={refreshDetail}
                        refreshToken={refreshToken}
                        backgroundRefreshToken={turnRefresh ?? 0}
                      />
                    </Suspense>
                  )}
                />
              </div>
            ) : null}
            {mountedTabs.has("timeline") ? (
              <div className={cn("absolute inset-0", tab !== "timeline" && "invisible")}>
                {activityPending ? (
                  <div tabIndex={-1} data-workspace-focus-default className="h-full outline-none">
                    <PullRequestConversationGhost terminology={terminology} />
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
                    revealUrl={tab === "timeline" ? revealUrl : undefined}
                    onRevealSettled={settleReveal}
                    detail={detail}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    reference={reference}
                    order={timelineOrder}
                    onOpenCommit={openCommit}
                    {...(attachTarget === null ? {} : { onAddToChat: addCommentToChat })}
                    onRefresh={refreshDetail}
                  />
                )}
              </div>
            ) : null}
            {mountedTabs.has("code") ? (
              <div className={cn("absolute inset-0", tab !== "code" && "invisible")}>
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
                    viewControlsTarget={tab === "code" ? viewControlsTarget : null}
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
                    onAddThreadCommentToComposer={
                      attachTarget === null ? undefined : addThreadCommentToComposer
                    }
                    onAddPendingToComposer={
                      attachTarget === null ? undefined : addPendingToComposer
                    }
                  />
                </Suspense>
              </div>
            ) : null}
          </PullRequestMarkdownContext>
        ) : null}
      </div>

      {detail ? (
        <div className="absolute right-4 bottom-3 z-20">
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
