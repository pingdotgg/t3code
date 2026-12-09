import type { ThreadPullRequestLink } from "@t3tools/contracts";

import type { KanbanColumnId } from "./kanbanBoard.logic";

/** Where a card's work stands, from the request to a change ready to ship. */
export const KANBAN_STEPS = ["request", "planning", "work", "review", "tests", "ready"] as const;
export type KanbanStep = (typeof KANBAN_STEPS)[number];

export function isKanbanStep(value: unknown): value is KanbanStep {
  return typeof value === "string" && (KANBAN_STEPS as ReadonlyArray<string>).includes(value);
}

interface StepThread {
  readonly interactionMode: "default" | "plan";
  readonly latestRun: unknown;
  readonly pullRequests: ReadonlyArray<Pick<ThreadPullRequestLink, "snapshot">>;
}

/** The step a card's state points to; a step the user picked wins over it. */
export function deriveKanbanStep(input: {
  readonly column: KanbanColumnId;
  readonly thread: StepThread | null;
  readonly isReviewRequest: boolean;
}): KanbanStep {
  if (input.column === "done") return "ready";
  if (input.isReviewRequest) return "review";
  const { thread } = input;
  if (thread === null) return "request";
  const request =
    thread.pullRequests.find((link) => link.snapshot?.state === "open")?.snapshot ??
    thread.pullRequests.find((link) => link.snapshot?.state === "merged")?.snapshot ??
    null;
  if (request !== null) {
    if (request.state === "merged") return "ready";
    if (request.checksState === "failing" || request.checksState === "pending") return "tests";
    if (request.reviewDecision === "approved") return "ready";
    return "review";
  }
  if (thread.latestRun == null) return "request";
  return thread.interactionMode === "plan" ? "planning" : "work";
}
