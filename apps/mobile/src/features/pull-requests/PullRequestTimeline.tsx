import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
} from "@t3tools/shared/pullRequestAnchor";
import { PullRequestEntryRow } from "./PullRequestEntryRow";
import { PullRequestBodyToggle } from "./PullRequestBodyToggle";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import IconGitCommit from "@tabler/icons-react-native/IconGitCommit";
import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestComment,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { StackActions, type NavigationProp } from "@react-navigation/native";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { parseMarkdownDocument } from "../../lib/markdownDocument";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { isGitLabApprovalWithdrawal } from "@t3tools/client-runtime/pull-request-activity-filter";
import { orderByTime } from "@t3tools/client-runtime/time-order";
import { RelativeTime } from "../../components/RelativeTime";
import { PullRequestAvatar } from "./PullRequestPresentation";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestCommentFooter } from "./PullRequestReactions";
import { collapsedTimelineCommentMarkdown } from "./PullRequestTimeline.logic";
import { pullRequestDescriptionContent } from "./pullRequestDescriptionContent";
import { discussionCommentCountLabel } from "./pullRequestDiffComments";
import { normalizedReviewState } from "./pullRequestStatus";
import type { PullRequestParams } from "./usePullRequestDiff";
import type { MessageResolver } from "../../i18n/messages";

function TimelineEvent(props: {
  icon: AppSymbolName | "commit";
  tone?: "success" | "danger";
  children: ReactNode;
}) {
  const { themeVariables: colors } = useAppearancePreferences();
  return (
    <PullRequestEntryRow
      leading={
        <>
          <View className="absolute top-0 bottom-0 w-px bg-border-subtle" />
          <View className="size-8 items-center justify-center rounded-full border border-border-subtle bg-grouped-card">
            {props.icon === "commit" ? (
              <View style={{ transform: [{ rotate: "90deg" }] }}>
                <IconGitCommit
                  size={17}
                  color={colors["--color-foreground-muted"] ?? "#838383"}
                  strokeWidth={1.8}
                />
              </View>
            ) : (
              <SymbolView
                name={props.icon}
                size={15}
                tintColorClassName={
                  props.tone === "success"
                    ? "accent-adaptive-emerald-600-400"
                    : props.tone === "danger"
                      ? "accent-danger-foreground"
                      : "accent-icon-muted"
                }
              />
            )}
          </View>
        </>
      }
    >
      <View className="gap-2 pt-1 pb-6">{props.children}</View>
    </PullRequestEntryRow>
  );
}

type CommentActions = {
  readonly provider: SourceControlProviderKind | undefined;
  readonly permissions: ComponentProps<typeof PullRequestCommentFooter>["permissions"];
  readonly onChanged: () => void;
  readonly onCollapse: (rowKey: string) => void;
};

