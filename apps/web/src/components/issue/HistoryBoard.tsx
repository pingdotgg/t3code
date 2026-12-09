import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import type { AzureDevOpsIterationTeam } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { issueHistoryKey, useBoardHistory } from "~/state/issueHistory";

import { startOfDay } from "./boardHistory.logic";
import { columnAgeDays } from "./flowHeat.logic";
import { useFlowStrip } from "./FlowHeatStrip";
import { IssuesBoard, type IssuesBoardProps } from "./IssuesBoard";
import { mergeBoards } from "./issueBoard.logic";
import { SprintHealthPanel } from "./SprintHealthPanel";
import { formatScrubDay, TimeTravelScrubber } from "./TimeTravelScrubber";
import { replayMoment, replayRows, scrubDays } from "./timeTravel.logic";
import { useShownSprint } from "./useShownSprint";

export interface HistoryBoardProps extends IssuesBoardProps {
  /** The current-sprint filter's team, whose schedule names the sprint shown. */
  readonly iterationTeamFilter: AzureDevOpsIterationTeam | undefined;
  readonly scopes: ReadonlyArray<IssueCandidatesTarget>;
  /** The sprint the carousel peeks at, null for the current one. */
  readonly sprintPath: string | null;
}

/**
 * The work-item board with what its items' history adds: sprint health above it, a flow strip
 * under its column headers, and a time-travel scrubber under it that replays the sprint. History
 * is read-only and optional; when it cannot be read the board is shown as it is, with a note.
 */
export function HistoryBoard(props: HistoryBoardProps) {
  const gt = useGT();
  const { iterationTeamFilter, scopes, sprintPath, ...boardProps } = props;
  const [openedAt] = useState(() => Date.now());
  const now = props.now ?? openedAt;
  const sprint = useShownSprint(iterationTeamFilter, scopes, sprintPath);
  const board = mergeBoards(props.boards);
  // Other trackers in the same listing ignore the sprint filter, so only the team's scope counts.
  const sprintRows =
    iterationTeamFilter === undefined
      ? []
      : props.rows.filter(
          (row) =>
            row.tracker === "azure-devops" &&
            row.host.toLowerCase() === iterationTeamFilter.host.toLowerCase() &&
            row.scope.toLowerCase() === iterationTeamFilter.scope.toLowerCase(),
        );
  // The sprint's own items first, so they are read when the board holds more than the cap.
  const sprintSet = new Set(sprintRows);
  const history = useBoardHistory(
    [...sprintRows, ...props.rows.filter((row) => !sprintSet.has(row))],
    props.rows.length > 0,
  );
  const historyOf = (entry: (typeof props.rows)[number]) =>
    history.byKey.get(issueHistoryKey(entry));
  const hasHistory = !history.failed && history.byKey.size > 0;

  // The scrubbed day belongs to the sprint it was picked in; another sprint starts on today.
  const [scrubOpen, setScrubOpen] = useState(false);
  const [scrubbed, setScrubbed] = useState<{ path: string; day: number } | null>(null);
  const days = sprint === null ? [] : scrubDays(sprint.shown, now);
  const canScrub = hasHistory && sprintRows.length > 0 && days.length > 0;
  const day =
    canScrub &&
    scrubbed !== null &&
    scrubbed.path === sprint?.shown.path &&
    scrubbed.day < days.length
      ? scrubbed.day
      : null;
  const scrubAt = day === null ? null : replayMoment(days[day]!, now);
  const replays =
    scrubAt === null || sprint === null
      ? null
      : props.rows.map((row) =>
          replayRows([row], historyOf, scrubAt, sprintSet.has(row) ? sprint.shown.path : null),
        );
  const rows = replays === null ? props.rows : replays.flatMap((replay) => replay.rows);
  const unreplayed = replays?.reduce((total, replay) => total + replay.unreplayed, 0) ?? 0;
  const boardNow = scrubAt ?? now;
  const flow = useFlowStrip((entry) => columnAgeDays(entry, historyOf(entry), boardNow));

  return (
    <div className={cn("flex min-w-0 flex-col gap-3", canScrub && "pb-14")}>
      {history.failed ? (
        <p className="px-1 text-xs text-muted-foreground" data-board-history="unavailable">
          {gt`Work item history couldn't be read, so sprint health and column ages are hidden.`}
        </p>
      ) : sprint !== null && sprintRows.length > 0 ? (
        <SprintHealthPanel
          sprint={sprint}
          rows={sprintRows}
          history={history}
          board={board}
          now={now}
          status={props.status}
          onSelect={props.onSelect}
        />
      ) : null}
      {scrubAt !== null ? (
        <p
          role="status"
          data-time-travel-banner
          className="rounded-lg border border-primary/40 bg-accent px-3 py-1.5 text-xs font-medium text-foreground"
        >
          {gt`Viewing ${{ day: formatScrubDay(days[day!]!) }}: the board as it stood at the end of that day.`}
          {unreplayed > 0 ? (
            <span className="font-normal text-muted-foreground">
              {" "}
              {gt`${plural(
                { count: unreplayed },
                {
                  one: part`${{ count: unreplayed }} item without history is shown as it is now.`,
                  other: part`${{ count: unreplayed }} items without history are shown as they are now.`,
                },
              )}`}
            </span>
          ) : null}
        </p>
      ) : null}
      <IssuesBoard {...boardProps} rows={rows} now={boardNow} {...(hasHistory ? flow : {})} />
      {canScrub && sprint !== null ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-3 z-30 flex justify-center">
          <div className="pointer-events-auto rounded-lg bg-background shadow-lg">
            <TimeTravelScrubber
              days={days}
              open={scrubOpen}
              onOpen={setScrubOpen}
              day={day}
              onDay={(next) =>
                setScrubbed(next === null ? null : { path: sprint.shown.path, day: next })
              }
              lastIsToday={days.at(-1) === startOfDay(now)}
              finishedUnread={props.status === "open"}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
