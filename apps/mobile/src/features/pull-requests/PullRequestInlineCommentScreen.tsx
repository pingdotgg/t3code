import { usePullRequestActivity } from "./usePullRequestDiff";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { PullRequestThreadCard } from "./PullRequestCommentCard";
import { Alert } from "react-native";
import { PullRequestCommentForm } from "./PullRequestCommentForm";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import type { PullRequestReviewPosition } from "@t3tools/contracts";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import { uuidv4 } from "../../lib/uuid";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { PullRequestSheetContent } from "./PullRequestSheetContent";
import { setReviewDraftBusy, usePullRequestReviewDraft } from "./usePullRequestReviewDraft";
import { pullRequestReviewKey } from "./pullRequestReviewDrafts";
import { reviewPositionLabel } from "./pullRequestDiffComments";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestPermissions } from "./usePullRequestPermissions";

import { useAtomCommand } from "../../state/use-atom-command";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { usePendingReviewCommentActions } from "./usePendingReviewCommentActions";
import { pendingCommentComposerContext, usePullRequestThreads } from "./usePullRequestThreads";
import {
  PullRequestPendingBadge,
  PullRequestPendingCommentActions,
} from "./PullRequestPendingComment";

export type InlineCommentParams = PullRequestParams & {
  readonly draftId?: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly position: PullRequestReviewPosition;
  /** The first line of a range comment, which ends at `position`. */
  readonly startPosition?: PullRequestReviewPosition;
  readonly headSha: string;
  readonly code: string;
};
export function PullRequestInlineCommentScreen({ route }: StaticScreenProps<InlineCommentParams>) {
  const params = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const store = usePullRequestReviewDraft(params);
  const ownerKey = pullRequestReviewKey(store.scope, store.scope.viewer);
  const [draftOwner, setDraftOwner] = useState<string | null>(null);
  if (draftOwner === null && store.ready) setDraftOwner(ownerKey);
  const accountChanged = draftOwner !== null && draftOwner !== ownerKey;
  // A retry after a failed write replaces the comment the first try added.
  const [commentId] = useState(() => params.draftId ?? uuidv4());
  const saved = store.comments.find((draft) => draft.id === commentId);
  const [editedBody, setBody] = useState<string | null>(null);
  const body = store.ready && !accountChanged ? (editedBody ?? saved?.body ?? "") : "";
  const pendingActions = usePendingReviewCommentActions(params);
  const updateComment = useAtomCommand(composerPullRequests.updateComment, {
    reportFailure: false,
  });
  const saveDraftComment = useAtomCommand(composerPullRequests.saveDraftComment, {
    reportFailure: false,
  });
  const activity = usePullRequestActivity(params);
  const pendingThread = saved?.hostedComment
    ? activity.data?.reviewThreads.find((thread) =>
        thread.comments.some((comment) => comment.id === saved.hostedComment?.commentId),
      )
    : undefined;
  const target = pullRequestTarget(params);
  const detail = useEnvironmentQuery(
    composerPullRequests.detail({ ...target, input: { ...target.input, allowStale: false } }),
  );
  const { refresh: refreshDetail } = detail;
  useFocusEffect(refreshDetail);
  const permissions = usePullRequestPermissions(params, detail.data);
  const stale = detail.data && detail.data.headSha !== params.headSha;
  const pending = useRef(false);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (
      pending.current ||
      uploading ||
      store.busy ||
      !store.isReady() ||
      accountChanged ||
      !body.trim() ||
      detail.isPending ||
      detail.error ||
      stale ||
      !permissions.canInlineComment
    )
      return;
    pending.current = true;
    setBusy(true);
    let locked = false;
    return await (async () => {
      let hostedComment = saved?.hostedComment;
      if (hostedComment && saved) {
        const moved =
          saved.headSha !== params.headSha ||
          saved.path !== params.path ||
          JSON.stringify(saved.position) !== JSON.stringify(params.position) ||
          JSON.stringify(saved.startPosition) !== JSON.stringify(params.startPosition);
        if (moved) {
          if (!(await pendingActions.discard(saved))) return;
          hostedComment = undefined;
        }
      }
      if (!setReviewDraftBusy(store.scope, true))
        throw new Error(gt("Wait for the pending comment to finish saving."));
      locked = true;
      if (hostedComment && saved && body !== saved.body) {
        const result = await updateComment({
          ...target,
          input: {
            ...target.input,
            kind: "review-comment",
            commentId: hostedComment.commentId,
            body,
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }
      const comment = {
        id: commentId,
        path: params.path,
        ...(params.oldPath ? { oldPath: params.oldPath } : {}),
        position: params.position,
        ...(params.startPosition ? { startPosition: params.startPosition } : {}),
        headSha: params.headSha,
        code: params.code,
        body,
        ...(hostedComment ? { hostedComment } : {}),
      };
      store.complete((draft) => ({
        ...draft,
        comments: [...draft.comments.filter((comment) => comment.id !== commentId), comment],
      }));
      if (!(await store.flush())) throw new Error(gt("Could not save the draft on this device."));
      if (!hostedComment && detail.data?.capabilities.review.draftComment === true) {
        if (!store.isReady())
          throw new Error(
            gt(
              "Your comment is saved on this device. Wait for the account refresh, then save again.",
            ),
          );
        const result = await saveDraftComment({
          ...target,
          input: { ...target.input, comment },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        store.complete((draft) => ({
          ...draft,
          comments: draft.comments.map((entry) =>
            entry.id === comment.id ? { ...entry, hostedComment: result.value } : entry,
          ),
        }));
        if (!(await store.flush())) throw new Error(gt("Could not save the draft on this device."));
      }
      detail.refresh();
      navigation.goBack();
    })()
      .catch(async (cause: unknown) => {
        Alert.alert(
          gt("Could not save the review comment"),
          gt("{error}\nYour draft is kept in T3. Try saving again.", {
            error:
              cause instanceof Error
                ? (errorDisplayMessage(cause, m) ?? cause.message)
                : gt("Saving failed."),
          }),
        );
      })
      .finally(async () => {
        if (locked) setReviewDraftBusy(store.scope, false);
        pending.current = false;
        setBusy(false);
      });
  };
  const agent = usePullRequestThreads(params, detail.data, params.path);
  const addToComposer = async () => {
    if (!store.isReady() || accountChanged || !detail.data || !body.trim()) return;
    const added = await agent.addToComposer({
      context: pendingCommentComposerContext(detail.data, {
        path: params.path,
        body,
        code: params.code,
        position: params.position,
        ...(params.startPosition ? { startPosition: params.startPosition } : {}),
      }),
      filePath: params.path,
    });
    if (added) navigation.goBack();
  };
  const canSave =
    !uploading &&
    !store.busy &&
    store.ready &&
    !accountChanged &&
    Boolean(body.trim()) &&
    !detail.isPending &&
    detail.error === null &&
    !stale &&
    permissions.canInlineComment;
  return (
    <PullRequestSheetContent
      busy={busy || uploading}
      title={saved ? gt("Edit review comment") : gt("Review comment")}
      subtitle={`#${params.number} · ${reviewPositionLabel(params.position, params.startPosition, m)}`}
      compact
      footer={
        <View className="flex-row items-center justify-end gap-2">
          <Button
            tone="text"
            label={gt("Cancel")}
            disabled={busy || uploading}
            onPress={() => navigation.goBack()}
          />
          {agent.canAddToComposer ? (
            <Button
              tone="secondary"
              label={gt("Add to composer")}
              disabled={
                accountChanged || !body.trim() || busy || uploading || agent.busy || !detail.data
              }
              onPress={() => void addToComposer()}
            />
          ) : null}
          <Button
            tone="primary"
            label={busy ? gt("Saving…") : saved ? gt("Save") : gt("Add to review")}
            loading={busy}
            disabled={!canSave || busy}
            onPress={() => void save()}
          />
        </View>
      }
    >
      <View className="gap-1 rounded-2xl bg-grouped-card px-3 py-2.5">
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          className="font-mono text-2xs text-foreground-muted"
        >
          {params.path}
        </Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} bounces={false}>
          <Text selectable className="font-mono text-xs leading-relaxed">
            {params.code}
          </Text>
        </ScrollView>
      </View>
      <View className="gap-2 rounded-r-2xl border-l-2 border-primary/60 bg-primary/5 py-3 pl-3 pr-2">
        <View className="flex-row items-center gap-1.5">
          <SymbolView name="bubble.left" size={12} tintColorClassName="accent-primary" />
          <Text className="font-mono text-2xs text-foreground-muted">
            {params.path.split("/").at(-1)} ·{" "}
            {reviewPositionLabel(params.position, params.startPosition, m)}
          </Text>
        </View>
        <PullRequestCommentForm
          params={params}
          label={gt("Inline review comment")}
          placeholder={gt("Write feedback on these lines…")}
          editable={store.ready && !accountChanged && !busy && !store.busy}
          autoFocus
          value={body}
          onChangeText={(body) => {
            if (store.ready && !accountChanged) setBody(body);
          }}
          busy={busy}
          onBusyChange={setUploading}
          minimumHeight={72}
        />
      </View>
      <Text className="text-2xs text-foreground-muted">
        {gt("Private until you submit the review.")}
      </Text>
      {pendingThread ? (
        <PullRequestThreadCard
          params={params}
          thread={pendingThread}
          showPath={false}
          defaultExpanded
        />
      ) : null}
      {accountChanged ? (
        <Text className="text-sm text-danger-foreground">
          <T>The account changed. Close this editor and reopen it for the current account.</T>
        </Text>
      ) : null}
      {stale ? (
        <Text className="text-sm text-danger-foreground">
          <T>The branch changed. Return to the current diff and select the line again.</T>
        </Text>
      ) : null}
      {store.error || detail.error ? (
        <Text className="text-sm text-danger-foreground">{store.error ?? detail.error}</Text>
      ) : null}
      {saved ? (
        <View className="flex-row items-center gap-2">
          <PullRequestPendingBadge />
          <View className="flex-1" />
          <PullRequestPendingCommentActions params={params} comment={saved} />
        </View>
      ) : null}
    </PullRequestSheetContent>
  );
}
