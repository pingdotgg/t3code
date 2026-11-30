import { useAtomValue } from "@effect/atom-react";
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
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestActivity,
  PullRequestDetail,
  PullRequestReviewGuideStop,
  PullRequestStack,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "react-nitro-renderer";
import { msg } from "gt-i18n";

import { type MessageResolver, m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  forgeEnvironmentsAtom,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl, showAlert } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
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
  PullRequestLabels,
  PullRequestOverviewLoading,
  PullRequestStackCard,
  PullRequestStatusCard,
  type Section,
} from "./PullRequestOverview.tsx";
import { usePullRequestStack } from "./pullRequestStack.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { canPerformPullRequestAction } from "./pullRequestPresentation.ts";
import { pullRequestActivityEvents, type ActivityEvent } from "./pullRequestTimeline.ts";
import { ActivityEventRow, ActivityFilters } from "./PullRequestTimeline.tsx";
import { PullRequestAgentCard } from "./PullRequestAgentCard.tsx";
import { DiffStats, SectionHeading } from "./PullRequestUI.tsx";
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
  loading: Record<string, never>;
  message: { readonly icon: string; readonly title: string; readonly detail: string };
  header: { readonly pr: PullRequestDetail; readonly section: Section; readonly nowMs: number };
  status: {
    readonly pr: PullRequestDetail;
    readonly activity: PullRequestActivity | null;
    readonly expanded: ReadonlySet<string>;
  };
  labels: { readonly pr: PullRequestDetail };
  agent: { readonly pr: PullRequestDetail };
  /** The stack and whether it is open, so the row re-lays out when either changes. */
  stack: {
    readonly pr: PullRequestDetail;
    readonly stack: PullRequestStack;
    readonly open: boolean;
    readonly fresh: boolean;
  };
  description: { readonly pr: PullRequestDetail; readonly expanded: boolean };
  workflowRuns: { readonly pr: PullRequestDetail };
  filesHeading: { readonly summary: string };
  file: { readonly file: ReviewRenderableFile; readonly viewed: boolean };
  filesMore: { readonly busy: boolean };
  filters: { readonly filter: ActivityFilter; readonly hiddenCount: number };
  event: {
    readonly event: ActivityEvent;
    readonly pr: PullRequestDetail;
    readonly nowMs: number;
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
  readonly guideNoticeAction: () => void;
  readonly openGuideStop: (position: number) => void;
  readonly rewriteGuide: () => void;
};

const ActionsContext = createContext<ScreenActions | null>(null);

function useScreenActions(): ScreenActions {
  const value = useContext(ActionsContext);
  if (value === null) throw new Error("PullRequestScreen provides its actions.");
  return value;
}

