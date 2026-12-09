import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createIssueTrackerEnvironmentAtoms } from "@t3tools/client-runtime/state/issue-trackers";
import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { AsyncResult, type Atom } from "effect/reactivity";

import { formatQueryError } from "./forge.ts";
import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Source control providers each server found, and the app sign-in flow for hosts that have one. */
export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);

/** Standalone issue trackers (Linear, Jira): their credentials and project bindings. */
export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);

export function useSourceControlQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    isPending: result.waiting,
    refresh,
  };
}
