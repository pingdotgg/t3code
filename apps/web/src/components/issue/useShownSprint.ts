import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import type { AzureDevOpsIterationTeam } from "@t3tools/contracts";

import { useIssueFilterCandidates } from "~/state/issues";

import { resolveSprintTeam, sprintPeekWindow, type SprintPeekWindow } from "./sprintPeek.logic";

/** A peek window with a sprint shown, which is what history can be read against. */
export type ShownSprint = SprintPeekWindow & {
  readonly shown: NonNullable<SprintPeekWindow["shown"]>;
};

/**
 * The sprint the board shows, with its neighbours, read from the same schedule the sprint peek
 * carousel reads, so it costs no request of its own. Null without a current-sprint team, or
 * while the team's schedule is unread or lacks its current sprint.
 */
export function useShownSprint(
  team: AzureDevOpsIterationTeam | undefined,
  scopes: ReadonlyArray<IssueCandidatesTarget>,
  peekPath: string | null,
): ShownSprint | null {
  const candidates = useIssueFilterCandidates(
    team === undefined ? [] : scopes.filter(({ input }) => input.tracker === "azure-devops"),
  );
  if (team === undefined) return null;
  const fresh = resolveSprintTeam(candidates.azureDevOps?.iterationTeams, { id: team.id }) ?? team;
  const window = sprintPeekWindow(
    candidates.azureDevOps?.teamIterations?.[fresh.id] ?? [],
    fresh.currentIteration?.name,
    peekPath,
  );
  // "All work" shows no one sprint, so there is none to report on.
  return window === null || window.shown === null ? null : { ...window, shown: window.shown };
}
