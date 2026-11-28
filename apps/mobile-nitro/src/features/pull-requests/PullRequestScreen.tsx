import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestChecksRefreshIntervalMs,
  resolvePullRequestDetailChecks,
} from "@t3tools/client-runtime/pull-request-checks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestComment,
  PullRequestCommit,
  PullRequestDetail,
  PullRequestMergeMethod,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  forgeEnvironmentsAtom,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import {
  CommentComposer,
  FilterChips,
  LabelPills,
  ListMessage,
  StatePill,
} from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import {
  allowedMergeMethods,
  allowedUpdateMethods,
  canPerformPullRequestAction,
  checkStatus,
  MERGE_METHOD_LABELS,
  mergeUnavailableReason,
  pullRequestBranchSummary,
  pullRequestChecksSummary,
  pullRequestReviewSummary,
  pullRequestStatus,
  pullRequestTimeline,
  resolveMergeMethod,
  reviewVerdictLabel,
  STATE_ACTIONS,
  toneColor,
} from "./pullRequestPresentation.ts";

type Target = ReturnType<typeof pullRequestTarget>;

function pullRequestTarget(params: DetailRoutes["PullRequest"]) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      repository: params.repository,
      number: params.number,
      ...(params.host ? { host: params.host } : {}),
    },
  };
}

