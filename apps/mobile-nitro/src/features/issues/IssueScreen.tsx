import { useAtomValue } from "@effect/atom-react";
import { issueWriteAccess } from "@t3tools/client-runtime/issue-presentation";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type IssueComment,
  type IssueDetail,
  type IssueLinkedPullRequest,
  type IssueState,
  IssueTrackerKind,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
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
  issues,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import {
  CommentComposer,
  LabelPills,
  ListMessage,
  StatePill,
  TextButton,
} from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { pullRequestStatus, toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { issueStatus, issueTimeline } from "./issuePresentation.ts";

type Target = ReturnType<typeof issueTarget>;

function issueTarget(params: DetailRoutes["Issue"]) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      tracker: IssueTrackerKind.make(params.tracker),
      ...(params.host ? { host: params.host } : {}),
      scope: params.scope,
      key: params.issueKey,
    },
  };
}

type Rows = {
  overview: { readonly detail: IssueDetail; readonly canWrite: boolean };
  heading: { readonly title: string };
  older: { readonly loading: boolean; readonly error: string | null };
  comment: { readonly comment: IssueComment; readonly nowMs: number };
  event: {
    readonly sentence: string;
    readonly actor: string;
    readonly at: string;
    readonly nowMs: number;
  };
  message: { readonly icon: string; readonly title: string; readonly detail: string };
};

const IssueContext = createContext<{
  readonly target: Target;
  readonly loadOlder: () => void;
} | null>(null);

function useIssueContext() {
  const context = useContext(IssueContext);
  if (context === null) throw new Error("IssueScreen provides the issue context.");
  return context;
}

