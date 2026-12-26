import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestLineCommentScope,
  readUnsentLineComment,
  saveUnsentLineComment,
} from "@t3tools/client-runtime/unsent-line-comments";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError, pullRequests } from "../../state/forge.ts";
import { usePullRequestReviewDraft } from "../../state/pullRequestReviewDrafts.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import { TextButton } from "../forge/ForgeUI.tsx";
import {
  PullRequestCompletionSuggestions,
  usePullRequestCompletions,
} from "./PullRequestCompletions.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { reviewPositionLabel } from "./pullRequestDiffComments.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

/** apps/mobile's PullRequestInlineCommentScreen: one line comment saved to the pending review. */
export function PullRequestInlineCommentScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const route = useRoute();
  const params = route.params as DetailRoutes["PullRequestInlineComment"];
  const store = usePullRequestReviewDraft(params);
  const saved = store.draft.comments.find((draft) => draft.id === params.draftId);
  // A retry after a failed write must replace the comment the first try added.
  const [commentId] = useState(() => params.draftId ?? randomUUID());
  const [unsentScope] = useState(() => pullRequestLineCommentScope(params));
  const [editedBody, setEditedBody] = useState(
    () => readUnsentLineComment(unsentScope)?.text ?? null,
  );
  // Stays set once the sheet closes for good: the keyboard can still send a late correction.
  const pending = useRef(false);
  const setBody = (text: string) => {
    setEditedBody(text);
    if (!pending.current) saveUnsentLineComment(unsentScope, text);
  };
  const body = editedBody ?? saved?.body ?? "";
  const detailResult = useAtomValue(pullRequests.detail(pullRequestTarget(params)));
  const pr = AsyncResult.getOrElse(detailResult, () => null);
  const detailError =
    detailResult._tag === "Failure" && pr === null ? formatQueryError(detailResult.cause) : null;
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const completions = usePullRequestCompletions({
    environmentId: params.environmentId,
    projectId: params.projectId,
    support: pr?.capabilities ?? null,
    onChangeText: setBody,
  });
  const stale = pr !== null && pr.headSha !== params.headSha;
  const [busy, setBusy] = useState(false);
  const canSave =
    store.ready &&
    body.trim() !== "" &&
    pr !== null &&
    !stale &&
    permissions.canInlineComment &&
    !busy;

  const save = async () => {
    if (pending.current || !canSave) return;
    pending.current = true;
    dismissKeyboard();
    setBusy(true);
    store.update((draft) => ({
      ...draft,
      comments: [
        ...draft.comments.filter((comment) => comment.id !== commentId),
        {
          id: commentId,
          path: params.path,
          ...(params.oldPath ? { oldPath: params.oldPath } : {}),
          position: params.position,
          headSha: params.headSha,
          code: params.code,
          body,
        },
      ],
    }));
    saveUnsentLineComment(unsentScope, "");
    // false when the write failed; the store's error says why.
    const written = await store.flush();
    setBusy(false);
    // goBack() closes whichever page is on top. isFocused() is false while another tab is shown.
    const isOnTop = navigation.getState().routes.at(-1)?.key === route.key;
    if (written && isOnTop) navigation.goBack();
    else pending.current = false;
  };

  const remove = async () => {
    if (saved === undefined) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Delete this draft?")),
      message: mNow(msg("Your other review comments will be kept.")),
      confirmTitle: mNow(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;
    store.update((draft) => ({
      ...draft,
      comments: draft.comments.filter((comment) => comment.id !== saved.id),
    }));
    saveUnsentLineComment(unsentScope, "");
    navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: saved ? m(msg("Edit review comment")) : m(msg("Review comment")),
          subtitle: `#${params.number} · ${reviewPositionLabel(params.position, m)}`,
        }}
      />
      <ScrollPage
        lazy
        gap={12}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
        background={theme.screen}
      >
        <View
          key="snippet"
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ padding: 16, gap: 8 }}
        >
          <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
            {params.path}
          </Text>
          <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
            {params.code}
          </Text>
        </View>
        <PullRequestCompletionSuggestions key="completions" completions={completions} />
        <View
          key="input"
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          <TextInput
            // Remounts with the saved draft once the file is read.
            key={store.ready ? "ready" : "loading"}
            {...(store.ready ? completions.inputProps : { isUserInteractionEnabled: false })}
            multiline
            defaultValue={body}
            placeholder={m(msg("Write feedback on this line…"))}
            layout={{ height: undefined, minHeight: 128, maxHeight: 320 }}
          />
        </View>
        <Text key="hint" fontSize={12} color={theme.secondary} numberOfLines={0}>
          {m(msg("Saved comments are private until you submit your review."))}
        </Text>
        <PrimaryButton
          key="save"
          label={busy ? m(msg("Saving…")) : m(msg("Save draft"))}
          enabled={canSave}
          onPress={() => void save()}
        />
        {saved ? (
          <TextButton key="delete" label={m(msg("Delete draft"))} onPress={() => void remove()} />
        ) : null}
        <ErrorText
          key="error"
          message={
            stale
              ? m(msg("The branch changed. Return to the current diff and select the line again."))
              : (store.error ?? detailError)
          }
        />
      </ScrollPage>
    </View>
  );
}
