import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  LABSERVANT_SOURCE_TARGET,
  type LabServantEnabledSnapshot,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { PlusIcon, SlidersHorizontalIcon } from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { LabServantCreateDialog } from "./LabServantDialogs";
import {
  LabServantEnvironmentListItem,
  LabServantSourceListItem,
  LabServantTargetPane,
} from "./LabServantEnvironmentsView";
import { LabServantImportCard } from "./LabServantImportCard";
import { LabServantJobFeed, LabServantJobListItem, LabServantNoJob } from "./LabServantJobsView";
import {
  shortLabServantName,
  sortLabServantEnvironments,
  sortLabServantJobs,
  type LabServantSearch,
} from "./labservantPage.logic";
import { LabServantPreferences } from "./LabServantPreferences";
import {
  labservantAct,
  useLabServantEnvironmentIds,
  useLabServantSnapshot,
} from "./labservantState";
import { LabServantEmpty } from "./labservantUi";

const LISTS = [
  {
    value: "environments",
    label: msg("Environments", { $context: "tab: LabServant environments" }),
  },
  { value: "jobs", label: msg("Jobs", { $context: "tab: LabServant jobs" }) },
] as const;

const NO_ENVIRONMENT = "" as EnvironmentId;

export function LabServantPage() {
  const search = useSearch({ from: "/_chat/labservant" });
  const navigate = useNavigate();
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const enabledIds = useLabServantEnvironmentIds();
  // Only servers with LabServant on can be picked; a connected one with it off says so.
  const connected = environments.filter((environment) =>
    enabledIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const turnedOff =
    asked === null
      ? enabledIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !enabledIds.includes(asked);
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const select = (next: LabServantSearch) =>
    void navigate({ to: "/labservant", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: LabServantSearch) => void navigate({ to: "/labservant", search: next });
  const pinned = environmentId ?? search.env;
  const env = pinned === undefined ? {} : { env: pinned };
  const away =
    asked !== null && environmentId === null && !turnedOff
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const preferences = search.view === "settings";
  const { create: _create, ...withoutCreate } = search;
  const live = useLabServantSnapshot(environmentId);
  const snapshot = live.data?.enabled === true ? live.data : null;
  const canAct = useAtomValue(labservantAct.permissionAtom(environmentId ?? NO_ENVIRONMENT));
  const configs = useServerConfigs();
  const settings =
    environmentId === null ? undefined : configs.get(environmentId)?.settings.labservant;
  const canCreate = snapshot !== null && snapshot.configured.ok && canAct && !preferences;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} reserveNativeControls className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt("LabServant breadcrumb")} className="flex-1">
            <WorkspaceBreadcrumbItem current={!preferences}>
              {preferences ? (
                <button
                  type="button"
                  onClick={() => go(env)}
                  className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <WorkspaceBreadcrumbText>LabServant</WorkspaceBreadcrumbText>
                </button>
              ) : (
                <h1 className="truncate">LabServant</h1>
              )}
            </WorkspaceBreadcrumbItem>
            {preferences ? (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">
                    <T>Preferences</T>
                  </h1>
                </WorkspaceBreadcrumbItem>
              </>
            ) : null}
          </WorkspaceBreadcrumb>
          {(connected.length > 1 && environmentId !== null) ||
          ((away !== null || turnedOff) && connected.length > 0) ? (
            <Select
              value={environmentId ?? asked}
              onValueChange={(value) => {
                if (value !== null) select({ env: value });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt("Environment", { $context: "a T3 Code server to pick" })}
              >
                <SelectValue>
                  {away ??
                    (turnedOff
                      ? environments.find((environment) => environment.environmentId === asked)
                          ?.label
                      : undefined) ??
                    connected.find((environment) => environment.environmentId === environmentId)
                      ?.label ??
                    environmentId}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {environmentId === null || preferences || snapshot === null ? null : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt("LabServant preferences")}
                    onClick={() => go({ ...env, view: "settings" })}
                  />
                }
              >
                <SlidersHorizontalIcon />
              </TooltipTrigger>
              <TooltipPopup>
                <T>LabServant preferences</T>
              </TooltipPopup>
            </Tooltip>
          )}
          {canCreate ? (
            <Button size="sm" variant="outline" onClick={() => select({ ...search, create: true })}>
              <PlusIcon />
              <T>New environment</T>
            </Button>
          ) : null}
        </WorkspacePageHeader>
        {away !== null ? (
          <LabServantEmpty
            title={gt("{name} is not connected", { name: away })}
            description={gt(
              "Its environments show again when it reconnects. Pick another server to see its own.",
            )}
          />
        ) : turnedOff || (live.data !== null && !live.data.enabled) ? (
          <LabServantEmpty
            title={gt("LabServant is off")}
            description={
              <T>
                Turn it on for this server in{" "}
                <Link to="/settings/labs" className="underline underline-offset-2">
                  Settings → Labs
                </Link>
                .
              </T>
            }
          />
        ) : environmentId === null ? (
          <LabServantEmpty
            title={gt("No environment connected")}
            description={gt("Connect an environment to manage its LabServant environments.")}
          />
        ) : live.error ? (
          <LabServantEmpty title={gt("Could not load LabServant")} description={live.error} />
        ) : snapshot === null ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            <T>Loading LabServant…</T>
          </p>
        ) : preferences ? (
          <ScrollArea className="min-h-0 flex-1">
            <LabServantPreferences environmentId={environmentId} />
          </ScrollArea>
        ) : !snapshot.configured.ok && !snapshot.importNeeded ? (
          <LabServantEmpty
            title={gt("LabServant isn't set up")}
            description={
              <>
                {snapshot.configured.problem ?? null}{" "}
                <T>
                  Check its folders in{" "}
                  <Link to="/settings/labs" className="underline underline-offset-2">
                    Settings → Labs
                  </Link>
                  .
                </T>
              </>
            }
          />
        ) : (
          <LabServantBody
            key={environmentId}
            environmentId={environmentId}
            snapshot={snapshot}
            search={withoutCreate}
            env={env}
            select={select}
          />
        )}
        {environmentId === null || snapshot === null || settings === undefined ? null : (
          <LabServantCreateDialog
            environmentId={environmentId}
            snapshot={snapshot}
            settings={settings}
            open={search.create === true && canCreate}
            onClose={() => select(withoutCreate)}
            onCreated={(job) => go({ ...env, view: "jobs", job: job.id })}
          />
        )}
      </div>
    </SidebarInset>
  );
}

