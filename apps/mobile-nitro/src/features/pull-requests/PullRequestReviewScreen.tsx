import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestReviewVerdict } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { ErrorText, PrimaryButton } from "./PullRequestUI.tsx";

type ReviewDraft = { readonly summary: string; readonly comment: string };
const EMPTY_DRAFT: ReviewDraft = { summary: "", comment: "" };

// Unsent text outlives the screen, as apps/mobile's drafts do; this trial keeps it in memory only.
const drafts = Atom.make<Readonly<Record<string, ReviewDraft>>>({}).pipe(Atom.keepAlive);

function draftKey(params: DetailRoutes["PullRequest"]) {
  return JSON.stringify([
    params.environmentId,
    params.projectId,
    params.host ?? "",
    params.repository,
    params.number,
  ]);
}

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
  const key = draftKey(params);
  const draft = useAtomValue(drafts)[key] ?? EMPTY_DRAFT;
  const reviewing = params.mode === "review";
  const body = reviewing ? draft.summary : draft.comment;
  const setBody = (text: string) => {
    const current = appAtomRegistry.get(drafts);
    const previous = current[key] ?? EMPTY_DRAFT;
    appAtomRegistry.set(drafts, {
      ...current,
      [key]: reviewing ? { ...previous, summary: text } : { ...previous, comment: text },
    });
  };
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
  const canSubmit = reviewing
    ? verdict !== undefined &&
      (summaryRequired ? body.trim() !== "" : verdict.value === "approve" || body.trim() !== "")
    : permissions.canComment && body.trim() !== "";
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
    const submitted = body;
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
                body: submitted,
                comments: [],
              },
            },
            { reportFailure: false },
          )
        : runAtomCommand(
            appAtomRegistry,
            pullRequests.comment,
            { ...target, input: { ...target.input, body: submitted } },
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
      if (body === submitted) setBody("");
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
        <View
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          <TextInput
            multiline
            defaultValue={body}
            placeholder={
              reviewing
                ? summaryRequired
                  ? "Summary required to request changes…"
                  : "Summarize your review…"
                : "Write a comment…"
            }
            onTextChanged={(change) => setBody(change.text)}
            layout={{ height: undefined, minHeight: 144, maxHeight: 320 }}
          />
        </View>
        <PrimaryButton label={label} enabled={canSubmit && !busy && pr !== null} onPress={submit} />
        <ErrorText message={error ?? loadError} />
      </ScrollViewContent>
    </ScrollView>
  );
}
