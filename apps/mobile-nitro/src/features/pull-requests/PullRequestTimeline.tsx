import type { ActivityFilter } from "@t3tools/client-runtime/pull-request-activity-filter";
import {
  applyPendingPullRequestReactions,
  type PendingPullRequestReaction,
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
  pullRequestReactionsSignature,
} from "@t3tools/client-runtime/pull-request-reactions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestComment,
  PullRequestCommit,
  PullRequestConversationThread,
  PullRequestDetail,
  PullRequestReaction,
  PullRequestReactionContent,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { useState, type ReactNode } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuChips.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import type { ActivityEvent } from "./pullRequestTimeline.ts";
import { Avatar } from "./PullRequestUI.tsx";

const normalizedReviewState = (state: string | null) => state?.toUpperCase().replaceAll("-", "_");

function Pill(props: {
  readonly selected?: boolean;
  readonly children: ReactNode;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        height: 30,
        paddingLeft: 10,
        paddingRight: 10,
        borderWidth: 1,
      }}
      style={{
        background: props.selected === true ? `${theme.primary}1a` : theme.groupedCard,
        cornerRadius: 15,
        borderColor: props.selected === true ? theme.primary : theme.separator,
      }}
    >
      {props.children}
    </View>
  );
  return props.onPress === undefined ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

const EMPTY_PENDING: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction> =
  new Map();

/** apps/mobile's ReactionPills: the host's counts, with a pick shown before the host confirms. */
export function ReactionPills(props: {
  readonly params: PullRequestParams;
  /** The comment reacted to; absent, the pull request itself. */
  readonly subjectId?: string;
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly canReact: boolean;
}) {
  const theme = useTheme();
  const [pending, setPending] = useState({ signature: "", values: EMPTY_PENDING });
  const signature = pullRequestReactionsSignature(props.reactions);
  const values = pending.signature === signature ? pending.values : EMPTY_PENDING;
  const shown = applyPendingPullRequestReactions(props.reactions, values);
  const target = pullRequestTarget(props.params);
  const toggle = (content: PullRequestReactionContent, reacted: boolean) => {
    const entry: PendingPullRequestReaction = { reacted };
    setPending({ signature, values: new Map([...values, [content, entry]]) });
    void runAtomCommand(
      appAtomRegistry,
      pullRequests.setReaction,
      {
        ...target,
        input: {
          ...target.input,
          ...(props.subjectId === undefined ? {} : { subjectId: props.subjectId }),
          content,
          reacted,
        },
      },
      { reportFailure: false },
    ).then((result) => {
      if (result._tag !== "Failure") {
        appAtomRegistry.refresh(pullRequests.activity(target));
        return;
      }
      setPending((current) => {
        if (current.values.get(content) !== entry) return current;
        const next = new Map(current.values);
        next.delete(content);
        return { signature: current.signature, values: next };
      });
      showAlert("Couldn't save the reaction", "Try again in a moment.");
    });
  };
  const reacted = (content: PullRequestReactionContent) =>
    shown.some((reaction) => reaction.content === content && reaction.viewerHasReacted);
  return (
    <>
      {shown.map((reaction) => (
        <Pill
          key={reaction.content}
          selected={reaction.viewerHasReacted}
          {...(props.canReact
            ? { onPress: () => toggle(reaction.content, !reaction.viewerHasReacted) }
            : {})}
        >
          <Text fontSize={14}>{pullRequestReactionEmoji(reaction.content)}</Text>
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {String(reaction.count)}
          </Text>
        </Pill>
      ))}
      {props.canReact ? (
        <View>
          <Pill>
            <Icon name="face.smiling" size={15} color={theme.iconMuted} />
          </Pill>
          <MenuOverlay
            title="Add a reaction"
            items={PULL_REQUEST_REACTION_ORDER.map((content) => ({
              id: content,
              title: `${pullRequestReactionEmoji(content)}  ${pullRequestReactionName(content)}`,
              group: "Reactions",
              on: reacted(content),
            }))}
            onSelect={(id) => {
              const content = PULL_REQUEST_REACTION_ORDER.find((entry) => entry === id);
              if (content) toggle(content, !reacted(content));
            }}
          />
        </View>
      ) : null}
    </>
  );
}