type Rows = {
  overview: { readonly detail: PullRequestDetail; readonly activity: PullRequestActivity | null };
  description: { readonly body: string };
  heading: { readonly title: string };
  comment: { readonly comment: PullRequestComment; readonly nowMs: number };
  commits: { readonly commits: ReadonlyArray<PullRequestCommit>; readonly nowMs: number };
  note: { readonly message: string };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

const TargetContext = createContext<Target | null>(null);

function useTarget(): Target {
  const target = useContext(TargetContext);
  if (target === null) throw new Error("PullRequestScreen provides the target.");
  return target;
}

const NO_CHECKS = Atom.make(AsyncResult.initial<null, never>(false));

function refreshPullRequest(target: Target) {
  appAtomRegistry.refresh(pullRequests.detail(target));
  appAtomRegistry.refresh(pullRequests.activity(target));
}

/** Runs one write at a time, refreshing what it changed and holding the failure to show. */
function usePullRequestWrite() {
  const target = useTarget();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (key: string, write: () => Promise<string | null>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    void write().then((failure) => {
      setBusy(null);
      setError(failure);
      refreshPullRequest(target);
    });
  };
  return { busy, error, run };
}

function Header(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const { pr } = props;
  const status = pullRequestStatus(pr);
  return (
    <View layout={{ gap: 10 }}>
      <StatePill icon={status.icon} label={status.label} color={toneColor(theme, status.tone)} />
      <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
        {pr.title}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {`${pr.repository} #${pr.number} · ${pr.author?.login ?? "Someone"} wants to merge ${pr.headBranch} into ${pr.baseBranch}`}
      </Text>
      <View layout={{ flexDirection: "row", gap: 10 }}>
        <Text fontSize={14} fontWeight="semibold" color={theme.done}>
          {`+${pr.additions}`}
        </Text>
        <Text fontSize={14} fontWeight="semibold" color={theme.danger}>
          {`−${pr.deletions}`}
        </Text>
        <Text fontSize={14} color={theme.secondary}>
          {`${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}`}
        </Text>
      </View>
      <LabelPills labels={pr.labels} />
      <OpenLink url={pr.url} />
    </View>
  );
}

function StatusRows(props: {
  readonly pr: PullRequestDetail;
  readonly activity: PullRequestActivity | null;
}) {
  const theme = useTheme();
  const [checksOpen, setChecksOpen] = useState(false);
  const branch = pullRequestBranchSummary(props.pr);
  const checks = pullRequestChecksSummary(props.pr.checks);
  const review = pullRequestReviewSummary(props.pr, props.activity);
  const shownChecks = props.pr.checks.filter((check) => check.placeholder !== true);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequest"];
  return (
    <GroupedSection>
      <GroupedRow
        icon="doc.on.doc"
        title="Files changed"
        subtitle={`${props.pr.changedFiles} ${props.pr.changedFiles === 1 ? "file" : "files"} · +${props.pr.additions} −${props.pr.deletions}`}
        chevron
        onPress={() => navigation.push("PullRequestFiles", params)}
      />
      <GroupedRow
        icon={review.icon}
        iconColor={toneColor(theme, review.tone)}
        title={review.title}
        subtitle={review.detail}
      />
      <GroupedRow
        icon={checks.icon}
        iconColor={toneColor(theme, checks.tone)}
        title={checks.title}
        {...(checks.detail ? { subtitle: checks.detail } : {})}
        {...(shownChecks.length > 0
          ? {
              accessory: (
                <Icon
                  name={checksOpen ? "chevron.up" : "chevron.down"}
                  size={13}
                  color={theme.tertiary}
                />
              ),
              onPress: () => setChecksOpen((open) => !open),
            }
          : {})}
      />
      {checksOpen
        ? shownChecks.map((check) => {
            const status = checkStatus(check);
            return (
              <GroupedRow
                key={check.name}
                icon={status.icon}
                iconColor={toneColor(theme, status.tone)}
                title={check.name}
                subtitle={check.description ?? status.label}
                {...(check.required === true ? { detail: "Required" } : {})}
              />
            );
          })
        : []}
      {props.pr.state === "open" ? (
        <GroupedRow
          icon={branch.icon}
          iconColor={toneColor(theme, branch.tone)}
          title={branch.title}
        />
      ) : null}
    </GroupedSection>
  );
}

function PrimaryButton(props: {
  readonly label: string;
  readonly enabled: boolean;
  readonly color: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (props.enabled) props.onPress();
      }}
      layout={{ height: 50, justifyContent: "center", alignItems: "center" }}
      style={{ background: props.enabled ? props.color : theme.groupedCard, cornerRadius: 25 }}
    >
      <Text
        fontSize={17}
        fontWeight="semibold"
        color={props.enabled ? theme.primaryForeground : theme.tertiary}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function Actions(props: { readonly pr: PullRequestDetail }) {
  const theme = useTheme();
  const target = useTarget();
  const { pr } = props;
  const connected =
    useAtomValue(forgeEnvironmentsAtom).find(
      (environment) => environment.environmentId === target.environmentId,
    )?.connected === true;
  const canRunActions =
    useAtomValue(pullRequests.runAction.permissionAtom(target.environmentId)) && connected;
  const canReview =
    useAtomValue(pullRequests.submitReview.permissionAtom(target.environmentId)) && connected;
  const write = usePullRequestWrite();
  const [selectedMethod, setSelectedMethod] = useState<PullRequestMergeMethod | null>(null);
  // A destructive or irreversible press asks for a second tap instead of a native alert.
  const [confirming, setConfirming] = useState<string | null>(null);
  const method = resolveMergeMethod(pr, selectedMethod);
  const methods = allowedMergeMethods(pr);
  const reason = connected
    ? mergeUnavailableReason(pr, canRunActions)
    : "Reconnect to make changes.";

  const confirmThen = (key: string, perform: () => void) => {
    if (confirming !== key) {
      setConfirming(key);
      return;
    }
    setConfirming(null);
    perform();
  };
  const runAction = (action: PullRequestAction) =>
    write.run(action, async () => {
      const updateMethod = action === "update-branch" ? allowedUpdateMethods(pr)[0] : undefined;
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.runAction,
        {
          environmentId: target.environmentId,
          input: { ...target.input, action, ...(updateMethod ? { updateMethod } : {}) },
        },
        { reportFailure: false },
      );
      return commandError(result);
    });
  const merge = () => {
    if (method === undefined) return;
    const shownHeadSha = pr.headSha;
    write.run("merge", async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.runAction,
        {
          environmentId: target.environmentId,
          input: {
            ...target.input,
            action: "merge",
            ...(shownHeadSha ? { expectedHeadSha: shownHeadSha } : {}),
            // The host is re-read right before merging; a method it no longer allows refuses.
            resolveMergeMethod: (fresh) => {
              if (
                !canPerformPullRequestAction(fresh, "merge") ||
                !allowedMergeMethods(fresh).includes(method)
              )
                throw new Error("The pull request changed. Refresh before merging.");
              return method;
            },
          },
        },
        { reportFailure: false },
      );
      return commandError(result);
    });
  };
  const autoMerge = (action: "enable-auto-merge" | "disable-auto-merge") =>
    write.run(action, async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.runAction,
        {
          environmentId: target.environmentId,
          input: {
            ...target.input,
            action,
            ...(action === "enable-auto-merge" && method ? { mergeMethod: method } : {}),
            ...(action === "enable-auto-merge" && pr.headSha
              ? { expectedHeadSha: pr.headSha }
              : {}),
          },
        },
        { reportFailure: false },
      );
      return commandError(result);
    });
  const approve = () =>
    write.run("approve", async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.submitReview,
        {
          environmentId: target.environmentId,
          input: {
            ...target.input,
            ...(pr.headSha ? { expectedHeadSha: pr.headSha } : {}),
            verdict: "approve",
            body: "",
            comments: [],
          },
        },
        { reportFailure: false },
      );
      return commandError(result);
    });

  const canApprove =
    canReview &&
    pr.state === "open" &&
    pr.capabilities.review.verdicts.includes("approve") &&
    pr.viewerPermissions.verdicts.includes("approve");
  const autoAction = pr.autoMergeEnabled ? "disable-auto-merge" : "enable-auto-merge";
  const canAutoMerge = canRunActions && canPerformPullRequestAction(pr, autoAction);
  const stateActions = canRunActions
    ? STATE_ACTIONS.filter(({ action }) => canPerformPullRequestAction(pr, action))
    : [];
  const busyLabel = (key: string, label: string) => (write.busy === key ? "Working…" : label);

  return (
    <View layout={{ gap: 16 }}>
      {pr.state === "open" ? (
        <View layout={{ gap: 10 }}>
          {methods.length > 1 && reason === null ? (
            <FilterChips
              options={methods.map((value) => ({
                value,
                label: MERGE_METHOD_LABELS[value].replace(" and merge", ""),
              }))}
              selected={method ?? methods[0]!}
              onSelect={setSelectedMethod}
            />
          ) : null}
          <PrimaryButton
            label={
              write.busy === "merge"
                ? "Merging…"
                : confirming === "merge"
                  ? "Tap again to merge"
                  : method
                    ? MERGE_METHOD_LABELS[method]
                    : "Merge unavailable"
            }
            enabled={reason === null && method !== undefined && write.busy === null}
            color={theme.done}
            onPress={() => confirmThen("merge", merge)}
          />
          {reason === null ? null : (
            <Text fontSize={13} color={theme.secondary} numberOfLines={0} textAlign="center">
              {reason}
            </Text>
          )}
          {pr.autoMergeEnabled ? (
            <Text fontSize={13} color={theme.warning} textAlign="center">
              {pr.autoMergeMethod
                ? `Auto-merge pending (${pr.autoMergeMethod})`
                : "Auto-merge pending"}
            </Text>
          ) : null}
        </View>
      ) : null}
      {write.error === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {write.error}
        </Text>
      )}
      {canApprove || canAutoMerge || stateActions.length > 0 ? (
        <GroupedSection>
          {canApprove ? (
            <GroupedRow
              icon="checkmark.seal"
              iconColor={theme.done}
              title={busyLabel("approve", "Approve")}
              onPress={() => {
                setConfirming(null);
                approve();
              }}
            />
          ) : null}
          {canAutoMerge ? (
            <GroupedRow
              icon="clock"
              title={busyLabel(
                autoAction,
                autoAction === "enable-auto-merge" ? "Enable auto-merge" : "Disable auto-merge",
              )}
              onPress={() => {
                setConfirming(null);
                autoMerge(autoAction);
              }}
            />
          ) : null}
          {stateActions.map((entry) => {
            const destructive = "destructive" in entry;
            return (
              <GroupedRow
                key={entry.action}
                icon={entry.icon}
                {...(destructive ? { tint: theme.danger } : {})}
                title={busyLabel(
                  entry.action,
                  confirming === entry.action ? `Tap again: ${entry.label}` : entry.label,
                )}
                onPress={() => {
                  if (destructive) confirmThen(entry.action, () => runAction(entry.action));
                  else {
                    setConfirming(null);
                    runAction(entry.action);
                  }
                }}
              />
            );
          })}
        </GroupedSection>
      ) : null}
    </View>
  );
}

