import type {
  AzureDevOpsIssueFilters,
  AzureDevOpsIterationTeam,
  AzureDevOpsTeamIteration,
  IssueListResult,
} from "@t3tools/contracts";

import { dayOf } from "./IssueListFilterPickers.logic";

const naturalName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function dateKey(iteration: AzureDevOpsTeamIteration): number | null {
  const value = Date.parse(iteration.startDate ?? iteration.finishDate ?? "");
  return Number.isNaN(value) ? null : value;
}

/**
 * A team's sprints oldest first: by start date (or finish date when only that is set), with
 * undated sprints after the dated ones in natural name order, so "Sprint 10" follows "Sprint 9".
 */
export function orderSprints(
  iterations: ReadonlyArray<AzureDevOpsTeamIteration>,
): ReadonlyArray<AzureDevOpsTeamIteration> {
  return [...iterations].sort((a, b) => {
    const left = dateKey(a);
    const right = dateKey(b);
    if (left !== null && right !== null && left !== right) return left - right;
    if (left === null && right !== null) return 1;
    if (left !== null && right === null) return -1;
    return naturalName.compare(a.name, b.name);
  });
}

export interface SprintPeekWindow {
  /** The sprint the board shows; null when it shows all work, unfiltered by sprint. */
  readonly shown: AzureDevOpsTeamIteration | null;
  readonly previous: AzureDevOpsTeamIteration | null;
  readonly next: AzureDevOpsTeamIteration | null;
  /** Whether the board shows the team's current sprint. */
  readonly isCurrent: boolean;
  /** The team's current sprint, for the way back; null when even the dates name none. */
  readonly current: AzureDevOpsTeamIteration | null;
  /** The sprint the board's own filters list with nothing picked; null for all work. */
  readonly listed: AzureDevOpsTeamIteration | null;
}

function lastSegment(path: string) {
  return path.split("\\").at(-1) ?? path;
}

/** A path as compared: no leading separator, no "Iteration" node, any case. */
function pathKey(path: string) {
  const segments = path.trim().replace(/^\\+/, "").split("\\");
  if (segments[1]?.toLowerCase() === "iteration") segments.splice(1, 1);
  return segments.join("\\").toLowerCase();
}

/** Whether two sprint paths name the same sprint. */
export function sameSprintPath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

/**
 * What the board shows when no sprint is picked here: the current sprint, as the current-sprint
 * filter asks, all work, when the sprints come from the board's own team, or the sprint chosen
 * in the filters.
 */
export type SprintPeekMode = "current" | "all" | "chosen";

const startDay = (iteration: AzureDevOpsTeamIteration) => iteration.startDate?.slice(0, 10);
const finishDay = (iteration: AzureDevOpsTeamIteration) => iteration.finishDate?.slice(0, 10);

/**
 * The team's current sprint. Azure DevOps keeps reporting a sprint as current until somebody
 * moves on, so once it has ended and a later one has started, the sprint containing today is
 * current, else the latest started. The same dates decide when the reported one is not listed.
 */
export function effectiveCurrentSprint(
  iterations: ReadonlyArray<AzureDevOpsTeamIteration>,
  currentName: string | undefined,
  today: Date,
): AzureDevOpsTeamIteration | null {
  const ordered = orderSprints(iterations);
  const day = dayOf(today);
  const hasStarted = (iteration: AzureDevOpsTeamIteration) => {
    const start = startDay(iteration);
    return start !== undefined && start <= day;
  };
  const reportedIndex =
    currentName === undefined
      ? -1
      : ordered.findIndex(
          (iteration) =>
            iteration.name === currentName || lastSegment(iteration.path) === currentName,
        );
  const reported = ordered[reportedIndex];
  if (reported !== undefined) {
    const finish = finishDay(reported);
    const ended = finish !== undefined && finish < day;
    if (!ended || !ordered.slice(reportedIndex + 1).some(hasStarted)) return reported;
  }
  return (
    ordered.find((iteration) => {
      const finish = finishDay(iteration);
      return hasStarted(iteration) && finish !== undefined && day <= finish;
    }) ??
    ordered.filter(hasStarted).at(-1) ??
    null
  );
}

/**
 * The sprint shown and its neighbours: `shownPath` if listed, else what `mode` lists, which under
 * the current-sprint filter is the reported sprint even when stale. With all work shown, the
 * slivers offer the sprint before the current one and the current one. Null with no current
 * sprint, or a chosen sprint the schedule lacks.
 */