/** Reactions and the edit button under a comment, like apps/mobile's PullRequestCommentFooter. */
export function CommentFooter(props: {
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail | null;
  readonly comment: Pick<
    PullRequestComment,
    "id" | "kind" | "body" | "author" | "canEdit" | "reactions"
  >;
  readonly permissions: PullRequestPermissions;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { comment } = props;
  const reactions = comment.reactions ?? [];
  const editableKind = comment.kind === "review" ? null : comment.kind;
  const canEdit = editableKind !== null && props.permissions.canEditComment(comment);
  const canReact = props.permissions.canReactComment(comment);
  if (reactions.length === 0 && !canReact && !canEdit) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      <ReactionPills
        params={props.params}
        subjectId={comment.id}
        reactions={reactions}
        canReact={canReact}
      />
      {canEdit && editableKind !== null ? <View layout={{ flex: 1 }} /> : null}
      {canEdit && editableKind !== null ? (
        <Pressable
          onPress={() =>
            navigation.push("PullRequestEdit", {
              ...props.params,
              field: "comment",
              comment: {
                id: comment.id,
                kind: editableKind,
                body: comment.body,
                author: comment.author,
                ...(comment.canEdit === undefined ? {} : { canEdit: comment.canEdit }),
              },
            })
          }
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            height: 30,
            paddingLeft: 10,
            paddingRight: 4,
          }}
        >
          <Icon name="pencil" size={13} color={theme.iconMuted} />
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            Edit
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** The timeline's leading rail: a line through a circled icon. */
function TimelineEvent(props: {
  readonly icon: string;
  readonly tone?: "success" | "danger";
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 12, paddingLeft: 16, paddingRight: 16 }}>
      <View layout={{ width: 32, alignItems: "center" }}>
        <View
          layout={{ position: "absolute", top: 0, bottom: 0, width: 1 }}
          style={{ background: theme.separator }}
        />
        <View
          layout={{
            width: 32,
            height: 32,
            justifyContent: "center",
            alignItems: "center",
            borderWidth: 1,
          }}
          style={{
            background: theme.groupedCard,
            cornerRadius: 16,
            borderColor: theme.separator,
          }}
        >
          <Icon
            name={props.icon}
            size={15}
            color={
              props.tone === "success"
                ? theme.done
                : props.tone === "danger"
                  ? theme.danger
                  : theme.iconMuted
            }
          />
        </View>
      </View>
      <View layout={{ flex: 1, gap: 8, paddingTop: 4, paddingBottom: 24 }}>{props.children}</View>
    </View>
  );
}

function EventHeader(props: {
  readonly author: PullRequestComment["author"];
  readonly verb: string;
  readonly date: string;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Avatar actor={props.author} size={22} />
      <View layout={{ flex: 1, flexDirection: "row", gap: 4 }}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 1 }}
        >
          {props.author?.login ?? "Unknown author"}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
          {props.verb}
        </Text>
      </View>
      <Text fontSize={11} color={theme.tertiary}>
        {relativeTime(props.date, props.nowMs)}
      </Text>
    </View>
  );
}

const COLLAPSED_LENGTH = 1200;

function collapsedMarkdown(body: string) {
  return body.slice(
    0,
    splitsSurrogatePair(body, COLLAPSED_LENGTH) ? COLLAPSED_LENGTH - 1 : COLLAPSED_LENGTH,
  );
}

