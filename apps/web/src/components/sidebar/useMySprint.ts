import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useQuietThreadShells } from "../../state/entities";
import { useIssueBoards, useIssueFilterCandidates, useIssueList } from "../../state/issues";
import { useUiStateStore } from "../../uiStateStore";
import { mergeBoards } from "../issue/issueBoard.logic";
import { endedIteration } from "../issue/IssueListFilterPickers.logic";
import {
  chooseSprintTeam,
  sprintLanes,
  sprintListInput,
  type SprintLane,
  type SprintProject,
} from "./mySprint.logic";
import { todayGroups } from "./todayStrip.logic";
import { useAppPageNavigation } from "./useAppPageNavigation";

const TeamChoice = Schema.NullOr(Schema.String.check(Schema.isMaxLength(256)));
const IssueLayout = Schema.Literals(["list", "board"]);

/**
 * The viewer's sprint for a project: its team, the open items assigned to them as board lanes,
 * and opening an item beside the sprint on the board. Its page and the rail read it alike; the
 * list and board reads are shared atoms, so they read once.
 */
export function useMySprint(project: SprintProject, today: Date) {
  const pages = useAppPageNavigation();
  const [pickedTeam, setPickedTeam] = useLocalStorage("t3.sidebar.mySprint.team", null, TeamChoice);
  const [boardTeam] = useLocalStorage("t3.issues.boardTeam", null, TeamChoice);
  const [, setLayout] = useLocalStorage("t3.issues.layout", "list", IssueLayout);

  const candidates = useIssueFilterCandidates([
    { environmentId: project.environmentId, input: project.scope },
  ]);
  const teams = candidates.azureDevOps?.iterationTeams ?? [];
  const team = chooseSprintTeam(teams, [pickedTeam, boardTeam]);
  const list = useIssueList(
    team === null
      ? []
      : [{ environmentId: project.environmentId, input: sprintListInput(project, team) }],
  );
  const boards = useIssueBoards(
    team === null ? [] : [{ ...project.scope, environmentId: project.environmentId }],
  );

  const rows: ReadonlyArray<EnvironmentIssueEntry> = list.answers.flatMap(
    ([environmentId, answer]) => answer.entries.map((entry) => ({ ...entry, environmentId })),
  );
  const more = list.answers.some(([, answer]) => Object.keys(answer.nextCursors ?? {}).length > 0);
  const lanes = team === null ? [] : sprintLanes(rows, mergeBoards(boards.boards), team.name);

  const openItem = (entry: EnvironmentIssueEntry) => {
    if (team === null) return;
    // Opening an item shows it beside the sprint on the board, with this sprint's filter.
    setLayout("board");
    pages.openWorkItems({
      who: "assigned",
      status: "open",
      host: project.scope.host,
      azureDevOps: { currentIterationTeam: team },
      selectedEnvironmentId: project.environmentId,
      selectedProjectId: project.projectId,
      selectedHost: entry.host,
      tracker: entry.tracker,
      scope: entry.scope,
      key: entry.key,
    });
  };

  return {
    candidates,
    teams,
    team,
    setPickedTeam,
    list,
    rows,
    more,
    lanes,
    ended: team === null ? null : endedIteration(team, today),
    sprintName: team?.currentIteration?.name,
    openItem,
  };
}

/** The Today groups for the sprint's lanes and the project's threads. */
export function useTodayGroups(
  project: SprintProject,
  lanes: ReadonlyArray<SprintLane<EnvironmentIssueEntry>>,
  today: Date,
  limit?: number,
) {
  const threads = useQuietThreadShells();
  const visits = useUiStateStore((store) => store.threadLastVisitedAtById);
  return todayGroups({
    lanes,
    threads,
    localLastVisitedAtByKey: visits,
    now: today.getTime(),
    project,
    ...(limit === undefined ? {} : { limit }),
  });
}
