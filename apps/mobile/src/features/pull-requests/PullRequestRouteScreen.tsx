import { usePullRequestActivity } from "./usePullRequestDiff";
import { PullRequestComposerNotice } from "./PullRequestComposerNotice";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { AppBar as AndroidScreenHeader } from "../../components/ui/AppBar";
import { Menu } from "../../components/ui/Menu";
import { IconButton } from "../../components/ui/IconButton";
import {
  isFileDiffCollapsed,
  withFileDiffFold,
  type FileDiffFoldChoices,
} from "@t3tools/client-runtime/pull-request-diff-fold";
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
import { T, useGT, useMessages, useLocale, Var, plural, part, select } from "gt-react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { pullRequestFileChapters } from "./pullRequestFileChapters";
import { Chip } from "../../components/ui/Chip";
import { Toolbar } from "../../components/ui/Toolbar";
import {
  readPullRequestView,
  rememberPullRequestView,
  useEntryPullRequestPath,
} from "./pullRequestViewMemory";
import { PullRequestFilesSheet } from "./PullRequestFilesSheet";
import { ReviewDisplayOptions } from "../review/ReviewDisplayOptions";
import { useDiffWhitespacePreference } from "../review/useDiffWhitespacePreference";
import { PullRequestCommentsSheet } from "./PullRequestCommentsSheet";
import { PullRequestCommitPicker } from "./PullRequestCommitPicker";
import { ReviewChapterNavigation } from "../review/ReviewChapterNavigation";
import { reviewFileGroup, type ReviewFileGroup } from "@t3tools/shared/reviewFileClassification";
import { reviewCommentRange } from "@t3tools/client-runtime/review-selection";
import {
  orderReviewFiles,
  isReviewFileVisible,
  reviewCommentCounts,
  latestReviewedCommit,
  reviewCommitSelection,
} from "@t3tools/client-runtime/review-workspace";
import { pullRequestTabOffset } from "./pullRequestTabScroll";
import { guideFocusedRows, type GuideDiffFocus } from "@t3tools/client-runtime/review-guide-tour";
import { PullRequestGuideContent } from "./guide/PullRequestGuideScreen";
import { useReviewGuidesEnabled } from "./guide/useReviewGuide";
import {
  filterPullRequestActivity,
  type ActivityFilter,
} from "@t3tools/client-runtime/review-activity";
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
import {
  canPerformPullRequestAction,
  openOnProviderLabel,
  PR_ACTION_ICONS,
  pullRequestActionLabel,
} from "./pullRequestActions";
import * as Clipboard from "expo-clipboard";
import { Button } from "../../components/ui/Button";
import { usePullRequestReviewDraft } from "./usePullRequestReviewDraft";
import { usePullRequestFilesViewed } from "./usePullRequestFilesViewed";
import { usePullRequestPermissions } from "./usePullRequestPermissions";
import { usePullRequestDescription } from "./usePullRequestDescription";
import { usePullRequestAction } from "./usePullRequestAction";
import {
  annotatePullRequestDiff,
  reviewPosition,
  reviewPositionLabel,
} from "./pullRequestDiffComments";
import { usePullRequestFileFilter } from "./usePullRequestFileFilter";
import {
  handlePullRequestDiffDebugEvent,
  pullRequestDiffInitialPosition,
} from "./pullRequestDiffDebug";
import { usePullRequestDiffHighlightFiles } from "./usePullRequestDiffHighlightFiles";
import { usePullRequestViewingPreferences } from "./usePullRequestViewingPreferences";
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
import { AsyncResult } from "effect/reactivity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pullRequestReviewKey,
  reviewDraftReplacement,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { workflowRunsAboutPullRequest } from "@t3tools/client-runtime/workflows";
import {
  EnvironmentId,
  ProjectId,
  pullRequestConversationThreads,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestSummary,
} from "@t3tools/contracts";
import { PullRequestOverviewLoading } from "./PullRequestOverviewLoading";

import { copyPullRequestLink, sharePullRequestLink } from "./pullRequestLink";
import { pullRequestStatus } from "./pullRequestStatus";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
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
import { Tabs } from "../../components/ui/Tabs";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestGlyph } from "./pullRequestGlyphs";
import { RelativeTime } from "../../components/RelativeTime";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { usePullRequestLiveChecks } from "./usePullRequestLiveChecks";
import { pullRequestLabelColor } from "./pullRequestList";
import { PullRequestReactions } from "./PullRequestReactions";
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
import { PullRequestHeaderToolbar } from "./PullRequestControls";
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

