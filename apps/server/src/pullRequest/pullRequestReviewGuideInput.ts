import {
  pullRequestConversationThreads,
  type PullRequestActivity,
  type PullRequestDetail,
} from "@t3tools/contracts";
import type { ReviewGuideGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { graphemePrefix } from "@t3tools/shared/graphemes";

const SETTLED_REMARK_CHARS = 200;

function oneLine(text: string): string {
  const flat = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= SETTLED_REMARK_CHARS
    ? flat
    : `${graphemePrefix(flat, SETTLED_REMARK_CHARS)}…`;
}

function settledReviewSummary(activity: PullRequestActivity): string {
  return pullRequestConversationThreads(activity)
    .filter((thread) => thread.isResolved || thread.isOutdated)
    .flatMap((thread) => {
      const opener = thread.comments[0];
      if (opener === undefined) return [];
      const who = opener.author?.login ?? "ghost";
      const state = thread.isResolved ? "resolved" : "outdated";
      const location = thread.path ?? "overview";
      return [`- ${location} (${state}, ${who}): ${oneLine(opener.displayBody ?? opener.body)}`];
    })
    .join("\n");
}

export function reviewGuideInputFromPullRequest(
  detail: PullRequestDetail,
  activity: PullRequestActivity,
  baseCommit: string,
): Omit<ReviewGuideGenerationInput, "cwd" | "projectCwd" | "modelSelection"> {
  return {
    number: detail.number,
    title: detail.title,
    description: detail.displayBody ?? detail.body,
    baseBranch: detail.baseBranch,
    baseCommit,
    settledReview: settledReviewSummary(activity),
  };
}
