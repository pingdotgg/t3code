import type { ActivityFilter } from "@t3tools/client-runtime/pull-request-activity-filter";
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
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ReactionPills } from "../forge/ReactionPills.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import type { ActivityEvent } from "./pullRequestTimeline.ts";
import { Avatar } from "./PullRequestUI.tsx";

const normalizedReviewState = (state: string | null) => state?.toUpperCase().replaceAll("-", "_");

/** apps/mobile's PullRequestReactions / comment reactions: the shared pills, sent to this host. */
export function PullRequestReactionPills(props: {
  readonly params: PullRequestParams;
  /** The comment reacted to; absent, the pull request itself. */
  readonly subjectId?: string;
  readonly reactions: ReadonlyArray<PullRequestReaction>;
  readonly canReact: boolean;
}) {
  const target = pullRequestTarget(props.params);
  const onReact = async (content: PullRequestReactionContent, reacted: boolean) => {
    const result = await runAtomCommand(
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
    );
    if (result._tag === "Failure") return false;
    appAtomRegistry.refresh(pullRequests.activity(target));
    return true;
  };
  return <ReactionPills reactions={props.reactions} canReact={props.canReact} onReact={onReact} />;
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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { comment } = props;
  const reactions = comment.reactions ?? [];
  const editableKind = comment.kind === "review" ? null : comment.kind;
  const canEdit = editableKind !== null && props.permissions.canEditComment(comment);
  const canReact = props.permissions.canReactComment(comment);
  if (reactions.length === 0 && !canReact && !canEdit) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      <PullRequestReactionPills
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
            {m(msg("Edit", { $context: "verb, edit a comment" }))}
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
  const m = useMessages();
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
          {props.author?.login ?? m(msg("Unknown author"))}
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
  const m = useMessages();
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
        verb={
          approved
            ? m(msg("approved", { $context: "timeline event, follows the author's name" }))
            : changes
              ? m(
                  msg("requested changes", {
                    $context: "timeline event, follows the author's name",
                  }),
                )
              : m(msg("commented", { $context: "timeline event, follows the author's name" }))
        }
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
          <View
            layout={
              long && !expanded
                ? { maxHeight: 240, overflow: "hidden" }
                : { maxHeight: undefined, overflow: "visible" }
            }
          >
            <ForgeMarkdown
              text={long && !expanded ? collapsedMarkdown(comment.body) : comment.body}
            />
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
                {expanded ? m(msg("Show less")) : m(msg("Show more"))}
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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { thread } = props;
  const first = thread.comments[0];
  const count = thread.commentCount ?? thread.comments.length;
  return (
    <TimelineEvent icon="text.bubble" {...(thread.isResolved ? { tone: "success" as const } : {})}>
      <EventHeader
        author={first?.author ?? null}
        verb={m(
          msg("started a discussion", { $context: "timeline event, follows the author's name" }),
        )}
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
              {m(msg("Overview"))}
            </Text>
          ) : (
            <>
              <Icon name={fileIconName(thread.path)} size={14} color={theme.iconMuted} />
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
          {[
            thread.isResolved
              ? m(msg("Resolved", { $context: "review thread state" }))
              : m(msg("Unresolved", { $context: "review thread state" })),
            thread.isOutdated ? m(msg("Outdated", { $context: "review thread state" })) : null,
            m(msg("{count, plural, one {{count} comment} other {{count} comments}}", { count })),
          ]
            .filter(Boolean)
            .join(" · ")}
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
  { id: "all", title: msg("All activity") },
  { id: "comments", title: msg("Comments", { $context: "activity filter" }) },
  { id: "commits", title: msg("Commits", { $context: "activity filter" }) },
] as const;

/** apps/mobile's PullRequestActivityFilters: kind, bot and resolved visibility, and sort order. */
export function ActivityFilters(props: {
  readonly value: ActivityFilter;
  readonly hiddenCount: number;
  readonly onChange: (value: ActivityFilter) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { value } = props;
  const kindTitle = KINDS.find((entry) => entry.id === value.kind)?.title;
  const kind = kindTitle === undefined ? "" : m(kindTitle);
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
          accessibilityTitle={m(msg("Activity type, {kind}", { kind }))}
          items={KINDS.map((entry) => ({
            id: entry.id,
            title: m(entry.title),
            group: m(msg("Activity")),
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
              {m(
                msg("{count, plural, one {{count} hidden} other {{count} hidden}}", {
                  count: props.hiddenCount,
                }),
              )}
            </Text>
          ) : null}
          <Icon name="line.3.horizontal.decrease" size={18} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={m(
              msg(
                "{count, plural, one {Filter activity, {count} hidden} other {Filter activity, {count} hidden}}",
                { count: props.hiddenCount },
              ),
            )}
            items={[
              {
                id: "bots",
                title: m(msg("Bot comments")),
                group: m(msg("Show in activity")),
                on: value.bots,
              },
              {
                id: "resolved",
                title: m(msg("Resolved or dismissed")),
                group: m(msg("Show in activity")),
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
            {value.newestFirst
              ? m(msg("Newest", { $context: "sort order" }))
              : m(msg("Oldest", { $context: "sort order" }))}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