function usePullRequestActivityRows(params: PullRequestParams, filter: ActivityFilter) {
  const navigation = useNavigation();
  const messages = useMessages();
  const result = usePullRequestActivity(params);
  const filtered = result.data ? filterPullRequestActivity(result.data, filter) : null;
  const rows = (() => {
    if (!filtered) return [];
    const rows = pullRequestTimelineRows(
      filtered.activity,
      params,
      navigation,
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
          <T>
            Updated{" "}
            <Var>
              <RelativeTime timestamp={pr.updatedAt} />
            </Var>{" "}
            ago
          </T>
        </Text>
      </View>
      <View className="flex-row items-start gap-1.5">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Copy base branch ${{ branch: pr.baseBranch }}`}
          onPress={() => void Clipboard.setStringAsync(pr.baseBranch)}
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
          onPress={() => void Clipboard.setStringAsync(pr.headBranch)}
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

export function PullRequestRouteScreen(props: StaticScreenProps<PullRequestParams>) {
  return <PullRequestRouteContent key={pullRequestReviewKey(props.route.params)} {...props} />;
}

function PullRequestRouteContent({ route }: StaticScreenProps<PullRequestParams>) {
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
  const guidesEnabled = useReviewGuidesEnabled(params);
  const viewMemoryKey = pullRequestReviewKey(params);
  const [chosenSection, setSection] = useState<
    "overview" | "artifacts" | "diff" | "guide" | "activity"
  >(() => {
    const kind = parsePullRequestAnchor(params.navigationUrl)?.kind;
    return kind === "timeline" || kind === "commits"
      ? "activity"
      : (readPullRequestView(viewMemoryKey).section ?? "overview");
  });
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
  // The guide tab goes away while guides are off and overview stands in. The pick is kept, so
  // guides coming back (a settings reload, a reconnect) return to the guide the user chose.
  const shown = (tab: typeof chosenSection) =>
    (tab === "guide" && !guidesEnabled) || (tab === "artifacts" && !artifacts) ? "overview" : tab;
  const section = shown(chosenSection);
  const [visitedSections, setVisitedSections] = useState<ReadonlySet<string>>(
    () => new Set([section]),
  );
  // Keep each tab's native list and measured rows alive when it is hidden.
  const activity = usePullRequestActivityFilter(parsePullRequestAnchor(params.navigationUrl)?.kind);
  const activityFilter = activity.filter;
  const [commentsOpen, setCommentsOpen] = useState(false);
  const activityContent = usePullRequestActivityRows(params, activityFilter);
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
  const scrollViews = useRef<Partial<Record<typeof section, LegendListRef | null>>>({});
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
  const selectSection = (next: typeof section) => {
    if (next === section) return;
    const from = shown(requestedSection.current);
    const current =
      currentScrollOffset.current.tab === from
        ? currentScrollOffset.current.offset
        : (scrollOffsets.current[from] ?? -contentTopInset);
    scrollOffsets.current[section] = current;
    const headerEnd = Math.max(-contentTopInset, bodyY.current - contentTopInset);
    const offset = pullRequestTabOffset(current, scrollOffsets.current[next], headerEnd);
    requestedSection.current = next;
    scrollOffsets.current[next] = offset;
    currentScrollOffset.current = { tab: next, offset };
    if (next === "artifacts") artifactRestoreOffset.current = offset;
    else scrollViews.current[next]?.scrollToOffset({ offset, animated: false });
    setVisitedSections((current) => new Set(current).add(next));
    setSection(next);
    if (next !== "activity" && next !== "artifacts")
      rememberPullRequestView(viewMemoryKey, { section: next });
  };
  const followLink = useEffectEvent(() => {
    const target = parsePullRequestAnchor(params.navigationUrl);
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
  }, [params.navigationUrl, params.navigationId]);

  const activityTargetIndex = activityContent.rows.findIndex(
    (row) =>
      row.key === activityContent.targetKey ||
      (activityContent.targetKey !== null && row.memberKeys?.includes(activityContent.targetKey)),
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
  const project = useProject(
    scopeProjectRef(EnvironmentId.make(params.environmentId), ProjectId.make(params.projectId)),
  );
  // A PR opened from a link has no summary, so a failed load would leave nothing to link to.
  const routeLink = pullRequestReferenceHostTarget(params, project?.repositoryIdentity);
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
  const permissions = usePullRequestPermissions(params, pr);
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
  const refreshActivity = useAtomRefresh(
    composerPullRequests.activity({ ...target, viewer: pr?.viewer ?? "" }),
  );
  const refreshGuide = useAtomRefresh(composerPullRequests.reviewGuide(target));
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
      if (guidesEnabled) refreshGuide();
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
    selectSection("diff");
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
      <PullRequestGuideContent params={params} active={section === "guide"} />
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
        <PullRequestComposerNotice bottomInset={toolbarHeight + 8} />
        <AppBar
          title={`#${params.number}`}
          subtitle={
            connected ? params.repository : gt`${{ repository: params.repository }} · Offline`
          }
          onBack={layout.usesSplitView ? undefined : returnToList}
          menus={verticalControls ? undefined : [pullRequestMenu]}
        />
        <PullRequestCommentsSheet
          params={params}
          visible={commentsOpen}
          onClose={() => setCommentsOpen(false)}
        />
        <View
          className="flex-1"
          onLayout={(event) => setViewportHeight(event.nativeEvent.layout.height)}
        >
          {(["overview", "artifacts", "guide", "activity", "diff"] as const)
            .filter(
              (tab) =>
                (visitedSections.has(tab) || section === tab) &&
                (tab === "diff" || tabBodies[tab] !== null),
            )
            .map((tab) => (
              <View
                key={tab}
                style={[StyleSheet.absoluteFill, { opacity: section === tab ? 1 : 0 }]}
                pointerEvents={section === tab ? "auto" : "none"}
                accessibilityElementsHidden={section !== tab}
                importantForAccessibility={section === tab ? "auto" : "no-hide-descendants"}
              >
                <PullRequestMediaVisibleContext value={section === tab}>
                  {tab === "diff" ? (
                    <View
                      className="flex-1"
                      style={{
                        paddingTop: Platform.OS === "ios" ? insets.top : 0,
                        paddingBottom: Platform.OS === "ios" ? insets.bottom : 0,
                      }}
                    >
                      <View className="px-4 py-3">
                        {Platform.OS !== "ios" || section === tab ? (
                          <Tabs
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
                              { value: "diff", label: gt`Code` },
                            ]}
                            selected={section}
                            onSelect={selectSection}
                            className="-mx-3.5"
                          />
                        ) : (
                          <View style={{ height: 44 }} />
                        )}
                      </View>
                      <PullRequestDiffContent
                        params={{ ...params, path: "" }}
                        embedded
                        parentToolbarHeight={toolbarHeight}
                      />
                    </View>
                  ) : (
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
                      scrollToOverflowEnabled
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
                        ...(tab === "overview"
                          ? identity
                            ? filesContent.rows
                            : NO_TAB_ROWS
                          : tab === "activity"
                            ? tabContent.rows
                            : NO_TAB_ROWS
                        ).map((row) => ({
                          ...row,
                          key: `${tab}:${row.key}`,
                          content: row.content,
                        })),
                      ]}
                      keyExtractor={(row) => row.key}
                      getItemType={(row) =>
                        row.key.endsWith(":body") ? row.key : row.key.split(":")[0]
                      }
                      // The overview body contains the clipped description and owns collapse scroll
                      // correction. Animating that cell fights both; file rows still fade individually.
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
                            listAnimationsReady && !item.key.endsWith(":body")
                              ? PR_ROW_ENTER
                              : undefined
                          }
                          exiting={
                            listAnimationsReady && !item.key.endsWith(":body")
                              ? PR_ROW_EXIT
                              : undefined
                          }
                        >
                          {item.content}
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
                              {Platform.OS !== "ios" || section === tab ? (
                                <Tabs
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
                                    { value: "diff", label: gt`Code` },
                                  ]}
                                  selected={section}
                                  onSelect={selectSection}
                                  className="-mx-3.5"
                                />
                              ) : (
                                <View style={{ height: 44 }} />
                              )}
                            </View>
                          ) : null}
                        </>
                      }
                      ListFooterComponent={tab === "overview" ? filesContent.footer : null}
                    />
                  )}
                </PullRequestMediaVisibleContext>
              </View>
            ))}
        </View>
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
    readonly focus?: GuideDiffFocus;
  }
>;

export function PullRequestFileRouteScreen(props: PullRequestFileRouteProps) {
  const gt = useGT();
  const navigation =
    useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList, "PullRequestFile">>();
  const ready = usePullRequestDiffEntry(navigation);
  if (ready)
    return <PullRequestFileRouteContent key={props.route.params.commit ?? "all"} {...props} />;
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
  return <PullRequestDiffContent params={route.params} />;
}

