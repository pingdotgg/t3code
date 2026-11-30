import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { pullRequestConversationThreads, type PullRequestThreadComment } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { CommentComposer, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { relativeTime } from "../home/threadRowStatus.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { CommentFooter } from "./PullRequestTimeline.tsx";
import { Avatar, ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

/** apps/mobile's PullRequestDiscussionScreen: one review thread, its replies, and resolve. */
export function PullRequestDiscussionScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestDiscussion"];
  const target = pullRequestTarget(params);
  const activityResult = useAtomValue(pullRequests.activity(target));
  const activity = AsyncResult.getOrElse(activityResult, () => null);
  const pr = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const thread =
    activity === null
      ? undefined
      : pullRequestConversationThreads(activity).find(
          (candidate) => candidate.id === params.discussionId,
        );
  const [extra, setExtra] = useState<ReadonlyArray<PullRequestThreadComment>>([]);
  const [cursor, setCursor] = useState<string | null | undefined>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = () => appAtomRegistry.refresh(pullRequests.activity(target));

  const operation = async (run: () => Promise<string | null>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const failure = await run();
    pending.current = false;
    setBusy(false);
    setError(failure);
  };
  const toggleResolved = () =>
    operation(async () => {
      if (!thread || !permissions.canResolve) return null;
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.setThreadResolution,
        {
          ...target,
          input: { ...target.input, threadId: thread.id, resolved: !thread.isResolved },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") refresh();
      return commandError(result);
    });
  const nextCursor = cursor === undefined ? thread?.nextCommentsCursor : cursor;
  const more = () =>
    operation(async () => {
      if (!thread || !nextCursor) return null;
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.threadComments,
        { ...target, input: { ...target.input, threadId: thread.id, cursor: nextCursor } },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        setExtra((comments) => [...comments, ...result.value.comments]);
        setCursor(result.value.nextCursor);
      }
      return commandError(result);
    });
  const reply = async (body: string) => {
    if (!thread || !permissions.canReply) return mNow(msg("You can't reply to this discussion."));
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.replyToThread,
      { ...target, input: { ...target.input, threadId: thread.id, body } },
      { reportFailure: false },
    );
    const failure = commandError(result);
    if (failure === null) {
      setNotice(mNow(msg("Reply posted.")));
      refresh();
    }
    return failure;
  };

  const comments = [
    ...new Map(
      [...extra, ...(thread?.comments ?? [])].map((comment) => [comment.id, comment]),
    ).values(),
  ].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const canReply = permissions.canReply && thread !== undefined;
  const [nowMs] = useState(() => Date.now());
  const loadError =
    activityResult._tag === "Failure" && activity === null
      ? formatQueryError(activityResult.cause)
      : null;
  const resolveLabel = thread?.isResolved
    ? m(msg("Unresolve", { $context: "review thread" }))
    : m(msg("Resolve", { $context: "review thread" }));

  const page = (
    <ScrollPage
      gap={0}
      paddingTop={20}
      paddingBottom={canReply ? 96 : 24}
      paddingHorizontal={20}
      background={theme.screen}
    >
      {activity === null && loadError === null ? (
        <ListMessage key="loading" icon="ellipsis" title={m(msg("Loading discussion"))} />
      ) : null}
      {thread ? (
        <View key="header" layout={{ gap: 8, paddingBottom: 16 }}>
          {thread.path === null ? null : (
            <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
              {`${thread.path}${thread.line ? `:${thread.line}` : ""}`}
            </Text>
          )}
          <Text fontSize={12} color={theme.secondary}>
            {`${
              thread.isResolved
                ? m(msg("Resolved", { $context: "review thread state" }))
                : m(msg("Unresolved", { $context: "review thread state" }))
            }${thread.isOutdated ? ` · ${m(msg("Outdated", { $context: "review thread state" }))}` : ""}`}
          </Text>
          {thread.path === null ? null : (
            <PrimaryButton
              label={m(msg("View file diff"))}
              enabled
              onPress={() =>
                navigation.push("PullRequestDiff", { ...params, path: thread.path ?? "" })
              }
            />
          )}
        </View>
      ) : activity !== null ? (
        <Text key="missing" fontSize={15} color={theme.foreground}>
          {m(msg("This discussion is no longer available."))}
        </Text>
      ) : null}
      {comments.map((comment) => (
        <View key={comment.id} layout={{ gap: 12, paddingTop: 16 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Avatar actor={comment.author} size={28} />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              layout={{ flex: 1 }}
            >
              {comment.author?.login ?? m(msg("Unknown author"))}
            </Text>
            <Text fontSize={11} color={theme.secondary}>
              {relativeTime(comment.createdAt, nowMs)}
            </Text>
          </View>
          <ForgeMarkdown text={comment.body} />
          <CommentFooter
            params={params}
            pr={pr}
            comment={{ ...comment, kind: "review-comment" }}
            permissions={permissions}
          />
          <View layout={{ height: 1, marginTop: 4 }} style={{ background: theme.separator }} />
        </View>
      ))}
      {nextCursor ? (
        <TextButton
          key="more"
          label={m(msg("Load more replies"))}
          busy={busy}
          onPress={() => void more()}
        />
      ) : null}
      <View key="status" layout={{ paddingTop: 16, gap: 8 }}>
        <ErrorText message={error ?? loadError} />
        {notice === null ? null : (
          <Text fontSize={14} color={theme.secondary}>
            {notice}
          </Text>
        )}
      </View>
    </ScrollPage>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Discussion")), subtitle: `#${params.number}` }}
        {...(permissions.canResolve && thread
          ? {
              actions: {
                items: [
                  {
                    id: "resolve",
                    title: resolveLabel,
                    systemImage: thread.isResolved ? "arrow.uturn.backward" : "checkmark",
                  },
                ],
                onSelect: () => {
                  if (!busy) void toggleResolved();
                },
              },
            }
          : {})}
      />
      {canReply ? (
        // Native keyboard avoidance: the composer (last child) rides the keyboard.
        <KeyboardInset layout={{ flex: 1 }}>
          {page}
          <CommentComposer placeholder={m(msg("Reply…"))} onSend={reply} />
        </KeyboardInset>
      ) : (
        page
      )}
    </View>
  );
}