function Overview(props: Rows["overview"]) {
  return (
    <View layout={{ gap: 20, paddingLeft: 16, paddingRight: 16, paddingTop: 16 }}>
      <Header pr={props.detail} />
      <StatusRows pr={props.detail} activity={props.activity} />
      <Actions pr={props.detail} />
    </View>
  );
}

function Description(props: Rows["description"]) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24, gap: 8 }}>
      <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
        DESCRIPTION
      </Text>
      {props.body.trim() === "" ? (
        <Text fontSize={15} color={theme.tertiary}>
          No description provided.
        </Text>
      ) : (
        <Markdown text={props.body} />
      )}
    </View>
  );
}

function Heading(props: Rows["heading"]) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      fontWeight="semibold"
      color={theme.secondary}
      layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 28, paddingBottom: 4 }}
    >
      {props.title}
    </Text>
  );
}

function CommentRow(props: Rows["comment"]) {
  const theme = useTheme();
  const { comment } = props;
  const verdict = comment.kind === "review" ? reviewVerdictLabel(comment.reviewState) : null;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}>
      <View
        layout={{ padding: 14, gap: 8 }}
        style={{ background: theme.groupedCard, cornerRadius: 18 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {verdict ? (
            <Icon name={verdict.icon} size={14} color={toneColor(theme, verdict.tone)} />
          ) : null}
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {`${comment.author?.login ?? "Someone"}${verdict ? ` ${verdict.label}` : ""}`}
          </Text>
          <Text fontSize={13} color={theme.secondary}>
            {relativeTime(comment.createdAt, props.nowMs)}
          </Text>
        </View>
        {comment.body.trim() === "" ? null : <Markdown text={comment.body} />}
      </View>
    </View>
  );
}