type PullRequestFileParams = PullRequestDiffParams & {
  readonly path: string;
  readonly fileSelectionId?: string;
  readonly replacingDraftId?: string;
  readonly focus?: GuideDiffFocus;
};

export function PullRequestDiffContent({
  params,
  embedded = false,
  onlyPaths,
  parentToolbarHeight = 0,
}: {
  params: PullRequestFileParams;
  embedded?: boolean;
  onlyPaths?: ReadonlyArray<string>;
  parentToolbarHeight?: number;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const [toolbarHeight, setToolbarHeight] = usePullRequestToolbarHeight(insets.bottom);
  const [commit, setCommit] = useState<string | null>(params.commit ?? null);
  const { commit: _requestedCommit, ...reviewParams } = params;
  const { ignoreWhitespace, setIgnoreWhitespace } = useDiffWhitespacePreference();
  const detailTarget = requestTarget(params);
  const detail = useEnvironmentQuery(
    composerPullRequests.detail({
      ...detailTarget,
      input: { ...detailTarget.input, allowStale: false },
    }),
  );
  const terminology = sourceControlClients.get(
    (detail.data ?? params.initialSummary)?.provider,
  ).changeRequest;
  const result = usePullRequestDiff(
    { ...reviewParams, ...(commit ? { commit } : {}) },
    terminology,
    ignoreWhitespace,
  );
  // Other screens open files with the link's params spread in; only the link's own entry follows it.
  const linkAnchor =
    params.path === "" && (params.commit ?? null) === pullRequestLinkCommit(params.navigationUrl)
      ? parsePullRequestAnchor(params.navigationUrl)
      : null;
  const matchedLinkPath =
    linkAnchor?.kind === "diff" && result.parsed.kind === "files"
      ? result.parsed.files.find((file) => pullRequestDiffPathMatches(linkAnchor.digest, file.path))
          ?.path
      : undefined;
  // String conversion stops the compiler aliasing this path to mutable parsed data.
  const linkPath = matchedLinkPath === undefined ? undefined : String(matchedLinkPath);
  const [filesOpen, setFilesOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const viewed = usePullRequestFilesViewed(params, commit ? null : detail.data);
  const registry = use(RegistryContext);
  const reviewDraft = usePullRequestReviewDraft(params);
  const filter = usePullRequestFileFilter(
    result.parsed,
    viewed,
    linkPath ?? (params.focus ? params.path : undefined),
    [params.path, ...reviewDraft.comments.map((comment) => comment.path)],
  );
  const { refresh: refreshDetail } = detail;
  useFocusEffect(refreshDetail);
  const { loadMore } = result;
  const [commitViewedPaths, setCommitViewedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const permissions = usePullRequestPermissions(params, detail.data);
  const scopeKey = pullRequestReviewKey(params);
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
  const activity = usePullRequestActivity(params);
  const { preferences: viewingPreferences, update: updateViewingPreferences } =
    usePullRequestViewingPreferences();
  const { commentsOnly, hideReviewed, groupByType } = viewingPreferences;
  const isGuideChapter = onlyPaths !== undefined;
  const grouped = groupByType && !isGuideChapter;
  const entryPath = useEntryPullRequestPath(scopeKey);
  const rememberedPath = params.path || (onlyPaths === undefined ? entryPath : "");
  const [pickedPath, setJumpPath] = useState<string | null>(null);
  const [chapterId, setChapterId] = useState<ReviewFileGroup>(() =>
    reviewFileGroup(linkPath ?? rememberedPath),
  );
  const chapterRequest = `${params.navigationUrl ?? ""}:${params.navigationId ?? ""}`;
  const [chapterTarget, setChapterTarget] = useState({ request: chapterRequest, path: linkPath });
  const newChapterTarget =
    chapterTarget.request !== chapterRequest ||
    (linkPath !== undefined && chapterTarget.path !== linkPath);
  if (newChapterTarget) {
    setChapterTarget({ request: chapterRequest, path: linkPath });
    setChapterId(reviewFileGroup(linkPath ?? rememberedPath));
    setJumpPath(null);
  }
  const { isViewed } = viewed;
  const visibleParsed = useMemo(() => {
    const original = isGuideChapter ? result.parsed : filter.parsed;
    if (original.kind !== "files") return original;
    const counts = reviewCommentCounts(
      original.files.map((file) => ({ path: file.path, previousPath: file.previousPath })),
      activity.data?.reviewThreads ?? [],
      reviewDraft.comments,
    );
    const files = orderReviewFiles(
      original.files.filter(
        (file) =>
          (onlyPaths === undefined || onlyPaths.includes(file.path)) &&
          (isGuideChapter ||
            isReviewFileVisible(
              { commentsOnly, hideReviewed },
              isViewed(file.path),
              (counts.get(file.path)?.unresolved ?? 0) > 0,
            )),
      ),
      (file) => file.path,
      grouped,
    );
    return {
      ...original,
      files,
      fileCount: files.length,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    };
  }, [
    filter.parsed,
    result.parsed,
    isGuideChapter,
    activity.data,
    reviewDraft.comments,
    commentsOnly,
    hideReviewed,
    grouped,
    isViewed,
    onlyPaths,
  ]);
  const chapterIndex = useMemo(
    () =>
      pullRequestFileChapters({
        completePaths:
          !detail.data || (viewed.supported && (!viewed.ready || viewed.truncated))
            ? null
            : !commit && viewed.filePaths !== null
              ? viewed.filePaths
              : !result.isPending &&
                  !result.error &&
                  result.nextCursor === null &&
                  result.parsed.kind === "files"
                ? result.parsed.files.map((file) => file.path)
                : null,
        loadedPaths:
          filter.parsed.kind === "files" ? filter.parsed.files.map((file) => file.path) : [],
        visiblePaths:
          visibleParsed.kind === "files" ? visibleParsed.files.map((file) => file.path) : [],
        hideTestFiles: filter.hideTestFiles,
        includePath: linkPath ?? (params.focus ? params.path : undefined),
      }),
    [
      commit,
      detail.data,
      viewed.supported,
      viewed.ready,
      viewed.truncated,
      viewed.filePaths,
      result.isPending,
      result.error,
      result.nextCursor,
      result.parsed,
      filter.parsed,
      filter.hideTestFiles,
      visibleParsed,
      linkPath,
      params.focus,
      params.path,
    ],
  );
  const chapters = grouped ? chapterIndex.chapters : [];
  const requestedChapterId =
    linkPath !== undefined && (pickedPath === null || newChapterTarget)
      ? reviewFileGroup(linkPath)
      : chapterId;
  const activeChapter =
    chapters.find((chapter) => chapter.id === requestedChapterId) ?? chapters[0];
  const chapterFiles = activeChapter?.files ?? [];
  const reviewedChapterFiles = chapterFiles.filter(viewed.isViewed).length;
  const parsed = useMemo(() => {
    if (!activeChapter || visibleParsed.kind !== "files") return visibleParsed;
    const files = visibleParsed.files.filter(
      (file) => reviewFileGroup(file.path) === activeChapter.id,
    );
    return {
      ...visibleParsed,
      files,
      fileCount: files.length,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    };
  }, [activeChapter, visibleParsed]);
  const locale = useLocale();
  const baseData = useMemo(
    () => getCachedNativeReviewDiffData({ parsedDiff: parsed, locale, resolve: messages }),
    [parsed, locale, messages],
  );
  const highlightFiles = usePullRequestDiffHighlightFiles(params, parsed, baseData.files);
  const data = useMemo(
    () =>
      annotatePullRequestDiff(
        { ...baseData, files: highlightFiles },
        staleDiff || commit ? [] : reviewDraft.threads,
        commit ? [] : reviewDraft.comments,
        diffHead.sha ?? undefined,
        messages,
      ),
    [
      baseData,
      highlightFiles,
      reviewDraft.threads,
      reviewDraft.comments,
      diffHead.sha,
      staleDiff,
      commit,
      messages,
    ],
  );
  const viewedIds = data.files
    .filter((file) => (commit ? commitViewedPaths.has(file.path) : viewed.isViewed(file.path)))
    .map((file) => file.id);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [rangeEndRowId, setRangeEndRowId] = useState<string | null>(null);
  const startIndex = data.rows.findIndex((row) => row.id === selectedRowId);
  const endIndex = data.rows.findIndex((row) => row.id === rangeEndRowId);
  const selectedRows =
    startIndex < 0
      ? []
      : data.rows
          .slice(
            Math.min(startIndex, endIndex < 0 ? startIndex : endIndex),
            Math.max(startIndex, endIndex < 0 ? startIndex : endIndex) + 1,
          )
          .filter((row) => row.kind === "line" && row.fileId === data.rows[startIndex]?.fileId);
  const firstPosition = selectedRows[0] ? reviewPosition(selectedRows[0]) : null;
  const lastRow = selectedRows.at(-1);
  const lastPosition = lastRow ? reviewPosition(lastRow) : null;
  const selectedRange =
    firstPosition && lastPosition ? reviewCommentRange(firstPosition, lastPosition) : null;
  const selectedRow = data.rows.find((row) => row.id === selectedRowId);
  const selectedFile = data.files.find((file) => file.id === selectedRow?.fileId);
  const { draftId: replacingDraftId, resetOnReload } = reviewDraftReplacement(
    reviewDraft.draft,
    reviewDraft.ready ? diffHead.sha : null,
    params.replacingDraftId,
  );
  const commentOnLine = (rowId = selectedRowId) => {
    const row = data.rows.find((row) => row.id === rowId);
    const file = data.files.find((file) => file.id === row?.fileId);
    if (!row || !file || !diffHead.sha || !canCommentOnDiff) return;
    const rowPosition = reviewPosition(row);
    const range =
      rowId === selectedRowId ? selectedRange : rowPosition ? { position: rowPosition } : null;
    if (!range) return;
    const oldPath =
      parsed.kind === "files"
        ? parsed.files.find((entry) => entry.id === file.id)?.previousPath
        : null;
    if (replacingDraftId) navigation.setParams({ replacingDraftId: undefined });
    navigation.navigate("PullRequestInlineComment", {
      ...params,
      ...(replacingDraftId ? { draftId: replacingDraftId } : {}),
      path: file.path,
      ...(oldPath ? { oldPath } : {}),
      position: range.position,
      ...(range.startPosition ? { startPosition: range.startPosition } : {}),
      headSha: diffHead.sha,
      code:
        rowId === selectedRowId
          ? selectedRows.map((line) => line.content ?? "").join("\n")
          : (row.content ?? ""),
    });
  };
  const effectivePickedPath = newChapterTarget ? null : pickedPath;
  const jumpPath = effectivePickedPath ?? linkPath ?? rememberedPath;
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
  const linkRange =
    effectivePickedPath === null && linkAnchor?.kind === "diff" ? linkAnchor.range : null;
  const range =
    linkRange &&
    resolvePullRequestAnchorRange(linkRange, (line) =>
      data.rows.some(
        (row) =>
          row.fileId === targetFile?.id && row.change === "delete" && row.oldLineNumber === line,
      ),
    );
  const focus =
    params.focus ??
    (range
      ? {
          side: range.side === "left" ? ("old" as const) : ("new" as const),
          start: range.start,
          end: range.end,
          endSide: range.endSide === "left" ? ("old" as const) : ("new" as const),
        }
      : undefined);
  const focusedRows = guideFocusedRows(data.rows, targetFile?.id, focus);
  const focusIndex = focusedRows.length
    ? data.rows.findIndex((row) => row.id === focusedRows[0]?.id)
    : -1;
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
  const collapsedIds = data.files
    .filter((file) => isFileDiffCollapsed(file.id, null, foldChoices, viewedIdSet.has(file.id)))
    .map((file) => file.id);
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
  const activeChapterId = activeChapter?.id;
  const [lastChapter, setLastChapter] = useState(activeChapterId);
  if (lastChapter !== activeChapterId) {
    setLastChapter(activeChapterId);
    if (activeChapter) {
      if (
        !(linkAnchor?.kind === "diff" && !linkPath) &&
        (!jumpPath || reviewFileGroup(jumpPath) !== activeChapter.id)
      )
        setJumpPath(activeChapter.files[0] ?? "");
      setSelectedRowId(null);
      setRangeEndRowId(null);
      setFoldChoices(new Map());
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-arms native file scrolling when a new chapter is mounted
  useLayoutEffect(() => {
    if (activeChapterId !== undefined) jumpedUnder.current = null;
  }, [activeChapterId]);
  const scrollToFile = (fileId: string) => {
    if (!nativeView.current) return;
    jumpedUnder.current = filterChoice;
    void nativeView.current.scrollToFile(fileId, false).catch(() => {
      jumpedUnder.current = null;
    });
  };
  const routeKey = useRoute().key;
  const jumpToFile = useEffectEvent((path: string) => {
    if (params.focus) navigation.setParams({ focus: undefined });
    setJumpPath(path);
    setChapterId(reviewFileGroup(path));
    setSelectedRowId(null);
    setRangeEndRowId(null);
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
    sectionId: `pull-request:${params.repository}:${params.number}:${commit ?? "all"}:${activeChapter?.id ?? "all"}`,
    diff: result.patch,
    data,
    collapsedFileIds: collapsedIds,
    viewedFileIds: viewedIds,
    selectedRowIds: selectedRows.length
      ? selectedRows.map((row) => row.id)
      : focusedRows.map((row) => row.id),
    canHighlight: true,
  });
  const [NativeDiffView] = useState(() => resolveNativeReviewDiffView());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the selected file when asynchronously fetched metadata makes it available.
  useEffect(() => {
    const parsed = result.parsed;
    if (
      !targetFile ||
      (onlyPaths !== undefined &&
        parsed.kind === "files" &&
        onlyPaths.some((path) => !parsed.files.some((file) => file.path === path)))
    )
      loadMore();
  }, [targetFile, loadMore, onlyPaths, result.parsed]);
  const lastFileRowIndex = data.rows.findLastIndex((row) => row.kind === "file");
  const lastFileId = data.rows[lastFileRowIndex]?.fileId;
  const lastShownRowIndex =
    lastFileId && collapsedIds.includes(lastFileId) ? lastFileRowIndex : data.rows.length - 1;
  const onDebug: NonNullable<NativeReviewDiffViewProps["onDebug"]> = (event) =>
    handlePullRequestDiffDebugEvent(event, {
      rowCount: data.rows.length,
      lastShownRowIndex,
      targetFileId: targetFile?.id,
      focusIndex,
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
    setFoldChoices((current) =>
      withFileDiffFold(current, id, !isFileDiffCollapsed(id, null, current, viewedIdSet.has(id))),
    );
  };
  const visibleFile = data.files.find((file) => file.id === visibleFileId) ?? targetFile;
  const keepVisibleFile = () => {
    setJumpPath(visibleFile?.path ?? params.path);
    setSelectedRowId(null);
  };
  const toggleViewedFiles = () => {
    keepVisibleFile();
    filter.toggleViewedFiles();
  };
  const toggleTestFiles = () => {
    setJumpPath(visibleFile?.path ?? params.path);
    setSelectedRowId(null);
    setRangeEndRowId(null);
    filter.toggle();
  };
  const commits =
    [...(activity.data?.commits ?? [])].sort(
      (a, b) => Date.parse(a.committedDate) - Date.parse(b.committedDate),
    ) ?? [];
  const commitOids = commits.map((entry) => entry.oid);
  const selectedCommits = reviewCommitSelection(commitOids, commit);
  const lastReviewed = latestReviewedCommit(activity.data?.comments ?? [], detail.data?.viewer);
  const [commitPickerOpen, setCommitPickerOpen] = useState(false);
  const selectCommitScope = (scope: string | null) => {
    setJumpPath("");
    setSelectedRowId(null);
    setRangeEndRowId(null);
    setCommit(scope);
  };
  const viewingActions = !isGuideChapter
    ? [
        {
          id: "comments-only",
          title: gt`Files with unresolved comments`,
          state: commentsOnly ? ("on" as const) : ("off" as const),
        },
        {
          id: "hide-reviewed",
          title: gt`Hide reviewed files`,
          state: hideReviewed ? ("on" as const) : ("off" as const),
          attributes: { disabled: !viewed.supported },
        },
        {
          id: "group-files",
          title: gt`Group by file type`,
          state: groupByType ? ("on" as const) : ("off" as const),
        },
      ]
    : [];
  const expandAllFiles = () => {
    setFoldChoices(new Map(data.files.map((file) => [file.id, false])));
  };
  const collapseAllFiles = () => {
    setFoldChoices(new Map(data.files.map((file) => [file.id, true])));
  };
  const changeViewingOption = (id: string) => {
    setJumpPath("");
    setSelectedRowId(null);
    setRangeEndRowId(null);
    if (id === "comments-only") updateViewingPreferences({ commentsOnly: !commentsOnly });
    else if (id === "hide-reviewed" && viewed.supported)
      updateViewingPreferences({ hideReviewed: !hideReviewed });
    else if (id === "group-files") updateViewingPreferences({ groupByType: !groupByType });
  };
  const selectChapter = (position: number) => {
    const chapter = chapters[position];
    if (!chapter) return;
    setChapterId(chapter.id);
    setJumpPath(chapter.files[0] ?? "");
    setSelectedRowId(null);
    setRangeEndRowId(null);
    jumpedUnder.current = null;
    setFoldChoices(new Map());
  };
  const allCollapsed =
    data.files.length > 0 && data.files.every((file) => collapsedIds.includes(file.id));
  const toggleAllFiles = allCollapsed ? expandAllFiles : collapseAllFiles;
  const fileCommentCounts = reviewCommentCounts(
    parsed.kind === "files" ? parsed.files : [],
    commit ? [] : reviewDraft.threads,
    commit ? [] : reviewDraft.comments,
  );
  const treeFiles =
    parsed.kind === "files"
      ? parsed.files.map((file) => ({
          path: file.path,
          previousPath: file.previousPath,
          changeType: file.changeType,
          additions: file.additions,
          deletions: file.deletions,
          reviewed: viewed.isViewed(file.path),
          unresolved: fileCommentCounts.get(file.path)?.unresolved ?? 0,
        }))
      : [];
  const chooseTreeFile = (path: string) => {
    setJumpPath(path);
    setSelectedRowId(null);
    setRangeEndRowId(null);
    const file = data.files.find((entry) => entry.path === path);
    if (!file) return;
    setFoldChoices((current) => withFileDiffFold(current, file.id, false));
    jumpedUnder.current = null;
    if (nativeView.current) {
      jumpedUnder.current = filterChoice;
      void nativeView.current.scrollToFile(file.id, true).catch(() => {
        jumpedUnder.current = null;
      });
    }
  };
  const displayOptions = [
    {
      id: "wrap",
      label: gt`Wrap lines`,
      checked: appearance.codeWordBreak,
      onChange: setCodeWordBreak,
    },
    {
      id: "whitespace",
      label: gt`Hide whitespace changes`,
      checked: ignoreWhitespace,
      onChange: setIgnoreWhitespace,
    },
    {
      id: "tests",
      label: gt`Hide test files`,
      checked: filter.hideTestFiles,
      onChange: () => toggleTestFiles(),
    },
    ...(filter.canHideViewedFiles
      ? [
          {
            id: "hide-viewed",
            label: gt`Hide viewed files`,
            checked: filter.hideViewedFiles,
            onChange: toggleViewedFiles,
          },
        ]
      : []),
    ...viewingActions.map((action) => ({
      id: action.id,
      label: action.title,
      checked: action.state === "on",
      disabled: "attributes" in action && action.attributes?.disabled === true,
      onChange: () => changeViewingOption(action.id),
    })),
  ];
  const title = commit ? gt`Commit changes` : gt`Changes`;
  const reportedFileCount =
    filter.hideTestFiles || filter.hiddenViewedCount
      ? undefined
      : commit
        ? activity.data?.commits.find((entry) => entry.oid === commit)?.changedFiles
        : detail.data?.changedFiles;
  const seekingFile = !targetFile && result.nextCursor !== null;
  const loadingDiff = (result.isPending && !data.rows.length) || (seekingFile && !result.error);
  return (
    <View className={Platform.OS === "android" ? "flex-1 bg-header" : "flex-1 bg-screen"}>
      {!embedded ? <PullRequestComposerNotice bottomInset={toolbarHeight + 8} /> : null}
      {!embedded ? (
        <NativeStackScreenOptions
          options={{
            title,
            headerTitle: title,
            unstable_headerSubtitle: `${commit ? commit.slice(0, 7) : `#${params.number}`} · ${gt`${plural({ count: reportedFileCount ?? data.files.length }, { one: part`${{ count: reportedFileCount ?? data.files.length }} file`, other: part`${{ count: reportedFileCount ?? data.files.length }} files` })}`}${
              filter.hideTestFiles && filter.hiddenCount
                ? ` · ${gt`${plural({ count: filter.hiddenCount }, { one: part`${{ count: filter.hiddenCount }} test hidden`, other: part`${{ count: filter.hiddenCount }} tests hidden` })}`}`
                : ""
            }`,
          }}
        />
      ) : null}
      {!embedded && Platform.OS === "android" ? (
        <AndroidScreenHeader
          title={title}
          onBack={() => navigation.goBack()}
          trailing={
            <Menu
              actions={[
                { id: "view-files", title: gt`View files`, image: "folder" },
                { id: "view-options", title: gt`View options`, image: "slider.horizontal.3" },
                ...(permissions.verdicts.length
                  ? [{ id: "submit-review", title: gt`Submit review`, image: "text.bubble" }]
                  : []),
                ...(permissions.canComment
                  ? [{ id: "comment-on-pr", title: gt`Add comment`, image: "plus.bubble" }]
                  : []),
                ...(selectedRow && selectedFile
                  ? [
                      ...(canCommentOnDiff
                        ? [{ id: "comment", title: gt`Add review comment` }]
                        : []),
                      { id: "copy", title: gt`Copy line` },
                    ]
                  : []),
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "view-files") setFilesOpen(true);
                else if (nativeEvent.event === "view-options") setOptionsOpen(true);
                else if (
                  nativeEvent.event === "submit-review" ||
                  nativeEvent.event === "comment-on-pr"
                )
                  navigation.navigate("PullRequestReview", {
                    ...params,
                    mode: nativeEvent.event === "submit-review" ? "review" : "comment",
                  });
                else if (nativeEvent.event === "comment") commentOnLine();
                else void Clipboard.setStringAsync(selectedRow?.content ?? "");
              }}
            >
              <View pointerEvents="none">
                <IconButton icon="ellipsis" accessibilityLabel={gt`Diff options`} />
              </View>
            </Menu>
          }
        />
      ) : null}
      {!embedded ? (
        <>
          <PullRequestCommentsSheet
            params={params}
            visible={commentsOpen}
            onClose={() => setCommentsOpen(false)}
          />
          <PullRequestHeaderToolbar
            pr={detail.data}
            params={params}
            filePath={visibleFile?.path}
            title={gt`Diff options`}
            onOpenComments={() => setCommentsOpen(true)}
            commentsInHorizontalBar={false}
            controls={[
              commits.length > 0 ? (
                <Toolbar.Button
                  key="commit-range"
                  label={
                    commit === null
                      ? gt`All`
                      : gt`${plural({ count: selectedCommits.length }, { one: part`${{ count: selectedCommits.length }} commit`, other: part`${{ count: selectedCommits.length }} commits` })}`
                  }
                  accessibilityLabel={gt`Commit range`}
                  icon="arrow.triangle.branch"
                  onPress={() => setCommitPickerOpen(true)}
                />
              ) : null,
              !isGuideChapter ? (
                <Toolbar.Custom key="file-expansion">
                  <PullRequestFileExpansionActions
                    collapsed={allCollapsed}
                    onToggle={toggleAllFiles}
                  />
                </Toolbar.Custom>
              ) : null,
            ]}
            railMenuItems={
              <>
                {commits.length > 0 ? (
                  <Toolbar.MenuAction
                    icon="arrow.triangle.branch"
                    onPress={() => setCommitPickerOpen(true)}
                  >
                    <Toolbar.Label>{gt`Commit range`}</Toolbar.Label>
                  </Toolbar.MenuAction>
                ) : null}
                {!isGuideChapter ? (
                  <Toolbar.MenuAction
                    icon={
                      allCollapsed
                        ? "arrow.up.left.and.arrow.down.right"
                        : "arrow.down.right.and.arrow.up.left"
                    }
                    onPress={toggleAllFiles}
                  >
                    <Toolbar.Label>
                      {allCollapsed ? gt`Expand all files` : gt`Collapse all files`}
                    </Toolbar.Label>
                  </Toolbar.MenuAction>
                ) : null}
              </>
            }
          >
            <Toolbar.MenuAction icon="folder" onPress={() => setFilesOpen(true)}>
              <Toolbar.Label>{gt`View files`}</Toolbar.Label>
            </Toolbar.MenuAction>
            <Toolbar.MenuAction icon="slider.horizontal.3" onPress={() => setOptionsOpen(true)}>
              <Toolbar.Label>{gt`View options`}</Toolbar.Label>
            </Toolbar.MenuAction>
            {permissions.verdicts.length ? (
              <Toolbar.MenuAction
                icon="text.bubble"
                onPress={() =>
                  navigation.navigate("PullRequestReview", { ...params, mode: "review" })
                }
              >
                <Toolbar.Label>{gt`Submit review`}</Toolbar.Label>
              </Toolbar.MenuAction>
            ) : null}
            {permissions.canComment ? (
              <Toolbar.MenuAction
                icon="plus.bubble"
                onPress={() =>
                  navigation.navigate("PullRequestReview", { ...params, mode: "comment" })
                }
              >
                <Toolbar.Label>{gt`Add comment`}</Toolbar.Label>
              </Toolbar.MenuAction>
            ) : null}
            {selectedRow && selectedFile && canCommentOnDiff ? (
              <Toolbar.MenuAction icon="bubble.left" onPress={() => commentOnLine()}>
                <Toolbar.Label>
                  {params.replacingDraftId ? gt`Move draft to this line` : gt`Add review comment`}
                </Toolbar.Label>
              </Toolbar.MenuAction>
            ) : null}
            {selectedRow && selectedFile ? (
              <Toolbar.MenuAction
                icon="document.on.document"
                onPress={() => void Clipboard.setStringAsync(selectedRow.content ?? "")}
              >
                <Toolbar.Label>{gt`Copy line`}</Toolbar.Label>
              </Toolbar.MenuAction>
            ) : null}
          </PullRequestHeaderToolbar>
        </>
      ) : null}
      {!embedded && !isGuideChapter && Platform.OS === "android" ? (
        <View className="flex-row justify-end px-4">
          <PullRequestFileExpansionActions collapsed={allCollapsed} onToggle={toggleAllFiles} />
        </View>
      ) : null}
      {embedded ? (
        <View className="flex-row items-center justify-end gap-1 px-4 py-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
            {gt`${plural({ count: data.files.length }, { one: part`${{ count: data.files.length }} file`, other: part`${{ count: data.files.length }} files` })}`}
          </Text>
          {!isGuideChapter ? (
            <PullRequestFileExpansionActions collapsed={allCollapsed} onToggle={toggleAllFiles} />
          ) : null}
          {!isGuideChapter && commits.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Commit range`}
              className="min-h-11 max-w-[45%] flex-row items-center gap-1.5 rounded-lg bg-secondary px-2.5"
              onPress={() => setCommitPickerOpen(true)}
            >
              <Text numberOfLines={1} className="min-w-0 shrink text-xs">
                {commit === null
                  ? gt`All`
                  : gt`${plural({ count: selectedCommits.length }, { one: part`${{ count: selectedCommits.length }} commit`, other: part`${{ count: selectedCommits.length }} commits` })}`}
              </Text>
              <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-muted" />
            </Pressable>
          ) : null}
          <Menu
            title={gt`Code options`}
            actions={[
              { id: "view-files", title: gt`View files`, image: "folder" },
              { id: "view-options", title: gt`View options`, image: "slider.horizontal.3" },
            ]}
            onPressAction={({ nativeEvent }) =>
              nativeEvent.event === "view-files" ? setFilesOpen(true) : setOptionsOpen(true)
            }
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Code options`}
              className="min-h-11 min-w-11 items-center justify-center"
            >
              <SymbolView name="ellipsis" size={20} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </Menu>
        </View>
      ) : null}
      <ReviewDisplayOptions
        open={optionsOpen}
        onClose={() => setOptionsOpen(false)}
        options={displayOptions}
      />
      <PullRequestFilesSheet
        open={filesOpen}
        onClose={() => setFilesOpen(false)}
        title={activeChapter || isGuideChapter ? gt`Files in this chapter` : gt`Files`}
        files={treeFiles}
        onSelectFile={chooseTreeFile}
        onSetViewed={viewed.canToggle && !commit && !staleDiff ? viewed.setManyViewed : undefined}
        onLoadMore={result.canLoadMore ? result.loadMore : undefined}
      />
      <PullRequestCommitPicker
        open={commitPickerOpen}
        onClose={() => setCommitPickerOpen(false)}
        commits={commits}
        scope={commit}
        lastReviewed={lastReviewed}
        canSelectRange={detail.data?.provider === "github"}
        onChange={selectCommitScope}
      />
      {activeChapter ? (
        <View className="border-b border-border-subtle px-4">
          <ReviewChapterNavigation
            chapters={chapters}
            position={chapters.indexOf(activeChapter)}
            reviewedCount={reviewedChapterFiles}
            fileCount={chapterIndex.complete ? chapterFiles.length : null}
            onSelect={selectChapter}
            reviewedDisabled={!chapterIndex.complete}
            onToggleReviewed={
              viewed.canToggle && !commit && !staleDiff
                ? () =>
                    viewed.setManyViewed(chapterFiles, reviewedChapterFiles !== chapterFiles.length)
                : undefined
            }
          />
        </View>
      ) : null}
      {params.replacingDraftId ? (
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
              const target = requestTarget(params);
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
                setRangeEndRowId(null);
              });
            }}
          />
        </View>
      ) : null}
      <View
        className={
          Platform.OS === "android"
            ? "flex-1 overflow-hidden rounded-t-[28px] bg-sheet-solid"
            : "flex-1"
        }
        collapsable={false}
        style={{ marginHorizontal: Platform.OS === "android" && layout.usesSplitView ? 4 : 0 }}
      >
        {loadingDiff || result.error ? (
          <View
            style={{
              paddingTop: !embedded && Platform.OS === "ios" && !staleDiff ? insets.top : 0,
            }}
          >
            <PullRequestReadStatus
              pending={loadingDiff}
              error={result.error}
              terminology={terminology}
            />
          </View>
        ) : null}
        {NativeDiffView && data.rows.length && !seekingFile ? (
          <View className="flex-1" collapsable={false}>
            <NativeDiffView
              {...pullRequestDiffInitialPosition(targetFile?.id, focusIndex)}
              nativeViewRef={nativeView}
              refreshing={result.refreshing}
              onPullToRefresh={result.onPullRefresh}
              style={StyleSheet.absoluteFill}
              rowsJson={bridge.rowsJson}
              themeJson={bridge.themeJson}
              styleJson={bridge.styleJson}
              tokensPatchJson={bridge.tokensPatchJson}
              tokensResetKey={bridge.tokensResetKey}
              collapsedFileIdsJson={bridge.collapsedFileIdsJson}
              onDebug={onDebug}
              viewedFileIdsJson={bridge.viewedFileIdsJson}
              showViewedCheckbox={commit !== null || viewed.supported}
              viewedCheckboxEnabled={commit !== null || (viewed.canToggle && !staleDiff)}
              selectedRowIdsJson={bridge.selectedRowIdsJson}
              enableLineRangeSelection={detail.data?.capabilities.review.rangeComment === true}
              onPressLine={(event) => {
                const rowId = event.nativeEvent.rowId ?? null;
                const row = data.rows.find((row) => row.id === rowId);
                if (row?.kind !== "line" || !reviewPosition(row)) return;
                setSelectedRowId(rowId);
                setRangeEndRowId(null);
              }}
              onSelectLineRange={({ nativeEvent }) => {
                const first = data.rows.find((row) => row.id === nativeEvent.startRowId);
                const last = data.rows.find((row) => row.id === nativeEvent.endRowId);
                if (
                  !first ||
                  !last ||
                  first.fileId !== last.fileId ||
                  !reviewPosition(first) ||
                  !reviewPosition(last)
                )
                  return;
                setSelectedRowId(first.id);
                setRangeEndRowId(last.id);
              }}
              onToggleViewedFile={(event) => {
                const file = data.files.find((file) => file.id === event.nativeEvent.fileId);
                if (!file || (!commit && (!viewed.canToggle || staleDiff))) return;
                if (commit) {
                  setCommitViewedPaths((current) => {
                    const next = new Set(current);
                    if (next.has(file.path)) next.delete(file.path);
                    else next.add(file.path);
                    return next;
                  });
                  setFoldChoices((current) => withFileDiffFold(current, file.id, undefined));
                  return;
                }
                setFoldChoices((current) =>
                  withFileDiffFold(current, file.id, !viewed.isViewed(file.path)),
                );
                void viewed.toggle(file.path);
              }}
              onPressNotice={(event) => {
                const file = data.files.find((file) => file.id === event.nativeEvent.fileId);
                if (file) result.loadWithheldFile(file.path);
              }}
              onToggleComment={(event) => {
                const id = event.nativeEvent.commentId;
                if (id?.startsWith("discussion:"))
                  navigation.navigate("PullRequestDiscussion", {
                    ...params,
                    discussionId: id.slice("discussion:".length),
                  });
                if (id?.startsWith("draft:")) {
                  const draft = reviewDraft.comments.find(
                    (draft) => draft.id === id.slice("draft:".length),
                  );
                  if (draft)
                    navigation.navigate("PullRequestInlineComment", {
                      ...params,
                      ...draft,
                      draftId: draft.id,
                    });
                }
              }}
              onToggleFile={onToggleFile}
              onVisibleFileChange={(event) => {
                const fileId = event.nativeEvent.fileId ?? null;
                setVisibleFileId(fileId);
                const file = data.files.find((entry) => entry.id === fileId);
                if (file && !isGuideChapter) rememberPullRequestView(scopeKey, { path: file.path });
              }}
              appearanceScheme={themeAppearance}
              rowHeight={nativeReviewDiffStyle.rowHeight}
              contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
              contentInsetTop={
                Platform.OS === "ios" ? (embedded || staleDiff ? 0 : insets.top) : undefined
              }
              contentInsetBottom={Platform.OS === "android" ? toolbarHeight : insets.bottom}
              contentResetKey={`pull-request:${params.environmentId}:${params.repository}:${params.number}:${commit ?? "all"}`}
            />
          </View>
        ) : !isGuideChapter &&
          result.parsed.kind === "files" &&
          result.parsed.files.length > 0 &&
          !data.rows.length &&
          !result.isPending &&
          !result.error &&
          !seekingFile &&
          (commentsOnly || hideReviewed) ? (
          <View style={{ paddingTop: !embedded && Platform.OS === "ios" ? insets.top : 0 }}>
            <EmptyState
              title={commentsOnly ? gt`No files with unresolved comments` : gt`No unreviewed files`}
              detail={gt`No files match the current review filters.`}
              action={
                <Button
                  label={gt`Show all files`}
                  tone="contrast"
                  onPress={() =>
                    updateViewingPreferences({ commentsOnly: false, hideReviewed: false })
                  }
                />
              }
              variant="plain"
            />
          </View>
        ) : !isGuideChapter &&
          filter.hiddenCount > 0 &&
          !data.rows.length &&
          !result.isPending &&
          !result.error &&
          !seekingFile ? (
          <View style={{ paddingTop: !embedded && Platform.OS === "ios" ? insets.top : 0 }}>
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
            detail={gt`Open this ${select({ term: changeRequestTermKind(terminology) }, { mr: "merge request", cr: "change request", other: "pull request" })} on its provider to view the changes.`}
            variant="plain"
          />
        ) : null}
        {result.nextCursor && result.isPending && data.rows.length && !seekingFile ? (
          <View className="flex-row items-center justify-center gap-2 py-2">
            <AppActivityIndicator size="small" />
            <Text className="text-xs text-foreground-muted">{gt`Loading more files…`}</Text>
          </View>
        ) : null}
        {result.error && result.nextCursor ? (
          <View className="self-center">
            <Button
              label={gt`Retry loading remaining files`}
              tone="text"
              onPress={result.refresh}
            />
          </View>
        ) : null}
        {parsed.kind === "files" && parsed.notice ? (
          <Text className="px-4 py-2 text-2xs text-foreground-muted">{parsed.notice}</Text>
        ) : null}
      </View>
      {selectedRange ? (
        <View
          pointerEvents="box-none"
          className="absolute right-4 left-4 flex-row items-center justify-end gap-2"
          style={{
            bottom:
              (Platform.OS === "android"
                ? embedded
                  ? parentToolbarHeight
                  : toolbarHeight
                : insets.bottom) + 16,
          }}
        >
          {canCommentOnDiff ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Comment on ${{
                range: reviewPositionLabel(
                  selectedRange.position,
                  selectedRange.startPosition,
                  messages,
                ),
              }}`}
              className="min-h-11 max-w-[85%] flex-row items-center gap-2 rounded-xl bg-primary px-4 py-2"
              onPress={() => commentOnLine()}
            >
              <SymbolView
                name="bubble.left"
                size={18}
                tintColorClassName="accent-primary-foreground"
              />
              <Text
                numberOfLines={1}
                className="shrink text-sm font-t3-medium text-primary-foreground"
              >
                {gt`Comment · ${{
                  range: reviewPositionLabel(
                    selectedRange.position,
                    selectedRange.startPosition,
                    messages,
                  ),
                }}`}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Clear line selection`}
            className="min-h-11 min-w-11 items-center justify-center rounded-xl bg-primary"
            onPress={() => {
              setSelectedRowId(null);
              setRangeEndRowId(null);
            }}
          >
            <SymbolView name="xmark" size={16} tintColorClassName="accent-primary-foreground" />
          </Pressable>
        </View>
      ) : null}
      {!embedded ? (
        <PullRequestActionToolbar
          pr={detail.data}
          params={params}
          reviewedHeadSha={diffHead.sha ?? undefined}
          filePath={visibleFile?.path}
          showFiles={false}
          onHeightChange={setToolbarHeight}
        />
      ) : null}
    </View>
  );
}

function PullRequestFileExpansionActions(props: {
  readonly collapsed: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.collapsed ? gt`Expand all files` : gt`Collapse all files`}
      className="min-h-11 flex-row items-center gap-1.5 px-2"
      onPress={props.onToggle}
    >
      <SymbolView
        name={props.collapsed ? "diff.expand" : "diff.collapse"}
        size={17}
        tintColorClassName="accent-icon-muted"
      />
      <Text className="text-xs text-foreground-muted">
        {props.collapsed ? gt`Expand all` : gt`Collapse all`}
      </Text>
    </Pressable>
  );
}
