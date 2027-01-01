import {
  isFileDiffCollapsed,
  withFileDiffFold,
  type FileDiffFoldChoices,
} from "@t3tools/client-runtime/pull-request-diff-fold";
import { updatedAgo } from "@t3tools/client-runtime/relative-time";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestDiffPathMatches,
  pullRequestLinkCommit,
  resolvePullRequestAnchorRange,
  resolvePullRequestReviewAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { pullRequestArtifactDocument } from "@t3tools/shared/pullRequestArtifact";
import { WebView } from "react-native-webview";
import { T, useGT, useMessages, useLocale, plural, part, select } from "gt-react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { Chip } from "../../components/ui/Chip";
import { pullRequestTabOffset } from "./pullRequestTabScroll";
import { guideFocusedRows, type GuideDiffFocus } from "@t3tools/client-runtime/review-guide-tour";
import { PullRequestGuideContent } from "./guide/PullRequestGuideScreen";
import { useReviewGuidesEnabled } from "./guide/useReviewGuide";
import {
  filterPullRequestActivity,
  type ActivityFilter,
} from "@t3tools/client-runtime/pull-request-activity-filter";
import { PullRequestActivityFilters } from "./PullRequestActivityFilters";
import { usePullRequestActivityFilter } from "./usePullRequestActivityFilter";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import Animated from "react-native-reanimated";
import {
  PR_ROW_LAYOUT,
  PR_ROW_ENTER,
  PR_ROW_EXIT,
  PR_POSITION_LAYOUT,
} from "./pullRequestAnimations";
import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import { openOnProviderLabel, PR_ACTION_ICONS, pullRequestActionLabel } from "./pullRequestActions";
import { Button } from "../../components/ui/Button";
import { usePullRequestReviewDraft } from "./usePullRequestReviewDraft";
import { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";
import { usePullRequestPermissions } from "./usePullRequestPermissions";
import { usePullRequestDescription } from "./usePullRequestDescription";
import { usePullRequestAction } from "./usePullRequestAction";
import { annotatePullRequestDiff, reviewPosition } from "./pullRequestDiffComments";
import { usePullRequestFileFilter } from "./usePullRequestFileFilter";
import {
  handlePullRequestDiffDebugEvent,
  pullRequestDiffInitialPosition,
} from "./pullRequestDiffDebug";
import { usePullRequestDiffHighlightFiles } from "./usePullRequestDiffHighlightFiles";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import {
  useFocusEffect,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  pullRequestArtifactPage,
  type PullRequestArtifactPage,
  type PullRequestArtifactSelection,
} from "@t3tools/client-runtime/state/pull-requests";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pullRequestReviewKey,
  reviewDraftReplacement,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { workflowRunsAboutPullRequest } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  pullRequestConversationThreads,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import { PullRequestOverviewLoading } from "./PullRequestOverviewLoading";
import { copyPullRequestLink, sharePullRequestLink } from "./pullRequestLink";
import { pullRequestStatus } from "./pullRequestStatus";
import { use, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { EmptyState } from "../../components/ui/EmptyState";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestGlyph } from "./pullRequestGlyphs";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { RelativeTime } from "../../components/RelativeTime";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { usePullRequestLiveChecks } from "./usePullRequestLiveChecks";
import { pullRequestLabelColor } from "./pullRequestList";
import { PullRequestReactions } from "./PullRequestReactions";
import { diffFilesCollapsedAtom } from "../../state/diff-preferences";
import { composerPullRequests } from "../../state/pull-requests";
import { useProject } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { SourceControlAppAccessNotice } from "./SourceControlAppAccessNotice";
import { usePullToRefresh } from "../../state/use-pull-to-refresh";
import {
  resolveNativeReviewDiffView,
  type NativeReviewDiffViewHandle,
  type NativeReviewDiffViewProps,
} from "../diffs/nativeReviewDiffSurface";
import {
  getCachedNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../review/nativeReviewDiffAdapter";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useNativeReviewDiffBridge } from "../review/useNativeReviewDiffBridge";
import { pullRequestTimelineRows } from "./PullRequestTimeline";
import {
  PullRequestActionToolbar,
  PullRequestCardGroup,
  PullRequestCardRow,
  usePullRequestVerticalControls,
} from "./PullRequestControls";
import {
  pullRequestParams,
  pullRequestTarget as requestTarget,
  usePullRequestDiff,
  usePullRequestDiffEntry,
  type PullRequestDiffParams,
  type PullRequestParams,
} from "./usePullRequestDiff";
import {
  PullRequestAvatar,
  PullRequestDiffStats,
  PullRequestReadStatus,
} from "./PullRequestPresentation";
import { usePullRequestFilesSection } from "./PullRequestFiles";
import { usePullRequestMaintainerEdits } from "./usePullRequestMaintainerEdits";
import { PullRequestDescription } from "./PullRequestDescription";
import { PullRequestMediaVisibleContext } from "./PullRequestMedia";
import { PullRequestMarkdown, PullRequestMarkdownRepository } from "./PullRequestMarkdown";
import {
  PullRequestStatusMenu,
  PullRequestChecksRow,
  PullRequestBranchRow,
  PullRequestReviewersRow,
} from "./PullRequestStatusRows";
import { PullRequestMergeControls } from "./PullRequestMergeControls";
import { PullRequestStackCard } from "./PullRequestStackCard";
import { usePullRequestStack, type PullRequestStackState } from "./usePullRequestStack";
import { usePullRequestEnvironmentFallback } from "./usePullRequestEnvironmentFallback";
import { subscribePullRequestFileJump } from "./pullRequestFileJump";
import {
  pullRequestAuthenticationSettingsProvider,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout";

function usePullRequestActivityRows(
  params: PullRequestParams,
  filter: ActivityFilter,
  provider: PullRequestDetail["provider"] | undefined,
  permissions: ReturnType<typeof usePullRequestPermissions>,
  onCollapse: (rowKey: string) => void,
) {
  const navigation = useNavigation();
  const messages = useMessages();
  const result = useEnvironmentQuery(composerPullRequests.activity(requestTarget(params)));
  const filtered =
    result.data && provider ? filterPullRequestActivity(result.data, filter, provider) : null;
  const rows = (() => {
    if (!filtered) return [];
    const rows = pullRequestTimelineRows(
      filtered.activity,
      params,
      navigation,
      { permissions, onChanged: result.refresh, onCollapse, provider },
      filter.newestFirst,
      messages,
    );
    if (!rows.length)
      rows.push({
        key: "empty",
        date: "",
        content: (
          <Text className="py-6 text-sm text-foreground-muted">
            <T>No activity matches these filters.</T>
          </Text>
        ),
      });
    return rows;
  })();
  const location = parsePullRequestAnchor(params.navigationUrl);
  const anchor =
    location?.kind !== "timeline"
      ? null
      : result.data
        ? resolvePullRequestReviewAnchor(
            location.anchor,
            result.data.comments,
            result.data.reviewThreads,
          )
        : location.anchor;
  const targetComment = anchor
    ? result.data?.comments.find((comment) => pullRequestAnchorMatchesUrl(anchor, comment.url))
    : null;
  const targetThread = anchor
    ? result.data &&
      pullRequestConversationThreads(result.data).find((thread) =>
        thread.comments.some((comment) => pullRequestAnchorMatchesUrl(anchor, comment.url)),
      )
    : null;
  const targetKey = targetThread
    ? `discussion:${targetThread.id}`
    : targetComment
      ? `comment:${targetComment.id}`
      : null;
  return {
    rows,
    targetKey,
    targetThread,
    hiddenCount: filtered?.hiddenCount ?? 0,
    pending: result.isPending && !result.data,
    error: result.error,
  };
}

function PullRequestIdentity(props: {
  readonly pr: PullRequestDetail | PullRequestListEntry | PullRequestSummary;
  readonly params: PullRequestParams;
}) {
  const { pr } = props;
  const gt = useGT();
  const messages = useMessages();
  const status = pullRequestStatus({ state: pr.state, isDraft: pr.isDraft === true }, messages);
  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center gap-2">
        {"capabilities" in pr ? (
          <PullRequestStatusMenu pr={pr} params={props.params} />
        ) : (
          <View className="min-h-8 flex-row items-center gap-1.5">
            <SymbolView name={status.icon} size={14} tintColorClassName={status.tint} />
            <Text className={`text-xs font-t3-medium ${status.text}`}>{status.label}</Text>
          </View>
        )}
        {"visibility" in pr && pr.visibility === "private" ? (
          <View className="flex-row items-center gap-1">
            <SymbolView
              name={PullRequestGlyph.private}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Private`}</Text>
          </View>
        ) : null}
        <PullRequestDiffStats additions={pr.additions ?? 0} deletions={pr.deletions ?? 0} compact />
        {"changedFiles" in pr && pr.changedFiles !== undefined ? (
          <Text className="text-2xs text-foreground-muted">
            {gt`${plural(
              { count: pr.changedFiles },
              {
                one: part`${{ count: pr.changedFiles }} file`,
                other: part`${{ count: pr.changedFiles }} files`,
              },
            )}`}
          </Text>
        ) : (
          <View className="h-3 w-12 rounded bg-subtle-strong" />
        )}
      </View>
      <Text selectable className="text-xl font-t3-bold leading-7">
        {pr.title}
      </Text>
      <View className="flex-row items-center gap-2">
        <PullRequestAvatar actor={pr.author ?? null} size={20} />
        <Text className="min-w-0 flex-1 text-xs font-t3-medium" numberOfLines={1}>
          {pr.author?.login ?? gt`Unknown author`}
        </Text>
        <Text className="shrink text-right text-2xs text-foreground-muted" numberOfLines={1}>
          <RelativeTime timestamp={pr.updatedAt} sentence={updatedAgo} />
        </Text>
      </View>
      <View className="flex-row items-start gap-1.5">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Copy base branch ${{ branch: pr.baseBranch }}`}
          onPress={() => copyTextWithHaptic(pr.baseBranch, { target: "base branch" })}
          className="min-w-0 shrink active:opacity-70"
          hitSlop={8}
        >
          <Text className="font-mono text-2xs text-foreground-muted">{pr.baseBranch}</Text>
        </Pressable>
        <View className="pt-0.5">
          <SymbolView name="arrow.left" size={11} tintColorClassName="accent-icon-muted" />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Copy head branch ${{ branch: pr.headBranch }}`}
          onPress={() => copyTextWithHaptic(pr.headBranch, { target: "head branch" })}
          className="min-w-0 shrink active:opacity-70"
          hitSlop={8}
        >
          <Text className="font-mono text-2xs text-foreground-muted">{pr.headBranch}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function PullRequestLabels(props: {
  readonly pr: PullRequestDetail;
  readonly params: PullRequestParams;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const connected = usePullRequestConnected(props.params.environmentId);
  const canWrite = useAtomValue(
    composerPullRequests.setLabels.permissionAtom(requestTarget(props.params).environmentId),
  );
  const editable =
    connected &&
    canWrite &&
    props.pr.capabilities.labels === true &&
    props.pr.viewerPermissions.labels !== false;
  if (!props.pr.labels.length && !editable) return null;
  return (
    <Animated.View layout={PR_ROW_LAYOUT} className="flex-row flex-wrap gap-2">
      {props.pr.labels.map((label) => {
        const color = pullRequestLabelColor(label.color);
        // Tinted like the list row's label pills, at the overview's chip size.
        return (
          <View
            key={label.name}
            className="max-w-full flex-row items-center gap-1.5 rounded-2xl bg-grouped-card px-3 py-1"
            style={color ? { backgroundColor: `${color}20` } : undefined}
          >
            {color ? (
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
            ) : null}
            <Text textRole="caption" className="shrink text-foreground-muted" numberOfLines={1}>
              {label.name}
            </Text>
          </View>
        );
      })}
      {editable ? (
        <Chip
          label={
            props.pr.labels.length ? gt({ context: "verb, edit labels" })`Edit` : gt`Add labels`
          }
          icon="tag"
          size="small"
          accessibilityLabel={gt`Edit labels`}
          onPress={() => navigation.navigate("PullRequestLabels", props.params)}
        />
      ) : null}
    </Animated.View>
  );
}

function PullRequestOverview(props: {
  readonly pr: PullRequestDetail;
  readonly description: ReturnType<typeof usePullRequestDescription>;
  readonly params: PullRequestParams;
  readonly stack: PullRequestStackState;
  readonly onDescriptionLayout: (y: number) => void;
  readonly onDescriptionCollapse: () => void;
  readonly descriptionExpanded: boolean;
  readonly onDescriptionExpandedChange: (expanded: boolean) => void;
}) {
  const { pr } = props;
  return (
    <View className="gap-5">
      <PullRequestStackCard params={props.params} state={props.stack} />
      <PullRequestCardGroup>
        <PullRequestChecksRow pr={pr} params={props.params} />
        <PullRequestReviewersRow pr={pr} params={props.params} />
        <Animated.View layout={PR_ROW_LAYOUT}>
          <PullRequestBranchRow pr={pr} params={props.params} />
        </Animated.View>
        <Animated.View layout={PR_ROW_LAYOUT}>
          <PullRequestMergeControls pr={pr} params={props.params} stack={props.stack} />
        </Animated.View>
      </PullRequestCardGroup>
      <PullRequestLabels pr={pr} params={props.params} />
      <Animated.View
        layout={PR_POSITION_LAYOUT}
        onLayout={(event) => props.onDescriptionLayout(event.nativeEvent.layout.y)}
      >
        <PullRequestDescription
          markdown={props.description.body}
          onTaskListChange={props.description.toggleTask}
          collapse={{
            expanded: props.descriptionExpanded,
            onExpandedChange: props.onDescriptionExpandedChange,
            onCollapse: props.onDescriptionCollapse,
          }}
          footer={<PullRequestReactions params={props.params} />}
        />
      </Animated.View>
      <WorkflowRunsAbout
        item={workflowRunsAboutPullRequest(
          {
            projectId: ProjectId.make(props.params.projectId),
            repository: props.params.repository,
            number: props.params.number,
            host: props.params.host,
          },
          pr.url,
        )}
      />
    </View>
  );
}

function HtmlArtifact({
  target,
  number,
  updatedAt,
}: {
  target: PullRequestArtifactPage["target"];
  number: number;
  updatedAt: string;
}) {
  const gt = useGT();
  const [approved, setApproved] = useState<string | null>(null);
  const { data, error } = useEnvironmentQuery(
    composerPullRequests.artifacts({
      ...target,
      input: { ...target.input, html: { number, updatedAt } },
    }),
  );
  const html = data?.html;
  if (html === undefined) {
    return error || data ? (
      <Text className="text-sm text-foreground-muted">{error ?? gt`Preview unavailable`}</Text>
    ) : (
      <AppActivityIndicator />
    );
  }
  const preview = approved === html;
  return (
    <>
      <SegmentedControl
        options={[
          { value: "source", label: gt({ context: "file view mode, raw source text" })`Source` },
          { value: "preview", label: gt({ context: "file view mode" })`Preview` },
        ]}
        selected={preview ? "preview" : "source"}
        onSelect={(mode) => setApproved(mode === "preview" ? html : null)}
      />
      <View className="h-96 overflow-hidden rounded-xl">
        <WebView
          key={preview ? "preview" : "source"}
          source={{ html: pullRequestArtifactDocument(html, preview) }}
          javaScriptEnabled={preview}
          allowFileAccess={false}
          incognito={Platform.OS === "ios"}
          cacheEnabled={false}
          nestedScrollEnabled
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) =>
            url === "about:blank" || url === "about:srcdoc"
          }
        />
      </View>
    </>
  );
}

function PullRequestArtifacts({
  view,
  onSelect,
}: {
  readonly view: PullRequestArtifactPage;
  readonly onSelect: (selection: PullRequestArtifactSelection) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { url, revision, expanded, target } = view;
  const { page } = target.input;
  const select = (page: number, expanded: number | null) => onSelect({ revision, page, expanded });
  const { data, error, refresh, isPending } = useEnvironmentQuery(
    composerPullRequests.artifacts(target),
  );
  return (
    <View className="gap-3">
      {error ? (
        <PullRequestCardGroup>
          <PullRequestCardRow
            title={gt`Could not load artifacts`}
            detail={error}
            value={gt`Retry`}
            icon="arrow.clockwise"
            onPress={isPending ? undefined : refresh}
            last
          />
        </PullRequestCardGroup>
      ) : !data || !data.items.length ? (
        <Text className="py-6 text-center text-sm text-foreground-muted">
          {data ? gt`No artifacts for this revision` : gt`Loading…`}
        </Text>
      ) : null}
      {data?.items.map((item) => {
        const expandable = item.markdown !== null || item.htmlUpdatedAt !== undefined;
        const open = expandable && expanded === item.number;
        const artifactUrl = `${url}/${item.number}`;
        const openLink = () => void tryOpenExternalUrl(artifactUrl, "pull-request");
        return (
          <PullRequestCardGroup key={item.number}>
            <PullRequestCardRow
              title={item.name}
              icon={expandable ? "doc.text" : "arrow.up.right"}
              detail={[item.author && `@${item.author}`, item.commitSha?.slice(0, 7)]
                .filter(Boolean)
                .join(" · ")}
              expanded={expandable ? open : undefined}
              onPress={expandable ? () => select(page, open ? null : item.number) : openLink}
              last={!open}
            />
            {open ? (
              <View className="gap-3 p-4">
                {item.htmlUpdatedAt !== undefined ? (
                  <HtmlArtifact
                    key={item.htmlUpdatedAt}
                    target={target}
                    number={item.number}
                    updatedAt={item.htmlUpdatedAt}
                  />
                ) : item.markdown !== null ? (
                  <PullRequestMarkdown markdown={item.markdown} artifactUrl={artifactUrl} />
                ) : null}
                <Button
                  label={openOnProviderLabel(view.provider, messages)}
                  tone="text"
                  icon="arrow.up.right"
                  onPress={openLink}
                />
              </View>
            ) : null}
          </PullRequestCardGroup>
        );
      })}
      {page > 1 || data?.hasNextPage ? (
        <View className="flex-row justify-between">
          <Button
            label={gt`Previous`}
            disabled={page === 1}
            onPress={() => select(page - 1, null)}
          />
          <Button
            label={gt`Next`}
            disabled={!data?.hasNextPage}
            onPress={() => select(page + 1, null)}
          />
        </View>
      ) : null}
    </View>
  );
}

const NO_TAB_ROWS: ReadonlyArray<{ readonly key: string; readonly content: ReactNode }> = [];

function usePullRequestToolbarHeight(bottomInset: number) {
  const { buttonSize } = useAndroidControlSizing();
  return useState(() => (Platform.OS === "android" ? bottomInset + buttonSize + 40 : 0));
}

export function PullRequestRouteScreen({ route }: StaticScreenProps<PullRequestParams>) {
  const returnToList = useAndroidWorkspaceBack();
  const { layout } = useAdaptiveWorkspaceLayout();
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const [toolbarHeight, setToolbarHeight] = usePullRequestToolbarHeight(insets.bottom);
  const contentTopInset = useContentTopInset();
  // Only iOS lists run under the bottom safe area; Android's floating toolbar pads its own.
  const contentBottomInset = Platform.OS === "ios" ? insets.bottom : 0;
  // A link's query lands on this route; only the pull request's own fields go further.
  const params = useMemo(() => pullRequestParams(route.params), [route.params]);
  usePullRequestEnvironmentFallback(params);
  const connected = usePullRequestConnected(params.environmentId);
  const [chosenSection, setSection] = useState<"overview" | "artifacts" | "activity" | "guide">(
    () => {
      const kind = parsePullRequestAnchor(params.navigationUrl, false)?.kind;
      return kind === "timeline" || kind === "commits" ? "activity" : "overview";
    },
  );
  const requestedSection = useRef(chosenSection);
  const [listAnimationsReady, setListAnimationsReady] = useState(false);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const filesContent = usePullRequestFilesSection(params);
  const target = useMemo(() => requestTarget(params), [params]);
  const detailAtom = composerPullRequests.detail(target);
  const result = useEnvironmentQuery(detailAtom);
  const settingsProvider = pullRequestAuthenticationSettingsProvider(result.failure);
  const pullRefresh = usePullToRefresh(detailAtom);
  const { refresh: refreshDetail } = result;
  useFocusEffect(refreshDetail);
  const pr = usePullRequestLiveChecks(params, result.data);
  const summary = params.initialSummary;
  const identity = pr ?? summary;
  const [pickedArtifact, setPickedArtifact] = useState<PullRequestArtifactSelection | null>(null);
  const artifacts = useMemo(
    () => pullRequestArtifactPage(target, result.data, pickedArtifact),
    [target, result.data, pickedArtifact],
  );
  const guidesEnabled = useReviewGuidesEnabled(params);
  // The guide tab goes away while guides are off and overview stands in. The pick is kept, so
  // guides coming back (a settings reload, a reconnect) return to the guide the user chose.
  const shown = (tab: typeof chosenSection) =>
    (tab === "guide" && !guidesEnabled) || (tab === "artifacts" && !artifacts) ? "overview" : tab;
  const section = shown(chosenSection);
  const activity = usePullRequestActivityFilter(parsePullRequestAnchor(params.navigationUrl)?.kind);
  const activityFilter = activity.filter;
  const project = useProject(
    scopeProjectRef(EnvironmentId.make(params.environmentId), ProjectId.make(params.projectId)),
  );
  // A PR opened from a link has no summary, so a failed load would leave nothing to link to.
  const routeLink = pullRequestReferenceHostTarget(params, project?.repositoryIdentity);
  const permissions = usePullRequestPermissions(params, pr);
  const scrollViews = useRef<Partial<Record<typeof section, LegendListRef | null>>>({});
  // A long comment collapses from its end, which would leave the rows below it on screen.
  const revealCollapsedComment = (key: string) => {
    const list = scrollViews.current.activity;
    const row = list?.anchorVisibleContent({ key, hold: false });
    // The offset is how far the row's top is above the list's, which the app bar covers on iOS.
    if (!list || !row || row.offset <= -contentTopInset) return;
    void list.scrollToKey({ key, viewPosition: 0, viewOffset: 12, animated: false });
  };
  const activityContent = usePullRequestActivityRows(
    params,
    activityFilter,
    identity?.provider ?? routeLink.provider,
    permissions,
    revealCollapsedComment,
  );
  const scrollOffsets = useRef<Record<string, number>>({});
  // The offset of the tab last shown, and which tab that was: a tab standing in for a hidden guide
  // has its own offset, which only its next scroll would record here.
  const currentScrollOffset = useRef<{ tab: typeof section; offset: number }>({
    tab: "overview",
    offset: -contentTopInset,
  });
  const bodyY = useRef(0);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const artifactRestoreOffset = useRef(0);
  // AnimatedLegendList re-attaches its handle and sets state whenever its ref changes,
  // so an inline ref in the tab map loops the screen into "Maximum update depth exceeded".
  const [listRefs] = useState(() => {
    const listRef = (tab: typeof section) => (list: LegendListRef | null) => {
      scrollViews.current[tab] = list;
    };
    return {
      overview: listRef("overview"),
      artifacts: listRef("artifacts"),
      guide: listRef("guide"),
      activity: listRef("activity"),
    };
  });
  const linkKey = `${params.navigationUrl}:${params.navigationId ?? 0}`;
  const followedLink = useRef<string | null>(null);
  const selectSection = (next: typeof section) => {
    // A tab picked while a link waits for the pull request wins over it.
    followedLink.current = linkKey;
    const from = shown(requestedSection.current);
    requestedSection.current = next;
    setSection(next);
    if (next === section) return;
    const current =
      currentScrollOffset.current.tab === from
        ? currentScrollOffset.current.offset
        : (scrollOffsets.current[from] ?? -contentTopInset);
    scrollOffsets.current[section] = current;
    const headerEnd = Math.max(-contentTopInset, bodyY.current - contentTopInset);
    const offset = pullRequestTabOffset(current, scrollOffsets.current[next], headerEnd);
    scrollOffsets.current[next] = offset;
    currentScrollOffset.current = { tab: next, offset };
    if (next === "artifacts") artifactRestoreOffset.current = offset;
    else scrollViews.current[next]?.scrollToOffset({ offset, animated: false });
  };
  const followLink = useEffectEvent(() => {
    const target = parsePullRequestAnchor(params.navigationUrl, !pr || !!artifacts);
    // Only the loaded pull request says whether it has an Artifacts tab.
    if (followedLink.current === linkKey || (target?.kind === "artifacts" && !pr)) return;
    followedLink.current = linkKey;
    if (target?.kind === "diff" || target?.kind === "code") {
      const commit = pullRequestLinkCommit(params.navigationUrl);
      navigation.navigate("PullRequestFile", {
        ...params,
        path: "",
        ...(commit ? { commit } : {}),
      });
    } else if (target?.kind === "timeline") {
      selectSection("activity");
      activity.showTimeline();
    } else if (target?.kind === "commits") {
      selectSection("activity");
      activity.showCommits();
    } else if (target?.kind === "artifacts") {
      selectSection("artifacts");
    } else if (target?.kind === "checks" || target?.kind === "summary") {
      selectSection("overview");
      // Checks and the description head Overview, which a reused screen may have scrolled past.
      scrollViews.current.overview?.scrollToOffset({ offset: -contentTopInset, animated: false });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link selects its native PR section or diff even when the route is reused
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- URL navigation selects the PR section and makes its target visible
    followLink();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each clicked URL is a fresh navigation request
  }, [linkKey, !pr]);

  const activityTargetIndex = activityContent.rows.findIndex(
    (row) => row.key === activityContent.targetKey,
  );
  const openedDiscussion = useRef<string | null>(null);
  const positionedActivity = useRef<string | null>(null);
  // Rows above the target measure in after the first jump, so it is held until the user scrolls.
  const heldActivityRow = useRef<number | null>(null);
  const positionActivityRow = (index: number) =>
    void scrollViews.current.activity?.scrollToIndex({
      index,
      viewPosition: 0,
      viewOffset: contentTopInset + 12,
      animated: false,
    });
  const revealActivity = useEffectEvent(() => {
    const key = `${params.navigationUrl}:${params.navigationId ?? 0}`;
    if (activityContent.targetThread && openedDiscussion.current !== key) {
      openedDiscussion.current = key;
      navigation.navigate("PullRequestDiscussion", {
        ...params,
        discussionId: activityContent.targetThread.id,
      });
      return;
    }
    // Later filter or refresh changes move the row; they must not pull the user back to it.
    if (activityTargetIndex >= 0 && positionedActivity.current !== key) {
      positionedActivity.current = key;
      // Its top sits under the app bar; centering a long comment pushed its start off screen.
      heldActivityRow.current = activityTargetIndex + 1;
      positionActivityRow(activityTargetIndex + 1);
    }
  });
  const targetThreadId = activityContent.targetThread?.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals the requested activity once its asynchronous rows arrive
  useEffect(() => {
    revealActivity();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reruns when activity resolves the URL target, even a thread the filter hides
  }, [params.navigationUrl, params.navigationId, activityTargetIndex, targetThreadId]);
  const tabContent = activityContent;
  const filesY = useRef(0);
  const descriptionY = useRef(0);
  const pendingDescriptionJump = useRef(false);
  const pendingFilesJump = useRef(false);
  const link =
    identity ??
    (routeLink.provider && routeLink.url
      ? {
          provider: routeLink.provider,
          url: routeLink.url,
          title: `${params.repository}#${params.number}`,
        }
      : null);
  const definition = sourceControlClients.get(identity?.provider);
  const terminology = definition.changeRequest;
  const description = usePullRequestDescription(params, pr, permissions.canEditChangeRequest);
  const action = usePullRequestAction(params, pr);
  const maintainerEdits = usePullRequestMaintainerEdits(
    params,
    pr,
    permissions.canEditMaintainerEdits,
  );
  const showsDeleteBranch = pr !== null && canPerformPullRequestAction(pr, "delete-branch");
  const stateAction = action.available("close")
    ? "close"
    : action.available("reopen")
      ? "reopen"
      : null;
  const runStateAction = () =>
    stateAction === "close" ? action.confirmClose() : void action.perform("reopen");
  const confirmDeleteBranch = () =>
    pr &&
    action.confirm(
      "delete-branch",
      pullRequestActionLabel("delete-branch", terminology, messages),
      gt`Delete ${{ branch: pr.headBranch }} from ${{ repository: pr.headRepositoryNameWithOwner ?? pr.repository }}? Local branches and worktrees are not changed.`,
    );
  const stack = usePullRequestStack(params, pr);
  const refreshActivity = useAtomRefresh(composerPullRequests.activity(target));
  const registry = use(RegistryContext);
  const refresh = async () => {
    await pullRefresh.onRefresh(async (signal) => {
      await runAtomCommand(
        registry,
        composerPullRequests.invalidate,
        { environmentId: target.environmentId, input: { reference: target.input } },
        { reportFailure: false },
      );
      if (signal.aborted) return;
      if (guidesEnabled) registry.refresh(composerPullRequests.reviewGuide(target));
      stack.refresh();
      refreshActivity();
      filesContent.refresh();
    });
    if (section !== "artifacts" || !artifacts) return;
    const latest = registry.get(detailAtom);
    if (latest._tag === "Success" && latest.value.headSha === artifacts.target.input.headSha)
      registry.refresh(composerPullRequests.artifacts(artifacts.target));
  };
  const jumpToFiles = () => {
    scrollViews.current.overview?.scrollToIndex({
      index: 0,
      viewPosition: 0,
      viewOffset: -filesY.current,
      animated: true,
    });
    pendingFilesJump.current = false;
  };
  const openFiles = () => {
    if (section === "overview") jumpToFiles();
    else {
      pendingFilesJump.current = true;
      selectSection("overview");
      if (filesY.current > 0) requestAnimationFrame(jumpToFiles);
    }
  };
  const verticalControls = usePullRequestVerticalControls();
  const pullRequestMenu: AppBarMenu = {
    title: gt`${select(
      { term: changeRequestTermKind(terminology) },
      {
        mr: "Merge request",
        cr: "Change request",
        other: "Pull request",
      },
    )} actions`,
    icon: "ellipsis",
    items: [
      ...(permissions.verdicts.length
        ? [
            {
              id: "submit-review",
              title: gt`Submit review`,
              icon: "text.bubble",
              onPress: () =>
                navigation.navigate("PullRequestReview", {
                  ...params,
                  mode: "review",
                  reviewedHeadSha: pr?.headSha,
                }),
            },
          ]
        : []),
      ...(permissions.canComment
        ? [
            {
              id: "add-comment",
              title: gt`Add comment`,
              icon: "plus.bubble",
              onPress: () =>
                navigation.navigate("PullRequestReview", { ...params, mode: "comment" }),
            },
          ]
        : []),
      ...(permissions.canEditChangeRequest
        ? [
            {
              id: "edit-title",
              title: gt`Edit title`,
              icon: "pencil",
              onPress: () => navigation.navigate("PullRequestEdit", { ...params, field: "title" }),
            },
            {
              id: "edit-description",
              title: gt`Edit description`,
              icon: "doc.text",
              disabled: description.pending,
              subtitle: description.pending ? gt`Saving…` : undefined,
              onPress: () => navigation.navigate("PullRequestEdit", { ...params, field: "body" }),
            },
          ]
        : []),
      ...(maintainerEdits.visible
        ? [
            {
              id: "maintainer-edits",
              title: gt`Allow edits from maintainers`,
              icon: "pencil",
              selected: maintainerEdits.value,
              disabled: maintainerEdits.saving,
              subtitle: maintainerEdits.subtitle,
              onPress: maintainerEdits.toggle,
            },
          ]
        : []),
      ...(link
        ? [
            {
              id: "open-on-provider",
              title: openOnProviderLabel(link.provider, messages),
              icon: "arrow.up.right",
              onPress: () => void tryOpenExternalUrl(link.url, "pull-request"),
            },
            {
              id: "copy-link",
              title: gt`Copy link`,
              icon: "link",
              onPress: () => copyPullRequestLink(link),
            },
            {
              id: "share",
              title: gt`Share…`,
              icon: "square.and.arrow.up",
              onPress: () => sharePullRequestLink(link),
            },
          ]
        : []),
      ...(stateAction
        ? [
            {
              id: "state",
              title: pullRequestActionLabel(stateAction, terminology, messages),
              icon: PR_ACTION_ICONS[stateAction],
              destructive: stateAction === "close",
              onPress: runStateAction,
            },
          ]
        : []),
      ...(showsDeleteBranch
        ? [
            {
              id: "delete-branch",
              title: pullRequestActionLabel("delete-branch", terminology, messages),
              icon: PR_ACTION_ICONS["delete-branch"],
              destructive: true,
              disabled: !action.available("delete-branch"),
              subtitle: action.busy
                ? gt`Deleting…`
                : connected
                  ? pr.headBranch
                  : gt`Reconnect to delete this branch.`,
              onPress: confirmDeleteBranch,
            },
          ]
        : []),
    ],
  };
  // Built outside the tab map: an update that leaves a tab's body as it was hands its list the
  // same element, so the list skips re-rendering the body.
  const overviewBody = (
    <View>
      {identity ? (
        <View>
          <SourceControlAppAccessNotice
            environmentId={params.environmentId}
            provider={identity.provider}
            host={params.host}
            repository={params.repository}
          />
          {pr ? (
            <PullRequestOverview
              pr={pr}
              description={description}
              params={params}
              stack={stack}
              descriptionExpanded={descriptionExpanded}
              onDescriptionExpandedChange={setDescriptionExpanded}
              onDescriptionLayout={(y) => {
                descriptionY.current = y;
              }}
              onDescriptionCollapse={() => {
                pendingDescriptionJump.current = true;
              }}
            />
          ) : summary ? (
            <PullRequestOverviewLoading summary={summary} params={params} stack={stack} />
          ) : null}
          <View
            className="mt-8 border-t border-border-subtle pt-3"
            onLayout={(event) => {
              filesY.current = event.nativeEvent.layout.y;
              if (pendingFilesJump.current) {
                requestAnimationFrame(() => {
                  if (shown(requestedSection.current) === "overview") jumpToFiles();
                });
              }
            }}
          >
            {filesContent.header}
          </View>
        </View>
      ) : null}
    </View>
  );
  const artifactBody =
    section === "artifacts" && artifacts ? (
      <PullRequestArtifacts view={artifacts} onSelect={setPickedArtifact} />
    ) : null;
  const guideBody = guidesEnabled ? (
    <View>
      <PullRequestGuideContent params={params} visible={section === "guide"} />
    </View>
  ) : null;
  const activityBody = (
    <View>
      <PullRequestActivityFilters
        value={activityFilter}
        onChange={activity.setFilter}
        hiddenCount={tabContent.hiddenCount}
      />
      <PullRequestReadStatus
        pending={tabContent.pending}
        error={tabContent.error}
        terminology={terminology}
      />
    </View>
  );
  const tabBodies = {
    overview: overviewBody,
    artifacts: artifactBody,
    guide: guideBody,
    activity: activityBody,
  };
  return (
    <PullRequestMarkdownRepository params={params} changeRequest={pr}>
      <View className="flex-1 android:bg-header ios:bg-screen">
        <AppBar
          title={`#${params.number}`}
          subtitle={
            connected ? params.repository : gt`${{ repository: params.repository }} · Offline`
          }
          onBack={layout.usesSplitView ? undefined : returnToList}
          menus={verticalControls ? undefined : [pullRequestMenu]}
        />
        <ScreenContent onLayout={(event) => setViewportHeight(event.nativeEvent.layout.height)}>
          {(["overview", "artifacts", "guide", "activity"] as const)
            .filter((tab) => tabBodies[tab] !== null)
            .map((tab) => (
              <View
                key={tab}
                style={[StyleSheet.absoluteFill, { opacity: section === tab ? 1 : 0 }]}
                pointerEvents={section === tab ? "auto" : "none"}
                accessibilityElementsHidden={section !== tab}
                importantForAccessibility={section === tab ? "auto" : "no-hide-descendants"}
              >
                <AnimatedLegendList
                  ref={listRefs[tab]}
                  // The scroll view owns its resting offset. LegendList keeps the first
                  // initialScrollOffset it gets, and the first render has the window's top
                  // inset (0 on the folded iPhone Duo), not the header's.
                  onScrollBeginDrag={
                    tab === "activity"
                      ? () => {
                          heldActivityRow.current = null;
                        }
                      : undefined
                  }
                  onScroll={(event) => {
                    const offset = event.nativeEvent.contentOffset.y;
                    scrollOffsets.current[tab] = offset;
                    if (shown(requestedSection.current) === tab)
                      currentScrollOffset.current = { tab, offset };
                  }}
                  className="flex-1"
                  renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
                  contentInsetAdjustmentBehavior="never"
                  contentInset={
                    Platform.OS === "ios"
                      ? { top: contentTopInset, bottom: contentBottomInset }
                      : undefined
                  }
                  refreshControl={
                    <RefreshControl
                      refreshing={section === tab && pullRefresh.refreshing}
                      onRefresh={refresh}
                    />
                  }
                  alwaysBounceVertical
                  scrollsToTop={section === tab}
                  onItemSizeChanged={({ itemKey }) => {
                    const held = heldActivityRow.current;
                    if (tab === "activity" && held !== null) {
                      // A filter or refresh that moved the row ends the hold.
                      if (held !== activityTargetIndex + 1) heldActivityRow.current = null;
                      else positionActivityRow(held);
                      return;
                    }
                    if (
                      tab !== "overview" ||
                      section !== "overview" ||
                      itemKey !== "overview:body" ||
                      !pendingDescriptionJump.current
                    )
                      return;
                    pendingDescriptionJump.current = false;
                    scrollViews.current.overview?.scrollToIndex({
                      index: 0,
                      viewPosition: 0,
                      viewOffset: -descriptionY.current,
                      animated: false,
                    });
                  }}
                  contentContainerStyle={{
                    paddingHorizontal: 16,
                    paddingTop: 8,
                    paddingBottom: 24 + (Platform.OS === "android" ? toolbarHeight : 0),
                    // Short tabs must still be tall enough to preserve the collapsed header.
                    minHeight: Math.max(
                      0,
                      viewportHeight + headerHeight - contentTopInset - contentBottomInset,
                    ),
                  }}
                  data={[
                    {
                      key: `${tab}:body`,
                      content: tabBodies[tab],
                    },
                    // Each tab has its own list, so rows keep their own keys and, unchanged,
                    // their identity: a list re-renders only the rows that changed.
                    ...(tab === "overview"
                      ? identity
                        ? filesContent.rows
                        : NO_TAB_ROWS
                      : tab === "activity"
                        ? tabContent.rows
                        : NO_TAB_ROWS),
                  ]}
                  keyExtractor={(row) => row.key}
                  getItemType={(row) => (row.key === `${tab}:body` ? row.key : tab)}
                  // Animating overview fights clipped markdown and collapse scroll correction; file rows can still fade.
                  itemLayoutAnimation={
                    tab === "overview" || tab === "artifacts" ? undefined : PR_ROW_LAYOUT
                  }
                  onLoad={() => {
                    setListAnimationsReady(true);
                    if (tab === "artifacts")
                      scrollViews.current[tab]?.scrollToOffset({
                        offset: artifactRestoreOffset.current,
                        animated: false,
                      });
                  }}
                  renderItem={({ item }) => (
                    <Animated.View
                      key={item.key}
                      entering={
                        listAnimationsReady && item.key !== `${tab}:body` ? PR_ROW_ENTER : undefined
                      }
                      exiting={
                        listAnimationsReady && item.key !== `${tab}:body` ? PR_ROW_EXIT : undefined
                      }
                    >
                      <PullRequestMediaVisibleContext value={section === tab}>
                        {item.content}
                      </PullRequestMediaVisibleContext>
                    </Animated.View>
                  )}
                  recycleItems={false}
                  estimatedItemSize={tab === "overview" ? 64 : 220}
                  maintainVisibleContentPosition={false}
                  ListHeaderComponent={
                    <>
                      <PullRequestReadStatus
                        pending={result.isPending && !identity}
                        error={result.error}
                        terminology={terminology}
                        {...(settingsProvider === undefined
                          ? {}
                          : {
                              onOpenSettings: () =>
                                navigation.navigate("SettingsSourceControlProvider", {
                                  environmentId: requestTarget(params).environmentId,
                                  kind: settingsProvider,
                                }),
                            })}
                      />
                      {identity ? (
                        <View
                          className="gap-5 pb-5"
                          onLayout={(event) => {
                            bodyY.current = event.nativeEvent.layout.height;
                            setHeaderHeight(event.nativeEvent.layout.height);
                          }}
                        >
                          <PullRequestIdentity pr={identity} params={params} />
                          {/* UIKit draws the tapped control's glass lens outside the hidden
                              tab's opacity, so only the visible tab mounts the control. */}
                          {Platform.OS !== "ios" || section === tab ? (
                            // UIKit sends nothing for a tap on the selected tab, which is a pick too.
                            <View onTouchStart={() => selectSection(section)}>
                              <SegmentedControl
                                options={[
                                  { value: "overview", label: gt`Overview` },
                                  ...(artifacts
                                    ? [{ value: "artifacts" as const, label: gt`Artifacts` }]
                                    : []),
                                  ...(guidesEnabled
                                    ? [
                                        {
                                          value: "guide" as const,
                                          label: gt({ context: "review guide tab" })`Guide`,
                                        },
                                      ]
                                    : []),
                                  { value: "activity", label: gt`Activity` },
                                ]}
                                selected={section}
                                onSelect={selectSection}
                                role="tab"
                                size="compact"
                              />
                            </View>
                          ) : (
                            <View style={{ height: 32 }} />
                          )}
                        </View>
                      ) : null}
                    </>
                  }
                  ListFooterComponent={tab === "overview" ? filesContent.footer : null}
                />
              </View>
            ))}
        </ScreenContent>
        <PullRequestActionToolbar
          pr={pr}
          params={params}
          menu={pullRequestMenu}
          onOpenFiles={openFiles}
          onHeightChange={setToolbarHeight}
        />
      </View>
    </PullRequestMarkdownRepository>
  );
}

type PullRequestFileRouteProps = StaticScreenProps<
  PullRequestDiffParams & {
    readonly path: string;
    readonly replacingDraftId?: string;
    readonly focus?: GuideDiffFocus | undefined;
  }
>;

export function PullRequestFileRouteScreen(props: PullRequestFileRouteProps) {
  const navigation =
    useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList, "PullRequestFile">>();
  const ready = usePullRequestDiffEntry(navigation);
  const gt = useGT();
  if (ready) return <PullRequestFileRouteContent {...props} />;
  const title = props.route.params.commit ? gt`Commit changes` : gt`Changes`;
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={title} onBack={() => navigation.goBack()} />
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator accessibilityLabel={gt`Loading changes`} />
      </View>
    </View>
  );
}

function PullRequestFileRouteContent({ route }: PullRequestFileRouteProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const [toolbarHeight, setToolbarHeight] = usePullRequestToolbarHeight(insets.bottom);
  const commit = route.params.commit;
  const detail = useEnvironmentQuery(composerPullRequests.detail(requestTarget(route.params)));
  const terminology = sourceControlClients.get(
    (detail.data ?? route.params.initialSummary)?.provider,
  ).changeRequest;
  const result = usePullRequestDiff(route.params, terminology);
  // Other screens open files with the link's params spread in; only the link's own entry follows it.
  const linkAnchor =
    route.params.path === "" &&
    (route.params.commit ?? null) === pullRequestLinkCommit(route.params.navigationUrl)
      ? parsePullRequestAnchor(route.params.navigationUrl)
      : null;
  const linkPath =
    linkAnchor?.kind === "diff" && result.parsed.kind === "files"
      ? result.parsed.files.find((file) => pullRequestDiffPathMatches(linkAnchor.digest, file.path))
          ?.path
      : undefined;
  const viewed = usePullRequestFilesViewed(route.params, commit ? null : detail.data);
  const registry = use(RegistryContext);
  const reviewDraft = usePullRequestReviewDraft(route.params);
  const [pickedPath, setJumpPath] = useState<string | null>(null);
  const filter = usePullRequestFileFilter(
    result.parsed,
    viewed,
    linkPath ?? (route.params.path || undefined),
    [
      route.params.path,
      ...reviewDraft.draft.comments.map((comment) => comment.path),
      ...(pickedPath ? [pickedPath] : []),
    ],
  );
  const { refresh: refreshDetail } = detail;
  useFocusEffect(refreshDetail);
  const { loadMore } = result;
  const parsed = filter.parsed;
  const [commitViewedPaths, setCommitViewedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const permissions = usePullRequestPermissions(route.params, detail.data);
  const scopeKey = pullRequestReviewKey(route.params);
  const [diffHead, setDiffHead] = useState({ scopeKey, sha: detail.data?.headSha ?? null });
  if (diffHead.scopeKey !== scopeKey || (!diffHead.sha && detail.data?.headSha))
    setDiffHead({ scopeKey, sha: detail.data?.headSha ?? null });
  const staleDiff = Boolean(
    !commit && diffHead.sha && detail.data?.headSha && diffHead.sha !== detail.data.headSha,
  );
  const canCommentOnDiff =
    permissions.canInlineComment &&
    !commit &&
    !staleDiff &&
    !detail.isPending &&
    !result.isPending &&
    !result.withheldRefetching &&
    !result.error;
  const activity = useEnvironmentQuery(composerPullRequests.activity(requestTarget(route.params)));
  const locale = useLocale();
  const baseData = useMemo(
    () => getCachedNativeReviewDiffData({ parsedDiff: parsed, locale, resolve: messages }),
    [parsed, locale, messages],
  );
  const highlightFiles = usePullRequestDiffHighlightFiles(route.params, parsed, baseData.files);
  const data = useMemo(
    () =>
      annotatePullRequestDiff(
        { ...baseData, files: highlightFiles },
        staleDiff || commit ? [] : (activity.data?.reviewThreads ?? []),
        commit ? [] : reviewDraft.draft.comments,
        diffHead.sha ?? undefined,
        messages,
      ),
    [
      baseData,
      highlightFiles,
      staleDiff,
      commit,
      activity.data?.reviewThreads,
      reviewDraft.draft.comments,
      diffHead.sha,
      messages,
    ],
  );
  const viewedIds = data.files
    .filter((file) => (commit ? commitViewedPaths.has(file.path) : viewed.isViewed(file.path)))
    .map((file) => file.id);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const selectedRow = data.rows.find((row) => row.id === selectedRowId);
  const selectedFile = data.files.find((file) => file.id === selectedRow?.fileId);
  const { draftId: replacingDraftId, resetOnReload } = reviewDraftReplacement(
    reviewDraft.draft,
    reviewDraft.ready ? diffHead.sha : null,
    route.params.replacingDraftId,
  );
  const commentOnLine = (rowId = selectedRowId) => {
    const row = data.rows.find((row) => row.id === rowId);
    const file = data.files.find((file) => file.id === row?.fileId);
    if (!row || !file || !diffHead.sha || !canCommentOnDiff) return;
    const position = reviewPosition(row);
    if (!position) return;
    const oldPath =
      parsed.kind === "files"
        ? parsed.files.find((entry) => entry.id === file.id)?.previousPath
        : null;
    navigation.navigate("PullRequestInlineComment", {
      ...route.params,
      ...(replacingDraftId ? { draftId: replacingDraftId } : {}),
      path: file.path,
      ...(oldPath ? { oldPath } : {}),
      position,
      headSha: diffHead.sha,
      code: row.content ?? "",
    });
  };
  const jumpPath = pickedPath ?? linkPath ?? route.params.path;
  const requestedFile =
    result.parsed.kind === "files"
      ? result.parsed.files.find((file) => file.path === jumpPath)
      : undefined;
  const targetFile =
    data.files.find((file) => file.path === jumpPath) ??
    (linkAnchor?.kind === "diff" && !linkPath
      ? undefined
      : !jumpPath || requestedFile
        ? data.files[0]
        : undefined);
  const linkRange = pickedPath === null && linkAnchor?.kind === "diff" ? linkAnchor.range : null;
  const range =
    linkRange &&
    resolvePullRequestAnchorRange(linkRange, (line) =>
      data.rows.some(
        (row) =>
          row.fileId === targetFile?.id && row.change === "delete" && row.oldLineNumber === line,
      ),
    );
  const focus =
    // The lines belong to the file they came with, not to one picked later.
    (jumpPath === route.params.path ? route.params.focus : undefined) ??
    (range
      ? {
          side: range.side === "left" ? ("old" as const) : ("new" as const),
          start: range.start,
          end: range.end,
          endSide: range.endSide === "left" ? ("old" as const) : ("new" as const),
        }
      : undefined);
  const focusedRows = guideFocusedRows(data.rows, targetFile?.id, focus);
  const [foldChoices, setFoldChoices] = useState<FileDiffFoldChoices>(() => new Map());
  const [foldScope, setFoldScope] = useState(`${scopeKey}:${commit ?? "all"}`);
  const [revealedFileId, setRevealedFileId] = useState<string | null>(null);
  if (foldScope !== `${scopeKey}:${commit ?? "all"}`) {
    setFoldScope(`${scopeKey}:${commit ?? "all"}`);
    setFoldChoices(new Map());
    setRevealedFileId(null);
  }
  const requestedFileId =
    (jumpPath ? data.files.find((file) => file.path === jumpPath)?.id : null) ?? null;
  // A linked file must stay open if its Viewed response arrives after the first native draw.
  if (requestedFileId !== revealedFileId) {
    setRevealedFileId(requestedFileId);
    if (requestedFileId)
      setFoldChoices((current) => withFileDiffFold(current, requestedFileId, false));
  }
  const viewedIdSet = new Set(viewedIds);
  const startsFolded = useAtomValue(diffFilesCollapsedAtom) ? "folded" : null;
  const collapsedIds = data.files
    .filter((file) =>
      isFileDiffCollapsed(file.id, startsFolded, foldChoices, viewedIdSet.has(file.id)),
    )
    .map((file) => file.id);
  // Android counts only the rows it draws, iOS every row.
  const countedRows =
    Platform.OS === "android" && focusedRows.length
      ? data.rows.filter((row) => row.kind === "file" || !collapsedIds.includes(row.fileId ?? ""))
      : data.rows;
  const focusIndex = focusedRows.length
    ? countedRows.findIndex((row) => row.id === focusedRows[0]?.id)
    : -1;
  // Native scrolls to its first row again when that index changes, and iOS also when a page of files
  // arrives, so it is dropped once the reader scrolls, folds or marks a file, or once iOS has shown
  // it. Android keeps it until then: a late Viewed answer folds files above and moves the line.
  const [focusShown, setFocusShown] = useState(false);
  const [visibleFileId, setVisibleFileId] = useState<string | null>(null);
  const nativeView = useRef<NativeReviewDiffViewHandle>(null);
  // The filters the current jump was made under. Hiding or showing files replaces the rows,
  // so a jump made under other filters has to run again. Native applies the entry
  // destination before its first viewport, so the first one counts as made.
  const filterChoice = {
    hideTestFiles: filter.hideTestFiles,
    hideViewedFiles: filter.hideViewedFiles,
  };
  const jumpedUnder = useRef<typeof filterChoice | null>(targetFile ? filterChoice : null);
  const hasTestFiles =
    result.parsed.kind === "files" &&
    result.parsed.files.some((file) => isTestChangedFile(file.path));
  const jumpStarted = () =>
    jumpedUnder.current !== null &&
    (!hasTestFiles || jumpedUnder.current.hideTestFiles === filter.hideTestFiles) &&
    (!filter.viewedCount || jumpedUnder.current.hideViewedFiles === filter.hideViewedFiles);
  const scrollToFile = (fileId: string) => {
    if (!nativeView.current) return;
    jumpedUnder.current = filterChoice;
    void nativeView.current.scrollToFile(fileId, false).catch(() => {
      jumpedUnder.current = null;
    });
  };
  const routeKey = useRoute().key;
  const jumpToFile = useEffectEvent((path: string) => {
    setJumpPath(path);
    setSelectedRowId(null);
    jumpedUnder.current = null;
    const file = data.files.find((entry) => entry.path === path);
    if (!file) return;
    setFoldChoices((current) => withFileDiffFold(current, file.id, false));
    scrollToFile(file.id);
  });
  // Subscribed for the whole screen, so a pick made while the diff is still loading is kept for
  // the first draw.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to pull request file jump requests for the screen's lifetime
  useEffect(() => subscribePullRequestFileJump(routeKey, (path) => jumpToFile(path)), [routeKey]);
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { themeAppearance, appearance, setCodeWordBreak } = useAppearancePreferences();
  const bridge = useNativeReviewDiffBridge({
    threadKey: null,
    sectionId: `pull-request:${route.params.repository}:${route.params.number}:${commit ?? "all"}`,
    diff: result.patch,
    data,
    collapsedFileIds: collapsedIds,
    viewedFileIds: viewedIds,
    selectedRowIds: selectedRowId ? [selectedRowId] : focusedRows.map((row) => row.id),
    canHighlight: true,
  });
  const [NativeDiffView] = useState(() => resolveNativeReviewDiffView());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests the next page of the paged diff query until the jump target file has loaded
  useEffect(() => {
    if (!targetFile) loadMore();
  }, [targetFile, loadMore]);
  const lastFileRowIndex = data.rows.findLastIndex((row) => row.kind === "file");
  const lastFileId = data.rows[lastFileRowIndex]?.fileId;
  const lastShownRowIndex =
    lastFileId && collapsedIds.includes(lastFileId) ? lastFileRowIndex : data.rows.length - 1;
  const onDebug: NonNullable<NativeReviewDiffViewProps["onDebug"]> = (event) =>
    handlePullRequestDiffDebugEvent(event, {
      rowCount: data.rows.length,
      lastShownRowIndex,
      targetFileId: targetFile?.id,
      focusIndex: focusShown ? -1 : focusIndex,
      isIos: Platform.OS === "ios",
      nativeView,
      jumpStarted,
      setJumpStarted: (started) => {
        jumpedUnder.current = started ? filterChoice : null;
      },
      onDebug: bridge.onDebug,
      loadMore,
    });
  const onToggleFile: NonNullable<NativeReviewDiffViewProps["onToggleFile"]> = (event) => {
    const id = event.nativeEvent.fileId;
    if (!id) return;
    setFocusShown(true);
    setFoldChoices((current) =>
      withFileDiffFold(
        current,
        id,
        !isFileDiffCollapsed(id, startsFolded, current, viewedIdSet.has(id)),
      ),
    );
  };
  const visibleFile = data.files.find((file) => file.id === visibleFileId) ?? targetFile;
  const keepVisibleFile = () => {
    setJumpPath(visibleFile?.path ?? route.params.path);
    setSelectedRowId(null);
  };
  const toggleTestFiles = () => {
    keepVisibleFile();
    filter.toggle();
  };
  const toggleViewedFiles = () => {
    keepVisibleFile();
    filter.toggleViewedFiles();
  };
  const title = commit ? gt`Commit changes` : gt`Changes`;
  const reportedFileCount =
    filter.hideTestFiles || filter.hiddenViewedCount
      ? undefined
      : commit
        ? activity.data?.commits.find((entry) => entry.oid === commit)?.changedFiles
        : detail.data?.changedFiles;
  const seekingFile = !targetFile && result.nextCursor !== null;
  const loadingDiff = (result.isPending && !data.rows.length) || (seekingFile && !result.error);
  const verticalControls = usePullRequestVerticalControls();
  const diffMenu: AppBarMenu = {
    title: gt`Diff options`,
    icon: "ellipsis",
    items: [
      ...(permissions.verdicts.length
        ? [
            {
              id: "submit-review",
              title: gt`Submit review`,
              icon: "text.bubble",
              onPress: () =>
                navigation.navigate("PullRequestReview", {
                  ...route.params,
                  mode: "review",
                  reviewedHeadSha: diffHead.sha ?? undefined,
                }),
            },
          ]
        : []),
      ...(permissions.canComment
        ? [
            {
              id: "comment-on-pr",
              title: gt`Add comment`,
              icon: "plus.bubble",
              onPress: () =>
                navigation.navigate("PullRequestReview", {
                  ...route.params,
                  mode: "comment",
                }),
            },
          ]
        : []),
      {
        id: "word-wrap",
        title: gt`Word wrap`,
        icon: "text.alignleft",
        selected: appearance.codeWordBreak,
        onPress: () => setCodeWordBreak(!appearance.codeWordBreak),
      },
      {
        id: "hide-tests",
        title: gt`Hide test files`,
        icon: "line.3.horizontal.decrease",
        selected: filter.hideTestFiles,
        onPress: toggleTestFiles,
      },
      ...(filter.canHideViewedFiles
        ? [
            {
              id: "hide-viewed",
              title: gt`Hide viewed files`,
              icon: "eye.slash",
              selected: filter.hideViewedFiles,
              onPress: toggleViewedFiles,
            },
          ]
        : []),
      ...(selectedRow && selectedFile && canCommentOnDiff
        ? [
            {
              id: "comment",
              title: replacingDraftId ? gt`Move draft to this line` : gt`Add review comment`,
              icon: "bubble.left",
              onPress: () => commentOnLine(),
            },
          ]
        : []),
      ...(selectedRow && selectedFile
        ? [
            {
              id: "copy",
              title: gt`Copy line`,
              icon: "document.on.document",
              onPress: () => copyTextWithHaptic(selectedRow.content ?? "", { target: "diff line" }),
            },
          ]
        : []),
    ],
  };
  return (
    <View className="flex-1 android:bg-header ios:bg-screen">
      <AppBar
        title={title}
        subtitle={`${commit ? commit.slice(0, 7) : `#${route.params.number}`} · ${gt`${plural(
          { count: Math.max(reportedFileCount ?? 0, data.files.length) },
          {
            one: part`${{ count: Math.max(reportedFileCount ?? 0, data.files.length) }} file`,
            other: part`${{ count: Math.max(reportedFileCount ?? 0, data.files.length) }} files`,
          },
        )}`}${
          filter.hideTestFiles && filter.hiddenCount
            ? ` · ${gt`${plural(
                { count: filter.hiddenCount },
                {
                  one: part`${{ count: filter.hiddenCount }} test hidden`,
                  other: part`${{ count: filter.hiddenCount }} tests hidden`,
                },
              )}`}`
            : ""
        }${
          filter.hiddenViewedCount
            ? ` · ${gt`${plural(
                { count: filter.hiddenViewedCount },
                {
                  one: part`${{ count: filter.hiddenViewedCount }} viewed hidden`,
                  other: part`${{ count: filter.hiddenViewedCount }} viewed hidden`,
                },
              )}`}`
            : ""
        }`}
        onBack={() => navigation.goBack()}
        menus={verticalControls ? undefined : [diffMenu]}
      />
      {replacingDraftId ? (
        <Text className="px-4 py-2 text-xs text-foreground-muted">
          <T>Select a current line, then choose “Move draft to this line” from its menu.</T>
        </Text>
      ) : null}
      {viewed.error ? (
        <Text className="px-4 py-2 text-xs text-danger-foreground">{viewed.error}</Text>
      ) : null}
      {staleDiff ? (
        <View
          className="flex-row items-center gap-2 px-4 py-2"
          style={{ paddingTop: contentTopInset + 8 }}
        >
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
            <T>The branch changed. Reload before adding line comments.</T>
          </Text>
          <Button
            label={gt`Reload changes`}
            onPress={() => {
              if (resetOnReload) navigation.setParams(resetOnReload);
              const target = requestTarget(route.params);
              // The host keeps answers from before the push, viewed marks among them.
              void runAtomCommand(
                registry,
                composerPullRequests.invalidate,
                { environmentId: target.environmentId, input: { reference: target.input } },
                { reportFailure: false },
              ).finally(() => {
                result.refresh();
                registry.refresh(composerPullRequests.filesViewed(target));
                // Set with the diff refresh, not before it: until then the old rows are on screen
                // and must stay stale so a line comment cannot anchor to them under the new head.
                const head = AsyncResult.getOrElse(
                  registry.get(composerPullRequests.detail(target)),
                  () => null,
                )?.headSha;
                setDiffHead({ scopeKey, sha: head ?? null });
                jumpedUnder.current = null;
                setSelectedRowId(null);
                setFoldChoices(new Map());
              });
            }}
          />
        </View>
      ) : null}
      <ScreenContent>
        <View className="flex-1" collapsable={false}>
          {loadingDiff || result.error ? (
            <View style={{ paddingTop: staleDiff ? 0 : contentTopInset }}>
              <PullRequestReadStatus
                pending={loadingDiff}
                error={result.error}
                terminology={terminology}
              />
            </View>
          ) : null}
          {NativeDiffView && data.rows.length && !seekingFile ? (
            <View
              className="flex-1"
              collapsable={false}
              onTouchMove={() => {
                if (focusIndex >= 0) setFocusShown(true);
              }}
            >
              <NativeDiffView
                {...pullRequestDiffInitialPosition(targetFile?.id, focusIndex)}
                {...(focusShown ? { initialRowIndex: -1 } : {})}
                nativeViewRef={nativeView}
                refreshing={result.refreshing}
                onPullToRefresh={result.onPullRefresh}
                style={StyleSheet.absoluteFill}
                loadingFallback={
                  <PullRequestReadStatus pending error={null} terminology={terminology} />
                }
                rowsJson={bridge.rowsJson}
                themeJson={bridge.themeJson}
                styleJson={bridge.styleJson}
                tokensPatchJson={bridge.tokensPatchJson}
                tokensResetKey={bridge.tokensResetKey}
                collapsedFileIdsJson={bridge.collapsedFileIdsJson}
                onDebug={onDebug}
                viewedFileIdsJson={bridge.viewedFileIdsJson}
                selectedRowIdsJson={bridge.selectedRowIdsJson}
                onPressLine={(event) => {
                  const rowId = event.nativeEvent.rowId ?? null;
                  setSelectedRowId(rowId);
                  if (event.nativeEvent.gesture !== "longPress") commentOnLine(rowId);
                }}
                onToggleViewedFile={(event) => {
                  const file = data.files.find((file) => file.id === event.nativeEvent.fileId);
                  if (!file || (!commit && !viewed.canToggle)) return;
                  setFocusShown(true);
                  // Unmarking opens a file, also where files start folded.
                  const opens = startsFolded !== null && viewedIdSet.has(file.id);
                  setFoldChoices((current) =>
                    withFileDiffFold(current, file.id, opens ? false : undefined),
                  );
                  if (commit)
                    setCommitViewedPaths((current) => {
                      const next = new Set(current);
                      if (next.has(file.path)) next.delete(file.path);
                      else next.add(file.path);
                      return next;
                    });
                  else void viewed.toggle(file.path);
                }}
                onPressNotice={(event) => {
                  const file = data.files.find((file) => file.id === event.nativeEvent.fileId);
                  if (file) result.loadWithheldFile(file.path);
                }}
                onToggleComment={(event) => {
                  const id = event.nativeEvent.commentId;
                  if (id?.startsWith("discussion:"))
                    navigation.navigate("PullRequestDiscussion", {
                      ...route.params,
                      discussionId: id.slice("discussion:".length),
                    });
                  if (id?.startsWith("draft:")) {
                    const draft = reviewDraft.draft.comments.find(
                      (draft) => draft.id === id.slice("draft:".length),
                    );
                    if (draft)
                      navigation.navigate("PullRequestInlineComment", {
                        ...route.params,
                        ...draft,
                        draftId: draft.id,
                      });
                  }
                }}
                onToggleFile={onToggleFile}
                onVisibleFileChange={(event) => {
                  const fileId = event.nativeEvent.fileId ?? null;
                  setVisibleFileId(fileId);
                  if (Platform.OS === "ios" && fileId !== null) setFocusShown(true);
                }}
                appearanceScheme={themeAppearance}
                rowHeight={nativeReviewDiffStyle.rowHeight}
                contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
                contentInsetTop={staleDiff ? 0 : contentTopInset}
                contentInsetBottom={Platform.OS === "android" ? toolbarHeight : insets.bottom}
                contentResetKey={`pull-request:${route.params.environmentId}:${route.params.repository}:${route.params.number}:${commit ?? "all"}`}
              />
            </View>
          ) : filter.hiddenViewedCount > 0 &&
            !data.rows.length &&
            !result.isPending &&
            !result.error &&
            !seekingFile ? (
            <View style={{ paddingTop: contentTopInset }}>
              <EmptyState
                title={gt`All files are hidden`}
                detail={gt`Viewed files are hidden from this review.`}
                action={
                  <Button
                    label={gt`Show viewed files`}
                    tone="contrast"
                    onPress={filter.showViewedFiles}
                  />
                }
                variant="plain"
              />
            </View>
          ) : filter.hiddenCount > 0 &&
            !data.rows.length &&
            !result.isPending &&
            !result.error &&
            !seekingFile ? (
            <View style={{ paddingTop: contentTopInset }}>
              <EmptyState
                title={gt`Only test files changed`}
                detail={gt`Test files are hidden from this review.`}
                action={
                  <Button label={gt`Show test files`} tone="contrast" onPress={filter.showAll} />
                }
                variant="plain"
              />
            </View>
          ) : !result.isPending && !result.error && !seekingFile ? (
            <EmptyState
              title={gt`Diff unavailable`}
              detail={gt`Open this ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} on its provider to view the changes.`}
              variant="plain"
            />
          ) : null}
          {result.nextCursor && result.isPending && data.rows.length && !seekingFile ? (
            <View className="flex-row items-center justify-center gap-2 py-2">
              <AppActivityIndicator size="small" />
              <Text className="text-xs text-foreground-muted">
                <T>Loading more files…</T>
              </Text>
            </View>
          ) : null}
          {result.error && result.nextCursor ? (
            <View className="self-center">
              <Button
                label={gt`Retry loading remaining files`}
                tone="text"
                onPress={result.retry}
              />
            </View>
          ) : null}
          {parsed.kind === "files" && parsed.notice ? (
            <Text className="px-4 py-2 text-2xs text-foreground-muted">{parsed.notice}</Text>
          ) : null}
        </View>
      </ScreenContent>
      <PullRequestActionToolbar
        pr={detail.data}
        params={route.params}
        reviewedHeadSha={diffHead.sha ?? undefined}
        filePath={visibleFile?.path}
        menu={diffMenu}
        onOpenFiles={() => navigation.navigate("PullRequestFiles", route.params)}
        onHeightChange={setToolbarHeight}
      />
    </View>
  );
}