export function sprintPeekWindow(
  iterations: ReadonlyArray<AzureDevOpsTeamIteration>,
  currentName: string | undefined,
  shownPath: string | null,
  mode: SprintPeekMode = "current",
  options: { readonly today?: Date; readonly chosenPath?: string } = {},
): SprintPeekWindow | null {
  const ordered = orderSprints(iterations);
  const current = effectiveCurrentSprint(ordered, currentName, options.today ?? new Date());
  const indexOf = (path: string | null | undefined) =>
    path == null ? -1 : ordered.findIndex((iteration) => sameSprintPath(iteration.path, path));
  const currentIndex = current === null ? -1 : ordered.indexOf(current);
  const pickedIndex = indexOf(shownPath);
  let listedIndex: number;
  if (mode === "chosen") {
    listedIndex = indexOf(options.chosenPath);
    if (listedIndex === -1) return null;
  } else {
    if (current === null) return null;
    if (mode === "all") {
      if (pickedIndex === -1) {
        return {
          shown: null,
          previous: ordered[currentIndex - 1] ?? null,
          next: current,
          isCurrent: false,
          current,
          listed: null,
        };
      }
      listedIndex = -1;
    } else {
      const reported = ordered.findIndex(
        (iteration) =>
          iteration.name === currentName || lastSegment(iteration.path) === currentName,
      );
      listedIndex = reported === -1 ? currentIndex : reported;
    }
  }
  const index = pickedIndex === -1 ? listedIndex : pickedIndex;
  return {
    shown: ordered[index]!,
    previous: ordered[index - 1] ?? null,
    next: ordered[index + 1] ?? null,
    isCurrent: index === currentIndex,
    current,
    listed: ordered[listedIndex] ?? null,
  };
}

/**
 * The team a sprint schedule belongs to. The current-sprint filter names a team by id, as the
 * schedules are keyed, but the board's team picker remembers a name; either finds it, the id
 * first and without case.
 */
export function resolveSprintTeam<T extends { readonly id: string; readonly name: string }>(
  teams: ReadonlyArray<T> | undefined,
  ref: { readonly id?: string | null | undefined; readonly name?: string | null | undefined },
): T | undefined {
  const keys = [ref.id, ref.name].flatMap((key) => (key?.trim() ? [key.trim().toLowerCase()] : []));
  if (keys.length === 0 || teams === undefined) return undefined;
  return (
    teams.find((team) => keys.includes(team.id.toLowerCase())) ??
    teams.find((team) => keys.includes(team.name.trim().toLowerCase()))
  );
}

/** Why the board has no sprint slivers. */
export type SprintPeekUnavailable =
  | { readonly kind: "noSchedules" }
  | { readonly kind: "noTeam"; readonly team: string | null }
  | { readonly kind: "noSchedule"; readonly team: string }
  | { readonly kind: "noCurrent"; readonly team: string }
  | { readonly kind: "chosenNotScheduled"; readonly sprint: string };

export type SprintPeekResolution =
  | {
      readonly team: AzureDevOpsIterationTeam;
      readonly window: SprintPeekWindow;
      readonly mode: SprintPeekMode;
    }
  | { readonly unavailable: SprintPeekUnavailable; readonly mode: SprintPeekMode };

/**
 * The team whose sprints the board peeks at, and the window over them, or why there is none.
 * A team a pick was made for holds; else the current-sprint filter's team; else, for a sprint
 * chosen in the filters, the board's team when its schedule has it, or any team's that does;
 * else the board's team. Failing those, the team whose current sprint started last.
 */
