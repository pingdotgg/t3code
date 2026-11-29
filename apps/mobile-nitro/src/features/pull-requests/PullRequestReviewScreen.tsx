import { useAtomValue } from "@effect/atom-react";
import { clearSubmittedReview } from "@t3tools/client-runtime/pull-request-review-drafts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestReviewVerdict } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { usePullRequestReviewDraft } from "../../state/pullRequestReviewDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { changeRequestTerm } from "./pullRequestActions.ts";
import {
  PullRequestCompletionSuggestions,
  usePullRequestCompletions,
} from "./PullRequestCompletions.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { reviewPositionLabel } from "./pullRequestDiffComments.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

const VERDICTS = [
  { value: "comment", label: "Comment" },
  { value: "approve", label: "Approve" },
  { value: "request-changes", label: "Request changes" },
] as const satisfies ReadonlyArray<{ value: PullRequestReviewVerdict; label: string }>;

/** apps/mobile's PullRequestReviewSheet: submit a review with a verdict, or post one comment. */
export function PullRequestReviewScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestReview"];
  const target = pullRequestTarget(params);
  const detailResult = useAtomValue(pullRequests.detail(target));
  const pr = AsyncResult.getOrElse(detailResult, () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const store = usePullRequestReviewDraft(params);
  const reviewing = params.mode === "review";
  const body = reviewing ? store.draft.summary : store.draft.comment;
  const setBody = (text: string) =>
    store.update((draft) =>
      reviewing ? { ...draft, summary: text } : { ...draft, comment: text },
    );
  const completions = usePullRequestCompletions({
    environmentId: params.environmentId,
    projectId: params.projectId,
    support: pr?.capabilities ?? null,
    onChangeText: setBody,
  });
  const lineComments = store.draft.comments;
  const stale = pr !== null && lineComments.some((comment) => comment.headSha !== pr.headSha);
  const canSubmitComments = lineComments.length === 0 || permissions.canInlineComment;
  const reviewedHeadSha = params.reviewedHeadSha ?? pr?.headSha;
  const [requested, setRequested] = useState<PullRequestReviewVerdict>("comment");
  const offered = VERDICTS.filter((option) => permissions.verdicts.includes(option.value));
  const verdict = offered.find((option) => option.value === requested) ?? offered[0];
  // Forgejo requires a summary when requesting changes.
  const summaryRequired =
    verdict !== undefined && pr !== null
      ? sourceControlClients.get(pr.provider).reviewSummaryRequired(verdict.value)
      : false;
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const canSubmit =
    store.ready &&
    (reviewing
      ? !stale &&
        canSubmitComments &&
        verdict !== undefined &&
        (summaryRequired
          ? body.trim() !== ""
          : verdict.value === "approve" || body.trim() !== "" || lineComments.length > 0)
      : permissions.canComment && body.trim() !== "");
  const loadError =
    detailResult._tag === "Failure" && pr === null ? formatQueryError(detailResult.cause) : null;

  const submit = () => {
    if (pending.current) return;
    if (!canSubmit) {
      setError("Add your feedback and check your permissions before submitting.");
      return;
    }
    pending.current = true;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const submitted = store.draft;
    void (
      reviewing && verdict
        ? runAtomCommand(
            appAtomRegistry,
            pullRequests.submitReview,
            {
              ...target,
              input: {
                ...target.input,
                ...(reviewedHeadSha ? { expectedHeadSha: reviewedHeadSha } : {}),
                verdict: verdict.value,
                body: submitted.summary,
                comments: submitted.comments.map(
                  ({ id: _id, headSha: _sha, code: _code, ...comment }) => comment,
                ),
              },
            },
            { reportFailure: false },
          )
        : runAtomCommand(
            appAtomRegistry,
            pullRequests.comment,
            { ...target, input: { ...target.input, body: submitted.comment } },
            { reportFailure: false },
          )
    ).then((result) => {
      pending.current = false;
      setBusy(false);
      const failure = commandError(result);
      if (failure !== null) {
        setError(failure);
        return;
      }
      store.update((current) =>
        reviewing
          ? clearSubmittedReview(current, submitted)
          : { ...current, comment: current.comment === submitted.comment ? "" : current.comment },
      );
      void store.flush();
      appAtomRegistry.refresh(pullRequests.detail(target));
      appAtomRegistry.refresh(pullRequests.activity(target));
      navigation.goBack();
    });
  };

  const label = busy
    ? "Submitting…"
    : reviewing
      ? verdict?.value === "approve"
        ? "Approve"
        : verdict?.value === "request-changes"
          ? "Request changes"
          : "Submit review"
      : "Post comment";
  return (
    <ScrollView style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: reviewing ? "Submit review" : "Add comment",
          subtitle: `#${params.number} · ${
            reviewing && reviewedHeadSha
              ? `reviewing ${reviewedHeadSha.slice(0, 7)}`
              : params.repository
          }`,
        }}
      />
      <ScrollViewContent
        layout={{ paddingTop: 16, paddingBottom: 24, paddingLeft: 16, paddingRight: 16, gap: 12 }}
      >
        {reviewing && offered.length > 1 ? (
          <SegmentedControl
            compact
            options={offered}
            selected={verdict?.value ?? "comment"}
            onSelect={(value) => {
              if (!busy) setRequested(value);
            }}
          />
        ) : null}
        <Text fontSize={12} color={theme.secondary} layout={{ paddingLeft: 16 }}>
          {reviewing ? "Summary" : "Comment"}
        </Text>
        <PullRequestCompletionSuggestions completions={completions} />
        <View
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          <TextInput
            // Remounts with the saved draft once the file is read.
            key={store.ready ? "ready" : "loading"}
            {...completions.inputProps}
            multiline
            defaultValue={body}
            placeholder={
              reviewing
                ? summaryRequired
                  ? "Summary required to request changes…"
                  : "Summarize your review…"
                : "Write a comment…"
            }
            layout={{ height: undefined, minHeight: 144, maxHeight: 320 }}
          />
        </View>
        {reviewing && lineComments.length > 0 ? (
          <View layout={{ gap: 8 }}>
            <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
              {`${lineComments.length} pending line ${lineComments.length === 1 ? "comment" : "comments"}`}
            </Text>
            {lineComments.map((draft) => {
              const outdated = draft.headSha !== pr?.headSha;
              return (
                <Pressable
                  key={draft.id}
                  onPress={() => {
                    if (busy) return;
                    if (outdated)
                      navigation.replace("PullRequestDiff", {
                        ...params,
                        path: draft.path,
                        replacingDraftId: draft.id,
                      });
                    else
                      navigation.replace("PullRequestInlineComment", {
                        ...params,
                        ...draft,
                        draftId: draft.id,
                      });
                  }}
                  layout={{ padding: 16, gap: 4 }}
                  style={{ background: theme.groupedCard, cornerRadius: 20 }}
                >
                  <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                    {`${draft.path} · ${reviewPositionLabel(draft.position)}`}
                  </Text>
                  <Text fontSize={15} color={theme.foreground} numberOfLines={3}>
                    {draft.body}
                  </Text>
                  <Text fontSize={11} color={theme.secondary}>
                    {outdated ? "Branch changed · Tap to choose a new line" : "Tap to edit"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <PrimaryButton label={label} enabled={canSubmit && !busy && pr !== null} onPress={submit} />
        <ErrorText
          message={
            error ??
            (reviewing && stale
              ? "The branch changed since you wrote a comment. Choose its current line before submitting."
              : reviewing && !canSubmitComments
                ? `You can no longer submit line comments on this ${changeRequestTerm(pr?.provider)}. Your drafts are kept here.`
                : (loadError ?? store.error))
          }
        />
      </ScrollViewContent>
    </ScrollView>
  );
}
