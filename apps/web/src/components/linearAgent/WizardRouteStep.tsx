import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import type {
  EnvironmentId,
  LinearAgentStatus,
  LinearAgentTeamOption,
  LinearAgentTeamRoute,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useProjects } from "../../state/entities";
import { useDraftPipelines } from "../chat/useDraftPipelines";
import { linearAgentEnvironment } from "../../state/linearAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Field, linearAgentFailureText } from "./linearAgentShared";
import { LinearProjectDefaults } from "./LinearProjectDefaults";

type TeamsState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly teams: ReadonlyArray<LinearAgentTeamOption> }
  | { readonly kind: "failed"; readonly message: string };

const SERVER_DEFAULT = "__default__";
const NO_PIPELINE = "__chat__";
const FROM_BINDING = "__binding__";

export function WizardRouteStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const listTeams = useAtomCommand(linearAgentEnvironment.listTeams, { reportFailure: false });
  const setEnabled = useAtomCommand(linearAgentEnvironment.setEnabled, { reportFailure: false });
  const connected = status.installs.filter((install) => install.status === "connected");
  const organizationKey = connected.map((install) => install.organizationId).join("\n");
  const [teams, setTeams] = useState<Readonly<Record<string, TeamsState>>>({});
  const [failure, setFailure] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads each workspace's teams from Linear through the host, an external fetch.
  useEffect(() => {
    let cancelled = false;
    for (const organizationId of organizationKey === "" ? [] : organizationKey.split("\n")) {
      void listTeams({ environmentId, input: { organizationId } }).then((result) => {
        if (cancelled) return;
        setTeams((current) => ({
          ...current,
          [organizationId]:
            result._tag === "Success"
              ? { kind: "ready", teams: result.value.teams }
              : { kind: "failed", message: linearAgentFailureText(result, "") },
        }));
      });
    }
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `listTeams` is a new closure each render; the organizations are the real input.
  }, [environmentId, organizationKey]);

  const toggleEnabled = async (enabled: boolean) => {
    setFailure(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (result._tag !== "Success")
      setFailure(linearAgentFailureText(result, gt`Could not change the switch.`));
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Choose which Linear teams may start work, and which J4 project it runs in. Without a
          pipeline, a mention starts a chat.
        </T>
      </p>
      <label className="flex items-center justify-between gap-3 rounded-xl border border-border/60 px-3 py-2">
        <span className="font-medium">
          <T>Linear agent enabled</T>
        </span>
        <Switch
          checked={status.enabled}
          disabled={status.installs.length === 0}
          onCheckedChange={(checked) => void toggleEnabled(Boolean(checked))}
          aria-label={gt`Linear agent enabled`}
        />
      </label>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {connected.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>Install the app in a workspace first.</T>
        </p>
      ) : null}
      {connected.map((install) => {
        const state = teams[install.organizationId] ?? { kind: "loading" as const };
        const listed = state.kind === "ready" ? state.teams : [];
        const removed = status.routes.filter(
          (route) =>
            route.organizationId === install.organizationId &&
            !listed.some((team) => team.id === route.teamId),
        );
        return (
          <section key={install.organizationId} className="space-y-2">
            <h3 className="font-medium">{install.organizationName}</h3>
            {state.kind === "loading" ? <Skeleton className="h-16 w-full" /> : null}
            {state.kind === "failed" ? (
              <p className="text-xs text-destructive">
                {state.message || gt`Could not load the teams from Linear.`}
              </p>
            ) : null}
            {listed.map((team) => (
              <TeamRouteRow
                key={team.id}
                environmentId={environmentId}
                organizationId={install.organizationId}
                team={team}
                route={status.routes.find(
                  (route) =>
                    route.organizationId === install.organizationId && route.teamId === team.id,
                )}
              />
            ))}
            {removed.map((route) => (
              <TeamRouteRow
                key={route.teamId}
                environmentId={environmentId}
                organizationId={install.organizationId}
                team={{ id: route.teamId, key: route.teamKey, name: route.teamName }}
                route={route}
              />
            ))}
            {state.kind === "ready" ? (
              <LinearProjectDefaults
                environmentId={environmentId}
                status={status}
                install={install}
              />
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function TeamRouteRow({
  environmentId,
  organizationId,
  team,
  route,
}: {
  readonly environmentId: EnvironmentId;
  readonly organizationId: string;
  readonly team: LinearAgentTeamOption;
  readonly route: LinearAgentTeamRoute | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const saveRoute = useAtomCommand(linearAgentEnvironment.saveRoute, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const { pipelines } = useDraftPipelines(environmentId, true);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const current = {
    enabled: route?.enabled ?? false,
    projectId: route?.projectId ?? null,
    defaultPipelineId: route?.defaultPipelineId ?? null,
    runtimeMode: route?.runtimeMode ?? null,
    allowedUserIds: route?.allowedUserIds ?? null,
    mirrorLinkedThreads: route?.mirrorLinkedThreads ?? true,
  };
  const accessRemoved = route?.accessRemoved === true;

  const save = async (patch: Partial<typeof current>) => {
    const next = { ...current, ...patch };
    setSaving(true);
    setFailure(null);
    const result = await saveRoute({
      environmentId,
      input: {
        route: {
          organizationId,
          teamId: team.id,
          teamKey: team.key,
          teamName: team.name,
          ...next,
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success")
      setFailure(linearAgentFailureText(result, gt`Could not save the route.`));
  };

  const projectTitle = projects.find((project) => project.id === current.projectId)?.title;
  const pipelineName = pipelines.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const idPrefix = `linear-agent-route-${team.id}`;
  return (
    <div className="space-y-3 rounded-xl border border-border/60 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="font-medium">{team.name}</span>{" "}
          <span className="text-xs text-muted-foreground">{team.key}</span>
          {accessRemoved ? (
            <Badge variant="warning" size="sm" className="ms-2">
              <T>Linear removed access</T>
            </Badge>
          ) : null}
        </div>
        <Switch
          checked={current.enabled}
          disabled={saving || accessRemoved}
          aria-label={gt`Allow ${{ team: team.name }}`}
          onCheckedChange={(checked) => void save({ enabled: Boolean(checked) })}
        />
      </div>
      {current.enabled ? (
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
                {projects.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.title}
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
          <Field
            label={gt`Allowed Linear user ids`}
            htmlFor={`${idPrefix}-users`}
            hint={gt`Empty: everyone on the team`}
          >
            <DraftInput
              id={`${idPrefix}-users`}
              size="sm"
              value={(current.allowedUserIds ?? []).join(", ")}
              disabled={saving}
              spellCheck={false}
              onCommit={(next) => {
                const ids = next
                  .split(/[\s,]+/)
                  .map((id) => id.trim())
                  .filter((id) => id !== "");
                const before = current.allowedUserIds ?? [];
                if (ids.join(",") === before.join(",")) return;
                void save({ allowedUserIds: ids.length === 0 ? null : ids });
              }}
            />
          </Field>
          <div className="flex items-start justify-between gap-3 sm:col-span-2">
            <div className="min-w-0">
              <label className="text-xs font-medium" htmlFor={`${idPrefix}-mirror`}>
                <T>Mirror linked threads</T>
              </label>
              <p className="text-xs text-muted-foreground">
                <T>
                  A thread you link to an issue of this team also shows up as a session in Linear.
                </T>
              </p>
            </div>
            <Switch
              id={`${idPrefix}-mirror`}
              checked={current.mirrorLinkedThreads}
              disabled={saving}
              onCheckedChange={(checked) => void save({ mirrorLinkedThreads: Boolean(checked) })}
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
