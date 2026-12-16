import type {
  EnvironmentId,
  JiraAgentPerson,
  JiraAgentProjectOption,
  JiraAgentProjectRoute,
  JiraAgentStatus,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { jiraAgentEnvironment } from "../../state/jiraAgent";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { useDraftPipelines } from "../chat/useDraftPipelines";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import {
  confirmJiraAgentDestructive,
  Field,
  findJiraAgentAccount,
  jiraAgentFailureText,
  type JiraAgentAccountRef,
} from "./jiraAgentShared";

type ProjectsState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly projects: ReadonlyArray<JiraAgentProjectOption> }
  | { readonly kind: "failed"; readonly message: string };

const SERVER_DEFAULT = "__default__";
const NO_PIPELINE = "__chat__";
const FROM_BINDING = "__binding__";
/** Unrouted projects listed at once; the filter narrows a long Jira site down. */
const UNROUTED_LIMIT = 25;

export function WizardRouteStep({
  environmentId,
  status,
  accountRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
  readonly accountRef: JiraAgentAccountRef | undefined;
}) {
  const gt = useGT();
  const listProjects = useAtomCommand(jiraAgentEnvironment.listProjects, { reportFailure: false });
  const setEnabled = useAtomCommand(jiraAgentEnvironment.setEnabled, { reportFailure: false });
  const account = accountRef === undefined ? undefined : findJiraAgentAccount(status, accountRef);
  const [projects, setProjects] = useState<ProjectsState>({ kind: "loading" });
  const [filter, setFilter] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const connected = account?.status === "connected";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the account's Jira projects through the host, an external fetch.
  useEffect(() => {
    if (accountRef === undefined || !connected) return;
    let cancelled = false;
    void listProjects({ environmentId, input: { accountId: accountRef } }).then((result) => {
      if (cancelled) return;
      setProjects(
        result._tag === "Success"
          ? { kind: "ready", projects: result.value.projects }
          : { kind: "failed", message: jiraAgentFailureText(result, "") },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `listProjects` is a new closure each render; the account is the real input.
  }, [environmentId, accountRef, connected]);

  const routes = status.routes.filter((route) => route.accountId === accountRef);
  const listed = projects.kind === "ready" ? projects.projects : [];
  const needle = filter.trim().toLowerCase();
  const matches = (key: string, name: string) =>
    needle === "" || key.toLowerCase().includes(needle) || name.toLowerCase().includes(needle);
  const routed = listed.filter((project) =>
    routes.some((route) => route.projectKey === project.key),
  );
  // Routes of projects Jira no longer lists stay editable, so they can be deleted.
  const orphaned = routes.filter(
    (route) => !listed.some((project) => project.key === route.projectKey),
  );
  const unrouted = listed
    .filter(
      (project) =>
        !routes.some((route) => route.projectKey === project.key) &&
        matches(project.key, project.name),
    )
    .slice(0, UNROUTED_LIMIT);

  const toggleEnabled = async (enabled: boolean) => {
    setFailure(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (result._tag !== "Success")
      setFailure(jiraAgentFailureText(result, gt`Could not change the switch.`));
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Choose which Jira projects may start work, and which J4 project it runs in. Without a
          pipeline, a trigger starts a chat. A Jira project can be routed by one agent account only.
        </T>
      </p>
      <label className="flex items-center justify-between gap-3 rounded-xl border border-border/60 px-3 py-2">
        <span className="font-medium">
          <T>Jira agent enabled</T>
        </span>
        <Switch
          checked={status.enabled}
          disabled={status.accounts.length === 0}
          onCheckedChange={(checked) => void toggleEnabled(Boolean(checked))}
          aria-label={gt`Jira agent enabled`}
        />
      </label>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {account === undefined ? (
        <p className="text-xs text-muted-foreground">
          <T>Choose an account first.</T>
        </p>
      ) : !connected ? (
        <p className="text-xs text-warning-foreground">
          <T>This account needs to reconnect before its projects can be loaded.</T>
        </p>
      ) : (
        <section className="space-y-2">
          <h3 className="font-medium">{account.displayName}</h3>
          {projects.kind === "loading" ? <Skeleton className="h-16 w-full" /> : null}
          {projects.kind === "failed" ? (
            <p className="text-xs text-destructive">
              {projects.message || gt`Could not load the projects from Jira.`}
            </p>
          ) : null}
          {routed.map((project) => (
            <ProjectRouteRow
              key={project.key}
              environmentId={environmentId}
              accountRef={account.accountId}
              project={project}
              route={routes.find((route) => route.projectKey === project.key)}
            />
          ))}
          {orphaned.map((route) => (
            <ProjectRouteRow
              key={route.projectKey}
              environmentId={environmentId}
              accountRef={account.accountId}
              project={{
                key: route.projectKey,
                name: route.projectName,
                routedByOtherAccount: false,
              }}
              route={route}
            />
          ))}
          {projects.kind === "ready" ? (
            <>
              <Input
                size="sm"
                value={filter}
                placeholder={gt`Find a Jira project`}
                aria-label={gt`Find a Jira project`}
                spellCheck={false}
                onChange={(event) => setFilter(event.target.value)}
              />
              {unrouted.map((project) => (
                <ProjectRouteRow
                  key={project.key}
                  environmentId={environmentId}
                  accountRef={account.accountId}
                  project={project}
                  route={undefined}
                />
              ))}
              {listed.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>This account sees no Jira projects.</T>
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      )}
    </div>
  );
}

function ProjectRouteRow({
  environmentId,
  accountRef,
  project,
  route,
}: {
  readonly environmentId: EnvironmentId;
  readonly accountRef: JiraAgentAccountRef;
  readonly project: JiraAgentProjectOption;
  readonly route: JiraAgentProjectRoute | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const saveRoute = useAtomCommand(jiraAgentEnvironment.saveRoute, { reportFailure: false });
  const deleteRoute = useAtomCommand(jiraAgentEnvironment.deleteRoute, { reportFailure: false });
  const projects = useProjects().filter((candidate) => candidate.environmentId === environmentId);
  const { pipelines } = useDraftPipelines(environmentId, true);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const current = {
    enabled: route?.enabled ?? false,
    projectId: route?.projectId ?? null,
    defaultPipelineId: route?.defaultPipelineId ?? null,
    runtimeMode: route?.runtimeMode ?? null,
    allowedPeople: route?.allowedPeople ?? [],
  };
  const lockedByOther = project.routedByOtherAccount && route === undefined;

  const save = async (patch: Partial<typeof current>) => {
    const next = { ...current, ...patch };
    setSaving(true);
    setFailure(null);
    const result = await saveRoute({
      environmentId,
      input: {
        route: {
          accountId: accountRef,
          projectKey: project.key,
          projectName: project.name,
          ...next,
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success")
      setFailure(jiraAgentFailureText(result, gt`Could not save the route.`));
  };

  const remove = async () => {
    const message = gt`Delete the route for ${{ project: project.key }}?\nIssues in this Jira project no longer start work here.`;
    if (!(await confirmJiraAgentDestructive(message))) return;
    setSaving(true);
    setFailure(null);
    const result = await deleteRoute({
      environmentId,
      input: { accountId: accountRef, projectKey: project.key },
    });
    setSaving(false);
    if (result._tag !== "Success")
      setFailure(jiraAgentFailureText(result, gt`Could not delete the route.`));
  };

  const projectTitle = projects.find((candidate) => candidate.id === current.projectId)?.title;
  const pipelineName = pipelines.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const idPrefix = `jira-agent-route-${project.key}`;
  return (
    <div className="space-y-3 rounded-xl border border-border/60 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="font-medium">{project.name || project.key}</span>{" "}
          <span className="text-xs text-muted-foreground">{project.key}</span>
          {lockedByOther ? (
            <Badge variant="warning" size="sm" className="ms-2">
              <T>Routed by another account</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {route ? (
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              disabled={saving}
              aria-label={gt`Delete the route for ${{ project: project.key }}`}
              onClick={() => void remove()}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
          <Switch
            checked={current.enabled}
            disabled={saving || lockedByOther}
            aria-label={gt`Allow ${{ project: project.key }}`}
            onCheckedChange={(checked) => void save({ enabled: Boolean(checked) })}
          />
        </div>
      </div>
      {route ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={gt`J4 project`} htmlFor={`${idPrefix}-project`}>
            <Select
              value={current.projectId ?? FROM_BINDING}
              disabled={saving}
              onValueChange={(value) =>
                void save({ projectId: value === FROM_BINDING ? null : (value as ProjectId) })
              }
            >
              <SelectTrigger size="sm" id={`${idPrefix}-project`}>
                <SelectValue>
                  {current.projectId === null
                    ? gt`From issue tracker binding`
                    : (projectTitle ?? gt`Choose a project`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={FROM_BINDING}>
                  <T>From issue tracker binding</T>
                </SelectItem>
                {projects.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          <Field label={gt`Default pipeline`} htmlFor={`${idPrefix}-pipeline`}>
            <Select
              value={current.defaultPipelineId ?? NO_PIPELINE}
              disabled={saving}
              onValueChange={(value) =>
                void save({
                  defaultPipelineId: value === NO_PIPELINE ? null : (value as PipelineId),
                })
              }
            >
              <SelectTrigger size="sm" id={`${idPrefix}-pipeline`}>
                <SelectValue>{pipelineName ?? gt`None, start a chat`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={NO_PIPELINE}>
                  <T>None, start a chat</T>
                </SelectItem>
                {pipelines.map((pipeline) => (
                  <SelectItem key={pipeline.id} value={pipeline.id}>
                    {pipeline.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          <Field label={gt`Permissions`} htmlFor={`${idPrefix}-runtime`}>
            <Select
              value={current.runtimeMode ?? SERVER_DEFAULT}
              disabled={saving}
              onValueChange={(value) =>
                void save({ runtimeMode: value === SERVER_DEFAULT ? null : (value as RuntimeMode) })
              }
            >
              <SelectTrigger size="sm" id={`${idPrefix}-runtime`}>
                <SelectValue>
                  {current.runtimeMode === null
                    ? gt`Server default`
                    : m(runtimeModeConfig[current.runtimeMode].label)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={SERVER_DEFAULT}>
                  <T>Server default</T>
                </SelectItem>
                {runtimeModeOptions.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {m(runtimeModeConfig[mode].label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          <div className="sm:col-span-2">
            <AllowedPeople
              environmentId={environmentId}
              accountRef={accountRef}
              projectKey={project.key}
              people={current.allowedPeople}
              disabled={saving}
              onChange={(allowedPeople) => void save({ allowedPeople })}
            />
          </div>
        </div>
      ) : null}
      {current.enabled && projects.length === 0 ? (
        <p className="text-xs text-warning-foreground">
          <T>Add a project to this host first.</T>
        </p>
      ) : null}
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </div>
  );
}

/** Who may start work in a route: empty lets everyone with access to the issue. Search runs on submit. */
function AllowedPeople({
  environmentId,
  accountRef,
  projectKey,
  people,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly accountRef: JiraAgentAccountRef;
  readonly projectKey: string;
  readonly people: ReadonlyArray<JiraAgentPerson>;
  readonly disabled: boolean;
  readonly onChange: (people: ReadonlyArray<JiraAgentPerson>) => void;
}) {
  const gt = useGT();
  const findUsers = useAtomCommand(jiraAgentEnvironment.findUsers, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ReadonlyArray<JiraAgentPerson> | null>(null);
  const [searching, setSearching] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const search = async () => {
    if (query.trim() === "") return;
    setSearching(true);
    setFailure(null);
    const result = await findUsers({
      environmentId,
      input: { accountId: accountRef, query: query.trim(), projectKey },
    });
    setSearching(false);
    if (result._tag === "Success") setFound(result.value.users);
    else setFailure(jiraAgentFailureText(result, gt`Could not search Jira users.`));
  };

  const candidates = (found ?? []).filter(
    (user) => !people.some((person) => person.accountId === user.accountId),
  );
  return (
    <Field
      label={gt`Allowed people`}
      hint={gt`Empty: anyone with access to the issue, except portal customers and apps`}
    >
      <div className="space-y-2">
        {people.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {people.map((person) => (
              <li key={person.accountId}>
                <Badge variant="outline" size="lg">
                  {person.displayName || person.accountId}
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={gt`Remove ${{ person: person.displayName || person.accountId }}`}
                    className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() =>
                      onChange(people.filter((entry) => entry.accountId !== person.accountId))
                    }
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <Input
            size="sm"
            className="min-w-0 flex-1"
            value={query}
            disabled={disabled}
            placeholder={gt`Search Jira users`}
            aria-label={gt`Search Jira users`}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={disabled || searching || query.trim() === ""}
          >
            {searching ? <Spinner className="size-3.5" /> : null}
            <T>Search</T>
          </Button>
        </form>
        {found !== null && candidates.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No more matching users.</T>
          </p>
        ) : null}
        {candidates.length > 0 ? (
          <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
            {candidates.map((user) => (
              <li
                key={user.accountId}
                className="flex items-center justify-between gap-2 px-2.5 py-1"
              >
                <span className="min-w-0 truncate text-xs">
                  {user.displayName || user.accountId}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => onChange([...people, user])}
                >
                  <T>Allow</T>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      </div>
    </Field>
  );
}