function CommitsRow(props: Rows["commits"]) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const shown = open ? props.commits : props.commits.slice(-1);
  return (
    <Pressable
      onPress={() => setOpen((value) => !value)}
      layout={{ paddingLeft: 24, paddingRight: 16, paddingTop: 8, paddingBottom: 8, gap: 6 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="smallcircle.filled.circle" size={14} color={theme.secondary} />
        <Text fontSize={13} color={theme.secondary} layout={{ flex: 1 }}>
          {props.commits.length === 1
            ? `Pushed a commit · ${relativeTime(props.commits[0]!.committedDate, props.nowMs)}`
            : `Pushed ${props.commits.length} commits · ${relativeTime(props.commits.at(-1)!.committedDate, props.nowMs)}`}
        </Text>
        {props.commits.length > 1 ? (
          <Icon name={open ? "chevron.up" : "chevron.down"} size={11} color={theme.tertiary} />
        ) : null}
      </View>
      {shown.map((commit) => (
        <Text
          key={commit.oid}
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          layout={{ paddingLeft: 22 }}
        >
          {`${commit.oid.slice(0, 7)}  ${commit.messageHeadline}`}
        </Text>
      ))}
    </Pressable>
  );
}

function Note(props: Rows["note"]) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      color={theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}
    >
      {props.message}
    </Text>
  );
}

const renderers: ListRenderers<Rows> = {
  overview: ({ item }) => <Overview detail={item.data.detail} activity={item.data.activity} />,
  description: ({ item }) => <Description body={item.data.body} />,
  heading: ({ item }) => <Heading title={item.data.title} />,
  comment: ({ item }) => <CommentRow comment={item.data.comment} nowMs={item.data.nowMs} />,
  commits: ({ item }) => <CommitsRow commits={item.data.commits} nowMs={item.data.nowMs} />,
  note: ({ item }) => <Note message={item.data.message} />,
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
};