export function resolveSprintPeek(input: {
  readonly teams: ReadonlyArray<AzureDevOpsIterationTeam> | undefined;
  readonly teamIterations:
    | Readonly<Record<string, ReadonlyArray<AzureDevOpsTeamIteration>>>
    | undefined;
  readonly filterTeam: AzureDevOpsIterationTeam | undefined;
  readonly boardTeam: string | null;
  readonly pinnedTeamId: string | null;
  readonly chosenPath: string | undefined;
  readonly peekPath: string | null;
  readonly today: Date;
}): SprintPeekResolution {
  const mode: SprintPeekMode =
    input.filterTeam !== undefined ? "current" : input.chosenPath !== undefined ? "chosen" : "all";
  const schedules = input.teamIterations;
  if (schedules === undefined || Object.keys(schedules).length === 0) {
    return { unavailable: { kind: "noSchedules" }, mode };
  }
  const teams = input.teams ?? [];
  const scheduleOf = (team: AzureDevOpsIterationTeam) => schedules[team.id] ?? [];
  const has = (team: AzureDevOpsIterationTeam, path: string) =>
    scheduleOf(team).some((iteration) => sameSprintPath(iteration.path, path));
  const latestCurrent = () => {
    let best: { team: AzureDevOpsIterationTeam; start: string } | undefined;
    for (const team of teams) {
      const current = effectiveCurrentSprint(
        scheduleOf(team),
        team.currentIteration?.name,
        input.today,
      );
      if (current === null) continue;
      const start = startDay(current) ?? "";
      if (best === undefined || start > best.start) best = { team, start };
    }
    return best?.team;
  };
  const chosenPath = input.chosenPath;
  let team: AzureDevOpsIterationTeam | undefined;
  if (input.filterTeam !== undefined) {
    team = resolveSprintTeam(teams, { id: input.filterTeam.id }) ?? input.filterTeam;
  } else {
    team = resolveSprintTeam(teams, { id: input.pinnedTeamId });
    if (team === undefined) {
      const board = resolveSprintTeam(teams, { name: input.boardTeam });
      if (chosenPath !== undefined) {
        team =
          board !== undefined && has(board, chosenPath)
            ? board
            : teams.find((candidate) => has(candidate, chosenPath));
        if (team === undefined) {
          return {
            unavailable: { kind: "chosenNotScheduled", sprint: lastSegment(chosenPath) },
            mode,
          };
        }
      } else {
        team = board ?? latestCurrent();
      }
    }
  }
  if (team === undefined) {
    return { unavailable: { kind: "noTeam", team: input.boardTeam?.trim() || null }, mode };
  }
  const schedule = scheduleOf(team);
  if (schedule.length === 0) return { unavailable: { kind: "noSchedule", team: team.name }, mode };
  const window = sprintPeekWindow(schedule, team.currentIteration?.name, input.peekPath, mode, {
    today: input.today,
    ...(chosenPath === undefined ? {} : { chosenPath }),
  });
  if (window === null) {
    return {
      unavailable:
        mode === "chosen" && chosenPath !== undefined
          ? { kind: "chosenNotScheduled", sprint: lastSegment(chosenPath) }
          : { kind: "noCurrent", team: team.name },
      mode,
    };
  }
  return { team, window, mode };
}

/** The day a sprint ends, like "4 Dec", read in UTC as Azure DevOps dates the day; else null. */
export function sprintEndDay(finishDate: string | undefined): string | null {
  const day = finishDate?.slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** A sprint path's own name, its last segment. */
export function sprintPathName(path: string): string {
  return lastSegment(path);
}

/**
 * The board's Azure DevOps filters for a sprint other than the current one: that sprint's
 * path in place of the current-sprint team, which the server would otherwise prefer.
 * `openIncludesResolved` always goes last, as the page adds it, so a sliver's count and the
 * board after the switch ask the very same listing and the switch shows what was already read.
 */
export function sprintFilters(
  base: AzureDevOpsIssueFilters | undefined,
  sprintPath: string,
): AzureDevOpsIssueFilters {
  const {
    currentIterationTeam: _team,
    iterationPath: _path,
    openIncludesResolved,
    ...rest
  } = base ?? {};
  return {
    ...rest,
    iterationPath: sprintPath,
    ...(openIncludesResolved === undefined ? {} : { openIncludesResolved }),
  };
}

/**
 * How many of a sprint's items a listing read in the team's own scope, and whether it has more.
 * Other trackers in the same listing ignore the sprint filter, so their rows are not counted.
 */
export function countSprintEntries(
  answers: ReadonlyArray<readonly [unknown, IssueListResult]>,
  team: { readonly host: string; readonly scope: string },
): { readonly count: number; readonly more: boolean } {
  const host = team.host.toLowerCase();
  const scope = team.scope.toLowerCase();
  let count = 0;
  let more = false;
  for (const [, answer] of answers) {
    count += answer.entries.filter(
      (entry) =>
        entry.tracker === "azure-devops" &&
        entry.host.toLowerCase() === host &&
        entry.scope.toLowerCase() === scope,
    ).length;
    more ||= Object.keys(answer.nextCursors).some((key) => key.toLowerCase().includes(scope));
  }
  return { count, more };
}

/** "12", or "50+" when the listing has more than it read. */
export function sprintItemCount(count: number, more: boolean): string {
  return more ? `${count}+` : String(count);
}