function TimelineComment({
  rowKey,
  comment,
  params,
  actions,
}: {
  rowKey: string;
  comment: PullRequestComment;
  params: PullRequestParams;
  actions: CommentActions;
}) {
  const target = parsePullRequestAnchor(params.navigationUrl);
  const linked =
    target?.kind === "timeline" && pullRequestAnchorMatchesUrl(target.anchor, comment.url);
  const [expanded, setExpanded] = useState(linked);
  const gt = useGT();
  const messages = useMessages();
  const { themeVariables: colors } = useAppearancePreferences();
  const long = comment.body.length > 450 || comment.body.split("\n").length > 8;
  const content = useMemo(
    () => pullRequestDescriptionContent(parseMarkdownDocument(comment.body), [], messages),
    [comment.body, messages],
  );
  const preview = content.preview;
  const hasBody = Boolean(preview.trim() || content.attachments.length);
  const collapsed = hasBody && long && !expanded;
  const toggle =
    hasBody && long ? (
      <PullRequestBodyToggle
        expanded={expanded}
        fadeColor={colors["--color-grouped-card"]}
        onPress={() => {
          if (expanded) actions.onCollapse(rowKey);
          setExpanded(!expanded);
        }}
      />
    ) : null;
  const state = normalizedReviewState(comment.reviewState);
  const approved = state === "APPROVED";
  const historical = comment.approvalConfirmed === false;
  const changes = state === "CHANGES_REQUESTED";
  return (
    <TimelineEvent
      icon={approved ? "checkmark" : changes ? "doc.text" : "text.bubble"}
      tone={approved && !historical ? "success" : changes ? "danger" : undefined}
    >
      <View accessible accessibilityRole="header" className="flex-row items-center gap-2">
        <PullRequestAvatar actor={comment.author} size={22} />
        <View className="min-w-0 flex-1">
          <Text className="text-sm">
            {historical ? (
              <T>
                <Text className="font-t3-medium">
                  <Var>{comment.author?.login ?? gt`Unknown author`}</Var>
                </Text>
                <Text className="text-foreground-muted"> previously approved</Text>
              </T>
            ) : approved ? (
              <T>
                <Text className="font-t3-medium">
                  <Var>{comment.author?.login ?? gt`Unknown author`}</Var>
                </Text>
                <Text className="text-foreground-muted"> approved</Text>
              </T>
            ) : isGitLabApprovalWithdrawal(comment, actions.provider) ? (
              <T>
                <Text className="font-t3-medium">
                  <Var>{comment.author?.login ?? gt`Unknown author`}</Var>
                </Text>
                <Text className="text-foreground-muted"> withdrew approval</Text>
              </T>
            ) : changes ? (
              <T>
                <Text className="font-t3-medium">
                  <Var>{comment.author?.login ?? gt`Unknown author`}</Var>
                </Text>
                <Text className="text-foreground-muted"> requested changes</Text>
              </T>
            ) : (
              <T>
                <Text className="font-t3-medium">
                  <Var>{comment.author?.login ?? gt`Unknown author`}</Var>
                </Text>
                <Text className="text-foreground-muted"> commented</Text>
              </T>
            )}
          </Text>
        </View>
        <Text className="text-2xs text-foreground-tertiary">
          <RelativeTime timestamp={comment.createdAt} />
        </Text>
      </View>
      {comment.path ? (
        <Text className="font-mono text-2xs text-foreground-muted" numberOfLines={2}>
          {comment.path}
        </Text>
      ) : null}
      {hasBody ? (
        <View
          className={
            linked
              ? "gap-2 overflow-hidden rounded-2xl border border-primary bg-primary/10 p-3"
              : "gap-2 overflow-hidden rounded-2xl bg-grouped-card p-3"
          }
        >
          <View style={collapsed ? { maxHeight: 240, overflow: "hidden" } : undefined}>
            <PullRequestMarkdown
              markdown={collapsed ? collapsedTimelineCommentMarkdown(comment.body) : comment.body}
              imageGroupMarkdown={comment.body}
            />
          </View>
          {collapsed ? toggle : null}
        </View>
      ) : null}
      <PullRequestCommentFooter
        collapsed={collapsed}
        params={params}
        comment={comment}
        permissions={actions.permissions}
        onChanged={actions.onChanged}
      />
      {expanded ? toggle : null}
    </TimelineEvent>
  );
}

