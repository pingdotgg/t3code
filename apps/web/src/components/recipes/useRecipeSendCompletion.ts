import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useStableCallback } from "~/hooks/useStableCallback";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { takePendingRecipe, useReviewPassStore } from "./recipeStore";

/**
 * Finishes what a recipe prepared once its prompt is sent: links the pull request or issue to the
 * thread, which exists only now, and records the reviewed head. Best effort, like the checkout link.
 */
export function useRecipeSendCompletion(environmentId: EnvironmentId | null | undefined) {
  const pullRequestLinking = usePullRequestLinking(environmentId);
  const linkIssue = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  return useStableCallback((threadRef: ScopedThreadRef) => {
    const recipe = takePendingRecipe(threadRef);
    if (recipe === undefined) return;
    if (recipe.reviewPass !== undefined) {
      useReviewPassStore.getState().record(recipe.reviewPass.pullRequestUrl, {
        headSha: recipe.reviewPass.headSha,
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        reviewedAt: new Date().toISOString(),
      });
    }
    if (recipe.linkPullRequestUrl !== undefined) {
      pullRequestLinking
        .changeLink(threadRef, recipe.linkPullRequestUrl, true)
        .catch((error: unknown) => {
          console.warn("Failed to link the reviewed pull request to its thread.", error);
        });
    }
    if (recipe.linkIssue !== undefined) {
      void linkIssue({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, ...recipe.linkIssue, source: "manual" },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          console.warn("Failed to link the work item to its thread.", result);
        }
      });
    }
  });
}
