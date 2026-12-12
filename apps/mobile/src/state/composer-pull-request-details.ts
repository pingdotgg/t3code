import { PullRequestOperationError, type PullRequestDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

export interface ComposerPullRequestDetailsSummary {
  readonly details: ReadonlyArray<PullRequestDetail>;
  readonly failureCause: Cause.Cause<unknown> | null;
  readonly isPending: boolean;
}

const isPullRequestOperationError = Schema.is(PullRequestOperationError);

function isPullRequestNotFoundCause(cause: Cause.Cause<unknown>): boolean {
  const failure = Option.getOrNull(Cause.findErrorOption(cause));
  return isPullRequestOperationError(failure) && failure.reason === "not-found";
}

export function summarizeComposerPullRequestDetails(
  results: ReadonlyArray<AsyncResult.AsyncResult<PullRequestDetail, unknown>>,
): ComposerPullRequestDetailsSummary {
  const details: PullRequestDetail[] = [];
  let failureCause: Cause.Cause<unknown> | null = null;
  let isPending = false;
  for (const result of results) {
    isPending ||= result.waiting;
    if (
      result._tag === "Failure" &&
      failureCause === null &&
      !isPullRequestNotFoundCause(result.cause)
    ) {
      failureCause = result.cause;
    }
    const value = AsyncResult.getOrElse(result, () => null);
    if (value !== null) details.push(value);
  }
  return { details, failureCause, isPending };
}