export function PullRequestScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const params = useRoute().params as DetailRoutes["PullRequest"];
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const environment = useAtomValue(forgeEnvironmentsAtom).find(
    (candidate) => candidate.environmentId === target.environmentId,
  );
  const connected = environment?.connected === true;
  const detailResult = useAtomValue(pullRequests.detail(target));
  const activityResult = useAtomValue(pullRequests.activity(target));
  const baseDetail = AsyncResult.getOrElse(detailResult, () => null);
  const liveChecksSupported = environment?.pullRequestChecks === true && baseDetail !== null;
  const checksResult = useAtomValue(liveChecksSupported ? pullRequests.checks(target) : NO_CHECKS);
  const checks = AsyncResult.getOrElse(checksResult, () => null);
  const detail = useMemo(
    () => resolvePullRequestDetailChecks(baseDetail, checks, true),
    [baseDetail, checks],
  );
  const activity = AsyncResult.getOrElse(activityResult, () => null);
  const canComment =
    useAtomValue(pullRequests.comment.permissionAtom(target.environmentId)) &&
    connected &&
    detail?.capabilities.comment === true &&
    detail.viewerPermissions.comment;
  const [refreshing, setRefreshing] = useState(false);

  // Live checks poll on their own clock while the pull request is open and on screen.
  const pollChecks =
    liveChecksSupported && connected && detail?.state === "open" && checks !== null;
  const pollMs = pullRequestChecksRefreshIntervalMs(detail?.checks ?? []);
  useEffect(() => {
    if (!pollChecks) return;
    const checksAtom = pullRequests.checks(target);
    const timer = setInterval(() => appAtomRegistry.refresh(checksAtom), pollMs);
    return () => clearInterval(timer);
  }, [pollChecks, pollMs, target]);

  const [rows] = useState(() => createListDataSource<Rows>());
  const detailError =
    detailResult._tag === "Failure" && baseDetail === null
      ? formatQueryError(detailResult.cause)
      : null;
  const activityError =
    activityResult._tag === "Failure" ? formatQueryError(activityResult.cause) : null;

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    if (detail === null) {
      rows.replaceData([
        {
          type: "message",
          key: "message",
          data: detailError
            ? {
                icon: "exclamationmark.triangle",
                title: "Couldn't load this pull request",
                detail: detailError,
              }
            : { icon: "ellipsis", title: "Loading pull request", detail: "" },
        },
      ]);
      return;
    }
    const timeline = activity === null ? [] : pullRequestTimeline(activity);
    const threads =
      activity === null
        ? 0
        : activity.reviewThreads.length + (activity.overviewThreads?.length ?? 0);
    rows.replaceData([
      { type: "overview", key: "overview", data: { detail, activity } },
      { type: "description", key: "description", data: { body: detail.body } },
      { type: "heading", key: "heading", data: { title: "ACTIVITY" } },
      ...(activity === null
        ? [
            {
              type: "note" as const,
              key: "activity-state",
              data: { message: activityError ?? "Loading activity…" },
            },
          ]
        : []),
      ...timeline.map((entry) =>
        entry.kind === "comment"
          ? {
              type: "comment" as const,
              key: `comment:${entry.comment.id}`,
              data: { comment: entry.comment, nowMs },
            }
          : {
              type: "commits" as const,
              key: `commits:${entry.id}`,
              data: { commits: entry.commits, nowMs },
            },
      ),
      ...(threads > 0
        ? [
            {
              type: "note" as const,
              key: "threads",
              data: {
                message: `${threads} code review ${threads === 1 ? "thread is" : "threads are"} not shown here.`,
              },
            },
          ]
        : []),
      ...(activity?.commentsTruncated === true
        ? [
            {
              type: "note" as const,
              key: "truncated",
              data: { message: "Older comments are only on the host." },
            },
          ]
        : []),
    ]);
  }, [activity, activityError, detail, detailError, rows]);

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.invalidate,
      { environmentId: target.environmentId, input: { reference: target.input } },
      { reportFailure: false },
    ).finally(() => {
      refreshPullRequest(target);
      setRefreshing(false);
    });
  };

  const sendComment = async (body: string) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.comment,
      { environmentId: target.environmentId, input: { ...target.input, body } },
      { reportFailure: false },
    );
    if (result._tag === "Success") appAtomRegistry.refresh(pullRequests.activity(target));
    return commandError(result);
  };

  const list = (
    <List
      dataSource={rows}
      renderers={renderers}
      estimatedItemSize={120}
      contentPadding={{
        left: insets.left,
        right: insets.right,
        bottom: insets.bottom + (canComment ? 24 : 16),
      }}
      refreshControl={{ refreshing, onRefresh: refresh }}
      layout={{ flex: 1 }}
    />
  );
  return (
    <TargetContext.Provider value={target}>
      {canComment ? (
        // Native keyboard avoidance: the composer (last child) rides the keyboard.
        <KeyboardInset layout={{ flex: 1 }} style={{ background: theme.screen }}>
          {list}
          <CommentComposer
            placeholder="Leave a comment"
            bottomInset={insets.bottom}
            onSend={sendComment}
          />
        </KeyboardInset>
      ) : (
        <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
          {list}
        </View>
      )}
    </TargetContext.Provider>
  );
}
