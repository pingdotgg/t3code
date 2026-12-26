import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_ACTIVITY_FILTER,
  filterPullRequestActivity,
  type ActivityFilter,
} from "@t3tools/client-runtime/pull-request-activity-filter";
import {
  pullRequestChecksRefreshIntervalMs,
  resolvePullRequestDetailChecks,
} from "@t3tools/client-runtime/pull-request-checks";
import {
  maintainerEditsChoiceInForce,
  type MaintainerEditsChoice,
} from "@t3tools/client-runtime/pull-request-editing";
import { reviewGuideState, stopFilePaths } from "@t3tools/client-runtime/review-guide-tour";
import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
import {
  pullRequestAuthenticationSettingsProvider,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import {
  pullRequestArtifactPage,
  type PullRequestArtifactPage,
  type PullRequestArtifactSelection,
} from "@t3tools/client-runtime/state/pull-requests";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { workflowRunsAboutPullRequest } from "@t3tools/client-runtime/workflows";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestLinkCommit,
  resolvePullRequestReviewAnchor,
} from "@t3tools/shared/pullRequestAnchor";
import { pullRequestArtifactDocument } from "@t3tools/shared/pullRequestArtifact";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestConversationThread,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestStack,
  type PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuideStop } from "@t3tools/contracts/pullRequestReviewGuide";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import { msg, plural, part, select } from "gt-i18n";

import { type MessageResolver, m as mNow, useMessages } from "../../i18n/messages.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { WebView } from "../../ui/WebView.tsx";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  findCachedPullRequestSummary,
  forgeEnvironmentsAtom,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  copyText,
  isListScrolling,
  shareUrl,
  showAlert,
  waitForScrollIdle,
} from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { prewarmMarkdown } from "../markdown/Markdown.tsx";
import { markdownWithReadOnlyTasks } from "../markdown/markdownDocument.ts";
import { useTimelineEmbedWidth } from "../thread/embedWidth.ts";
import type { ReviewRenderableFile } from "../review/reviewModel.ts";
import {
  changeRequestTerm,
  changeRequestTermKind,
  PR_ACTION_ICONS,
  pullRequestActionLabel,
  refreshPullRequest,
  usePullRequestAction,
} from "./pullRequestActions.ts";
import {
  pullRequestTarget,
  usePullRequestDiff,
  usePullRequestFilesViewed,
  type PullRequestParams,
} from "./pullRequestDiff.ts";
import {
  OverviewContext,
  type OverviewContextValue,
  PullRequestDescription,
  PullRequestHeader,
  type PullRequestHeaderIdentity,
  PullRequestLabels,
  PullRequestOverviewLoading,
  PullRequestStackCard,
  PullRequestStatusCard,
  type Section,
} from "./PullRequestOverview.tsx";
import { usePullRequestStack } from "./pullRequestStack.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import { pullRequestActivityEvents } from "./pullRequestTimeline.ts";
import {
  ActivityFilters,
  commentPreviewMarkdown,
  TimelineCommentRow,
  TimelineCommitRow,
  TimelineDiscussionRow,
} from "./PullRequestTimeline.tsx";
import { PullRequestAgentCard } from "./PullRequestAgentCard.tsx";
import { PullRequestFilesScreen } from "./PullRequestFilesScreen.tsx";
import { ForgeChangeRequest, ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { CardGroup, CardRow, DiffStats, PrimaryButton, SectionHeading } from "./PullRequestUI.tsx";
import { WorkflowRunsAbout } from "../workflows/WorkflowRunsAbout.tsx";
import {
  type GuideNotice,
  GuideNoticeCard,
  GuideOutlineHeader,
  GuideStartRow,
  GuideStopRow,
} from "./guide/PullRequestGuide.tsx";
import {
  type GuideNoticeInput,
  guideNoticeState,
  useReviewGuide,
  useReviewGuidesEnabled,
} from "./guide/useReviewGuide.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

type Rows = {
  loading: { readonly summary: PullRequestListEntry | PullRequestSummary | null };
  message: {
    readonly icon: string;
    readonly title: string;
    readonly detail: string;
    /** The provider whose missing credentials caused this, so the row offers its settings. */
    readonly settings?: {
      readonly environmentId: EnvironmentId;
      readonly kind: SourceControlProviderKind;
    };
  };
  header: {
    readonly pr: PullRequestHeaderIdentity;
    readonly section: Section;
    readonly nowMs: number;
  };
  status: {
    readonly pr: PullRequestDetail;
    readonly activity: PullRequestActivity | null;
  };
  labels: { readonly pr: PullRequestDetail };
  agent: { readonly pr: PullRequestDetail };
  stack: {
    readonly number: number;
    readonly stack: PullRequestStack;
    readonly fresh: boolean;
  };
  description: { readonly pr: PullRequestDetail };
  artifacts: PullRequestArtifactPage;
  workflowRuns: { readonly pr: PullRequestDetail };
  filesHeading: { readonly summary: string };
  file: { readonly file: ReviewRenderableFile; readonly viewed: boolean };
  filesMore: { readonly busy: boolean };
  filters: { readonly filter: ActivityFilter; readonly hiddenCount: number };
  eventComment: {
    readonly comment: PullRequestComment;
    readonly pr: PullRequestDetail;
    readonly nowMs: number;
    readonly expanded: boolean;
  };
  eventDiscussion: {
    readonly thread: PullRequestConversationThread;
    readonly nowMs: number;
  };
  eventCommit: {
    readonly commit: PullRequestCommit;
  };
  note: { readonly message: string };
  guideNotice: {
    readonly notice: GuideNotice;
    readonly compact: boolean;
    readonly canWrite: boolean;
    readonly startedAt: string | null;
  };
  guideOutline: {
    readonly stopCount: number;
    readonly fileCount: number;
    readonly summary: string;
  };
  guideStop: {
    readonly stop: PullRequestReviewGuideStop;
    readonly position: number;
    readonly last: boolean;
    readonly paths: ReadonlyArray<string>;
  };
  guideStart: { readonly canRewrite: boolean };
};

type ScreenActions = {
  readonly setFilter: (filter: ActivityFilter) => void;
  readonly openFile: (path: string) => void;
  readonly loadMoreFiles: () => void;
  readonly selectArtifact: (selection: PullRequestArtifactSelection) => void;
  readonly guideNoticeAction: () => void;
  readonly openGuideStop: (position: number) => void;
  readonly rewriteGuide: () => void;
};

const ActionsContext = createContext<ScreenActions | null>(null);
const OpenFileContext = createContext<(path: string) => void>(() => {});

function useScreenActions(): ScreenActions {
  const value = useContext(ActionsContext);
  if (value === null) throw new Error("PullRequestScreen provides its actions.");
  return value;
}

const FILE_ROW_PRESSABLE_LAYOUT = { paddingLeft: 16, paddingRight: 16 } as const;
const FILE_ROW_INNER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 12,
  minHeight: 56,
  paddingTop: 12,
  paddingBottom: 12,
};
const FILE_ROW_TEXT_COL_LAYOUT = { flex: 1, gap: 2 } as const;
const SEPARATOR_HEIGHT_LAYOUT = { height: 1 } as const;