export function pullRequestTimelineRows(
  activity: PullRequestActivity,
  params: PullRequestParams,
  navigation: Pick<NavigationProp<ReactNavigation.RootParamList>, "navigate" | "dispatch">,
  actions: CommentActions,
  newestFirst: boolean,
  resolve: MessageResolver,
) {
  const linkTarget = parsePullRequestAnchor(params.navigationUrl);
  const threads = pullRequestConversationThreads(activity);
  const discussionIds = new Set(
    threads.flatMap((thread) => thread.comments.map((comment) => comment.id)),
  );
  const unordered = [
    ...activity.comments
      .filter((comment) => !discussionIds.has(comment.id))
      .map((comment) => ({
        key: `comment:${comment.id}`,
        date: comment.createdAt,
        content: (
          <TimelineComment
            key={
              linkTarget?.kind === "timeline" &&
              pullRequestAnchorMatchesUrl(linkTarget.anchor, comment.url)
                ? `${comment.id}:${params.navigationId ?? params.navigationUrl}`
                : comment.id
            }
            rowKey={`comment:${comment.id}`}
            comment={comment}
            params={params}
            actions={actions}
          />
        ),
      })),
    ...threads.map((thread) => ({
      key: `discussion:${thread.id}`,
      date: thread.comments[0]?.createdAt ?? "",
      content: (
        <TimelineEvent icon="text.bubble" tone={thread.isResolved ? "success" : undefined}>
          <View accessible accessibilityRole="header" className="flex-row items-center gap-2">
            <PullRequestAvatar actor={thread.comments[0]?.author ?? null} size={22} />
            <Text className="flex-1 text-sm">
              <T>
                <Text className="font-t3-medium">
                  <Var>{thread.comments[0]?.author?.login ?? resolve(msg("Unknown author"))}</Var>
                </Text>
                <Text className="text-foreground-muted"> started a discussion</Text>
              </T>
            </Text>
            {thread.comments[0] ? (
              <Text className="text-2xs text-foreground-tertiary">
                <RelativeTime timestamp={thread.comments[0].createdAt} />
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              thread.path === null
                ? thread.isResolved
                  ? resolve(msg("Open resolved discussion in the overview"))
                  : resolve(msg("Open unresolved discussion in the overview"))
                : thread.isResolved
                  ? resolve(msg`Open resolved discussion in ${{ path: thread.path }}`)
                  : resolve(msg`Open unresolved discussion in ${{ path: thread.path }}`)
            }
            onPress={() =>
              navigation.navigate("PullRequestDiscussion", { ...params, discussionId: thread.id })
            }
            className="gap-2 rounded-2xl bg-grouped-card p-3 active:opacity-70"
          >
            <View className="flex-row items-center gap-2">
              {thread.path === null ? (
                <Text className="flex-1 text-xs">
                  <T>Overview</T>
                </Text>
              ) : (
                <>
                  <SymbolView name="doc.text" size={14} tintColorClassName="accent-icon-muted" />
                  <Text className="flex-1 font-mono text-xs" numberOfLines={2}>
                    {thread.path}
                    {thread.line ? `:${thread.line}` : ""}
                  </Text>
                </>
              )}
              <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
            </View>
            <Text className="text-xs text-foreground-muted">
              {thread.isResolved
                ? resolve(msg({ context: "review thread state" })`Resolved`)
                : resolve(msg({ context: "review thread state" })`Unresolved`)}
              {thread.isOutdated
                ? ` · ${resolve(msg({ context: "review thread state" })`Outdated`)}`
                : ""}{" "}
              ·{" "}
              {discussionCommentCountLabel(thread.commentCount ?? thread.comments.length, resolve)}
            </Text>
          </Pressable>
        </TimelineEvent>
      ),
    })),
    ...activity.commits.map((commit) => ({
      key: `commit:${commit.oid}`,
      date: commit.committedDate,
      content: (
        <TimelineEvent icon="commit">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={resolve(
              msg`View commit ${{ sha: commit.oid.slice(0, 7) }}, ${{ headline: commit.messageHeadline }}`,
            )}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("PullRequestFile", { ...params, commit: commit.oid, path: "" }),
              )
            }
            className="flex-row items-center gap-2 active:opacity-70"
          >
            <PullRequestAvatar actor={commit.authors?.[0] ?? null} size={22} />
            <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
              {commit.messageHeadline}
            </Text>
            <Text className="font-mono text-2xs text-foreground-muted">
              {commit.oid.slice(0, 7)}
            </Text>
          </Pressable>
        </TimelineEvent>
      ),
    })),
  ];
  const events = orderByTime(unordered, (event) => event.date, newestFirst);
  if (activity.commentsTruncated || activity.reviewThreadsTruncated)
    events.push({
      key: "truncated",
      date: "",
      content: (
        <Text className="py-3 text-xs text-foreground-muted">
          <T>More activity is available on the provider.</T>
        </Text>
      ),
    });
  return events;
}
