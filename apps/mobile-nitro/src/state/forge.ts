import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
} from "@t3tools/client-runtime/state/issues";
import {
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
} from "@t3tools/client-runtime/state/pull-requests";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import type { EnvironmentId, PullRequestListInput } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";

/** Pull request reads and commands. The trial keeps no pages past each listing's head. */
export const pullRequests = createPullRequestEnvironmentAtoms(connectionAtomRuntime);
/** A pull request's stack as its host reports it; `answered` says this session has that answer. */
export const pullRequestStackAtom = createPullRequestStackAtomFamily(
  connectionAtomRuntime,
  pullRequests.refreshes,
);

export const issues = createIssueEnvironmentAtoms(connectionAtomRuntime);

/** Components resolving this during render pass their `useMessages()` m. */
export function formatQueryError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = mNow,
): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (errorDisplayMessage(error, resolve) ??
        (error.message.trim() || resolve(msg("The environment request failed."))))
    : resolve(msg("The environment request failed."));
}

/** Null on success; otherwise what to tell the person. */
export function commandError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver = mNow,
): string | null {
  if (result._tag !== "Failure") return null;
  if (isAtomCommandInterrupted(result)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error
    ? (errorDisplayMessage(cause, resolve) ?? cause.message)
    : resolve(msg("The request failed. Try again."));
}

export const mergedIssueLists = createMergedIssueListAtoms(issues, formatQueryError);

/** The labels and people of every scope an issue list filter covers. */
export const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issues.candidates,
  formatQueryError,
);

const sessions = createEnvironmentSessionAtoms(connectionAtomRuntime);

export interface ForgeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly pullRequests: boolean;
  readonly pullRequestChecks: boolean;
  readonly issues: boolean;
  readonly issueLinkedThreads: boolean;
}

/** Each saved environment, with whether its server lists pull requests and issues. */
export const forgeEnvironmentsAtom = Atom.make((get): ReadonlyArray<ForgeEnvironment> =>
  [...get(environmentPresentations.presentationsAtom).values()]
    .map((presentation) => {
      const environmentId = presentation.entry.target.environmentId;
      const capabilities = get(sessions.initialConfigValueAtom(environmentId))?.environment
        .capabilities;
      return {
        environmentId,
        label: presentation.entry.target.label,
        connected: presentation.connection.phase === "connected",
        pullRequests: capabilities?.pullRequests === true,
        pullRequestChecks: capabilities?.pullRequestChecks === true,
        issues: capabilities?.issues === true,
        issueLinkedThreads: capabilities?.issueLinkedThreads === true,
      };
    })
    .toSorted((left, right) => left.environmentId.localeCompare(right.environmentId)),
);

export type PullRequestListTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListInput;
};

/** Every target's list read in one atom, since a hook cannot subscribe to a varying number. */
export const pullRequestListsAtom = Atom.family((key: string) => {
  const targets: ReadonlyArray<PullRequestListTarget> = JSON.parse(key);
  return Atom.make((get) =>
    targets.map((target) => ({ target, result: get(pullRequests.list(target)) })),
  );
});

type PullRequestStatsTarget = Parameters<typeof pullRequests.listStats>[0];

/** apps/mobile's diff-stat backfill: the list answer has no +/- counts, so ask for the shown rows. */
export const pullRequestStatsAtom = Atom.family((key: string) => {
  const targets: ReadonlyArray<PullRequestStatsTarget> = JSON.parse(key);
  return Atom.make((get) =>
    targets.flatMap(
      (target) =>
        AsyncResult.getOrElse(get(pullRequests.listStats(target)), () => null)?.stats.map(
          (stat) => ({ environmentId: target.environmentId, stat }),
        ) ?? [],
    ),
  );
});