const separatorStyleCache = new WeakMap<Theme, { readonly background: string }>();
function separatorStyle(theme: Theme) {
  let style = separatorStyleCache.get(theme);
  if (style === undefined) {
    style = { background: theme.separator };
    separatorStyleCache.set(theme, style);
  }
  return style;
}

const FileRow = memo(function FileRow(props: Rows["file"]) {
  const theme = useTheme();
  const m = useMessages();
  const openFile = useContext(OpenFileContext);
  const { file } = props;
  const separator = file.path.lastIndexOf("/");
  const directory = separator < 0 ? "" : file.path.slice(0, separator);
  const fileName = separator < 0 ? file.path : file.path.slice(separator + 1);
  return (
    <Pressable onPress={() => openFile(file.path)} layout={FILE_ROW_PRESSABLE_LAYOUT}>
      <View layout={FILE_ROW_INNER_LAYOUT}>
        <Icon name={fileIconName(file.path)} size={20} color={theme.iconMuted} />
        <View layout={FILE_ROW_TEXT_COL_LAYOUT}>
          <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {fileName}
          </Text>
          {directory === "" ? null : (
            <Text fontSize={11} color={theme.secondary} numberOfLines={1} iosRenderer="core-text">
              {directory}
            </Text>
          )}
          {file.previousPath ? (
            <Text fontSize={11} color={theme.secondary} numberOfLines={1} iosRenderer="core-text">
              {m(msg`Renamed from ${{ path: file.previousPath }}`)}
            </Text>
          ) : null}
        </View>
        <DiffStats additions={file.additions} deletions={file.deletions} />
        {props.viewed ? <Icon name="checkmark.circle.fill" size={18} color={theme.online} /> : null}
        <Icon name="chevron.right" size={12} color={theme.iconMuted} />
      </View>
      <View layout={SEPARATOR_HEIGHT_LAYOUT} style={separatorStyle(theme)} />
    </Pressable>
  );
});

function FilesHeading(props: Rows["filesHeading"]) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, gap: 4 }}>
      <View layout={{ height: 1, marginBottom: 12 }} style={{ background: theme.separator }} />
      <SectionHeading title={m(msg("Changed files"))} />
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {props.summary}
      </Text>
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
  const m = useMessages();
  const [approved, setApproved] = useState<string | null>(null);
  const result = useAtomValue(
    pullRequests.artifacts({
      ...target,
      input: { ...target.input, html: { number, updatedAt } },
    }),
  );
  const html = AsyncResult.getOrElse(result, () => null)?.html;
  const preview = approved === html;
  const source = useMemo(
    () => (html === undefined ? null : { html: pullRequestArtifactDocument(html, preview) }),
    [html, preview],
  );
  return (
    <View layout={{ padding: 16, gap: 12 }}>
      {html === undefined || source === null ? (
        <Text>{result.waiting ? m(msg("Loading…")) : m(msg("Could not load artifacts"))}</Text>
      ) : (
        <>
          <SegmentedControl
            options={[
              {
                value: "source",
                label: m(msg({ context: "file view mode, raw source text" })`Source`),
              },
              { value: "preview", label: m(msg({ context: "file view mode" })`Preview`) },
            ]}
            selected={preview ? "preview" : "source"}
            onSelect={(mode) => setApproved(mode === "preview" ? html : null)}
          />
          <WebView
            key={preview ? "preview" : "source"}
            source={source}
            allowedURLs={["about:blank", "about:srcdoc"]}
            javaScriptEnabled={preview}
            ephemeral
            nested
            layout={{ height: 384 }}
          />
        </>
      )}
    </View>
  );
}

