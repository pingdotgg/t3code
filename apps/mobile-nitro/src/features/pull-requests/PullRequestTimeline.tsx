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
import { memo, type ReactNode } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { msg, plural, part } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ReactionPills } from "../forge/ReactionPills.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import type { ActivityEvent } from "./pullRequestTimeline.ts";
import { Avatar } from "./PullRequestUI.tsx";

const normalizedReviewState = (state: string | null) => state?.toUpperCase().replaceAll("-", "_");

function hasMoreLines(text: string, limit: number): boolean {
  let count = 0;
  let idx = -1;
  while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

const TIMELINE_EVENT_LAYOUT = {
  flexDirection: "row" as const,
  gap: 12,
  paddingLeft: 16,
  paddingRight: 16,
};
const TIMELINE_RAIL_COL_LAYOUT = { width: 32, alignItems: "center" as const };
const TIMELINE_RAIL_LINE_LAYOUT = {
  position: "absolute" as const,
  top: 0,
  bottom: 0,
  width: 1,
};
const TIMELINE_RAIL_BADGE_LAYOUT = {
  width: 32,
  height: 32,
  justifyContent: "center" as const,
  alignItems: "center" as const,
  borderWidth: 1,
};
const TIMELINE_BODY_COL_LAYOUT = { flex: 1, gap: 8, paddingTop: 4, paddingBottom: 24 };
const EVENT_HEADER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
};
const EVENT_HEADER_TEXT_LAYOUT = { flex: 1, flexDirection: "row" as const, gap: 4 };
const FLEX_SHRINK_1 = { flexShrink: 1 } as const;
const FLEX_1 = { flex: 1 } as const;
const COMMENT_CARD_LAYOUT = { padding: 12, gap: 8 } as const;
const COMMENT_COLLAPSED_LAYOUT = { maxHeight: 240, overflow: "hidden" as const };
const COMMENT_EXPANDED_LAYOUT = { maxHeight: undefined, overflow: "visible" as const };
const SHOW_MORE_LAYOUT = {
  flexDirection: "row" as const,
  justifyContent: "center" as const,
  alignItems: "center" as const,
  gap: 4,
  paddingTop: 8,
  paddingBottom: 4,
};
const DISCUSSION_CARD_LAYOUT = { padding: 12, gap: 8 } as const;
const DISCUSSION_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
};
const COMMIT_ROW_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 };
const FOOTER_LAYOUT = {
  flexDirection: "row" as const,
  flexWrap: "wrap" as const,
  alignItems: "center" as const,
  gap: 6,
};
const EDIT_BUTTON_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  height: 30,
  paddingLeft: 10,
  paddingRight: 4,
};

type TimelineThemeStyles = {
  readonly railLine: { readonly background: string };
  readonly railBadge: {
    readonly background: string;
    readonly cornerRadius: number;
    readonly borderColor: string;
  };
  readonly card: {
    readonly background: Theme["groupedCardGradient"];
    readonly cornerRadius: number;
  };
};

