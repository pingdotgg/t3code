import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useGT } from "gt-react";
import {
  BotIcon,
  KanbanSquareIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { idleDays } from "../issue/issueBoard.logic";
import { columnAccentClass } from "../issue/issueBoardColors";
import { IdleBadge } from "../issue/IssuesBoard";
import { IssueListUpdatedAt } from "../issue/IssueListUpdatedAt";
import type { FocusPageSearch, SprintProject, SprintTeam } from "../sidebar/mySprint.logic";
import type { TodayGroup, TodayGroups, TodayItem } from "../sidebar/todayStrip.logic";
import { useAppPageNavigation } from "../sidebar/useAppPageNavigation";
import { useMySprint, useTodayGroups } from "../sidebar/useMySprint";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SprintDayBar } from "../issue/SprintDayBar";
import { FocusPageEmpty, FocusPageShell } from "./FocusPageShell";
import { SprintCard } from "./SprintCard";
import { useFocusPageProject } from "./useFocusPageProject";

/**
 * The My sprint page: Today's summary on top (what is under way, what waits on the user, what
 * is next, what has gone stale), then the sprint's lanes at full size. Items open on the board.
 */
export function MySprintPage({ search }: { search: FocusPageSearch }) {
  const gt = useGT();
  const project = useFocusPageProject(search);
  if (project === null) {
    return (
      <FocusPageShell area="my-sprint" title={gt`Today`} projectTitle={null}>
        <FocusPageEmpty
          icon={KanbanSquareIcon}
          title={gt`No Azure DevOps project`}
          description={gt`Open a thread in a project on Azure DevOps to see your sprint.`}
        />
      </FocusPageShell>
    );
  }
  return (
    <MySprintPageBody key={`${project.environmentId}:${project.projectId}`} project={project} />
  );
}

