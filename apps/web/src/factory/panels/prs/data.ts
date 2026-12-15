import type { FactoryStatus } from "../../types";

type Project = FactoryStatus["projects"][number];
export type PullRequest = Project["pullRequests"][number];

export const DAYS = 14;

const two = (part: number) => String(part).padStart(2, "0");
const dayOf = (date: Date) =>
  `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;

/** The last 14 local days ending today, oldest first. A day with no merge counts as zero. */
export function mergeWindow(project: Project, now: number) {
  const counts = new Map(project.mergesByDay.map(({ day, count }) => [day, count]));
  const today = new Date(now);
  return Array.from({ length: DAYS }, (_, back) => {
    const day = dayOf(
      new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS - 1 - back)),
    );
    return { day, count: counts.get(day) ?? 0 };
  });
}

/** Open pull requests, oldest first, since the oldest has waited longest. */
export const openPullRequests = (project: Project) =>
  project.pullRequests
    .filter(({ state }) => state === "open")
    .toSorted((a, b) => a.createdAt - b.createdAt);

/** Pull requests per wave, in wave order, with the ones that have no wave last. */
export function waveRows(project: Project) {
  const rows = new Map<number | null, { open: number; merged: number }>();
  for (const { wave, state } of project.pullRequests) {
    const row = rows.get(wave) ?? { open: 0, merged: 0 };
    if (state === "open") row.open += 1;
    else row.merged += 1;
    rows.set(wave, row);
  }
  return [...rows]
    .map(([wave, row]) => ({ wave, ...row }))
    .toSorted((a, b) => (a.wave ?? Infinity) - (b.wave ?? Infinity));
}

export const pullRequestUrl = (repo: string, number: number) =>
  /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}/pull/${number}` : null;

/** A project whose pull requests could not be read, so its empty list says nothing. */
export const unreadable = (status: FactoryStatus, project: Project) =>
  !project.source.ok || !status.sources.pullRequests.ok;
