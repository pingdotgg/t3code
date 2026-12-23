import type { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export function isPaginatedBranchesNextPagePending<E>(
  results: ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, E>>,
): boolean {
  const lastResult = results.at(-1);
  return (
    results.length > 1 &&
    lastResult?.waiting === true &&
    Option.isNone(AsyncResult.value(lastResult))
  );
}