const timelineStyleCache = new WeakMap<Theme, TimelineThemeStyles>();
function timelineStyles(theme: Theme): TimelineThemeStyles {
  let cached = timelineStyleCache.get(theme);
  if (cached === undefined) {
    cached = {
      railLine: { background: theme.separator },
      railBadge: {
        background: theme.groupedCard,
        cornerRadius: 16,
        borderColor: theme.separator,
      },
      card: { background: theme.groupedCardGradient, cornerRadius: 10 },
    };
    timelineStyleCache.set(theme, cached);
  }
  return cached;
}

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
    <View layout={FOOTER_LAYOUT}>
      <PullRequestReactionPills
        params={props.params}
        subjectId={comment.id}
        reactions={reactions}
        canReact={canReact}
      />
      {canEdit && editableKind !== null ? <View layout={FLEX_1} /> : null}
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
          layout={EDIT_BUTTON_LAYOUT}
        >
          <Icon name="pencil" size={13} color={theme.iconMuted} />
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {m(msg({ context: "verb, edit a comment" })`Edit`)}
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
  const styles = timelineStyles(theme);
  return (
    <View layout={TIMELINE_EVENT_LAYOUT}>
      <View layout={TIMELINE_RAIL_COL_LAYOUT}>
        <View layout={TIMELINE_RAIL_LINE_LAYOUT} style={styles.railLine} />
        <View layout={TIMELINE_RAIL_BADGE_LAYOUT} style={styles.railBadge}>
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
      <View layout={TIMELINE_BODY_COL_LAYOUT}>{props.children}</View>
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
    <View layout={EVENT_HEADER_LAYOUT}>
      <Avatar actor={props.author} size={22} />
      <View layout={EVENT_HEADER_TEXT_LAYOUT}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={FLEX_SHRINK_1}
        >
          {props.author?.login ?? m(msg("Unknown author"))}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={1} iosRenderer="label">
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

export function commentPreviewMarkdown(body: string): string {
  const long = body.length > 450 || hasMoreLines(body, 8);
  if (!long) return body;
  return body.slice(
    0,
    splitsSurrogatePair(body, COLLAPSED_LENGTH) ? COLLAPSED_LENGTH - 1 : COLLAPSED_LENGTH,
  );
}

const TimelineComment = memo(function TimelineComment(props: {
  readonly comment: PullRequestComment;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly footer: ReactNode;
}) {
  const theme = useTheme();
  const m = useMessages();
  const styles = timelineStyles(theme);
  const { comment, expanded } = props;
  const long = comment.body.length > 450 || hasMoreLines(comment.body, 8);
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
            ? m(msg({ context: "timeline event, follows the author's name" })`approved`)
            : changes
              ? m(msg({ context: "timeline event, follows the author's name" })`requested changes`)
              : m(msg({ context: "timeline event, follows the author's name" })`commented`)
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
        <View layout={COMMENT_CARD_LAYOUT} style={styles.card}>
          <View layout={long && !expanded ? COMMENT_COLLAPSED_LAYOUT : COMMENT_EXPANDED_LAYOUT}>
            <ForgeMarkdown
              text={long && !expanded ? commentPreviewMarkdown(comment.body) : comment.body}
            />
          </View>
          {long ? (
            <Pressable onPress={props.onToggleExpanded} layout={SHOW_MORE_LAYOUT}>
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
});

export const TimelineDiscussionRow = memo(function TimelineDiscussionRow(props: {
  readonly thread: PullRequestConversationThread;
  readonly params: PullRequestParams;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const styles = timelineStyles(theme);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { thread } = props;
  const first = thread.comments[0];
  const count = thread.commentCount ?? thread.comments.length;
  return (
    <TimelineEvent icon="text.bubble" {...(thread.isResolved ? { tone: "success" as const } : {})}>
      <EventHeader
        author={first?.author ?? null}
        verb={m(
          msg({ context: "timeline event, follows the author's name" })`started a discussion`,
        )}
        date={first?.createdAt ?? ""}
        nowMs={props.nowMs}
      />
      <Pressable
        onPress={() =>
          navigation.push("PullRequestDiscussion", { ...props.params, discussionId: thread.id })
        }
        layout={DISCUSSION_CARD_LAYOUT}
        style={styles.card}
      >
        <View layout={DISCUSSION_ROW_LAYOUT}>
          {thread.path === null ? (
            <Text fontSize={12} color={theme.foreground} layout={FLEX_1}>
              {m(msg("Overview"))}
            </Text>
          ) : (
            <>
              <Icon name={fileIconName(thread.path)} size={14} color={theme.iconMuted} />
              <Text fontSize={12} color={theme.foreground} numberOfLines={2} layout={FLEX_1}>
                {`${thread.path}${thread.line ? `:${thread.line}` : ""}`}
              </Text>
            </>
          )}
          <Icon name="chevron.right" size={12} color={theme.iconMuted} />
        </View>
        <Text fontSize={12} color={theme.secondary}>
          {[
            thread.isResolved
              ? m(msg({ context: "review thread state" })`Resolved`)
              : m(msg({ context: "review thread state" })`Unresolved`),
            thread.isOutdated ? m(msg({ context: "review thread state" })`Outdated`) : null,
            m(
              msg`${plural({ count }, { one: part`${{ count }} comment`, other: part`${{ count }} comments` })}`,
            ),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </Pressable>
    </TimelineEvent>
  );
});

export const TimelineCommitRow = memo(function TimelineCommitRow(props: {
  readonly commit: PullRequestCommit;
}) {
  const theme = useTheme();
  const { commit } = props;
  return (
    <TimelineEvent icon="smallcircle.filled.circle">
      <View layout={COMMIT_ROW_LAYOUT}>
        <Avatar actor={commit.authors?.[0] ?? null} size={22} />
        <Text
          fontSize={14}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={FLEX_1}
        >
          {commit.messageHeadline}
        </Text>
        <Text fontSize={11} color={theme.secondary}>
          {commit.oid.slice(0, 7)}
        </Text>
      </View>
    </TimelineEvent>
  );
});

export const TimelineCommentRow = memo(function TimelineCommentRow(props: {
  readonly comment: PullRequestComment;
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail | null;
  readonly permissions: PullRequestPermissions;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  return (
    <TimelineComment
      comment={props.comment}
      nowMs={props.nowMs}
      expanded={props.expanded}
      onToggleExpanded={props.onToggleExpanded}
      footer={
        <CommentFooter
          params={props.params}
          pr={props.pr}
          comment={props.comment}
          permissions={props.permissions}
        />
      }
    />
  );
});

/** One timeline row; comments get apps/mobile's footer with reactions and edit. */
export function ActivityEventRow(props: {
  readonly event: ActivityEvent;
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail | null;
  readonly permissions: PullRequestPermissions;
  readonly nowMs: number;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  const { event } = props;
  switch (event.kind) {
    case "comment":
      return (
        <TimelineCommentRow
          comment={event.comment}
          params={props.params}
          pr={props.pr}
          permissions={props.permissions}
          nowMs={props.nowMs}
          expanded={props.expanded}
          onToggleExpanded={props.onToggleExpanded}
        />
      );
    case "discussion":
      return (
        <TimelineDiscussionRow thread={event.thread} params={props.params} nowMs={props.nowMs} />
      );
    case "commit":
      return <TimelineCommitRow commit={event.commit} />;
  }
}

const KINDS = [
  { id: "all", title: msg("All activity") },
  { id: "comments", title: msg({ context: "activity filter" })`Comments` },
  { id: "commits", title: msg({ context: "activity filter" })`Commits` },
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
          accessibilityTitle={m(msg`Activity type, ${{ kind }}`)}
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
                msg`${plural({ count: props.hiddenCount }, { one: part`${{ count: props.hiddenCount }} hidden`, other: part`${{ count: props.hiddenCount }} hidden` })}`,
              )}
            </Text>
          ) : null}
          <Icon name="line.3.horizontal.decrease" size={18} color={theme.iconMuted} />
          <MenuOverlay
            accessibilityTitle={m(
              msg`${plural({ count: props.hiddenCount }, { one: part`Filter activity, ${{ count: props.hiddenCount }} hidden`, other: part`Filter activity, ${{ count: props.hiddenCount }} hidden` })}`,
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
              ? m(msg({ context: "sort order" })`Newest`)
              : m(msg({ context: "sort order" })`Oldest`)}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