function MySprintPageBody({ project }: { project: SprintProject }) {
  const gt = useGT();
  const [today] = useState(() => new Date());
  const sprint = useMySprint(project, today);
  const groups = useTodayGroups(project, sprint.lanes, today, Number.POSITIVE_INFINITY);
  const { team, teams, list, lanes } = sprint;
  // The team names its current sprint without dates; the team's schedule has them.
  const iteration =
    team === null
      ? undefined
      : sprint.candidates.azureDevOps?.teamIterations?.[team.id]?.find(
          (entry) => entry.name === team.currentIteration?.name,
        );

  const actions = (
    <>
      {team !== null && teams.length > 1 ? (
        <Menu>
          <MenuTrigger
            aria-label={gt`Sprint team: ${{ team: team.name }}`}
            render={<Button size="sm" variant="outline" />}
          >
            <UsersIcon aria-hidden />
            <span className="max-w-40 truncate">{team.name}</span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup
              value={team.name}
              onValueChange={(next) => sprint.setPickedTeam(String(next))}
            >
              {teams.map((choice: SprintTeam) => (
                <MenuRadioItem key={choice.id} value={choice.name}>
                  {choice.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      ) : null}
      <IssueListUpdatedAt fetchedAt={list.fetchedAt} />
      <Button
        size="sm"
        variant="outline"
        disabled={team === null || list.isPending}
        onClick={list.refresh}
      >
        <RefreshCwIcon aria-hidden />
        {gt`Refresh`}
      </Button>
    </>
  );

  const body =
    team === null ? (
      sprint.candidates.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt`Reading sprints…`}
        </p>
      ) : (
        <FocusPageEmpty
          icon={sprint.candidates.error === null ? KanbanSquareIcon : TriangleAlertIcon}
          title={
            sprint.candidates.error === null
              ? gt`No team sprint found for this project`
              : gt`Sprints couldn't be read`
          }
          description={sprint.candidates.error ?? undefined}
        />
      )
    ) : list.error !== null && sprint.rows.length === 0 ? (
      <div role="alert" className="flex flex-col items-center gap-3">
        <FocusPageEmpty
          icon={TriangleAlertIcon}
          title={gt`My sprint couldn't be read`}
          description={list.error}
        />
        <Button variant="outline" onClick={list.retry}>
          {gt`Try again`}
        </Button>
      </div>
    ) : list.isPending && sprint.rows.length === 0 ? (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`Reading your sprint…`}
      </p>
    ) : lanes.length === 0 ? (
      <FocusPageEmpty icon={KanbanSquareIcon} title={gt`Nothing assigned to you in this sprint`} />
    ) : (
      <>
        <TodaySummary groups={groups} onOpenItem={sprint.openItem} />
        <section aria-labelledby="my-sprint-lanes" className="flex flex-col gap-3">
          <h2 id="my-sprint-lanes" className="m-0 text-base font-semibold">
            {gt`Lanes`}
          </h2>
          <ul className="m-0 grid list-none auto-cols-[minmax(16rem,1fr)] grid-flow-col gap-4 overflow-x-auto p-0 pb-2">
            {lanes.map((lane) => (
              <li key={lane.column.key} className="flex min-w-0 flex-col gap-2">
                <h3
                  className={cn(
                    "m-0 flex items-center gap-2 border-t-2 pt-2 text-sm font-medium",
                    columnAccentClass(lane.tone),
                  )}
                >
                  <span className="min-w-0 truncate">{lane.column.name}</span>
                  <span className="ml-auto shrink-0 rounded-full bg-muted px-2 text-xs tabular-nums text-muted-foreground">
                    <span className="sr-only">{gt`Items:`} </span>
                    {lane.items.length}
                  </span>
                </h3>
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {lane.items.map(({ item, byState }) => (
                    <li key={`${item.environmentId}:${item.key}`}>
                      <SprintCard
                        size="page"
                        entry={item}
                        byState={byState}
                        idle={
                          lane.column.kind === "in-progress"
                            ? idleDays(item.updatedAt, today.getTime())
                            : null
                        }
                        onOpen={sprint.openItem}
                      />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          {sprint.more ? (
            <p className="m-0 text-sm text-muted-foreground">{gt`More in Work items.`}</p>
          ) : null}
        </section>
      </>
    );

  return (
    <FocusPageShell
      area="my-sprint"
      title={gt`Today`}
      projectTitle={project.title}
      actions={actions}
    >
      {team === null ? null : (
        <div className="-mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
          <p className="m-0 text-sm text-muted-foreground">
            {sprint.ended
              ? gt`${{ sprint: sprint.ended.name }} (ended ${{ date: sprint.ended.endedOn }})`
              : (sprint.sprintName ?? gt`Current sprint`)}
            {" · "}
            {team.name}
          </p>
          {iteration === undefined ? null : (
            <SprintDayBar sprint={iteration} now={today.getTime()} className="text-xs" />
          )}
        </div>
      )}
      {body}
    </FocusPageShell>
  );
}

const ROW_CLASS =
  "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Today's four groups as a summary above the lanes, every entry named. */
function TodaySummary({
  groups,
  onOpenItem,
}: {
  groups: TodayGroups<EnvironmentIssueEntry>;
  onOpenItem: (entry: EnvironmentIssueEntry) => void;
}) {
  const gt = useGT();
  const pages = useAppPageNavigation();
  const itemRow = (chip: TodayItem<EnvironmentIssueEntry>, detail: ReactNode) => (
    <li key={`${chip.item.environmentId}:${chip.item.key}`}>
      <button type="button" className={ROW_CLASS} onClick={() => onOpenItem(chip.item)}>
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          {chip.item.displayKey}
        </span>
        <span className="min-w-0 flex-1">{chip.item.title}</span>
        {detail}
      </button>
    </li>
  );
  return (
    <section
      id="today"
      aria-labelledby="my-sprint-today"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
    >
      <h2 id="my-sprint-today" className="m-0 text-base font-semibold">
        {gt`Today`}
      </h2>
      {groups.empty ? (
        <p className="m-0 text-sm text-muted-foreground">{gt`Nothing pending today`}</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <TodayCard title={gt`Now`} group={groups.now}>
            {(chip) =>
              itemRow(
                chip,
                chip.running ? (
                  <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                    <BotIcon aria-hidden className="size-3.5" />
                    {gt`Agent running`}
                  </span>
                ) : null,
              )
            }
          </TodayCard>
          <TodayCard title={gt`Waiting on you`} group={groups.waiting}>
            {(thread) => (
              <li key={`${thread.environmentId}:${thread.id}`}>
                <button
                  type="button"
                  className={ROW_CLASS}
                  onClick={() =>
                    pages.openThread({ environmentId: thread.environmentId, threadId: thread.id })
                  }
                >
                  <MessageSquareIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="sr-only">{gt`Thread:`}</span>
                  <span className="min-w-0 flex-1">{thread.title}</span>
                </button>
              </li>
            )}
          </TodayCard>
          <TodayCard title={gt`Next up`} group={groups.next}>
            {(chip) =>
              itemRow(
                chip,
                chip.item.priority === undefined ? null : (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <span aria-hidden>{`P${chip.item.priority}`}</span>
                    <span className="sr-only">
                      {gt`Priority ${{ priority: chip.item.priority }}`}
                    </span>
                  </span>
                ),
              )
            }
          </TodayCard>
          <TodayCard title={gt`Going stale`} group={groups.stale}>
            {(chip) => itemRow(chip, chip.idle === null ? null : <IdleBadge days={chip.idle} />)}
          </TodayCard>
        </div>
      )}
    </section>
  );
}

function TodayCard<C>({
  title,
  group,
  children,
}: {
  title: string;
  group: TodayGroup<C>;
  children: (chip: C) => ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="m-0 flex items-center gap-2 text-sm font-medium text-muted-foreground">
        {title}
        <span className="rounded-full bg-muted px-2 text-xs tabular-nums">{group.count}</span>
      </h3>
      {group.count === 0 ? (
        <p className="m-0 px-2 text-sm text-muted-foreground">{gt`None`}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">{group.chips.map(children)}</ul>
      )}
    </div>
  );
}
