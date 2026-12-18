import { useAtomValue } from "@effect/atom-react";
import {
  linearAgentBlockedText,
  linearAgentPublicUrlWarning,
  linearAgentStateLabel,
} from "@t3tools/client-runtime/linear-agent/presentation";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  LinearAgentStatus,
  LinearAgentTeamOption,
  LinearAgentInstall,
  LinearAgentTeamRoute,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { useProjects } from "../../../state/entities";
import {
  linearAgentEnvironment,
  useLinearAgentPublicAccess,
  useLinearAgentStatus,
} from "../../../state/linearAgent";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { RUNTIME_MODE_CHOICES } from "../../threads/thread-settings-options";
import type { SettingsTarget } from "../settings-environment-filter";
import { SelectRow } from "../SettingsScheduledTasksRouteScreen";
import { LinearAgentMachines } from "./LinearAgentMachines";
import { LinearProjectDefaults } from "./LinearProjectDefaults";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const SERVER_DEFAULT = "__default__";
const NO_PIPELINE = "__chat__";
const FROM_BINDING = "__binding__";

/** The server's own words for a failed Linear agent request, else the fallback. */
function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

/**
 * The Linear agent for each selected environment: status, workspaces, the master switch and the
 * per-team routing. The first-time setup (public URL, Linear app, install, test) stays on
 * desktop, web and the CLI.
 */
export function LinearAgentSection(props: { readonly environments: readonly SettingsTarget[] }) {
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentLinearAgent
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={props.environments.length > 1 ? environment.label : null}
        />
      ))}
    </>
  );
}

function EnvironmentLinearAgent(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const query = useLinearAgentStatus(props.environmentId);
  // Hosts without the Linear agent answer with an error; show nothing for them.
  return query.data === null ? null : (
    <LinearAgentBlock
      environmentId={props.environmentId}
      environmentLabel={props.label}
      status={query.data}
    />
  );
}

function LinearAgentBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, status } = props;
  const canEdit = useAtomValue(linearAgentEnvironment.saveApp.permissionAtom(environmentId));
  const publicAccess = useLinearAgentPublicAccess(environmentId);
  const setEnabled = useAtomCommand(linearAgentEnvironment.setEnabled, { reportFailure: false });
  const disconnect = useAtomCommand(linearAgentEnvironment.disconnectWorkspace, {
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const blocked = status.state === "blocked";
  const locked = blocked || !canEdit;
  const title = gt`Linear agent`;

  const toggle = async (enabled: boolean) => {
    setFailure(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (result._tag !== "Success")
      setFailure(failureText(result, gt`Could not change the switch.`));
  };
  const confirmDisconnect = (organizationId: string, organizationName: string) =>
    Dialog.confirm({
      title: gt`Disconnect ${{ workspace: organizationName }}?`,
      message: gt`This revokes J4's access to the workspace, ends its active Linear sessions and deletes its team routes.`,
      confirmText: gt`Disconnect workspace`,
      destructive: true,
      onConfirm: () => {
        setFailure(null);
        void disconnect({ environmentId, input: { organizationId } }).then((result) => {
          if (result._tag !== "Success")
            setFailure(failureText(result, gt`Could not disconnect the workspace.`));
        });
      },
    });

  const check = status.publicUrlCheck;
  const publicUrlValue =
    status.publicUrl === null
      ? gt`Not set`
      : check === null
        ? status.publicUrl
        : check.ok
          ? check.latencyMs === null
            ? gt`${{ url: status.publicUrl }} · Reachable`
            : gt`${{ url: status.publicUrl }} · Reachable · ${{ ms: check.latencyMs }} ms`
          : gt`${{ url: status.publicUrl }} · ${{ message: check.message ?? gt`Not reachable` }}`;
  const footer = [
    blocked
      ? linearAgentBlockedText(status, messages)
      : gt`Mention or assign J4 in Linear to start a chat or pipeline here and follow it in the issue.`,
    status.state === "setup-needed" ? gt`Finish setup on desktop or with t3 linear setup.` : null,
    blocked ? null : linearAgentPublicUrlWarning(status, publicAccess, messages),
    failure,
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <>
      <SettingsSection
        title={
          props.environmentLabel === null
            ? title
            : gt`Linear agent · ${{ environment: props.environmentLabel }}`
        }
        footer={footer}
      >
        <SettingsRow
          icon="circle.inset.filled"
          label={gt`Status`}
          value={linearAgentStateLabel(status, messages)}
          valuePosition="trailing"
        />
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Linear agent enabled`}
          value={status.enabled}
          disabled={locked || status.installs.length === 0}
          onValueChange={(value) => void toggle(value)}
        />
        {status.publicUrl !== null ? (
          <SettingsRow
            icon="globe"
            label={gt`Public URL`}
            value={publicUrlValue}
            valuePosition="below"
          />
        ) : null}
        {status.installs.map((install) => (
          <SettingsRow
            key={install.organizationId}
            icon="person.2"
            label={install.organizationName}
            value={
              install.status === "connected"
                ? gt`${{ app: install.appUserName }} · Tap to disconnect`
                : install.status === "needs-reconnect"
                  ? gt`${{ app: install.appUserName }} · Needs reconnect · Tap to disconnect`
                  : gt`${{ app: install.appUserName }} · Revoked · Tap to disconnect`
            }
            valuePosition="below"
            // A policy block still allows disconnecting, so access can be revoked.
            disabled={!canEdit}
            onPress={() => confirmDisconnect(install.organizationId, install.organizationName)}
          />
        ))}
      </SettingsSection>
      {status.state !== "off" || status.installs.length > 0 || status.clientId !== null ? (
        <LinearAgentMachines environmentId={environmentId} status={status} locked={locked} />
      ) : null}
      {status.installs
        .filter((install) => install.status === "connected")
        .map((install) => (
          <WorkspaceRoutes
            key={install.organizationId}
            environmentId={environmentId}
            install={install}
            status={status}
            locked={locked}
          />
        ))}
    </>
  );
}

type TeamsState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly teams: ReadonlyArray<LinearAgentTeamOption> }
  | { readonly kind: "failed"; readonly message: string };

function WorkspaceRoutes(props: {
  readonly environmentId: EnvironmentId;
  readonly install: LinearAgentInstall;
  readonly status: LinearAgentStatus;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const { environmentId, status, install } = props;
  const { organizationId } = install;
  const listTeams = useAtomCommand(linearAgentEnvironment.listTeams, { reportFailure: false });
  const [teams, setTeams] = useState<TeamsState>({ kind: "loading" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the workspace's teams from Linear through the host, an external fetch.
  useEffect(() => {
    let cancelled = false;
    void listTeams({ environmentId, input: { organizationId } }).then((result) => {
      if (cancelled) return;
      setTeams(
        result._tag === "Success"
          ? { kind: "ready", teams: result.value.teams }
          : { kind: "failed", message: failureText(result, "") },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `listTeams` is a new closure each render; the workspace is the real input.
  }, [environmentId, organizationId]);

  const listed = teams.kind === "ready" ? teams.teams : [];
  const removed = status.routes.filter(
    (route) =>
      route.organizationId === organizationId && !listed.some((team) => team.id === route.teamId),
  );
  const footer =
    teams.kind === "loading"
      ? gt`Loading teams…`
      : teams.kind === "failed"
        ? teams.message || gt`Could not load the teams from Linear.`
        : gt`Choose which Linear teams may start work, and which J4 project it runs in. Without a pipeline, a mention starts a chat.`;
  return (
    <>
      <SettingsSection
        title={gt`Teams · ${{ workspace: install.organizationName }}`}
        footer={footer}
      >
        {null}
      </SettingsSection>
      {[
        ...listed,
        ...removed.map((route) => ({ id: route.teamId, key: route.teamKey, name: route.teamName })),
      ].map((team) => (
        <TeamRoute
          key={team.id}
          environmentId={environmentId}
          organizationId={organizationId}
          team={team}
          route={status.routes.find(
            (route) => route.organizationId === organizationId && route.teamId === team.id,
          )}
          locked={props.locked}
        />
      ))}
      {teams.kind === "ready" ? (
        <LinearProjectDefaults
          environmentId={environmentId}
          status={status}
          install={install}
          locked={props.locked}
        />
      ) : null}
    </>
  );
}

function TeamRoute(props: {
  readonly environmentId: EnvironmentId;
  readonly organizationId: string;
  readonly team: LinearAgentTeamOption;
  readonly route: LinearAgentTeamRoute | undefined;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, team, route } = props;
  const saveRoute = useAtomCommand(linearAgentEnvironment.saveRoute, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const pipelines = useEnvironmentQuery(
    serverEnvironment.pipelinesLive({ environmentId, input: {} }),
  ).data?.pipelines;
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const current = {
    enabled: route?.enabled ?? false,
    projectId: route?.projectId ?? null,
    defaultPipelineId: route?.defaultPipelineId ?? null,
    runtimeMode: route?.runtimeMode ?? null,
    allowedUserIds: route?.allowedUserIds ?? null,
    mirrorLinkedThreads: route?.mirrorLinkedThreads ?? true,
  };
  const accessRemoved = route?.accessRemoved === true;
  const disabled = props.locked || saving;

  const save = async (patch: Partial<typeof current>) => {
    setSaving(true);
    setFailure(null);
    const result = await saveRoute({
      environmentId,
      input: {
        route: {
          organizationId: props.organizationId,
          teamId: team.id,
          teamKey: team.key,
          teamName: team.name,
          ...current,
          ...patch,
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") setFailure(failureText(result, gt`Could not save the route.`));
  };

  const projectTitle = projects.find((project) => project.id === current.projectId)?.title;
  const pipelineName = pipelines?.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const runtimeLabel = RUNTIME_MODE_CHOICES.find(
    (choice) => choice.mode === current.runtimeMode,
  )?.label;
  const projectActions: MenuAction[] = [
    {
      id: FROM_BINDING,
      title: gt`From issue tracker binding`,
      state: current.projectId === null ? "on" : "off",
    },
    ...projects.map((project) => ({
      id: project.id,
      title: project.title,
      state: project.id === current.projectId ? ("on" as const) : ("off" as const),
    })),
  ];
  const pipelineActions: MenuAction[] = [
    {
      id: NO_PIPELINE,
      title: gt`None, start a chat`,
      state: current.defaultPipelineId === null ? "on" : "off",
    },
    ...(pipelines ?? []).map((pipeline) => ({
      id: pipeline.id,
      title: pipeline.name,
      state: pipeline.id === current.defaultPipelineId ? ("on" as const) : ("off" as const),
    })),
  ];
  const runtimeActions: MenuAction[] = [
    {
      id: SERVER_DEFAULT,
      title: gt`Server default`,
      state: current.runtimeMode === null ? "on" : "off",
    },
    ...RUNTIME_MODE_CHOICES.map((choice) => ({
      id: choice.mode,
      title: messages(choice.label),
      state: choice.mode === current.runtimeMode ? ("on" as const) : ("off" as const),
    })),
  ];

  const noProject = current.enabled && projects.length === 0;
  const footerLines: string[] = [];
  if (current.enabled && current.mirrorLinkedThreads) {
    footerLines.push(
      gt`A thread you link to an issue of this team also shows up as a session in Linear.`,
    );
  }
  if (accessRemoved) footerLines.push(gt`Linear removed access`);
  if (noProject) footerLines.push(gt`Add a project to this host first.`);
  if (failure !== null) footerLines.push(failure);

  return (
    <SettingsSection
      title={`${team.name} · ${team.key}`}
      footer={footerLines.length === 0 ? undefined : footerLines.join("\n\n")}
    >
      <SettingsSwitchRow
        icon="checkmark.circle"
        label={gt`Allow ${{ team: team.name }}`}
        value={current.enabled}
        disabled={disabled || accessRemoved}
        onValueChange={(enabled) => void save({ enabled })}
      />
      {current.enabled ? (
        <>
          <SelectRow
            borderTop
            label={gt`J4 project`}
            value={
              current.projectId === null
                ? gt`From issue tracker binding`
                : (projectTitle ?? gt`Choose a project`)
            }
            actions={disabled ? [] : projectActions}
            onSelect={(id) =>
              void save({ projectId: id === FROM_BINDING ? null : (id as ProjectId) })
            }
          />
          <SelectRow
            borderTop
            label={gt`Default pipeline`}
            value={pipelineName ?? gt`None, start a chat`}
            actions={disabled ? [] : pipelineActions}
            onSelect={(id) =>
              void save({ defaultPipelineId: id === NO_PIPELINE ? null : (id as PipelineId) })
            }
          />
          <SelectRow
            borderTop
            label={gt`Permissions`}
            value={runtimeLabel === undefined ? gt`Server default` : messages(runtimeLabel)}
            actions={disabled ? [] : runtimeActions}
            onSelect={(id) =>
              void save({ runtimeMode: id === SERVER_DEFAULT ? null : (id as RuntimeMode) })
            }
          />
          <SettingsSwitchRow
            icon="arrow.triangle.2.circlepath"
            label={gt`Mirror linked threads`}
            value={current.mirrorLinkedThreads}
            disabled={disabled}
            onValueChange={(mirrorLinkedThreads) => void save({ mirrorLinkedThreads })}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
