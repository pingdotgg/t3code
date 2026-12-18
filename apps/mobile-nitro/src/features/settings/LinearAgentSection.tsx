import { useAtomValue } from "@effect/atom-react";
import {
  linearAgentBlockedText,
  linearAgentPublicUrlWarning,
  linearAgentStateLabel,
} from "@t3tools/client-runtime/linear-agent/presentation";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  LinearAgentInstall,
  LinearAgentProjectOption,
  LinearAgentStatus,
  LinearAgentTeamOption,
  LinearAgentTeamRoute,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { linearAgentEnvironment, useLinearAgentPublicAccess } from "../../state/linearAgent.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, prompt } from "../../ui/uikit.ts";
import { RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import { ActionRow, Note, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { LinearAgentMachines } from "./LinearAgentMachines.tsx";

/** The server's own words for a failed Linear agent request, else the fallback. */
function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

/**
 * The Linear agent: status, workspaces, the master switch and the per-team routing. The first-time
 * setup (public URL, Linear app, install, test) stays on desktop, web and the CLI.
 */
export function LinearAgentSection(props: { readonly target: SettingsTarget }) {
  const { environmentId } = props.target;
  const atom = linearAgentEnvironment.status({ environmentId, input: {} });
  const result = useAtomValue(atom);
  const status = AsyncResult.getOrElse(result, () => null);
  // Hosts without the Linear agent answer with an error; show nothing for them.
  return status === null ? null : (
    <LinearAgentBlock environmentId={environmentId} status={status} />
  );
}

function LinearAgentBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const m = useMessages();
  const { environmentId, status } = props;
  const canEdit = useAtomValue(linearAgentEnvironment.saveApp.permissionAtom(environmentId));
  const publicAccess = useLinearAgentPublicAccess(environmentId);
  const [failure, setFailure] = useState<string | null>(null);
  const blocked = status.state === "blocked";
  const locked = blocked || !canEdit;

  const toggle = async (enabled: boolean) => {
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.setEnabled,
      { environmentId, input: { enabled } },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not change the switch."))));
  };
  const disconnect = async (organizationId: string, organizationName: string) => {
    const confirmed = await confirmAlert({
      title: m(msg`Disconnect ${{ workspace: organizationName }}?`),
      message: m(
        msg(
          "This revokes J4's access to the workspace, ends its active Linear sessions and deletes its team routes.",
        ),
      ),
      confirmTitle: m(msg("Disconnect workspace")),
      destructive: true,
    });
    if (!confirmed) return;
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.disconnectWorkspace,
      { environmentId, input: { organizationId } },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not disconnect the workspace."))));
  };

  const check = status.publicUrlCheck;
  const publicUrlDetail =
    check === null
      ? null
      : check.ok
        ? check.latencyMs === null
          ? m(msg("Reachable"))
          : m(msg`Reachable · ${{ ms: check.latencyMs }} ms`)
        : (check.message ?? m(msg("Not reachable")));
  const footer = [
    blocked
      ? linearAgentBlockedText(status, m)
      : m(
          msg(
            "Mention or assign J4 in Linear to start a chat or pipeline here and follow it in the issue.",
          ),
        ),
    status.state === "setup-needed"
      ? m(msg("Finish setup on desktop or with t3 linear setup."))
      : null,
    blocked ? null : linearAgentPublicUrlWarning(status, publicAccess, m),
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <>
      <GroupedSection title={m(msg("Linear agent"))} footer={footer}>
        <GroupedRow
          icon="circle.inset.filled"
          title={m(msg("Status"))}
          detail={linearAgentStateLabel(status, m)}
        />
        <ToggleRow
          title={m(msg("Linear agent enabled"))}
          value={status.enabled}
          disabled={locked || status.installs.length === 0}
          onChange={(value) => void toggle(value)}
        />
        {status.publicUrl === null ? null : (
          <GroupedRow
            icon="globe"
            title={m(msg("Public URL"))}
            subtitle={
              publicUrlDetail === null
                ? status.publicUrl
                : `${status.publicUrl}\n${publicUrlDetail}`
            }
          />
        )}
        {status.installs.map((install) => (
          <GroupedRow
            key={install.organizationId}
            icon="person.2"
            title={install.organizationName}
            subtitle={
              install.status === "connected"
                ? m(msg`${{ app: install.appUserName }} · Tap to disconnect`)
                : install.status === "needs-reconnect"
                  ? m(msg`${{ app: install.appUserName }} · Needs reconnect · Tap to disconnect`)
                  : m(msg`${{ app: install.appUserName }} · Revoked · Tap to disconnect`)
            }
            // A policy block still allows disconnecting, so access can be revoked.
            disabled={!canEdit}
            onPress={() => void disconnect(install.organizationId, install.organizationName)}
          />
        ))}
      </GroupedSection>
      {failure === null ? null : <Note tone="danger">{failure}</Note>}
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
  readonly status: LinearAgentStatus;
  readonly install: LinearAgentInstall;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const { environmentId, status, install } = props;
  const { organizationId } = install;
  const [teams, setTeams] = useState<TeamsState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    void runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.listTeams,
      { environmentId, input: { organizationId } },
      { reportFailure: false },
    ).then((result) => {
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
  }, [environmentId, organizationId]);

  const listed = teams.kind === "ready" ? teams.teams : [];
  const removed = status.routes
    .filter(
      (route) =>
        route.organizationId === organizationId && !listed.some((team) => team.id === route.teamId),
    )
    .map((route) => ({ id: route.teamId, key: route.teamKey, name: route.teamName }));
  const note =
    teams.kind === "loading"
      ? m(msg("Loading teams…"))
      : teams.kind === "failed"
        ? teams.message || m(msg("Could not load the teams from Linear."))
        : m(
            msg(
              "Choose which Linear teams may start work, and which J4 project it runs in. Without a pipeline, a mention starts a chat.",
            ),
          );
  return (
    <>
      <Note {...(teams.kind === "failed" ? { tone: "danger" as const } : {})}>
        {m(msg`Teams · ${{ workspace: install.organizationName }}`) + "\n" + note}
      </Note>
      {[...listed, ...removed].map((team) => (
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
      <ProjectDefaults
        environmentId={environmentId}
        status={status}
        install={install}
        locked={props.locked}
      />
    </>
  );
}

/** The pipeline sessions on issues of a Linear project start by default, one workspace at a time. */
function ProjectDefaults(props: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly install: LinearAgentInstall;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const { environmentId, install } = props;
  const pipelinesAtom = serverEnvironment.pipelinesLive({ environmentId, input: {} });
  const pipelinesData = AsyncResult.getOrElse(useAtomValue(pipelinesAtom), () => null);
  const pipelines = pipelinesData?.pipelines ?? [];
  const pipelinesLoaded = pipelinesData !== null;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const entries = props.status.projectDefaults.filter(
    (entry) => entry.organizationId === install.organizationId,
  );
  const disabled = props.locked || busy;

  const save = async (
    project: { readonly id: string; readonly name: string },
    defaultPipelineId: PipelineId | null,
  ) => {
    setBusy(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.saveProjectDefault,
      {
        environmentId,
        input: {
          organizationId: install.organizationId,
          linearProjectId: project.id,
          linearProjectName: project.name,
          defaultPipelineId,
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not save the project default."))));
  };

  const pickPipeline = async (title: string, removable: boolean) => {
    const index = await chooseOption(title, [
      ...pipelines.map((pipeline) => ({ title: pipeline.name, selected: false })),
      ...(removable ? [{ title: m(msg("Remove")), selected: false }] : []),
    ]);
    if (index < 0) return undefined;
    return pipelines[index]?.id ?? null;
  };
  const edit = async (entry: (typeof entries)[number]) => {
    const next = await pickPipeline(entry.linearProjectName, true);
    if (next === undefined) return;
    await save({ id: entry.linearProjectId, name: entry.linearProjectName }, next);
  };
  const add = async () => {
    const query = await prompt({
      title: m(msg("Search Linear projects")),
      initialValue: "",
      confirmText: m(msg("Search")),
    });
    if (query === undefined) return;
    setBusy(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.listProjects,
      {
        environmentId,
        input: {
          organizationId: install.organizationId,
          ...(query.trim() === "" ? {} : { search: query.trim() }),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(failureText(result, m(msg("Could not load the projects from Linear."))));
      return;
    }
    const projects: ReadonlyArray<LinearAgentProjectOption> = result.value.projects.filter(
      (project) => !entries.some((entry) => entry.linearProjectId === project.id),
    );
    if (projects.length === 0) {
      setFailure(m(msg("No Linear projects found.")));
      return;
    }
    const index = await chooseOption(
      m(msg("Linear project")),
      projects.map((project) => ({ title: project.name, selected: false })),
    );
    const project = projects[index];
    if (project === undefined) return;
    const pipelineId = await pickPipeline(m(msg("Pipeline")), false);
    if (pipelineId === undefined || pipelineId === null) return;
    await save(project, pipelineId);
  };

  return (
    <GroupedSection
      title={m(msg`Linear project defaults · ${{ workspace: install.organizationName }}`)}
      footer={[
        m(
          msg(
            "An issue in a Linear project starts its pipeline when nothing else asks for one. A label or a command in the mention wins.",
          ),
        ),
        pipelinesLoaded && pipelines.length === 0 ? m(msg("Create a pipeline first.")) : null,
        failure,
      ]
        .filter((line): line is string => line !== null)
        .join("\n\n")}
    >
      {entries.map((entry) => {
        const name = pipelines.find((pipeline) => pipeline.id === entry.defaultPipelineId)?.name;
        return (
          <GroupedRow
            key={entry.linearProjectId}
            title={entry.linearProjectName}
            detail={name ?? (pipelinesLoaded ? m(msg("Pipeline missing")) : "")}
            {...(disabled ? {} : { onPress: () => void edit(entry), chevron: true })}
          />
        );
      })}
      <ActionRow
        icon="plus"
        title={m(msg("Add project default"))}
        disabled={disabled || pipelines.length === 0}
        onPress={() => void add()}
      />
    </GroupedSection>
  );
}

function TeamRoute(props: {
  readonly environmentId: EnvironmentId;
  readonly organizationId: string;
  readonly team: LinearAgentTeamOption;
  readonly route: LinearAgentTeamRoute | undefined;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, team, route } = props;
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
  const pipelinesAtom = serverEnvironment.pipelinesLive({ environmentId, input: {} });
  const pipelines = AsyncResult.getOrElse(useAtomValue(pipelinesAtom), () => null)?.pipelines;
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
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.saveRoute,
      {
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
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not save the route."))));
  };

  const projectOptions: ReadonlyArray<{ readonly id: ProjectId | null; readonly title: string }> = [
    { id: null, title: m(msg("From issue tracker binding")) },
    ...projects.map((project) => ({ id: project.id as ProjectId, title: project.title })),
  ];
  const pickProject = () =>
    void chooseOption(
      m(msg("J4 project")),
      projectOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.projectId,
      })),
    ).then((index) => {
      const option = projectOptions[index];
      if (option !== undefined) void save({ projectId: option.id });
    });
  const pipelineOptions = [
    { id: null, title: m(msg("None, start a chat")) },
    ...(pipelines ?? []).map((pipeline) => ({
      id: pipeline.id as PipelineId,
      title: pipeline.name,
    })),
  ];
  const pickPipeline = () =>
    void chooseOption(
      m(msg("Default pipeline")),
      pipelineOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.defaultPipelineId,
      })),
    ).then((index) => {
      const option = pipelineOptions[index];
      if (option !== undefined) void save({ defaultPipelineId: option.id });
    });
  const runtimeOptions: ReadonlyArray<{ readonly id: RuntimeMode | null; readonly title: string }> =
    [
      { id: null, title: m(msg("Server default")) },
      ...RUNTIME_MODE_CHOICES.map((choice) => ({ id: choice.mode, title: m(choice.label) })),
    ];
  const pickRuntime = () =>
    void chooseOption(
      m(msg("Permissions")),
      runtimeOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.runtimeMode,
      })),
    ).then((index) => {
      const option = runtimeOptions[index];
      if (option !== undefined) void save({ runtimeMode: option.id });
    });

  const projectTitle = projects.find((project) => project.id === current.projectId)?.title;
  const pipelineName = pipelines?.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const runtimeTitle = runtimeOptions.find((option) => option.id === current.runtimeMode)?.title;
  const footerLines: string[] = [];
  if (accessRemoved) footerLines.push(m(msg("Linear removed access")));
  if (current.enabled && projects.length === 0)
    footerLines.push(m(msg("Add a project to this host first.")));
  if (current.enabled && current.mirrorLinkedThreads)
    footerLines.push(
      m(msg("A thread you link to an issue of this team also shows up as a session in Linear.")),
    );
  if (failure !== null) footerLines.push(failure);
  return (
    <GroupedSection
      title={`${team.name} · ${team.key}`}
      {...(footerLines.length === 0 ? {} : { footer: footerLines.join("\n\n") })}
    >
      <ToggleRow
        title={m(msg`Allow ${{ team: team.name }}`)}
        value={current.enabled}
        disabled={disabled || accessRemoved}
        onChange={(enabled) => void save({ enabled })}
      />
      {current.enabled ? (
        <>
          <GroupedRow
            title={m(msg("J4 project"))}
            detail={
              current.projectId === null
                ? m(msg("From issue tracker binding"))
                : (projectTitle ?? m(msg("Choose a project")))
            }
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickProject, chevron: true })}
          />
          <GroupedRow
            title={m(msg("Default pipeline"))}
            detail={pipelineName ?? m(msg("None, start a chat"))}
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickPipeline, chevron: true })}
          />
          <ToggleRow
            title={m(msg("Mirror linked threads"))}
            value={current.mirrorLinkedThreads}
            disabled={disabled}
            onChange={(mirrorLinkedThreads) => void save({ mirrorLinkedThreads })}
          />
          <GroupedRow
            title={m(msg("Permissions"))}
            detail={runtimeTitle ?? m(msg("Server default"))}
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickRuntime, chevron: true })}
          />
        </>
      ) : null}
    </GroupedSection>
  );
}