function LinkedPullRequests(props: {
  readonly detail: IssueDetail;
  readonly linked: ReadonlyArray<IssueLinkedPullRequest>;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { target } = useIssueContext();
  return (
    <GroupedSection title="Linked pull requests">
      {props.linked.map((pr) => {
        const status = pullRequestStatus(pr);
        return (
          <GroupedRow
            key={pr.url}
            icon={status.icon}
            iconColor={toneColor(theme, status.tone)}
            title={pr.title}
            subtitle={`${pr.repository} #${pr.number}${pr.closesIssue ? " · closes this issue" : ""}`}
            chevron
            onPress={() =>
              navigation.push("PullRequest", {
                environmentId: target.environmentId,
                projectId: props.detail.projectId,
                ...(URL.canParse(pr.url) ? { host: new URL(pr.url).host } : {}),
                repository: pr.repository,
                number: pr.number,
                title: `#${pr.number}`,
              })
            }
          />
        );
      })}
    </GroupedSection>
  );
}

function StateActions(props: {
  readonly detail: IssueDetail;
  readonly states: ReadonlyArray<IssueState>;
}) {
  const theme = useTheme();
  const { target } = useIssueContext();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const move = (state: IssueState) => {
    if (busy !== null) return;
    setBusy(state.name);
    setError(null);
    void runAtomCommand(
      appAtomRegistry,
      issues.setState,
      { environmentId: target.environmentId, input: { ...target.input, state: state.name } },
      { reportFailure: false },
    ).then((result) => {
      setBusy(null);
      setError(commandError(result));
    });
  };
  return (
    <View layout={{ gap: 8 }}>
      <GroupedSection title="Move to">
        {props.states.map((state) => {
          const status = issueStatus(state);
          return (
            <GroupedRow
              key={state.name}
              icon={status.icon}
              iconColor={toneColor(theme, status.tone)}
              title={busy === state.name ? "Working…" : state.name}
              onPress={() => move(state)}
            />
          );
        })}
      </GroupedSection>
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
    </View>
  );
}

function Overview(props: Rows["overview"]) {
  const theme = useTheme();
  const { detail } = props;
  const status = issueStatus(detail.state);
  const access = issueWriteAccess(detail, props.canWrite);
  return (
    <View layout={{ gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 16 }}>
      <StatePill icon={status.icon} label={status.label} color={toneColor(theme, status.tone)} />
      <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
        {detail.title}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {`${detail.scope} ${detail.displayKey} · opened by ${detail.author?.login ?? "someone"}${detail.assignees.length ? ` · assigned to ${detail.assignees.map((actor) => actor.login).join(", ")}` : ""}`}
      </Text>
      <LabelPills labels={detail.labels} />
      <OpenLink url={detail.url} />
      {detail.body.trim() === "" ? (
        <Text fontSize={15} color={theme.tertiary}>
          No description provided.
        </Text>
      ) : (
        <Markdown text={detail.body} />
      )}
      {detail.linkedPullRequests.length > 0 ? (
        <LinkedPullRequests detail={detail} linked={detail.linkedPullRequests} />
      ) : null}
      {access.states.length > 0 ? <StateActions detail={detail} states={access.states} /> : null}
      {access.blocked !== null && detail.writable ? (
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {access.blocked}
        </Text>
      ) : null}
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

function OlderRow(props: Rows["older"]) {
  const theme = useTheme();
  const { loadOlder } = useIssueContext();
  return (
    <View>
      {props.error === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {props.error}
        </Text>
      )}
      <TextButton label="Load older comments" busy={props.loading} onPress={loadOlder} />
    </View>
  );
}

function CommentRow(props: Rows["comment"]) {
  const theme = useTheme();
  const { comment } = props;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}>
      <View
        layout={{ padding: 14, gap: 8 }}
        style={{ background: theme.groupedCard, cornerRadius: 18 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {comment.author?.login ?? "Someone"}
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

function EventRow(props: Rows["event"]) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 24,
        paddingRight: 16,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Icon name="smallcircle.filled.circle" size={12} color={theme.tertiary} />
      <Text fontSize={13} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
        {`${props.actor} ${props.sentence} · ${relativeTime(props.at, props.nowMs)}`}
      </Text>
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  overview: ({ item }) => <Overview detail={item.data.detail} canWrite={item.data.canWrite} />,
  heading: ({ item }) => <Heading title={item.data.title} />,
  older: ({ item }) => <OlderRow loading={item.data.loading} error={item.data.error} />,
  comment: ({ item }) => <CommentRow comment={item.data.comment} nowMs={item.data.nowMs} />,
  event: ({ item }) => (
    <EventRow
      sentence={item.data.sentence}
      actor={item.data.actor}
      at={item.data.at}
      nowMs={item.data.nowMs}
    />
  ),
  message: ({ item }) => (
    <ListMessage icon={item.data.icon} title={item.data.title} detail={item.data.detail} />
  ),
};

const NO_COMMENTS: ReadonlyArray<IssueComment> = [];

/** Comments older than the detail's first page, and where the next older page starts. */
interface OlderComments {
  readonly comments: ReadonlyArray<IssueComment>;
  readonly cursor: string | null;
  readonly from: string | null;
}

export function IssueScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const params = useRoute().params as DetailRoutes["Issue"];
  const target = useMemo(() => issueTarget(params), [params]);
  const connected =
    useAtomValue(forgeEnvironmentsAtom).find(
      (environment) => environment.environmentId === target.environmentId,
    )?.connected === true;
  const canWrite = useAtomValue(issues.update.permissionAtom(target.environmentId)) && connected;
  const detailResult = useAtomValue(issues.detail(target));
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError =
    detailResult._tag === "Failure" && detail === null
      ? formatQueryError(detailResult.cause)
      : null;
  const [older, setOlder] = useState<OlderComments>({ comments: [], cursor: null, from: null });
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [pulled, setPulled] = useState(false);
  if (pulled && !detailResult.waiting) setPulled(false);

  // Pages fetched past an earlier first page do not continue a new one.
  const firstCursor = detail?.commentsCursor ?? null;
  const held = older.from !== null && older.from === firstCursor ? older : null;
  const olderComments = held?.comments ?? NO_COMMENTS;
  const olderCursor = held === null ? firstCursor : held.cursor;
  const loadOlder = () => {
    if (olderLoading || olderCursor === null) return;
    const cursor = olderCursor;
    const from = firstCursor;
    setOlderLoading(true);
    setOlderError(null);
    void runAtomCommand(
      appAtomRegistry,
      issues.comments,
      { environmentId: target.environmentId, input: { ...target.input, cursor } },
      { reportFailure: false },
    ).then((result) => {
      setOlderLoading(false);
      if (result._tag !== "Success") {
        setOlderError(commandError(result));
        return;
      }
      setOlder({
        comments: [...result.value.comments, ...olderComments],
        cursor: result.value.nextCursor,
        from,
      });
    });
  };

  const access = detail === null ? null : issueWriteAccess(detail, canWrite);
  const canComment = access?.comment === true;
  const [rows] = useState(() => createListDataSource<Rows>());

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
                title: "Couldn't load this issue",
                detail: detailError,
              }
            : { icon: "ellipsis", title: "Loading issue", detail: "" },
        },
      ]);
      return;
    }
    const timeline = issueTimeline(detail, olderComments);
    rows.replaceData([
      { type: "overview", key: "overview", data: { detail, canWrite } },
      { type: "heading", key: "heading", data: { title: "ACTIVITY" } },
      ...(olderCursor === null
        ? []
        : [
            {
              type: "older" as const,
              key: "older",
              data: { loading: olderLoading, error: olderError },
            },
          ]),
      ...timeline.map((entry) =>
        entry.kind === "comment"
          ? {
              type: "comment" as const,
              key: `comment:${entry.comment.id}`,
              data: { comment: entry.comment, nowMs },
            }
          : {
              type: "event" as const,
              key: `event:${entry.event.id}`,
              data: {
                sentence: entry.sentence,
                actor: entry.event.actor?.login ?? "Someone",
                at: entry.event.createdAt,
                nowMs,
              },
            },
      ),
    ]);
  }, [canWrite, detail, detailError, olderComments, olderCursor, olderError, olderLoading, rows]);

  const refresh = () => {
    if (pulled) return;
    setPulled(true);
    const atom = issues.detail(target);
    issues.oweDetailRefresh(appAtomRegistry, atom);
    appAtomRegistry.refresh(atom);
  };

  const sendComment = async (body: string) =>
    commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.comment,
        { environmentId: target.environmentId, input: { ...target.input, body } },
        { reportFailure: false },
      ),
    );

  const list = (
    <List
      dataSource={rows}
      renderers={renderers}
      estimatedItemSize={100}
      contentPadding={{
        left: insets.left,
        right: insets.right,
        bottom: insets.bottom + (canComment ? 24 : 16),
      }}
      refreshControl={{ refreshing: pulled, onRefresh: refresh }}
      layout={{ flex: 1 }}
    />
  );
  return (
    <IssueContext.Provider value={{ target, loadOlder }}>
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
    </IssueContext.Provider>
  );
}
