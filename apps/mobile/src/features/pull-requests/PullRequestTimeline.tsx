import { useUiTranslation } from "../../lib/useUiTranslation";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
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
} from "@t3tools/contracts";
import { StackActions, type NavigationProp } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { parseMarkdownDocument } from "../../lib/markdownDocument";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { byTimestamp } from "../../lib/time";
import { RelativeTime } from "../../components/RelativeTime";
import { PullRequestAvatar } from "./PullRequestPresentation";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import { PullRequestCommentFooter } from "./PullRequestReactions";
import { collapsedTimelineCommentMarkdown } from "./PullRequestTimeline.logic";
import { pullRequestDescriptionContent } from "./pullRequestDescriptionContent";
import { discussionCommentCountLabel } from "./pullRequestDiffComments";
import { normalizedReviewState } from "./pullRequestStatus";
import type { PullRequestParams } from "./usePullRequestDiff";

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
  readonly permissions: ComponentProps<typeof PullRequestCommentFooter>["permissions"];
  readonly onChanged: () => void;
};

function TimelineComment({
  comment,
  params,
  actions,
}: {
  comment: PullRequestComment;
  params: PullRequestParams;
  actions: CommentActions;
}) {
  const target = parsePullRequestAnchor(params.navigationUrl);
  const t = useUiTranslation();
  const linked =
    target?.kind === "timeline" && pullRequestAnchorMatchesUrl(target.anchor, comment.url);
  const [expanded, setExpanded] = useState(linked);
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
        onPress={() => setExpanded(!expanded)}
      />
    ) : null;
  const state = normalizedReviewState(comment.reviewState);
  const approved = state === "APPROVED";
  const changes = state === "CHANGES_REQUESTED";
  return (
    <TimelineEvent
      icon={approved ? "checkmark" : changes ? "doc.text" : "text.bubble"}
      tone={approved ? "success" : changes ? "danger" : undefined}
    >
      <View accessible accessibilityRole="header" className="flex-row items-center gap-2">
        <PullRequestAvatar actor={comment.author} size={22} />
        <View className="min-w-0 flex-1">
          <Text className="text-sm">
            <Text className="font-t3-medium">{comment.author?.login ?? t("Unknown author")}</Text>
            <Text className="text-foreground-muted">
              {approved ? t(" approved") : changes ? t(" requested changes") : t(" commented")}
            </Text>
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
  t: UiTranslator = translateUi.bind(null, "en"),
) {
  const linkTarget = parsePullRequestAnchor(params.navigationUrl);
  const threads = pullRequestConversationThreads(activity);
  const discussionIds = new Set(
    threads.flatMap((thread) => thread.comments.map((comment) => comment.id)),
  );
  const events = [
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
              <Text className="font-t3-medium">
                {thread.comments[0]?.author?.login ?? t("Unknown author")}
              </Text>
              <Text className="text-foreground-muted">{t(" started a discussion")}</Text>
            </Text>
            {thread.comments[0] ? (
              <Text className="text-2xs text-foreground-tertiary">
                <RelativeTime timestamp={thread.comments[0].createdAt} />
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(
              thread.isResolved
                ? "Open resolved discussion in {path}"
                : "Open unresolved discussion in {path}",
              { path: thread.path ?? t("Overview") },
            )}
            onPress={() =>
              navigation.navigate("PullRequestDiscussion", { ...params, discussionId: thread.id })
            }
            className="gap-2 rounded-2xl bg-grouped-card p-3 active:opacity-70"
          >
            <View className="flex-row items-center gap-2">
              {thread.path === null ? (
                <Text className="flex-1 text-xs">{t("Overview")}</Text>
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
              {t(thread.isResolved ? "Resolved" : "Unresolved")}
              {thread.isOutdated ? ` · ${t("Outdated")}` : ""} ·{" "}
              {discussionCommentCountLabel(thread.commentCount ?? thread.comments.length, t)}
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
            accessibilityLabel={t("View commit {sha}, {title}", {
              sha: commit.oid.slice(0, 7),
              title: commit.messageHeadline,
            })}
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
  ].sort(byTimestamp(newestFirst));
  if (activity.commentsTruncated || activity.reviewThreadsTruncated)
    events.push({
      key: "truncated",
      date: "",
      content: (
        <Text className="py-3 text-xs text-foreground-muted">
          {t("More activity is available on the provider.")}
        </Text>
      ),
    });
  return events;
}