/** One server's environments and jobs: the list to pick from, and the picked one beside it. */
function LabServantBody({
  environmentId,
  snapshot,
  search,
  env,
  select,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
  readonly search: LabServantSearch;
  readonly env: { readonly env?: string };
  readonly select: (next: LabServantSearch) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const jobsList = search.view === "jobs";
  const environments = sortLabServantEnvironments(snapshot.environments);
  const jobs = sortLabServantJobs(snapshot.jobs);
  const targetName = (target: string) =>
    target === LABSERVANT_SOURCE_TARGET
      ? gt("Source checkout")
      : shortLabServantName(
          snapshot.environments.find((environment) => environment.id === target)?.name ?? target,
        );
  const jobOf = (id: string | undefined) =>
    id === undefined ? undefined : snapshot.jobs.find((job) => job.id === id);
  // What the address names: a job, the source, an environment, or nothing yet.
  const named = jobsList
    ? search.job !== undefined
    : search.view === "source" || search.environment !== undefined;
  const back = () => select(jobsList ? { ...env, view: "jobs" } : env);
  const showImport = snapshot.importNeeded && environments.length === 0;

  const main = (() => {
    if (jobsList) {
      const job =
        search.job === undefined ? jobs[0] : jobs.find((candidate) => candidate.id === search.job);
      if (job === undefined) {
        return search.job === undefined ? (
          <LabServantEmpty
            title={gt("No jobs yet")}
            description={gt("Creating, updating or testing an environment runs a job.")}
          />
        ) : (
          <LabServantNoJob onBack={back} />
        );
      }
      return (
        <LabServantJobFeed
          key={job.id}
          environmentId={environmentId}
          job={job}
          targetName={targetName(job.target)}
          onBack={back}
        />
      );
    }
    if (search.view === "source") {
      return (
        <LabServantTargetPane
          environmentId={environmentId}
          target={LABSERVANT_SOURCE_TARGET}
          environment={null}
          tab={search.tab}
          onTab={(next) => select({ ...env, view: "source", tab: next })}
          onBack={back}
        />
      );
    }
    if (search.environment === undefined && showImport) {
      return <LabServantImportCard environmentId={environmentId} snapshot={snapshot} />;
    }
    const environment =
      search.environment === undefined
        ? environments[0]
        : environments.find((candidate) => candidate.id === search.environment);
    if (environment === undefined) {
      return search.environment === undefined ? (
        <LabServantEmpty
          title={gt("No environments yet")}
          description={gt(
            "An environment is a separate checkout with its own copy of a client database. Create one with New environment.",
          )}
        />
      ) : (
        <LabServantEmpty
          title={gt("This environment is not here")}
          description={
            <T>
              This server has no environment with that link.{" "}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2 hover:text-foreground"
                onClick={back}
              >
                Back to the environments
              </button>
            </T>
          }
        />
      );
    }
    return (
      <LabServantTargetPane
        key={environment.id}
        environmentId={environmentId}
        target={environment.id}
        environment={environment}
        tab={search.tab}
        onTab={(next) => select({ ...env, environment: environment.id, tab: next })}
        onBack={back}
      />
    );
  })();
  const currentEnvironment =
    jobsList || search.view === "source"
      ? null
      : (search.environment ?? (showImport ? null : (environments[0]?.id ?? null)));
  const currentJob = jobsList ? (search.job ?? jobs[0]?.id ?? null) : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {/* Below md there is room for one of the two: the list, or what was picked from it. */}
      <div
        className={cn(
          "min-h-0 w-full shrink-0 flex-col md:flex md:w-72 md:border-e",
          named ? "hidden" : "flex",
        )}
      >
        <div className="p-2 pb-1">
          <ToggleGroup
            aria-label={gt("What to list")}
            className="w-full *:flex-1"
            value={[jobsList ? "jobs" : "environments"]}
            onValueChange={(next) => {
              if (next[0] === "jobs") select({ ...env, view: "jobs" });
              else if (next[0] === "environments") select(env);
            }}
          >
            {LISTS.map(({ value, label }) => (
              <Toggle key={value} value={value}>
                {resolve(label)}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          {jobsList ? (
            <nav aria-label={gt("LabServant jobs")} className="p-2 pt-1">
              {jobs.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  <T>No jobs yet.</T>
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {jobs.map((job) => (
                    <LabServantJobListItem
                      key={job.id}
                      job={job}
                      targetName={targetName(job.target)}
                      current={job.id === currentJob}
                      onSelect={(jobId) => select({ ...env, view: "jobs", job: jobId })}
                    />
                  ))}
                </ul>
              )}
            </nav>
          ) : (
            <nav aria-label={gt("LabServant environments")} className="p-2 pt-1">
              <ul className="space-y-0.5">
                {snapshot.source.path === "" ? null : (
                  <LabServantSourceListItem
                    snapshot={snapshot}
                    current={search.view === "source"}
                    onSelect={() => select({ ...env, view: "source" })}
                  />
                )}
                {environments.map((environment) => (
                  <LabServantEnvironmentListItem
                    key={environment.id}
                    environment={environment}
                    job={jobOf(environment.activeJobId)}
                    current={environment.id === currentEnvironment}
                    onSelect={(id) => select({ ...env, environment: id })}
                  />
                ))}
              </ul>
              {environments.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  <T>No environments yet.</T>
                </p>
              ) : null}
            </nav>
          )}
        </ScrollArea>
      </div>
      <ScrollArea className={cn("min-h-0 min-w-0 flex-1", named ? "block" : "hidden md:block")}>
        <div className="flex min-h-full flex-col">{main}</div>
      </ScrollArea>
    </div>
  );
}
