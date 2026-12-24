import { RelativeTime } from "~/components/RelativeTime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  type ActivityActor,
  type ActivityView,
  type ActorSummary,
  employeeThreads,
  everyoneSummaries,
  memberFromRecord,
  MEMBERS_COLLECTION,
  personThreads,
  projectThreads,
  THREAD_ACTIVITY_LABELS,
  threadActivity,
  threadStarterName,
} from "./companyPeople.logic";
import { machineOwners } from "./companyMachines.logic";
import { TEAM_COLLECTION } from "@t3tools/shared/companyTeam";
import { employeeFromRecord } from "./companyTeam.logic";
import { useCompanyMachines, useCompanyRecords } from "./useCompanyRecords";

const OWNER_LABEL = msg("Owner");
const ROW_LIMIT = 20;
const OWNER_KEY = "owner";

const VIEW_LABELS: Record<ActivityView, string> = {
  everyone: msg("Everyone"),
  person: msg("People"),
  employee: msg("AI employees"),
  project: msg("Projects"),
};

/**
 * What everyone on the company's machines is doing, one view at a time. It reads only thread shells, so
 * watching the team never loads a transcript; opening a row does.
 */
export function CompanyActivitySection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const memberRecords = useCompanyRecords(props.environmentId, props.projectId, MEMBERS_COLLECTION);
  const employeeRecords = useCompanyRecords(props.environmentId, props.projectId, TEAM_COLLECTION);
  const members = memberRecords.map(memberFromRecord);
  const employees = employeeRecords.map(employeeFromRecord);
  const machines = useCompanyMachines(props.environmentId, props.projectId);
  const credit = { members, machineOwners: machineOwners(machines) };
  const machineNames = new Map<string, string>(
    machines.map((machine) => [machine.environmentId, machine.name]),
  );
  const shells = useQuietThreadShells().filter((thread) => machineNames.has(thread.environmentId));
  const projects = useProjects().filter((project) => machineNames.has(project.environmentId));
  // Name the machine on each row only once there is more than one to tell apart.
  const machineOf =
    machines.length > 1
      ? (thread: EnvironmentThreadShell) => machineNames.get(thread.environmentId) ?? ""
      : undefined;

  const gt = useGT();
  const messages = useMessages();
  const ownerLabel = messages(OWNER_LABEL);
  const [view, setView] = useState<ActivityView>("everyone");
  const [personKey, setPersonKey] = useState<string>(OWNER_KEY);
  const [employeeKey, setEmployeeKey] = useState<string | null>(null);
  const [projectKey, setProjectKey] = useState<string>(`${props.environmentId}:${props.projectId}`);

  const openActor = (actor: ActivityActor) => {
    if (actor.kind === "employee") {
      setEmployeeKey(actor.employee.recordId);
      setView("employee");
    } else {
      setPersonKey(actor.kind === "owner" ? OWNER_KEY : actor.member.recordId);
      setView("person");
    }
  };

  const selectedEmployee =
    employees.find((employee) => employee.recordId === employeeKey) ?? employees[0] ?? null;

  return (
    <section aria-labelledby="company-hub-activity" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="company-hub-activity" className="text-sm font-medium text-muted-foreground">
          <T>Activity</T>
        </h2>
        <ToggleGroup
          aria-label={gt`Activity view`}
          className="ml-auto"
          value={[view]}
          onValueChange={(next) => {
            const value = next[0];
            if (
              value === "everyone" ||
              value === "person" ||
              value === "employee" ||
              value === "project"
            ) {
              setView(value);
            }
          }}
        >
          {(Object.keys(VIEW_LABELS) as ActivityView[]).map((key) => (
            <Toggle key={key} value={key}>
              {messages(VIEW_LABELS[key])}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {view === "everyone" ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {everyoneSummaries({ threads: shells, credit, employees }).map((summary) => (
            <ActorCard key={summary.key} summary={summary} onOpen={openActor} />
          ))}
        </div>
      ) : view === "person" ? (
        <>
          <Picker
            label={gt`Person`}
            value={personKey}
            items={[
              { value: OWNER_KEY, label: ownerLabel },
              ...members.map((member) => ({ value: member.recordId, label: member.name })),
            ]}
            onChange={setPersonKey}
          />
          <ThreadList
            machine={machineOf}
            threads={personThreads(shells, personKey === OWNER_KEY ? null : personKey, credit)}
            empty={gt`Nothing started yet.`}
          />
        </>
      ) : view === "employee" ? (
        selectedEmployee === null ? (
          <p className="text-sm text-muted-foreground">
            <T>No AI employees yet.</T> <T>Hire one in Team.</T>
          </p>
        ) : (
          <>
            <Picker
              label={gt`AI employee`}
              value={selectedEmployee.recordId}
              items={employees.map((employee) => ({
                value: employee.recordId,
                label: employee.name,
              }))}
              onChange={setEmployeeKey}
            />
            <ThreadList
              machine={machineOf}
              threads={employeeThreads(shells, selectedEmployee.recordId)}
              starter={(thread) => threadStarterName(thread, credit, ownerLabel)}
              empty={gt`Nobody has asked ${{ name: selectedEmployee.name }} for work yet.`}
            />
          </>
        )
      ) : (
        <>
          <Picker
            label={gt`Project`}
            value={projectKey}
            items={projects.map((project) => ({
              value: `${project.environmentId}:${project.id}`,
              label: machineOf
                ? `${project.title} · ${machineNames.get(project.environmentId) ?? ""}`
                : project.title,
            }))}
            onChange={setProjectKey}
          />
          <ThreadList
            machine={machineOf}
            threads={projectThreads(shells, projectKey)}
            starter={(thread) => threadStarterName(thread, credit, OWNER_LABEL)}
            empty={gt`No work in this project yet.`}
          />
        </>
      )}
    </section>
  );
}

function ActorCard(props: {
  readonly summary: ActorSummary;
  readonly onOpen: (actor: ActivityActor) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { actor, latest, active, threads } = props.summary;
  const name =
    actor.kind === "owner"
      ? messages(OWNER_LABEL)
      : actor.kind === "member"
        ? actor.member.name
        : actor.employee.name;
  const kindLabel =
    actor.kind === "employee"
      ? actor.employee.role
      : actor.kind === "owner"
        ? gt`You`
        : gt`Teammate`;
  return (
    <button
      type="button"
      onClick={() => props.onOpen(actor)}
      className="flex min-w-0 cursor-pointer flex-col items-start gap-1 rounded-lg border border-border/70 bg-background/70 px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="flex w-full items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{kindLabel}</span>
      </span>
      <span className={cn("text-xs", active > 0 ? "text-foreground" : "text-muted-foreground")}>
        {active > 0
          ? gt`${{ count: active }} active`
          : threads.length > 0
            ? gt`${plural({ count: threads.length }, { one: part`${{ count: threads.length }} thread, none running`, other: part`${{ count: threads.length }} threads, none running` })}`
            : gt`No work yet`}
      </span>
      {latest !== null ? (
        <span className="w-full truncate text-xs text-muted-foreground">
          {messages(THREAD_ACTIVITY_LABELS[threadActivity(latest)])} · {latest.title}
        </span>
      ) : null}
    </button>
  );
}

function Picker(props: {
  readonly label: string;
  readonly value: string;
  readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select
      value={props.value}
      items={Object.fromEntries(props.items.map((item) => [item.value, item.label]))}
      onValueChange={(value) => {
        if (typeof value === "string") props.onChange(value);
      }}
    >
      <SelectTrigger aria-label={props.label} className="w-56 max-w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {props.items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ThreadList(props: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly machine: ((thread: EnvironmentThreadShell) => string) | undefined;
  readonly starter?: (thread: EnvironmentThreadShell) => string;
  readonly empty: string;
}) {
  const messages = useMessages();
  const navigate = useNavigate();
  if (props.threads.length === 0) {
    return <p className="text-sm text-muted-foreground">{props.empty}</p>;
  }
  const shown = props.threads.slice(0, ROW_LIMIT);
  return (
    <ul className="flex flex-col">
      {shown.map((thread) => {
        const activity = threadActivity(thread);
        return (
          <li key={`${thread.environmentId}:${thread.id}`}>
            <button
              type="button"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
                })
              }
              className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span
                className={cn(
                  "w-36 shrink-0 truncate text-xs",
                  activity === "idle" ? "text-muted-foreground" : "text-foreground",
                  activity === "failed" && "text-destructive",
                )}
              >
                {messages(THREAD_ACTIVITY_LABELS[activity])}
              </span>
              <span className="min-w-0 flex-1 truncate">{thread.title}</span>
              {props.machine ? (
                <span className="shrink-0 truncate text-xs text-muted-foreground">
                  {props.machine(thread)}
                </span>
              ) : null}
              {props.starter ? (
                <span className="shrink-0 truncate text-xs text-muted-foreground">
                  {props.starter(thread)}
                </span>
              ) : null}
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                <RelativeTime timestamp={thread.updatedAt} />
              </span>
            </button>
          </li>
        );
      })}
      {props.threads.length > ROW_LIMIT ? (
        <li className="px-1.5 pt-1 text-xs text-muted-foreground">
          <T>
            And <Var>{props.threads.length - ROW_LIMIT}</Var> more
          </T>
        </li>
      ) : null}
    </ul>
  );
}