function TimelineComment(props: {
  readonly comment: PullRequestComment;
  readonly nowMs: number;
  readonly footer: ReactNode;
}) {
  const theme = useTheme();
  const { comment } = props;
  const [expanded, setExpanded] = useState(false);
  const long = comment.body.length > 450 || comment.body.split("\n").length > 8;
  const state = normalizedReviewState(comment.reviewState);
  const approved = state === "APPROVED";
  const changes = state === "CHANGES_REQUESTED";
  return (
    <TimelineEvent
      icon={approved ? "checkmark" : changes ? "doc.text" : "text.bubble"}
      {...(approved ? { tone: "success" as const } : changes ? { tone: "danger" as const } : {})}
    >
      <EventHeader
        author={comment.author}
        verb={approved ? "approved" : changes ? "requested changes" : "commented"}
        date={comment.createdAt}
        nowMs={props.nowMs}
      />
      {comment.path ? (
        <Text fontSize={11} color={theme.secondary} numberOfLines={2}>
          {comment.path}
        </Text>
      ) : null}
      {comment.body.trim() === "" ? null : (
        <View
          layout={{ padding: 12, gap: 8, overflow: "hidden" }}
          style={{ background: theme.groupedCard, cornerRadius: 16 }}
        >
          <View layout={long && !expanded ? { maxHeight: 240, overflow: "hidden" } : {}}>
            <Markdown text={long && !expanded ? collapsedMarkdown(comment.body) : comment.body} />
          </View>
          {long ? (
            <Pressable
              onPress={() => setExpanded(!expanded)}
              layout={{
                flexDirection: "row",
                justifyContent: "center",
                alignItems: "center",
                gap: 4,
                paddingTop: 8,
                paddingBottom: 4,
              }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {expanded ? "Show less" : "Show more"}
              </Text>
              <Icon
                name={expanded ? "chevron.up" : "chevron.down"}
                size={10}
                color={theme.foreground}
              />
            </Pressable>
          ) : null}
        </View>
      )}
      {props.footer}
    </TimelineEvent>
  );
}

function TimelineDiscussion(props: {
  readonly thread: PullRequestConversationThread;
  readonly params: PullRequestParams;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { thread } = props;
  const first = thread.comments[0];
  const count = thread.commentCount ?? thread.comments.length;
  return (
    <TimelineEvent icon="text.bubble" {...(thread.isResolved ? { tone: "success" as const } : {})}>
      <EventHeader
        author={first?.author ?? null}
        verb="started a discussion"
        date={first?.createdAt ?? ""}
        nowMs={props.nowMs}
      />
      <Pressable
        onPress={() =>
          navigation.push("PullRequestDiscussion", { ...props.params, discussionId: thread.id })
        }
        layout={{ padding: 12, gap: 8 }}
        style={{ background: theme.groupedCard, cornerRadius: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {thread.path === null ? (
            <Text fontSize={12} color={theme.foreground} layout={{ flex: 1 }}>
              Overview
            </Text>
          ) : (
            <>
              <Icon name="doc.text" size={14} color={theme.iconMuted} />
              <Text
                fontSize={12}

                color={theme.foreground}
                numberOfLines={2}
                layout={{ flex: 1 }}
              >
                {`${thread.path}${thread.line ? `:${thread.line}` : ""}`}
              </Text>
            </>
          )}
          <Icon name="chevron.right" size={12} color={theme.iconMuted} />
        </View>
        <Text fontSize={12} color={theme.secondary}>
          {`${thread.isResolved ? "Resolved" : "Unresolved"}${thread.isOutdated ? " · Outdated" : ""} · ${count} ${count === 1 ? "comment" : "comments"}`}
        </Text>
      </Pressable>
    </TimelineEvent>
  );
}

function TimelineCommit(props: { readonly commit: PullRequestCommit }) {
  const theme = useTheme();
  const { commit } = props;
  return (
    <TimelineEvent icon="smallcircle.filled.circle">
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Avatar actor={commit.authors?.[0] ?? null} size={22} />
        <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
          {commit.messageHeadline}
        </Text>
        <Text fontSize={11} color={theme.secondary}>
          {commit.oid.slice(0, 7)}
        </Text>
      </View>
    </TimelineEvent>
  );
}

/** One timeline row; comments get apps/mobile's footer with reactions and edit. */
export function ActivityEventRow(props: {
  readonly event: ActivityEvent;
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail | null;
  readonly permissions: PullRequestPermissions;
  readonly nowMs: number;
}) {
  const { event } = props;
  switch (event.kind) {
    case "comment":
      return (
        <TimelineComment
          comment={event.comment}
          nowMs={props.nowMs}
          footer={
            <CommentFooter
              params={props.params}
              pr={props.pr}
              comment={event.comment}
              permissions={props.permissions}
            />
          }
        />
      );
    case "discussion":
      return <TimelineDiscussion thread={event.thread} params={props.params} nowMs={props.nowMs} />;
    case "commit":
      return <TimelineCommit commit={event.commit} />;
  }
}

const KINDS = [
  { id: "all", title: "All activity" },
  { id: "comments", title: "Comments" },
  { id: "commits", title: "Commits" },
] as const;

/** apps/mobile's PullRequestActivityFilters: kind, bot and resolved visibility, and sort order. */
export function ActivityFilters(props: {
  readonly value: ActivityFilter;
  readonly hiddenCount: number;
  readonly onChange: (value: ActivityFilter) => void;
}) {
  const theme = useTheme();
  const { value } = props;
  const kind = KINDS.find((entry) => entry.id === value.kind)?.title ?? "";
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 16,
        paddingBottom: 16,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}>
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
          {kind}
        </Text>
        <Icon name="chevron.down" size={11} color={theme.iconMuted} />
        <MenuOverlay
          title={`Activity type, ${kind}`}
          items={KINDS.map((entry) => ({
            id: entry.id,
            title: entry.title,
            group: "Activity",
            on: entry.id === value.kind,
          }))}
          onSelect={(id) => {
            const picked = KINDS.find((entry) => entry.id === id);
            if (picked) props.onChange({ ...value, kind: picked.id });
          }}
        />
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44 }}>
          {props.hiddenCount > 0 ? (
            <Text fontSize={12} color={theme.secondary}>
              {`${props.hiddenCount} hidden`}
            </Text>
          ) : null}
          <Icon name="line.3.horizontal.decrease" size={18} color={theme.iconMuted} />
          <MenuOverlay
            title={`Filter activity, ${props.hiddenCount} hidden`}
            items={[
              { id: "bots", title: "Bot comments", group: "Show in activity", on: value.bots },
              {
                id: "resolved",
                title: "Resolved or dismissed",
                group: "Show in activity",
                on: value.resolved,
              },
            ]}
            onSelect={(id) => {
              if (id === "bots" || id === "resolved")
                props.onChange({ ...value, [id]: !value[id] });
            }}
          />
        </View>
        <Pressable
          onPress={() => props.onChange({ ...value, newestFirst: !value.newestFirst })}
          layout={{ flexDirection: "row", alignItems: "center", gap: 4, height: 44 }}
        >
          <Icon
            name={value.newestFirst ? "arrow.down" : "arrow.up"}
            size={18}
            color={theme.iconMuted}
          />
          <Text fontSize={12} color={theme.secondary}>
            {value.newestFirst ? "Newest" : "Oldest"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