function Artifacts({ url, provider, revision, expanded, target }: PullRequestArtifactPage) {
  const { selectArtifact } = useScreenActions();
  const { page } = target.input;
  const select = (page: number, expanded: number | null) =>
    selectArtifact({ revision, page, expanded });
  const atom = pullRequests.artifacts(target);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  const body = data?.items.find((item) => item.number === expanded)?.markdown;
  const markdown = useMemo(() => (body ? markdownWithReadOnlyTasks(body) : body), [body]);
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20, gap: 12 }}>
      {error ? (
        <CardGroup>
          <CardRow
            title={m(msg("Could not load artifacts"))}
            detail={error}
            value={m(msg("Retry"))}
            icon="arrow.clockwise"
            onPress={result.waiting ? undefined : refresh}
          />
        </CardGroup>
      ) : !data || !data.items.length ? (
        <Text color={theme.secondary} fontSize={14} textAlign="center" layout={{ paddingTop: 24 }}>
          {data ? m(msg("No artifacts for this revision")) : m(msg("Loading…"))}
        </Text>
      ) : null}
      {data?.items.map((item) => {
        const expandable = item.markdown !== null || item.htmlUpdatedAt !== undefined;
        const open = expandable && expanded === item.number;
        const artifactUrl = `${url}/${item.number}`;
        const openLink = () => openUrl(artifactUrl);
        return (
          <CardGroup key={item.number}>
            <CardRow
              title={item.name}
              icon={expandable ? "doc.text" : "arrow.up.right"}
              detail={
                [item.author && `@${item.author}`, item.commitSha?.slice(0, 7)]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
              expanded={expandable ? open : undefined}
              onPress={expandable ? () => select(page, open ? null : item.number) : openLink}
            />
            {open && item.htmlUpdatedAt !== undefined ? (
              <HtmlArtifact
                key={item.htmlUpdatedAt}
                target={target}
                number={item.number}
                updatedAt={item.htmlUpdatedAt}
              />
            ) : open && markdown != null ? (
              <View layout={{ padding: 16 }}>
                <ForgeMarkdown text={markdown} artifactUrl={artifactUrl} />
              </View>
            ) : null}
            {open ? (
              <CardRow
                icon="arrow.up.right"
                title={m(msg`Open on ${{ provider: sourceControlClients.get(provider).label }}`)}
                onPress={openLink}
              />
            ) : null}
          </CardGroup>
        );
      })}
      {page > 1 || data?.hasNextPage ? (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          <View layout={{ flex: 1 }}>
            <PrimaryButton
              label={m(msg("Previous"))}
              tone="secondary"
              enabled={page > 1}
              onPress={() => select(page - 1, null)}
            />
          </View>
          <View layout={{ flex: 1 }}>
            <PrimaryButton
              label={m(msg("Next"))}
              tone="secondary"
              enabled={!!data?.hasNextPage}
              onPress={() => select(page + 1, null)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function Note(props: Rows["note"]) {
  const theme = useTheme();
  return (
    <Text
      fontSize={12}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
    >
      {props.message}
    </Text>
  );
}

function EventCommentRow(props: Rows["eventComment"]) {
  const overview = useContext(OverviewContext);
  const toggleOverview = overview?.toggleExpanded;
  const key = `comment:${props.comment.id}`;
  const toggleExpanded = useCallback(() => toggleOverview?.(key), [toggleOverview, key]);
  if (overview === null) return null;
  return (
    <TimelineCommentRow
      comment={props.comment}
      params={overview.params}
      pr={props.pr}
      permissions={overview.permissions}
      nowMs={props.nowMs}
      expanded={props.expanded}
      onToggleExpanded={toggleExpanded}
    />
  );
}

function EventDiscussionRow(props: Rows["eventDiscussion"]) {
  const overview = useContext(OverviewContext);
  if (overview === null) return null;
  return (
    <TimelineDiscussionRow thread={props.thread} params={overview.params} nowMs={props.nowMs} />
  );
}

function EventCommitRow(props: Rows["eventCommit"]) {
  return <TimelineCommitRow commit={props.commit} />;
}

function FiltersRow(props: Rows["filters"]) {
  const { setFilter } = useScreenActions();
  return (
    <ActivityFilters value={props.filter} hiddenCount={props.hiddenCount} onChange={setFilter} />
  );
}

function FilesMore(props: Rows["filesMore"]) {
  const m = useMessages();
  const { loadMoreFiles } = useScreenActions();
  return <TextButton label={m(msg("Load more files"))} busy={props.busy} onPress={loadMoreFiles} />;
}

function AgentRow(props: Rows["agent"]) {
  const overview = useContext(OverviewContext);
  if (overview === null) return null;
  return <PullRequestAgentCard params={overview.params} pr={props.pr} />;
}

/** apps/mobile's WorkflowRunsAbout under the description: the runs about this pull request. */
function WorkflowRunsRow(props: Rows["workflowRuns"]) {
  const overview = useContext(OverviewContext);
  if (overview === null) return null;
  const { params } = overview;
  return (
    <WorkflowRunsAbout
      item={workflowRunsAboutPullRequest(params, props.pr.url)}
      headingSize={17}
      paddingHorizontal={16}
      paddingBottom={20}
    />
  );
}

function GuideNoticeRow(props: Rows["guideNotice"]) {
  const { guideNoticeAction } = useScreenActions();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <GuideNoticeCard {...props} onAction={guideNoticeAction} />
    </View>
  );
}

function GuideStop(props: Rows["guideStop"]) {
  const { openGuideStop } = useScreenActions();
  return <GuideStopRow {...props} onOpen={() => openGuideStop(props.position)} />;
}

function GuideStart(props: Rows["guideStart"]) {
  const { openGuideStop, rewriteGuide } = useScreenActions();
  return (
    <GuideStartRow
      canRewrite={props.canRewrite}
      onStart={() => openGuideStop(0)}
      onRewrite={rewriteGuide}
    />
  );
}

function PullRequestMessage(props: Rows["message"]) {
  const m = useMessages();
  const { settings, ...message } = props;
  return (
    <ListMessage
      {...message}
      {...(settings === undefined
        ? {}
        : {
            actionLabel: m(msg("Open settings")),
            onAction: () =>
              openAppLink({
                kind: "settings",
                screen: { name: "SourceControlProvider", ...settings },
              }),
          })}
    />
  );
}

const rowContent: NonNullable<ListDataSourceConfig<Rows>["isContentEqualByType"]> = {
  loading: (left, right) => left.data.summary === right.data.summary,
  message: (left, right) =>
    left.data.icon === right.data.icon &&
    left.data.title === right.data.title &&
    left.data.detail === right.data.detail &&
    left.data.settings?.environmentId === right.data.settings?.environmentId &&
    left.data.settings?.kind === right.data.settings?.kind,
  header: (left, right) =>
    left.data.pr === right.data.pr &&
    left.data.section === right.data.section &&
    left.data.nowMs === right.data.nowMs,
  status: (left, right) =>
    left.data.pr === right.data.pr && left.data.activity === right.data.activity,
  labels: (left, right) => left.data.pr === right.data.pr,
  agent: (left, right) => left.data.pr === right.data.pr,
  stack: (left, right) =>
    left.data.number === right.data.number &&
    left.data.stack === right.data.stack &&
    left.data.fresh === right.data.fresh,
  description: (left, right) => left.data.pr === right.data.pr,
  artifacts: (left, right) => left.data === right.data,
  workflowRuns: (left, right) => left.data.pr === right.data.pr,
  filesHeading: (left, right) => left.data.summary === right.data.summary,
  file: (left, right) =>
    left.data.file === right.data.file && left.data.viewed === right.data.viewed,
  filesMore: (left, right) => left.data.busy === right.data.busy,
  filters: (left, right) =>
    left.data.filter === right.data.filter && left.data.hiddenCount === right.data.hiddenCount,
  eventComment: (left, right) =>
    left.data.comment === right.data.comment &&
    left.data.pr === right.data.pr &&
    left.data.nowMs === right.data.nowMs &&
    left.data.expanded === right.data.expanded,
  eventDiscussion: (left, right) =>
    left.data.thread === right.data.thread && left.data.nowMs === right.data.nowMs,
  eventCommit: (left, right) => left.data.commit === right.data.commit,
  note: (left, right) => left.data.message === right.data.message,
  guideNotice: (left, right) =>
    left.data.notice.kind === right.data.notice.kind &&
    left.data.compact === right.data.compact &&
    left.data.canWrite === right.data.canWrite &&
    left.data.startedAt === right.data.startedAt,
  guideOutline: (left, right) =>
    left.data.stopCount === right.data.stopCount &&
    left.data.fileCount === right.data.fileCount &&
    left.data.summary === right.data.summary,
  guideStop: (left, right) =>
    left.data.stop === right.data.stop &&
    left.data.position === right.data.position &&
    left.data.last === right.data.last,
  guideStart: (left, right) => left.data.canRewrite === right.data.canRewrite,
};

function sameListItem<Key extends keyof Rows & string>(
  previous: ListItem<Rows, Key>,
  next: ListItem<Rows, Key>,
): boolean {
  return (
    previous.type === next.type &&
    previous.key === next.key &&
    previous.width === next.width &&
    previous.height === next.height &&
    rowContent[next.type]?.(previous, next) === true
  );
}

const renderers: ListRenderers<Rows> = {
  loading: ({ item }) => <PullRequestOverviewLoading summary={item.data.summary} />,
  message: ({ item }) => <PullRequestMessage {...item.data} />,
  header: ({ item }) => <PullRequestHeader pr={item.data.pr} nowMs={item.data.nowMs} />,
  status: ({ item }) => <PullRequestStatusCard pr={item.data.pr} activity={item.data.activity} />,
  labels: ({ item }) => <PullRequestLabels pr={item.data.pr} />,
  agent: ({ item }) => <AgentRow pr={item.data.pr} />,
  stack: ({ item }) => <PullRequestStackCard number={item.data.number} />,
  description: ({ item }) => <PullRequestDescription pr={item.data.pr} />,
  artifacts: ({ item }) => <Artifacts {...item.data} />,
  workflowRuns: ({ item }) => <WorkflowRunsRow pr={item.data.pr} />,
  filesHeading: ({ item }) => <FilesHeading summary={item.data.summary} />,
  file: ({ item }) => <FileRow {...item.data} />,
  filesMore: ({ item }) => <FilesMore busy={item.data.busy} />,
  filters: ({ item }) => <FiltersRow {...item.data} />,
  eventComment: ({ item }) => <EventCommentRow {...item.data} />,
  eventDiscussion: ({ item }) => <EventDiscussionRow {...item.data} />,
  eventCommit: ({ item }) => <EventCommitRow {...item.data} />,
  note: ({ item }) => <Note message={item.data.message} />,
  guideNotice: ({ item }) => <GuideNoticeRow {...item.data} />,
  guideOutline: ({ item }) => <GuideOutlineHeader {...item.data} />,
  guideStop: ({ item }) => <GuideStop {...item.data} />,
  guideStart: ({ item }) => <GuideStart {...item.data} />,
};

/** The Guide tab's rows: its notice, then the outline of the written guide. */
function guideListItems(state: GuideNoticeInput, resolve: MessageResolver): Array<ListItem<Rows>> {
  const items: Array<ListItem<Rows>> = [];
  const { guide, stale } = reviewGuideState(state.data);
  const notice = guideNoticeState(state, resolve);
  if (notice.kind !== "ready")
    items.push({
      type: "guideNotice",
      key: "guide-notice",
      data: {
        notice,
        compact: guide !== null,
        canWrite: state.canWrite,
        startedAt: state.data?.run?._tag === "Running" ? state.data.run.startedAt : null,
      },
    });
  if (guide === null) return items;
  items.push({
    type: "guideOutline",
    key: `guide-outline:${guide.headSha}:${guide.generatedAt}`,
    data: {
      stopCount: guide.stops.length,
      fileCount: new Set(guide.stops.flatMap(stopFilePaths)).size,
      summary: guide.stops[0]?.summary ?? "",
    },
  });
  guide.stops.forEach((stop, position) =>
    items.push({
      type: "guideStop",
      key: `guide-stop:${guide.generatedAt}:${position}`,
      data: {
        stop,
        position,
        last: position === guide.stops.length - 1,
        paths: stopFilePaths(stop),
      },
    }),
  );
  if (guide.stops.length > 0)
    items.push({
      type: "guideStart",
      key: "guide-start",
      data: {
        canRewrite:
          state.canWrite &&
          !state.running &&
          !stale &&
          state.startError === null &&
          state.error === null,
      },
    });
  return items;
}

const NO_CHECKS = Atom.make(AsyncResult.initial<null, never>(false));

// Bot and resolved visibility outlive the screen, as apps/mobile's saved preference does.
const activityVisibility = Atom.make({
  bots: DEFAULT_ACTIVITY_FILTER.bots,
  resolved: DEFAULT_ACTIVITY_FILTER.resolved,
}).pipe(Atom.keepAlive);

const SHOW_EVERYTHING = { bots: true, resolved: true };

/** Where a link lands. One commit's diff has no screen here, so its link lists the commits. */
function linkDestination(url: string | undefined, artifactsTab: boolean) {
  const anchor = parsePullRequestAnchor(url, artifactsTab);
  if (anchor === null) return null;
  if (anchor.kind === "diff" || anchor.kind === "code")
    return pullRequestLinkCommit(url) === null ? "diff" : "commits";
  return anchor.kind;
}

/** apps/mobile's usePullRequestMaintainerEdits: the toggle, kept until a host reading has it. */
function useMaintainerEdits(
  params: PullRequestParams,
  pr: PullRequestDetail | null,
  canEdit: boolean,
) {
  const m = useMessages();
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [choice, setChoice] = useState<MaintainerEditsChoice | null>(null);
  const kept = maintainerEditsChoiceInForce(choice, pr?.url ?? "", pr?.observedAt, saving);
  if (kept !== choice) setChoice(kept);
  const value = kept?.value ?? pr?.maintainerCanModify === true;
  const save = async (next: boolean) => {
    if (pending.current || pr === null || !canEdit) return;
    pending.current = true;
    const previous = choice;
    setSaving(true);
    setChoice({ key: pr.url, observedAt: pr.observedAt, value: next });
    const target = pullRequestTarget(params);
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.update,
      { ...target, input: { ...target.input, maintainerCanModify: next } },
      { reportFailure: false },
    );
    pending.current = false;
    setSaving(false);
    const failure = commandError(result);
    if (failure !== null) {
      setChoice(previous);
      showAlert(mNow(msg("Could not save maintainer access")), failure);
      return;
    }
    appAtomRegistry.refresh(pullRequests.detail(target));
  };
  return {
    visible: canEdit,
    value,
    saving,
    subtitle: saving
      ? m(msg("Saving…"))
      : m(
          msg(
            "Maintainers can push to this branch. If your fork has workflows, this can also give access to its secrets.",
          ),
        ),
    toggle: () => void save(!value),
  };
}

export function PullRequestScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const embedWidth = useTimelineEmbedWidth();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequest"];
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const detailResult = useAtomValue(pullRequests.detail(target));
  const activityResult = useAtomValue(pullRequests.activity(target));
  const baseDetail = AsyncResult.getOrElse(detailResult, () => null);
  const pullRequestChecksSupported = useAtomValue(
    forgeEnvironmentsAtom,
    useCallback(
      (environments) =>
        environments.find((candidate) => candidate.environmentId === params.environmentId)
          ?.pullRequestChecks === true,
      [params.environmentId],
    ),
  );
  const liveChecksSupported = pullRequestChecksSupported && baseDetail !== null;
  const checksResult = useAtomValue(liveChecksSupported ? pullRequests.checks(target) : NO_CHECKS);
  const checks = AsyncResult.getOrElse(checksResult, () => null);
  const pr = useMemo(
    () => resolvePullRequestDetailChecks(baseDetail, checks, true),
    [baseDetail, checks],
  );
  const summary = useMemo(
    () =>
      params.initialSummary ??
      findCachedPullRequestSummary(appAtomRegistry, {
        environmentId: params.environmentId,
        projectId: params.projectId,
        repository: params.repository,
        number: params.number,
        ...(params.host ? { host: params.host } : {}),
      }),
    [
      params.environmentId,
      params.host,
      params.initialSummary,
      params.number,
      params.projectId,
      params.repository,
    ],
  );
  const identity: PullRequestHeaderIdentity | null = pr ?? summary;
  const project = useAtomValue(projectAtomOrNone(params.environmentId, params.projectId));
  // A PR opened from a link may have no summary, so a failed load would leave nothing to link to.
  const routeLink = pullRequestReferenceHostTarget(params, project?.repositoryIdentity);
  const link =
    identity ??
    (routeLink.provider && routeLink.url
      ? { provider: routeLink.provider, url: routeLink.url }
      : null);
  const activity = AsyncResult.getOrElse(activityResult, () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const connected = permissions.connected;
  const action = usePullRequestAction(params, pr, permissions);
  const maintainerEdits = useMaintainerEdits(params, pr, permissions.canEditMaintainerEdits);
  const linkUrl = params.navigationUrl;
  const [opensAt] = useState(() => linkDestination(linkUrl, false));
  const [chosenSection, setSection] = useState<Section>(
    opensAt === "timeline" || opensAt === "commits" ? "activity" : "overview",
  );
  const guidesEnabled = useReviewGuidesEnabled(params);
  const [pickedArtifact, setPickedArtifact] = useState<PullRequestArtifactSelection | null>(null);
  const artifacts = useMemo(
    () => pullRequestArtifactPage(target, baseDetail, pickedArtifact),
    [target, baseDetail, pickedArtifact],
  );
  const section =
    (chosenSection === "guide" && !guidesEnabled) || (chosenSection === "artifacts" && !artifacts)
      ? "overview"
      : chosenSection;
  const guide = useReviewGuide(params, section === "guide");
  const stackState = usePullRequestStack(params, pr);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(opensAt === "checks" ? ["checks"] : []),
  );
  // A comment link shows bots and resolved threads on this screen until the reader filters.
  const [linkVisibility, setLinkVisibility] = useState(
    opensAt === "timeline" ? SHOW_EVERYTHING : null,
  );
  const savedVisibility = useAtomValue(activityVisibility);
  const visibility = linkVisibility ?? savedVisibility;
  const newestFirst = useAtomValue(preferencesAtom).pullRequestNewestFirst;
  const [kind, setKind] = useState<ActivityFilter["kind"]>(
    opensAt === "commits" ? "commits" : DEFAULT_ACTIVITY_FILTER.kind,
  );
  const filter: ActivityFilter = useMemo(
    () => ({ kind, newestFirst, ...visibility }),
    [kind, newestFirst, visibility],
  );
  const [refreshing, setRefreshing] = useState(false);
  const diff = usePullRequestDiff(params);
  const viewed = usePullRequestFilesViewed(params, pr);

  // Live checks poll on their own clock while the pull request is open and on screen.
  const pollChecks = liveChecksSupported && connected && pr?.state === "open" && checks !== null;
  const pollMs = pullRequestChecksRefreshIntervalMs(pr?.checks ?? []);
  useEffect(() => {
    if (!pollChecks) return;
    const checksAtom = pullRequests.checks(target);
    const timer = setInterval(() => appAtomRegistry.refresh(checksAtom), pollMs);
    return () => clearInterval(timer);
  }, [pollChecks, pollMs, target]);

  const detailError =
    detailResult._tag === "Failure" && baseDetail === null
      ? formatQueryError(detailResult.cause)
      : null;
  const settingsProvider =
    detailResult._tag === "Failure" && baseDetail === null
      ? pullRequestAuthenticationSettingsProvider(Cause.squash(detailResult.cause))
      : undefined;
  const settings = useMemo(
    () =>
      settingsProvider === undefined
        ? {}
        : { settings: { environmentId: params.environmentId, kind: settingsProvider } },
    [params.environmentId, settingsProvider],
  );
  const activityError =
    activityResult._tag === "Failure" && activity === null
      ? formatQueryError(activityResult.cause)
      : null;
  const term = changeRequestTerm(identity?.provider);

  const { data: guideData, canWrite: canWriteGuide, running: guideRunning } = guide;
  const { startError: guideStartError, error: guideError } = guide;
  const guideRows = useMemo(
    () =>
      guideListItems(
        {
          data: guideData,
          canWrite: canWriteGuide,
          running: guideRunning,
          startError: guideStartError,
          error: guideError,
        },
        m,
      ),
    [guideData, canWriteGuide, guideRunning, guideStartError, guideError, m],
  );

  const [rows] = useState(() => new ListDataSource<Rows>({ isContentEqualByType: rowContent }));

  // The native List owns its rows outside React; skip no-op snapshots and defer while scrolling.
  useEffect(() => {
    const nowMinuteMs = Math.floor(Date.now() / 60_000) * 60_000;
    const submit = (next: Array<ListItem<Rows>>) => {
      const changed =
        rows.itemCount !== next.length ||
        next.some((item, index) => !sameListItem(rows.getItem(index), item));
      if (!changed) return;
      if (rows.itemCount > 0 && isListScrolling()) {
        let cancelled = false;
        void waitForScrollIdle().then(() => {
          if (!cancelled) rows.replaceData(next);
        });
        return () => {
          cancelled = true;
        };
      }
      rows.replaceData(next);
    };
    const appendChangedFiles = (
      items: Array<ListItem<Rows>>,
      changedFilesCount: number | undefined,
    ) => {
      const parsed = diff.parsed;
      if (parsed.kind === "files") {
        const viewedCount = parsed.files.filter((file) => viewed.isViewed(file.path)).length;
        items.push({
          type: "filesHeading",
          key: "files-heading",
          data: {
            summary: [
              m(
                msg`${plural({ count: parsed.fileCount }, { one: part`${{ count: parsed.fileCount }} changed file`, other: part`${{ count: parsed.fileCount }} changed files` })}`,
              ),
              viewed.supported
                ? m(
                    msg`${plural({ count: viewedCount }, { one: part`${{ count: viewedCount }} viewed`, other: part`${{ count: viewedCount }} viewed` })}`,
                  )
                : null,
            ]
              .filter(Boolean)
              .join(" · "),
          },
        });
        for (const file of parsed.files)
          items.push({
            type: "file",
            key: `file:${file.id}`,
            data: { file, viewed: viewed.isViewed(file.path) },
          });
        if (diff.nextCursor !== null)
          items.push({ type: "filesMore", key: "files-more", data: { busy: diff.pending } });
      } else {
        items.push({
          type: "filesHeading",
          key: "files-heading",
          data: {
            summary: diff.error
              ? diff.error
              : diff.pending
                ? changedFilesCount !== undefined
                  ? `${m(
                      msg`${plural({ count: changedFilesCount }, { one: part`${{ count: changedFilesCount }} file`, other: part`${{ count: changedFilesCount }} files` })}`,
                    )} · ${m(msg("Loading…"))}`
                  : m(msg("Loading…"))
                : m(msg("No text changes available.")),
          },
        });
      }
    };

    if (pr === null) {
      if (identity === null) {
        return submit([
          detailError
            ? {
                type: "message",
                key: "message",
                data: {
                  icon: "exclamationmark.triangle",
                  title: m(
                    msg`Couldn't load this ${select({ term: changeRequestTermKind(term) }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
                  ),
                  detail: detailError,
                  ...settings,
                },
              }
            : { type: "loading", key: "loading", data: { summary: null } },
        ]);
      }
      const items: Array<ListItem<Rows>> = [
        { type: "header", key: "header", data: { pr: identity, section, nowMs: nowMinuteMs } },
      ];
      if (detailError) {
        items.push({
          type: "message",
          key: "message",
          data: {
            icon: "exclamationmark.triangle",
            title: m(
              msg`Couldn't load this ${select({ term: changeRequestTermKind(term) }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
            ),
            detail: detailError,
            ...settings,
          },
        });
      } else if (section === "overview") {
        items.push({ type: "loading", key: "loading", data: { summary: identity } });
        appendChangedFiles(items, "changedFiles" in identity ? identity.changedFiles : undefined);
      } else if (section === "guide") {
        items.push(...guideRows);
      } else {
        items.push({
          type: "note",
          key: "activity-state",
          data: { message: activityError ?? m(msg("Loading activity…")) },
        });
      }
      return submit(items);
    }

    const items: Array<ListItem<Rows>> = [
      { type: "header", key: "header", data: { pr, section, nowMs: nowMinuteMs } },
    ];
    if (section === "overview") {
      if (stackState.stack !== null)
        items.push({
          type: "stack",
          key: "stack",
          data: {
            number: pr.number,
            stack: stackState.stack,
            fresh: stackState.isFresh,
          },
        });
      items.push(
        { type: "status", key: "status", data: { pr, activity } },
        { type: "labels", key: "labels", data: { pr } },
        { type: "agent", key: "agent", data: { pr } },
        { type: "description", key: "description", data: { pr } },
        { type: "workflowRuns", key: "workflow-runs", data: { pr } },
      );
      appendChangedFiles(items, pr.changedFiles);
    } else if (section === "artifacts" && artifacts) {
      items.push({ type: "artifacts", key: "artifacts", data: artifacts });
    } else if (section === "guide") {
      items.push(...guideRows);
    } else if (activity === null) {
      items.push({
        type: "note",
        key: "activity-state",
        data: { message: activityError ?? m(msg("Loading activity…")) },
      });
    } else {
      const filtered = filterPullRequestActivity(activity, filter, pr?.provider);
      items.push({
        type: "filters",
        key: "filters",
        data: { filter, hiddenCount: filtered.hiddenCount },
      });
      const events = pullRequestActivityEvents(filtered.activity, filter.newestFirst);
      for (const event of events) {
        if (event.kind === "comment") {
          items.push({
            type: "eventComment",
            key: event.key,
            data: {
              comment: event.comment,
              pr,
              nowMs: nowMinuteMs,
              expanded: expanded.has(`comment:${event.comment.id}`),
            },
          });
        } else if (event.kind === "discussion") {
          items.push({
            type: "eventDiscussion",
            key: event.key,
            data: { thread: event.thread, nowMs: nowMinuteMs },
          });
        } else {
          items.push({
            type: "eventCommit",
            key: event.key,
            data: { commit: event.commit },
          });
        }
      }
      if (events.length === 0)
        items.push({
          type: "note",
          key: "empty",
          data: { message: m(msg("No activity matches these filters.")) },
        });
      if (filtered.activity.commentsTruncated || filtered.activity.reviewThreadsTruncated)
        items.push({
          type: "note",
          key: "truncated",
          data: { message: m(msg("More activity is available on the provider.")) },
        });
    }
    return submit(items);
  }, [
    activity,
    activityError,
    artifacts,
    detailError,
    settings,
    diff.error,
    diff.nextCursor,
    diff.parsed,
    diff.pending,
    expanded,
    filter,
    guideRows,
    identity,
    m,
    pr,
    rows,
    stackState.stack,
    stackState.isFresh,
    section,
    term,
    viewed,
  ]);

  useEffect(() => {
    if (embedWidth <= 0) return;
    if (section === "overview") {
      if (pr && pr.body.trim().length > 0) {
        prewarmMarkdown(pr.body, theme, m, { variant: "forge", width: embedWidth });
      }
      return;
    }
    if (section === "activity" && activity !== null) {
      // TimelineComment sits inside a 32pt rail + 12pt gap + 24pt card horizontal padding.
      const commentWidth = Math.max(0, embedWidth - 68);
      const filtered = filterPullRequestActivity(activity, filter, pr?.provider);
      const events = pullRequestActivityEvents(filtered.activity, filter.newestFirst);
      let prewarmed = 0;
      for (const event of events) {
        if (event.kind !== "comment") continue;
        if (event.comment.body.trim().length === 0) continue;
        prewarmMarkdown(commentPreviewMarkdown(event.comment.body), theme, m, {
          variant: "forge",
          width: commentWidth,
        });
        prewarmed += 1;
        if (prewarmed >= 30) break;
      }
    }
  }, [activity, embedWidth, filter, m, pr, section, theme]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.invalidate,
      { environmentId: target.environmentId, input: { reference: target.input } },
      { reportFailure: false },
    ).finally(async () => {
      refreshPullRequest(params);
      diff.refresh();
      if (section === "artifacts" && artifacts) {
        const latest = await executeAtomQuery(appAtomRegistry, pullRequests.detail(target), {
          reportFailure: false,
        });
        if (latest._tag === "Success" && latest.value.headSha === artifacts.target.input.headSha)
          appAtomRegistry.refresh(pullRequests.artifacts(artifacts.target));
      }
      setRefreshing(false);
    });
  };

  const stateAction = action.available("close")
    ? ("close" as const)
    : action.available("reopen")
      ? ("reopen" as const)
      : null;
  const showsDeleteBranch = pr !== null && canPerformPullRequestAction(pr, "delete-branch");
  const definition = sourceControlClients.get(link?.provider);
  const menuItems: MenuItem[] = [
    ...(permissions.verdicts.length > 0
      ? [
          {
            id: "submit-review",
            title: m(msg("Submit review")),
            icon: "text.bubble",
            onPress: () =>
              navigation.push("PullRequestReview", {
                ...params,
                mode: "review",
                ...(pr?.headSha ? { reviewedHeadSha: pr.headSha } : {}),
              }),
          },
        ]
      : []),
    ...(permissions.canComment
      ? [
          {
            id: "add-comment",
            title: m(msg("Add comment")),
            icon: "plus.bubble",
            onPress: () => navigation.push("PullRequestReview", { ...params, mode: "comment" }),
          },
        ]
      : []),
    ...(permissions.canEditChangeRequest
      ? [
          {
            id: "edit-title",
            title: m(msg("Edit title")),
            icon: "pencil",
            onPress: () => navigation.push("PullRequestEdit", { ...params, field: "title" }),
          },
          {
            id: "edit-description",
            title: m(msg("Edit description")),
            icon: "doc.text",
            onPress: () => navigation.push("PullRequestEdit", { ...params, field: "body" }),
          },
        ]
      : []),
    ...(maintainerEdits.visible
      ? [
          {
            id: "maintainer-edits",
            title: m(msg("Allow edits from maintainers")),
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
            title: m(msg`Open on ${{ provider: definition.label }}`),
            icon: "arrow.up.right",
            onPress: () => openUrl(link.url),
          },
          {
            id: "copy-link",
            title: m(msg("Copy link")),
            icon: "link",
            onPress: () => copyText(link.url),
          },
          {
            id: "share",
            title: m(msg("Share…")),
            icon: "square.and.arrow.up",
            onPress: () => shareUrl(link.url),
          },
        ]
      : []),
    ...(stateAction
      ? [
          {
            id: "state",
            title: pullRequestActionLabel(stateAction, term, m),
            icon: PR_ACTION_ICONS[stateAction],
            destructive: stateAction === "close",
            onPress: () =>
              stateAction === "close" ? action.confirmClose() : void action.perform("reopen"),
          },
        ]
      : []),
    ...(showsDeleteBranch && pr
      ? [
          {
            id: "delete-branch",
            title: pullRequestActionLabel("delete-branch", term, m),
            icon: PR_ACTION_ICONS["delete-branch"],
            destructive: true,
            disabled: !action.available("delete-branch"),
            subtitle: action.busy
              ? m(msg("Deleting…"))
              : connected
                ? pr.headBranch
                : m(msg("Reconnect to delete this branch.")),
            onPress: () =>
              action.confirm(
                "delete-branch",
                pullRequestActionLabel("delete-branch", term, m),
                m(
                  msg`Delete ${{ branch: pr.headBranch }} from ${{ repository: pr.headRepositoryNameWithOwner ?? pr.repository }}? Local branches and worktrees are not changed.`,
                ),
              ),
          },
        ]
      : []),
  ];

  const toggleExpanded = useCallback(
    (key: string) =>
      setExpanded((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  const artifactsEnabled = !!artifacts;
  const loaded = baseDetail !== null;
  const followedLink = useRef<string | null>(null);
  const followLink = useEffectEvent(() => {
    if (linkUrl === undefined || followedLink.current === linkUrl) return;
    const to = linkDestination(linkUrl, !loaded || artifactsEnabled);
    if (to === "artifacts" && !loaded) return;
    followedLink.current = linkUrl;
    if (to === "diff") navigation.push("PullRequestDiff", { ...params, path: "" });
    else if (to === "artifacts") setSection("artifacts");
  });
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- only the loaded pull request says whether the linked Artifacts tab exists
    followLink();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reruns when the pull request loads
  }, [linkUrl, loaded]);
  const [linkedRow, setLinkedRow] = useState<string | null>(null);
  const revealedLink = useRef<string | null>(null);
  const revealLinkedActivity = useEffectEvent(() => {
    if (linkUrl === undefined || activity === null || revealedLink.current === linkUrl) return;
    revealedLink.current = linkUrl;
    const target = parsePullRequestAnchor(linkUrl);
    if (target?.kind !== "timeline") return;
    const anchor = resolvePullRequestReviewAnchor(
      target.anchor,
      activity.comments,
      activity.reviewThreads,
    );
    const thread = pullRequestConversationThreads(activity).find((candidate) =>
      candidate.comments.some((comment) => pullRequestAnchorMatchesUrl(anchor, comment.url)),
    );
    if (thread) {
      navigation.push("PullRequestDiscussion", { ...params, discussionId: thread.id });
      return;
    }
    const comment = activity.comments.find((candidate) =>
      pullRequestAnchorMatchesUrl(anchor, candidate.url),
    );
    if (!comment) return;
    const key = `comment:${comment.id}`;
    setExpanded((current) => new Set(current).add(key));
    setLinkedRow(key);
  });
  const activityLoaded = activity !== null;
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the linked comment is only known once the activity is read
    revealLinkedActivity();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reruns when the activity loads
  }, [linkUrl, activityLoaded]);
  // The list holds an anchored row in place, so it lets go once the row is reached.
  useEffect(() => {
    if (linkedRow === null) return;
    const timer = setTimeout(() => setLinkedRow(null), 400);
    return () => clearTimeout(timer);
  }, [linkedRow]);
  // A tab picked while a link waits for the pull request wins over it.
  const selectSection = useCallback(
    (next: Section) => {
      followedLink.current = linkUrl ?? null;
      setSection(next);
    },
    [linkUrl],
  );
  const overview: OverviewContextValue = useMemo(
    () => ({
      params,
      pr,
      activity,
      permissions,
      action,
      section,
      selectSection,
      artifactsEnabled,
      guidesEnabled,
      stack: stackState,
      expanded,
      toggleExpanded,
    }),
    [
      action,
      activity,
      expanded,
      artifactsEnabled,
      guidesEnabled,
      params,
      permissions,
      pr,
      section,
      selectSection,
      stackState,
      toggleExpanded,
    ],
  );
  const openFile = useCallback(
    (path: string) => navigation.push("PullRequestDiff", { ...params, path }),
    [navigation, params],
  );
  const actions: ScreenActions = useMemo(
    () => ({
      setFilter: (next) => {
        if (next.bots !== filter.bots || next.resolved !== filter.resolved) {
          appAtomRegistry.set(activityVisibility, { bots: next.bots, resolved: next.resolved });
          setLinkVisibility(null);
        }
        if (next.newestFirst !== filter.newestFirst)
          void savePreferences({ pullRequestNewestFirst: next.newestFirst });
        setKind(next.kind);
      },
      openFile,
      loadMoreFiles: diff.loadMore,
      selectArtifact: setPickedArtifact,
      guideNoticeAction: () => {
        if (guideNoticeState(guide, m).kind === "unavailable") guide.refresh();
        else void guide.write();
      },
      openGuideStop: (position) => {
        const written = guide.data?.guide;
        if (written)
          navigation.push("PullRequestGuideStop", {
            ...params,
            position,
            guideHeadSha: written.headSha,
            guideGeneratedAt: written.generatedAt,
          });
      },
      rewriteGuide: () => void guide.write(),
    }),
    [
      diff.loadMore,
      filter.bots,
      filter.newestFirst,
      filter.resolved,
      guide,
      m,
      navigation,
      openFile,
      params,
    ],
  );
  const refreshRef = useRef(refresh);
  useLayoutEffect(() => {
    refreshRef.current = refresh;
  });
  const onRefresh = useCallback(() => refreshRef.current(), []);
  const detailList = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={120}
        contentPadding={{ left: insets.left, right: insets.right, bottom: 24 }}
        refreshControl={{ refreshing, onRefresh }}
        layout={{ flex: 1 }}
        {...(linkedRow === null
          ? {}
          : { anchorItem: { type: "eventComment" as const, key: linkedRow } })}
      />
    ),
    [insets.left, insets.right, linkedRow, onRefresh, refreshing, rows],
  );

  const canUseInspector = useCanUseSplitInspector();
  const split = useOptionalSplitView();
  const inspectorConfig = useMemo<SplitInspectorConfig | null>(
    () =>
      !canUseInspector
        ? null
        : {
            active: "files",
            panes: [
              {
                key: "files",
                title: m(msg("Files changed")),
                render: () => <PullRequestFilesScreen inspector={{ params }} />,
              },
            ],
          },
    [canUseInspector, m, params],
  );
  const toggleFilesInspector = () => {
    if (split === null) return;
    if (split.isInspectorVisible) split.hideInspector();
    else split.showInspector();
  };

  return (
    <ForgeChangeRequest changeRequest={link}>
      <OverviewContext.Provider value={overview}>
        <ActionsContext.Provider value={actions}>
          <OpenFileContext.Provider value={openFile}>
            {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
            <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
              <NavigationBar
                title={{
                  text: `#${params.number}`,
                  subtitle: connected
                    ? params.repository
                    : m(msg`${{ repository: params.repository }} · Offline`),
                }}
                {...(canUseInspector
                  ? {
                      actions: {
                        items: [
                          {
                            id: "files",
                            title: m(msg("Files changed")),
                            systemImage: "sidebar.right",
                          },
                        ],
                        onSelect: toggleFilesInspector,
                      },
                    }
                  : {})}
                menu={{
                  title: m(
                    msg`${select({ term: changeRequestTermKind(term) }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} actions`,
                  ),
                  items: menuItems,
                }}
              />
              {detailList}
            </View>
          </OpenFileContext.Provider>
        </ActionsContext.Provider>
      </OverviewContext.Provider>
    </ForgeChangeRequest>
  );
}
