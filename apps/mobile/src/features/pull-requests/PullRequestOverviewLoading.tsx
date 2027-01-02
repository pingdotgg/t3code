import { Chip } from "../../components/ui/Chip";
import { PullRequestSectionHeading } from "./PullRequestSectionHeading";
import type { PullRequestListEntry, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { PullRequestCardGroup, PullRequestCardRow } from "./PullRequestControls";
import { PullRequestStackCard } from "./PullRequestStackCard";
import type { PullRequestParams } from "./usePullRequestDiff";
import type { PullRequestStackState } from "./usePullRequestStack";
import { pullRequestListReviewStatus } from "./pullRequestList";
import { PullRequestGlyph } from "./pullRequestGlyphs";

export function PullRequestOverviewLoading({
  summary,
  params,
  stack,
  failed,
}: {
  readonly summary: PullRequestListEntry | PullRequestSummary;
  readonly params: PullRequestParams;
  readonly stack: PullRequestStackState;
  /** The detail read failed: show what the summary knows, without loading placeholders. */
  readonly failed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const review = pullRequestListReviewStatus(
    {
      reviewDecision: summary.reviewDecision ?? undefined,
      viewerReviewRequested: "viewerReviewRequested" in summary && summary.viewerReviewRequested,
    },
    m,
  );
  const conflicting = summary.mergeability === "conflicting";
  const clean = summary.mergeability === "mergeable";
  return (
    <View
      className="gap-5"
      {...(failed
        ? {}
        : {
            accessibilityLabel: gt`Loading pull request details`,
            accessibilityState: { busy: true },
          })}
    >
      <PullRequestStackCard params={params} state={stack} />
      <PullRequestCardGroup>
        <PullRequestCardRow
          compact
          title={
            summary.checksState === "passing"
              ? gt`Checks completed`
              : summary.checksState === "failing"
                ? gt`Checks failing`
                : summary.checksState === "pending"
                  ? gt`Checks running`
                  : gt({ context: "CI checks row" })`Checks`
          }
          icon={
            summary.checksState === "passing"
              ? "checkmark.circle"
              : summary.checksState === "failing"
                ? "exclamationmark.circle"
                : "clock"
          }
          tint={
            summary.checksState === "passing"
              ? "accent-adaptive-emerald-600-400"
              : summary.checksState === "failing"
                ? "accent-danger-foreground"
                : "accent-icon-muted"
          }
        >
          {failed ? null : <View className="h-3 w-16 rounded bg-subtle-strong" />}
        </PullRequestCardRow>
        <PullRequestCardRow
          compact
          title={review?.accessibleLabel ?? gt`Reviews`}
          icon={review?.icon ?? "bubble.left"}
          tint={review?.tint}
        >
          {failed ? null : <View className="h-3 w-20 rounded bg-subtle-strong" />}
        </PullRequestCardRow>
        <PullRequestCardRow
          compact
          title={
            conflicting
              ? gt`Conflicts with ${{ branch: summary.baseBranch }}`
              : clean
                ? gt`No conflicts with ${{ branch: summary.baseBranch }}`
                : gt({ context: "git branch" })`Branch`
          }
          icon={
            conflicting ? PullRequestGlyph.conflicting : clean ? "checkmark.circle" : "arrow.branch"
          }
          tint={
            conflicting
              ? "accent-danger-foreground"
              : clean
                ? "accent-adaptive-emerald-600-400"
                : undefined
          }
        />
        {failed ? null : (
          <View className="border-t border-border-subtle p-3">
            <View className="h-11 rounded-xl bg-subtle-strong" />
          </View>
        )}
      </PullRequestCardGroup>
      {"labels" in summary && summary.labels.length ? (
        <View className="flex-row flex-wrap gap-2">
          {summary.labels.map((label) => (
            <Chip key={label.name} label={label.name} size="small" />
          ))}
        </View>
      ) : null}
      {failed ? null : (
        <View className="gap-3">
          <PullRequestSectionHeading>
            <T>Description</T>
          </PullRequestSectionHeading>
          <View className="gap-3 py-1">
            <View className="h-4 w-full rounded bg-subtle-strong" />
            <View className="h-4 w-full rounded bg-subtle-strong" />
            <View className="h-4 w-3/4 rounded bg-subtle-strong" />
          </View>
        </View>
      )}
    </View>
  );
}
