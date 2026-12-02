import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  LABSERVANT_SOURCE_TARGET,
  type LabServantAction,
  type LabServantActionResult,
  type LabServantBrowser,
  type LabServantEnabledSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";

import { openUrlInPreview } from "../../browser/openFileInPreview";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { LabServantLogo } from "../Icons";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { LabServantCreateDialog } from "./LabServantDialogs";
import {
  LabServantEnvironmentListItem,
  LabServantSourceListItem,
  LabServantTargetPane,
} from "./LabServantEnvironmentsView";
import { LabServantImportCard } from "./LabServantImportCard";
import { LabServantJobFeed, LabServantJobListItem, LabServantNoJob } from "./LabServantJobsView";
import { LabServantThreadContext } from "./environment/labservantThreadContext";
import { useLabServantAct } from "./environment/useLabServantCommands";
import { LabServantBrowserActions } from "./LabServantBrowserActions";
import {
  isLabServantJobActive,
  shortLabServantName,
  sortLabServantEnvironments,
  sortLabServantJobs,
  type LabServantSearch,
} from "./labservantPage.logic";
import { useLabServantPanelStore } from "./labservantPanelStore";
import { LabServantPreferences } from "./LabServantPreferences";
import { useLabServantEnvironmentIds, useLabServantSnapshot } from "./labservantState";
import { labservantTargetFor } from "./labservantState.logic";
import { LabServantEmpty, openLabServantUrl } from "./labservantUi";

const LISTS = [
  {
    value: "environments",
    label: msg("Environments", { $context: "tab: LabServant environments" }),
  },
  { value: "jobs", label: msg("Jobs", { $context: "tab: LabServant jobs" }) },
] as const;

const NO_ENVIRONMENT = "" as EnvironmentId;

interface ThreadLink {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly onOpenTerminal: (() => void) | null;
  /** The target the thread's project folder is, on the panel's server. */
  readonly target: string | null;
}

/**
 * LabServant in a chat's side panel: every server's environments and jobs, opening on the
 * checkout the thread's project folder is. Two columns once the panel is wide enough.
 */
export function LabServantPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly visible: boolean;
  readonly onOpenTerminal: (() => void) | null;
}) {
  const gt = useGT();
  const threadKey = scopedThreadKey(props.threadRef);
  const stored = useLabServantPanelStore((state) => state.locations.get(threadKey));
  const navigate = (next: LabServantSearch) =>
    useLabServantPanelStore.getState().navigate(props.threadRef, next);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const enabledIds = useLabServantEnvironmentIds();
  const threadEnvironmentId = props.threadRef.environmentId;
  const connected = environments.filter((environment) =>
    enabledIds.includes(environment.environmentId),
  );
  const asked = stored?.env === undefined ? null : EnvironmentId.make(stored.env);
  const environmentId =
    (asked !== null && enabledIds.includes(asked) ? asked : null) ??
    [threadEnvironmentId, primaryEnvironmentId].find(
      (id) => id !== null && enabledIds.includes(id),
    ) ??
    enabledIds[0] ??
    null;
  const live = useLabServantSnapshot(environmentId);
  const snapshot = live.data?.enabled === true ? live.data : null;
  const threadTarget =
    environmentId === threadEnvironmentId
      ? labservantTargetFor(snapshot, props.workspaceRoot)
      : null;
  const search: LabServantSearch =
    stored ??
    (threadTarget === null
      ? {}
      : threadTarget === LABSERVANT_SOURCE_TARGET
        ? { view: "source" }
        : { environment: threadTarget });
  const env = environmentId === null ? {} : { env: environmentId };
  const preferences = search.view === "settings";
  const { create: _create, ...withoutCreate } = search;
  const { canAct, act } = useLabServantAct(environmentId ?? NO_ENVIRONMENT);
  const settings = useServerConfigs().get(environmentId ?? NO_ENVIRONMENT)?.settings.labservant;
  const canCreate = snapshot !== null && snapshot.configured.ok && canAct && !preferences;
  const thread: ThreadLink = {
    threadRef: props.threadRef,
    visible: props.visible,
    onOpenTerminal: props.onOpenTerminal,
    target: threadTarget,
  };

  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b ps-3 pe-2">
        {preferences ? (
          <Button
            size="icon-xs"
            variant="ghost"
            className="-ms-1.5"
            aria-label={gt("Back to LabServant")}
            onClick={() => navigate(env)}
          >
            <ArrowLeftIcon />
          </Button>
        ) : (
          <LabServantLogo className="size-4 shrink-0" />
        )}
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          {preferences ? <T>LabServant preferences</T> : "LabServant"}
        </h2>
        {connected.length > 1 && environmentId !== null ? (
          <Select
            value={environmentId}
            onValueChange={(value) => {
              if (value !== null) navigate({ env: value });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-40"
              aria-label={gt("Environment", { $context: "a T3 Code server to pick" })}
            >
              <SelectValue>
                {connected.find((environment) => environment.environmentId === environmentId)
                  ?.label ?? environmentId}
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
                  size="xs"
                  variant="ghost"
                  aria-label={gt("LabServant preferences")}
                  onClick={() => navigate({ ...env, view: "settings" })}
                />
              }
            >
              <SlidersHorizontalIcon />
              <span className="hidden @xs:inline">
                <T context="button, LabServant preferences">Preferences</T>
              </span>
            </TooltipTrigger>
            <TooltipPopup>
              <T>LabServant preferences</T>
            </TooltipPopup>
          </Tooltip>
        )}
        {canCreate ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt("New environment")}
                  onClick={() => navigate({ ...search, create: true })}
                />
              }
            >
              <PlusIcon />
              <span className="hidden @xs:inline">
                <T context="button, create a new LabServant environment">New env</T>
              </span>
            </TooltipTrigger>
            <TooltipPopup>
              <T>New environment</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {environmentId === null ? (
        <LabServantEmpty
          title={gt("LabServant is off")}
          description={
            <T>
              Turn it on for a server in{" "}
              <Link to="/settings/labs" className="underline underline-offset-2">
                Settings → Labs
              </Link>
              .
            </T>
          }
        />
      ) : live.error ? (
        <LabServantEmpty title={gt("Could not load LabServant")} description={live.error} />
      ) : snapshot === null ? (
        <p className="p-4 text-sm text-muted-foreground" role="status">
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
          browser={settings?.browser ?? "default"}
          canAct={canAct}
          act={act}
          search={withoutCreate}
          env={env}
          select={navigate}
          thread={thread}
        />
      )}
      {environmentId === null || snapshot === null || settings === undefined ? null : (
        <LabServantCreateDialog
          environmentId={environmentId}
          snapshot={snapshot}
          settings={settings}
          open={search.create === true && canCreate}
          onClose={() => navigate(withoutCreate)}
          onCreated={(job) => navigate({ ...env, view: "jobs", job: job.id })}
        />
      )}
    </div>
  );
}

