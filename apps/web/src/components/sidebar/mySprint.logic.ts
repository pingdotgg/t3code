import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  IssueTrackerKind,
  type AzureDevOpsIssueFilterChoices,
  type EnvironmentId,
  type IssueBoard,
  type IssueListInput,
  type IssueScopeRef,
  type ProjectId,
} from "@t3tools/contracts";

import {
  idleDays,
  layoutBoard,
  type BoardColumn,
  type BoardItem,
  type BoardPlacement,
} from "../issue/issueBoard.logic";
import { columnTones, type BoardTone } from "../issue/issueBoardColors";

export type SprintTeam = NonNullable<AzureDevOpsIssueFilterChoices["iterationTeams"]>[number];

/** The sidebar reads one sprint at a time: this many of the viewer's items, then "more". */
export const SPRINT_LIMIT = 50;

export interface SprintProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly scope: IssueScopeRef;
}

/** The project's Azure DevOps scope, from its repository alone; null for any other host. */
export function adoScopeOf(project: EnvironmentProject): IssueScopeRef | null {
  const binding = sourceControlClients
    .issueBindings(project.repositoryIdentity)
    .find((candidate) => candidate.tracker === "azure-devops");
  return binding === undefined
    ? null
    : {
        projectId: project.id,
        tracker: IssueTrackerKind.make(binding.tracker),
        host: binding.host,
        scope: binding.scope,
      };
}

/**
 * Whose sprint the rail and focus pages follow: the open thread's project, else the one project
 * the list is scoped to, else the only Azure DevOps project there is. Null when that names none,
 * or a project with no Azure DevOps tracker, so the rail leaves out My sprint and Daily.
 */
export function chooseSprintProject(
  projects: ReadonlyArray<EnvironmentProject>,
  hints: {
    readonly route?:
      | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
      | undefined;
    readonly scopeProjectId?: string | undefined;
  },
): SprintProject | null {
  const withScope = projects.flatMap((project) => {
    if (project.isScratch) return [];
    const scope = adoScopeOf(project);
    return scope === null
      ? []
      : [
          {
            environmentId: project.environmentId,
            projectId: project.id,
            title: project.title,
            scope,
          },
        ];
  });
  const route = hints.route;
  if (route) {
    return (
      withScope.find(
        (entry) =>
          entry.environmentId === route.environmentId && entry.projectId === route.projectId,
      ) ?? null
    );
  }
  if (hints.scopeProjectId !== undefined) {
    return withScope.find((entry) => entry.projectId === hints.scopeProjectId) ?? null;
  }
  return withScope.length === 1 ? withScope[0]! : null;
}

/** The team picked here, else the board's team, else the first team that reports a sprint. */
export function chooseSprintTeam(
  teams: ReadonlyArray<SprintTeam>,
  preferred: ReadonlyArray<string | null | undefined>,
): SprintTeam | null {
  for (const name of preferred) {
    const team = name
      ? teams.find((entry) => entry.name.toLowerCase() === name.toLowerCase())
      : undefined;
    if (team) return team;
  }
  return teams.find((team) => team.currentIteration !== undefined) ?? teams[0] ?? null;
}

/**
 * The viewer's open work in the team's current sprint, Resolved work counted open as on the
 * board, so waiting-for-testing items have their column here too.
 */
export function sprintListInput(project: SprintProject, team: SprintTeam): IssueListInput {
  return {
    state: "open",
    involvement: "assigned",
    projectId: project.projectId,
    host: project.scope.host,
    limit: SPRINT_LIMIT,
    azureDevOps: { currentIterationTeam: team, openIncludesResolved: true },
  };
}

export interface SprintLane<T> {
  readonly column: BoardColumn;
  readonly tone: BoardTone;
  readonly items: ReadonlyArray<BoardPlacement<T>>;
}

/**
 * The items as lanes, one per board column in workflow order, each sorted by priority then
 * newest. A column with nothing of the viewer's is left out.
 */
export function sprintLanes<T extends BoardItem>(
  items: ReadonlyArray<T>,
  board: IssueBoard | null,
  teamName: string | null,
): ReadonlyArray<SprintLane<T>> {
  const layout = layoutBoard(items, board, teamName, { grouped: false, sort: "priority" });
  const tones = columnTones(layout.columns);
  const cells = layout.lanes[0]?.cells ?? [];
  return layout.columns.flatMap((column, index) => {
    const placed = cells[index] ?? [];
    return placed.length === 0 ? [] : [{ column, tone: tones[index]!, items: placed }];
  });
}

/** The folded section's summary: how many items the sprint holds, and how many sit idle. */
export function sprintCounts<T extends BoardItem>(
  lanes: ReadonlyArray<SprintLane<T>>,
  now: number,
): { readonly items: number; readonly idle: number } {
  let items = 0;
  let idle = 0;
  for (const lane of lanes) {
    items += lane.items.length;
    if (lane.column.kind !== "in-progress") continue;
    idle += lane.items.filter(
      (placement) => idleDays(placement.item.updatedAt, now) !== null,
    ).length;
  }
  return { items, idle };
}

/** Which project a focus page shows: the one its URL names, when it is still there. */
export interface FocusPageSearch {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
}

const searchText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, 200) : undefined;

export function focusPageSearchFromUrl(raw: Record<string, unknown>): FocusPageSearch {
  const environmentId = searchText(raw.environmentId);
  const projectId = searchText(raw.projectId);
  // A project is named by both ids or not at all.
  return environmentId && projectId
    ? { environmentId: environmentId as EnvironmentId, projectId: projectId as ProjectId }
    : {};
}

/** The project hint a focus page's search gives `chooseSprintProject`. */
export function focusPageRoute(
  search: FocusPageSearch,
): { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | undefined {
  return search.environmentId && search.projectId
    ? { environmentId: search.environmentId, projectId: search.projectId }
    : undefined;
}

export interface SprintProjectHints {
  /** The open thread's project. */
  readonly route?:
    | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
    | undefined;
  /** The one project the thread list is scoped to, when no thread is open. */
  readonly scopeProjectId?: string | undefined;
}

const FOCUS_PAGES = new Set(["/my-sprint", "/daily"]);

/**
 * The hints `chooseSprintProject` follows: on the My sprint and Daily pages, the project the
 * page's URL names; anywhere else, or when the URL names none, the sidebar's own hints.
 */
export function sprintProjectHints(
  pathname: string,
  search: Record<string, unknown>,
  sidebar: SprintProjectHints,
): SprintProjectHints {
  if (!FOCUS_PAGES.has(pathname)) return sidebar;
  const route = focusPageRoute(focusPageSearchFromUrl(search));
  return route === undefined ? sidebar : { route };
}
