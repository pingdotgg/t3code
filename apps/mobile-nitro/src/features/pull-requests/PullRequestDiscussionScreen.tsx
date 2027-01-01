import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestCommentInFlight,
  pullRequestPagedReplies,
  withPagedReplies,
} from "@t3tools/client-runtime/state/pull-requests";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pullRequestConversationThreads,
  type PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { usePullRequestReviewDraft } from "../../state/pullRequestReviewDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { CommentComposer, ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { reviewThreadDiffFocus } from "@t3tools/client-runtime/review-guide-tour";
import { ForgeChangeRequest, ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { CommentFooter } from "./PullRequestTimeline.tsx";
import { Avatar, CommentTime, ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

type DiscussionRows = {
  block: { readonly node: ReactNode };
};

const discussionRenderers: ListRenderers<DiscussionRows> = {
  block: ({ item }) => item.data.node,
};

/** Reads the saved reply here, so typing does not redraw the discussion's rows. */
function ReplyComposer(props: {
  readonly params: DetailRoutes["PullRequestDiscussion"];
  readonly bottomInset: number;
  readonly onSend: (body: string) => Promise<string | null>;
}) {
  const m = useMessages();
  const { discussionId } = props.params;
  const store = usePullRequestReviewDraft(props.params, discussionId);
  const target = pullRequestTarget(props.params);
  const posting = useAtomValue(pullRequestCommentInFlight(target, discussionId));
  return (
    <CommentComposer
      locked={posting !== undefined}
      placeholder={m(msg("Reply…"))}
      bottomInset={props.bottomInset}
      savedDraft={store.draft.comment}
      draftError={store.error}
      onDraftChange={(comment) => store.update((draft) => ({ ...draft, comment }))}
      onSend={async (body) => {
        const failure = await props.onSend(body);
        if (failure === null) {
          store.update((draft) => (draft.comment === body ? { ...draft, comment: "" } : draft));
          void store.flush();
        }
        return failure;
      }}
    />
  );
}

/** apps/mobile's PullRequestDiscussionScreen: one review thread, its replies, and resolve. */
export function PullRequestDiscussionScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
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
  const lastPage = useRef<string | null>(null);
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
  const paged = cursor === null && Boolean(thread?.nextCommentsCursor);
  const readPage = async (threadId: string, from: string) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.threadComments,
      { ...target, input: { ...target.input, threadId, cursor: from } },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      lastPage.current = from;
      setExtra((comments) => [...comments, ...result.value.comments]);
      setCursor(result.value.nextCursor);
    }
    return commandError(result);
  };
  const more = () =>
    operation(async () => {
      if (!thread || !nextCursor) return null;
      return readPage(thread.id, nextCursor);
    });
  const reply = async (body: string) => {
    if (!thread || !permissions.canReply) return mNow(msg("You can't reply to this discussion."));
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.replyToThread,
      {
        ...target,
        input: {
          ...target.input,
          threadId: thread.id,
          body,
          loadedComments: paged ? loaded : undefined,
        },
      },
      { reportFailure: false },
    );
    const failure = commandError(result);
    if (failure === null) {
      setNotice(mNow(msg("Reply posted.")));
      refresh();
      // The refresh reads the first page only; without its own page, "Load more" returns.
      const from = lastPage.current;
      if (paged && from !== null)
        void readPage(thread.id, from).then((unread) => {
          if (unread !== null) setCursor(from);
        });
    }
    return failure;
  };

  const loaded = [
    ...new Map(
      [...extra, ...(thread?.comments ?? [])].map((comment) => [comment.id, comment]),
    ).values(),
  ].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const pagedReplies = useAtomValue(pullRequestPagedReplies(target, params.discussionId));
  const comments = nextCursor ? loaded : withPagedReplies(loaded, pagedReplies);
  const canReply = permissions.canReply && thread !== undefined;
  const loadError =
    activityResult._tag === "Failure" && activity === null
      ? formatQueryError(activityResult.cause)
      : null;
  const resolveLabel = thread?.isResolved
    ? m(msg({ context: "review thread" })`Unresolve`)
    : m(msg({ context: "review thread" })`Resolve`);

  const [rows] = useState(
    () =>
      new ListDataSource<DiscussionRows>({
        isContentEqualByType: { block: (left, right) => left.data.node === right.data.node },
      }),
  );

  const blocks: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (activity === null && loadError === null) {
    blocks.push({
      key: "loading",
      node: <ListMessage icon="ellipsis" title={m(msg("Loading discussion"))} />,
    });
  }
  if (thread) {
    blocks.push({
      key: "header",
      node: (
        <View layout={{ gap: 8, paddingBottom: 16 }}>
          {thread.path === null ? null : (
            <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
              {`${thread.path}${thread.line ? `:${thread.line}` : ""}`}
            </Text>
          )}
          <Text fontSize={12} color={theme.secondary}>
            {`${
              thread.isResolved
                ? m(msg({ context: "review thread state" })`Resolved`)
                : m(msg({ context: "review thread state" })`Unresolved`)
            }${thread.isOutdated ? ` · ${m(msg({ context: "review thread state" })`Outdated`)}` : ""}`}
          </Text>
          {thread.path === null ? null : (
            <PrimaryButton
              label={m(msg("View file diff"))}
              tone="secondary"
              enabled
              onPress={() =>
                navigation.push("PullRequestDiff", {
                  ...params,
                  path: thread.path ?? "",
                  focus: reviewThreadDiffFocus(thread),
                })
              }
            />
          )}
        </View>
      ),
    });
  } else if (activity !== null) {
    blocks.push({
      key: "missing",
      node: (
        <Text fontSize={15} color={theme.foreground}>
          {m(msg("This discussion is no longer available."))}
        </Text>
      ),
    });
  }
  for (const comment of comments) {
    blocks.push({
      key: comment.id,
      node: (
        <View layout={{ gap: 12, paddingTop: 16 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Avatar actor={comment.author} size={28} />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flex: 1 }}
            >
              {comment.author?.login ?? m(msg("Unknown author"))}
            </Text>
            <CommentTime comment={comment} color={theme.secondary} />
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
      ),
    });
  }
  if (nextCursor) {
    blocks.push({
      key: "more",
      node: (
        <TextButton label={m(msg("Load more replies"))} busy={busy} onPress={() => void more()} />
      ),
    });
  }
  blocks.push({
    key: "status",
    node: (
      <View layout={{ paddingTop: 16, gap: 8 }}>
        <ErrorText message={error ?? loadError} />
        {notice === null ? null : (
          <Text fontSize={14} color={theme.secondary}>
            {notice}
          </Text>
        )}
      </View>
    ),
  });

  // The native List owns its rows outside React, so each render hands it the current blocks.
  useEffect(() => {
    rows.replaceData(blocks.map(({ key, node }) => ({ type: "block", key, data: { node } })));
  });

  const list = (
    <List
      dataSource={rows}
      renderers={discussionRenderers}
      estimatedItemSize={100}
      contentPadding={{
        left: insets.left + 20,
        right: insets.right + 20,
        top: 20,
        // KeyboardInset covers the reply composer up to its top edge; leave apps/mobile's 16 pt gap.
        bottom: canReply ? 16 : 24,
      }}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    />
  );

  return (
    <ForgeChangeRequest changeRequest={pr}>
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
            {list}
            <ReplyComposer params={params} bottomInset={bottomInset} onSend={reply} />
          </KeyboardInset>
        ) : (
          list
        )}
      </View>
    </ForgeChangeRequest>
  );
}