function fileDirectory(path: string) {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

function FileRow(props: Rows["file"]) {
  const theme = useTheme();
  const m = useMessages();
  const { openFile } = useScreenActions();
  const { file } = props;
  const directory = fileDirectory(file.path);
  return (
    <Pressable onPress={() => openFile(file.path)} layout={{ paddingLeft: 16, paddingRight: 16 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 56,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <Icon name="doc.text" size={20} color={theme.iconMuted} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {file.path.split("/").at(-1) ?? file.path}
          </Text>
          {directory === "" ? null : (
            <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
              {directory}
            </Text>
          )}
          {file.previousPath ? (
            <Text fontSize={11} color={theme.secondary} numberOfLines={1}>
              {m(msg("Renamed from {path}", { path: file.previousPath }))}
            </Text>
          ) : null}
        </View>
        <DiffStats additions={file.additions} deletions={file.deletions} />
        {props.viewed ? <Icon name="checkmark.circle.fill" size={18} color={theme.done} /> : null}
        <Icon name="chevron.right" size={12} color={theme.iconMuted} />
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
    </Pressable>
  );
}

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

function EventRow(props: Rows["event"]) {
  const overview = useContext(OverviewContext);
  if (overview === null) return null;
  return (
    <ActivityEventRow
      event={props.event}
      params={overview.params}
      pr={props.pr}
      permissions={overview.permissions}
      nowMs={props.nowMs}
    />
  );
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
      environmentId={params.environmentId}
      item={{
        subject: props.pr.url,
        pullRequest: {
          projectId: params.projectId,
          repository: params.repository,
          number: params.number,
          host:
            params.host ??
            (URL.canParse(props.pr.url) ? new URL(props.pr.url).hostname : undefined),
        },
      }}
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

const renderers: ListRenderers<Rows> = {
  loading: () => <PullRequestOverviewLoading />,
  message: ({ item }) => <ListMessage {...item.data} />,
  header: ({ item }) => <PullRequestHeader pr={item.data.pr} nowMs={item.data.nowMs} />,
  status: ({ item }) => <PullRequestStatusCard pr={item.data.pr} activity={item.data.activity} />,
  labels: ({ item }) => <PullRequestLabels pr={item.data.pr} />,
  agent: ({ item }) => <AgentRow pr={item.data.pr} />,
  stack: ({ item }) => <PullRequestStackCard pr={item.data.pr} />,
  description: ({ item }) => <PullRequestDescription pr={item.data.pr} />,
  workflowRuns: ({ item }) => <WorkflowRunsRow pr={item.data.pr} />,
  filesHeading: ({ item }) => <FilesHeading summary={item.data.summary} />,
  file: ({ item }) => <FileRow {...item.data} />,
  filesMore: ({ item }) => <FilesMore busy={item.data.busy} />,
  filters: ({ item }) => <FiltersRow {...item.data} />,
  event: ({ item }) => <EventRow {...item.data} />,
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
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequest"];
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const detailResult = useAtomValue(pullRequests.detail(target));
  const activityResult = useAtomValue(pullRequests.activity(target));
  const baseDetail = AsyncResult.getOrElse(detailResult, () => null);
  const environment = useAtomValue(forgeEnvironmentsAtom).find(
    (candidate) => candidate.environmentId === params.environmentId,
  );
  const liveChecksSupported = environment?.pullRequestChecks === true && baseDetail !== null;
  const checksResult = useAtomValue(liveChecksSupported ? pullRequests.checks(target) : NO_CHECKS);
  const checks = AsyncResult.getOrElse(checksResult, () => null);
  const pr = useMemo(
    () => resolvePullRequestDetailChecks(baseDetail, checks, true),
    [baseDetail, checks],
  );
  const activity = AsyncResult.getOrElse(activityResult, () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const connected = permissions.connected;
  const action = usePullRequestAction(params, pr, permissions);
  const maintainerEdits = useMaintainerEdits(params, pr, permissions.canEditMaintainerEdits);
  const [chosenSection, setSection] = useState<Section>("overview");
  const guidesEnabled = useReviewGuidesEnabled(params);
  const section = chosenSection === "guide" && !guidesEnabled ? "overview" : chosenSection;
  const guide = useReviewGuide(params, section === "guide");
  const stackState = usePullRequestStack(params, pr);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const visibility = useAtomValue(activityVisibility);
  const [view, setView] = useState({
    kind: DEFAULT_ACTIVITY_FILTER.kind,
    newestFirst: DEFAULT_ACTIVITY_FILTER.newestFirst,
  });
  const filter: ActivityFilter = useMemo(() => ({ ...view, ...visibility }), [view, visibility]);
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
  const activityError =
    activityResult._tag === "Failure" && activity === null
      ? formatQueryError(activityResult.cause)
      : null;
  const term = changeRequestTerm(pr?.provider);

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

  const [rows] = useState(() => createListDataSource<Rows>());
  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    if (pr === null) {
      rows.replaceData([
        detailError
          ? {
              type: "message",
              key: "message",
              data: {
                icon: "exclamationmark.triangle",
                title: m(
                  msg(
                    "Couldn't load this {term, select, mr {merge request} cr {change request} other {pull request}}",
                    { term: changeRequestTermKind(term) },
                  ),
                ),
                detail: detailError,
              },
            }
          : { type: "loading", key: "loading", data: {} },
      ]);
      return;
    }
    const items: Array<ListItem<Rows>> = [
      { type: "header", key: "header", data: { pr, section, nowMs } },
    ];
    if (section === "overview") {
      if (stackState.stack !== null)
        items.push({
          type: "stack",
          key: "stack",
          data: {
            pr,
            stack: stackState.stack,
            open: expanded.has("stack"),
            fresh: stackState.isFresh,
          },
        });
      items.push(
        { type: "status", key: "status", data: { pr, activity, expanded } },
        { type: "labels", key: "labels", data: { pr } },
        { type: "agent", key: "agent", data: { pr } },
        {
          type: "description",
          key: "description",
          data: { pr, expanded: expanded.has("description") },
        },
        { type: "workflowRuns", key: "workflow-runs", data: { pr } },
      );
      const parsed = diff.parsed;
      if (parsed.kind === "files") {
        const viewedCount = parsed.files.filter((file) => viewed.isViewed(file.path)).length;
        items.push({
          type: "filesHeading",
          key: "files-heading",
          data: {
            summary: [
              m(
                msg("{count, plural, one {{count} changed file} other {{count} changed files}}", {
                  count: parsed.fileCount,
                }),
              ),
              viewed.supported
                ? m(
                    msg("{count, plural, one {{count} viewed} other {{count} viewed}}", {
                      count: viewedCount,
                    }),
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
                ? `${m(
                    msg("{count, plural, one {{count} file} other {{count} files}}", {
                      count: pr.changedFiles,
                    }),
                  )} · ${m(msg("Loading…"))}`
                : m(msg("No text changes available.")),
          },
        });
      }
    } else if (section === "guide") {
      items.push(...guideRows);
    } else if (activity === null) {
      items.push({
        type: "note",
        key: "activity-state",
        data: { message: activityError ?? m(msg("Loading activity…")) },
      });
    } else {
      const filtered = filterPullRequestActivity(activity, filter);
      items.push({
        type: "filters",
        key: "filters",
        data: { filter, hiddenCount: filtered.hiddenCount },
      });
      const events = pullRequestActivityEvents(filtered.activity, filter.newestFirst);
      for (const event of events)
        items.push({ type: "event", key: event.key, data: { event, pr, nowMs } });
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
    rows.replaceData(items);
  }, [
    activity,
    activityError,
    detailError,
    diff.error,
    diff.nextCursor,
    diff.parsed,
    diff.pending,
    expanded,
    filter,
    guideRows,
    m,
    pr,
    rows,
    stackState.stack,
    stackState.isFresh,
    section,
    term,
    viewed,
  ]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.invalidate,
      { environmentId: target.environmentId, input: { reference: target.input } },
      { reportFailure: false },
    ).finally(() => {
      refreshPullRequest(params);
      diff.refresh();
      setRefreshing(false);
    });
  };

  const stateAction = action.available("close")
    ? ("close" as const)
    : action.available("reopen")
      ? ("reopen" as const)
      : null;
  const showsDeleteBranch = pr !== null && canPerformPullRequestAction(pr, "delete-branch");
  const definition = sourceControlClients.get(pr?.provider);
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
    ...(pr
      ? [
          {
            id: "open-on-provider",
            title: m(msg("Open on {provider}", { provider: definition.label })),
            icon: "arrow.up.right",
            onPress: () => openUrl(pr.url),
          },
          {
            id: "copy-link",
            title: m(msg("Copy link")),
            icon: "link",
            onPress: () => copyText(pr.url),
          },
          {
            id: "share",
            title: m(msg("Share…")),
            icon: "square.and.arrow.up",
            onPress: () => shareUrl(pr.url),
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
                  msg(
                    "Delete {branch} from {repository}? Local branches and worktrees are not changed.",
                    {
                      branch: pr.headBranch,
                      repository: pr.headRepositoryNameWithOwner ?? pr.repository,
                    },
                  ),
                ),
              ),
          },
        ]
      : []),
  ];

  const overview: OverviewContextValue = {
    params,
    pr,
    activity,
    permissions,
    action,
    section,
    selectSection: setSection,
    guidesEnabled,
    stack: stackState,
    expanded,
    toggleExpanded: (key) =>
      setExpanded((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
  };
  const actions: ScreenActions = {
    setFilter: (next) => {
      if (next.bots !== filter.bots || next.resolved !== filter.resolved)
        appAtomRegistry.set(activityVisibility, { bots: next.bots, resolved: next.resolved });
      setView({ kind: next.kind, newestFirst: next.newestFirst });
    },
    openFile: (path) => navigation.push("PullRequestDiff", { ...params, path }),
    loadMoreFiles: diff.loadMore,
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
  };

  return (
    <OverviewContext.Provider value={overview}>
      <ActionsContext.Provider value={actions}>
        <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
          <NavigationBar
            title={{
              text: `#${params.number}`,
              subtitle: connected
                ? params.repository
                : m(msg("{repository} · Offline", { repository: params.repository })),
            }}
            menu={{
              title: m(
                msg(
                  "{term, select, mr {Merge request} cr {Change request} other {Pull request}} actions",
                  { term: changeRequestTermKind(term) },
                ),
              ),
              items: menuItems,
            }}
          />
          <List
            dataSource={rows}
            renderers={renderers}
            estimatedItemSize={120}
            contentPadding={{ left: insets.left, right: insets.right, bottom: 24 }}
            refreshControl={{ refreshing, onRefresh: refresh }}
            layout={{ flex: 1 }}
          />
        </View>
      </ActionsContext.Provider>
    </OverviewContext.Provider>
  );
}