/** One server's environments and jobs: the list to pick from, and the picked one beside it. */
function LabServantBody({
  environmentId,
  snapshot,
  browser,
  canAct,
  act,
  search,
  env,
  select,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
  readonly browser: LabServantBrowser;
  readonly canAct: boolean;
  readonly act: (action: LabServantAction) => Promise<LabServantActionResult | null>;
  readonly search: LabServantSearch;
  readonly env: { readonly env?: string };
  readonly select: (next: LabServantSearch) => void;
  readonly thread: ThreadLink;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openUrl = async (url: string) => {
    const result = await openUrlInPreview({ threadRef: thread.threadRef, url, openPreview });
    if (result._tag === "Success") return;
    openLabServantUrl(url);
  };
  const openClientLogin = async (target: string) => {
    const result = await act({ _tag: "loginLink", environmentId: target });
    if (result?._tag === "url") void openUrl(result.url);
  };
  const jobsList = search.view === "jobs";
  const environments = sortLabServantEnvironments(snapshot.environments);
  const jobs = sortLabServantJobs(snapshot.jobs);
  const activeJobCount = jobs.filter(isLabServantJobActive).length;
  const latestJobFailed = activeJobCount === 0 && jobs[0]?.status === "failed";
  const targetName = (target: string) =>
    target === LABSERVANT_SOURCE_TARGET
      ? gt("Source checkout")
      : shortLabServantName(
          snapshot.environments.find((environment) => environment.id === target)?.name ?? target,
        );
  const jobOf = (id: string | undefined) =>
    id === undefined ? undefined : snapshot.jobs.find((job) => job.id === id);
  // What is picked: a job, the source, an environment, or nothing yet.
  const named = jobsList
    ? search.job !== undefined
    : search.view === "source" || search.environment !== undefined;
  const back = () => select(jobsList ? { ...env, view: "jobs" } : env);
  const showImport = snapshot.importNeeded && environments.length === 0;
  // The thread's own browser shows any target's site; its terminal starts in its own checkout only.
  const lend = (target: string) => ({
    threadRef: thread.threadRef,
    visible: thread.visible,
    openTerminal: target === thread.target ? thread.onOpenTerminal : null,
  });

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
        <LabServantThreadContext value={lend(LABSERVANT_SOURCE_TARGET)}>
          <LabServantTargetPane
            environmentId={environmentId}
            target={LABSERVANT_SOURCE_TARGET}
            environment={null}
            tab={search.tab}
            onTab={(next) => select({ ...env, view: "source", tab: next })}
            onBack={back}
          />
        </LabServantThreadContext>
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
              It may have been removed.{" "}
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
      <LabServantThreadContext value={lend(environment.id)}>
        <LabServantTargetPane
          key={environment.id}
          environmentId={environmentId}
          target={environment.id}
          environment={environment}
          tab={search.tab}
          onTab={(next) => select({ ...env, environment: environment.id, tab: next })}
          onBack={back}
        />
      </LabServantThreadContext>
    );
  })();
  const currentEnvironment =
    jobsList || search.view === "source"
      ? null
      : (search.environment ?? (showImport ? null : (environments[0]?.id ?? null)));
  const currentJob = jobsList ? (search.job ?? jobs[0]?.id ?? null) : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {/* A narrow panel has room for one of the two: the list, or what was picked from it. */}
      <div
        className={cn(
          "min-h-0 w-full shrink-0 flex-col @3xl:flex @3xl:w-72 @3xl:border-e",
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
                {value === "jobs" && activeJobCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-2xs text-info-foreground tabular-nums">
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
                    {activeJobCount}
                  </span>
                ) : value === "jobs" && latestJobFailed ? (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
                ) : null}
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
            <nav
              aria-label={gt("LabServant environments")}
              className="flex flex-col gap-3 p-2 pt-1.5"
            >
              {snapshot.source.path === "" ? null : (
                <div className="flex flex-col gap-1">
                  <div className="px-2 text-2xs font-medium tracking-wider text-muted-foreground uppercase">
                    <T context="sidebar section heading for the LabServant source checkout">
                      Source
                    </T>
                  </div>
                  <ul className="space-y-0.5">
                    <LabServantSourceListItem
                      snapshot={snapshot}
                      current={search.view === "source"}
                      launchActions={
                        snapshot.source.siteUrl !== null || snapshot.source.ready ? (
                          <LabServantBrowserActions
                            target={LABSERVANT_SOURCE_TARGET}
                            name={gt("Source checkout")}
                            siteUrl={snapshot.source.siteUrl}
                            ready={snapshot.source.ready}
                            browser={browser}
                            canAct={canAct}
                            finderAvailable={snapshot.capabilities.finder}
                            act={act}
                            onClientOpenSite={() => {
                              if (snapshot.source.siteUrl !== null) {
                                void openUrl(snapshot.source.siteUrl);
                              }
                            }}
                            onClientLogin={() => void openClientLogin(LABSERVANT_SOURCE_TARGET)}
                            compact
                          />
                        ) : null
                      }
                      onSelect={() => select({ ...env, view: "source" })}
                    />
                  </ul>
                </div>
              )}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between px-2 text-2xs font-medium tracking-wider text-muted-foreground uppercase">
                  <span>
                    <T context="sidebar section heading for LabServant environments">
                      Environments
                    </T>
                  </span>
                  <span className="tabular-nums">{environments.length}</span>
                </div>
                {environments.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                    <T>No environments yet.</T>
                  </p>
                ) : (
                  <ul className="space-y-0.5">
                    {environments.map((environment) => (
                      <LabServantEnvironmentListItem
                        key={environment.id}
                        environment={environment}
                        job={jobOf(environment.activeJobId)}
                        current={environment.id === currentEnvironment}
                        launchActions={
                          environment.status === "ready" ? (
                            <LabServantBrowserActions
                              target={environment.id}
                              name={environment.name}
                              siteUrl={environment.siteUrl}
                              ready
                              browser={browser}
                              canAct={canAct}
                              finderAvailable={snapshot.capabilities.finder}
                              act={act}
                              onClientOpenSite={() => {
                                if (environment.siteUrl !== null) void openUrl(environment.siteUrl);
                              }}
                              onClientLogin={() => void openClientLogin(environment.id)}
                              compact
                            />
                          ) : null
                        }
                        onSelect={(id) => select({ ...env, environment: id })}
                      />
                    ))}
                  </ul>
                )}
              </div>
            </nav>
          )}
        </ScrollArea>
      </div>
      <ScrollArea className={cn("min-h-0 min-w-0 flex-1", named ? "block" : "hidden @3xl:block")}>
        <div className="flex min-h-full flex-col">{main}</div>
      </ScrollArea>
    </div>
  );
}
