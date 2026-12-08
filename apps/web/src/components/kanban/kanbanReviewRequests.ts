import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { useEffect } from "react";

import { useProjects } from "../../state/entities";
import { useKanbanStore } from "./kanbanStore";
import { usePullRequestHostList } from "../../state/pullRequests";
import type { EnvironmentPullRequestEntry } from "../pullRequest/pullRequestList.logic";

/** Review requests reload this often while the board is open. */
const REFRESH_INTERVAL_MS = 5 * 60_000;

const sameLogin = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

export type KanbanReviewEntry = EnvironmentPullRequestEntry;

/**
 * Open requests the connected source control accounts (gh, glab, ...) were asked to review, and
 * a test for whether a thread's request belongs to someone else.
 */
export function useKanbanReviewRequests(): {
  readonly requests: ReadonlyArray<KanbanReviewEntry>;
  /** Every label on the requests awaiting review, for the column's filter. */
  readonly labels: ReadonlyArray<string>;
  readonly isColleaguePullRequest: (environmentId: string, link: ThreadPullRequestLink) => boolean;
} {
  const projects = useProjects();
  const reviewLabels = useKanbanStore((state) => state.reviewLabels);
  const environmentIds = [
    ...new Set(
      projects
        .filter((project) => project.archivedAt == null && !project.isScratch)
        .map((project) => project.environmentId),
    ),
  ];
  const list = usePullRequestHostList(
    environmentIds.map((environmentId) => ({
      environmentId,
      input: { state: "open" as const, involvement: "reviewing" as const, limit: 50 },
    })),
  );
  const refresh = list.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the source control host, an external system, every few minutes
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const viewers = list.data?.viewers ?? {};
  const viewerOf = (environmentId: string, host: string): string | null =>
    viewers[`${environmentId} ${host}`] ?? viewers[host] ?? null;
  const awaiting = (list.data?.entries ?? []).filter((entry) => {
    if (entry.isDraft) return false;
    const viewer = viewerOf(entry.environmentId, entry.host);
    const author = entry.author?.login ?? null;
    if (viewer !== null && author !== null && sameLogin(viewer, author)) return false;
    return entry.viewerReviewRequested || (viewer !== null && author !== null);
  });
  const requests =
    reviewLabels.length === 0
      ? awaiting
      : awaiting.filter((entry) => entry.labels.some((label) => reviewLabels.includes(label.name)));
  return {
    requests,
    labels: [
      ...new Set([
        ...reviewLabels,
        ...awaiting.flatMap((entry) => entry.labels.map((label) => label.name)),
      ]),
    ].toSorted((left, right) => left.localeCompare(right)),
    isColleaguePullRequest: (environmentId, link) => {
      const viewer = viewerOf(environmentId, link.host);
      const author = link.snapshot?.author?.login ?? null;
      return viewer !== null && author !== null && !sameLogin(viewer, author);
    },
  };
}
