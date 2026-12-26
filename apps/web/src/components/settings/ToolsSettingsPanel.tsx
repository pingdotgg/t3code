import {
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { McpGatewayServer } from "@t3tools/contracts/provider";
import { codexMcpToolApprovalKey, type ServerSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import {
  agentMcpServerList,
  ALL_AGENTS,
  classifyMcpServerGroup,
  configOf,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  isAgentMcpServerInT3,
  mcpFailureKey,
  mcpFailureSettingPath,
  mcpFailuresInScope,
  mcpServerNote,
  mcpServerNoteCopy,
  offersMcpSignIn,
  projectCheckouts,
  projectMcpServerConfigs,
  removeMcpServer,
  removeMcpServerCopy,
  saveMcpServerPatch,
  type McpServerFailure,
  type McpServerSource,
} from "@t3tools/client-runtime/tools-settings";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { fileDisplayName } from "@t3tools/shared/path";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlugIcon, PlusIcon } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { McpServerIcon } from "../McpServerIcon";
import { Button } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useMcpServerDialog } from "./McpServerDialog";
import { EachMachine } from "./EachMachine";
import { SettingsListIntro } from "./SettingsListIntro";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { RemoveSettingsItemDialog } from "./SettingsItemRow";
import { SettingsInertControl, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { SettingsNote } from "./SettingsNote";
import type { SettingsStatusTone } from "./SettingsStatusDot";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * T3 holds for them, and the servers agents load from their own configs, ready to add. With a
 * project selected, the servers that project adds come first.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  return (
    <EachMachine
      intro={
        <SettingsListIntro
          icon={<PlugIcon />}
          title={gt`Give your agents more tools`}
          description={gt`Add an MCP server once and every agent can use it.`}
        />
      }
    >
      <MachineTools />
    </EachMachine>
  );
}

function MachineTools() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCP servers`} hideTitle>
          <SettingsEmpty>
            <T>Connect an environment to see its MCP servers.</T>
          </SettingsEmpty>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsSections key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function ToolsSections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { scope, groups } = useSettingsScope();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  // The selected project on this environment: one entry, or one per checkout it has here.
  const projects = projectScoped
    ? scope.members.filter((member) => member.environmentId === environmentId)
    : [];
  const allFailures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    projectScoped ? projects.map((project) => project.id) : null,
  );
  const failures = canManage && settings ? allFailures : [];
  const rememberedApprovals =
    settings?.codexMcpToolApprovals.filter(
      ({ projectId }) => !projectScoped || projects.some((project) => project.id === projectId),
    ) ?? [];
  const checkouts = projectCheckouts(
    environmentId,
    failures.length || rememberedApprovals.length
      ? groups.map((group) => ({ label: group.displayName, projects: group.memberProjects }))
      : [],
  );
  const configs = settings?.mcpServers ?? {};
  const canEditProjectServers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectMcpServerEdits === true,
  );
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  const servers = useMcpServerDialog({
    environmentId,
    onAdded: (name, config) => {
      if (config.transport.type === "http") setSignInNext(name);
    },
  });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const canChange = canManage && canWriteSettings && settings !== null;
  // The environment's servers are environment-wide, like the other settings a project can't change.
  const canEdit = canChange && !projectScoped;
  const writeDisabledReason =
    canManage && !canWriteSettings ? gt`This connection can't change settings here.` : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? gt`These apply to every project. Choose All projects above to change them.`
      : undefined);
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (path: string) => (isManagedSettingPath(policy, path) ? managed : undefined);
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const ownProjects = projects.flatMap((project) => {
    const own = projectMcpServerConfigs(settings, project.id);
    return Object.keys(own).length === 0 ? [] : [{ project, configs: own }];
  });
  const projectFailures = failures.filter((failure) => failure.definedBy === "project");
  // Another project's own server has no row here unless it needs attention.
  const elsewhere = projectFailures.filter(
    (failure) => !ownProjects.some(({ project }) => project.id === failure.projectId),
  );

  return (
    <SettingsPageContainer
      action={
        canManage && addLockedReason === undefined && editDisabledReason === undefined ? (
          <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
            <PlusIcon aria-hidden />
            <T>Add server</T>
          </Button>
        ) : undefined
      }
      banner={
        writeDisabledReason !== undefined ? (
          <SettingsNote>{writeDisabledReason}</SettingsNote>
        ) : addLockedReason !== undefined ? (
          <SettingsNote>{addLockedReason}</SettingsNote>
        ) : undefined
      }
    >
      {ownProjects.map(({ project, configs: own }) => (
        <McpServerRows
          key={project.id}
          environmentId={environmentId}
          project={project}
          configs={own}
          failures={projectFailures.filter((failure) => failure.projectId === project.id)}
          canManage={canManage}
          canEdit={canChange}
          editDisabledReason={writeDisabledReason}
          lockedReason={(name) =>
            lockedReason(`mcpServers.${name}`) ??
            lockedReason(`projectSettingsOverrides.${project.id}.mcpServers.${name}`)
          }
          {...(canEditProjectServers
            ? {
                onEdit: (name: string, config: McpServerConfig) =>
                  servers.edit(name, config, project.id),
              }
            : {})}
          sectionId={`project-mcp-servers-${project.id}`}
          title={gt`Only in this project`}
          description={projects.length > 1 ? project.workspaceRoot : undefined}
        />
      ))}
      <McpServerRows
        environmentId={environmentId}
        configs={configs}
        failures={failures.filter((failure) => failure.definedBy === "settings")}
        extraRows={elsewhere.map((failure) => {
          const { name, projectId } = failure;
          const checkout = projectId ? checkouts.get(projectId) : undefined;
          return (
            <ProjectFailureRow
              key={mcpFailureKey(failure)}
              environmentId={environmentId}
              failure={failure}
              projectLabel={checkout?.label ?? projectId ?? undefined}
              config={
                projectId === null
                  ? undefined
                  : configOf(projectMcpServerConfigs(settings, projectId), name)
              }
              disabledReason={lockedReason(mcpFailureSettingPath(failure)) ?? writeDisabledReason}
            />
          );
        })}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={(name) => lockedReason(`mcpServers.${name}`)}
        onEdit={servers.edit}
        signInNext={signInNext}
        onSignInNextHandled={() => setSignInNext(null)}
        sectionId="mcp-servers"
        title={projectScoped ? gt`In every project` : gt`MCP servers`}
        description={projectScoped ? editDisabledReason : undefined}
        hideTitle={!projectScoped}
      />
      {canManage ? (
        <AgentMcpServerRows
          environmentId={environmentId}
          settings={settings}
          failures={failures.filter((failure) => failure.definedBy === "agent")}
          canAdd={canEdit}
          addDisabledReason={addLockedReason ?? editDisabledReason}
          switchDisabledReason={lockedReason("disabledAgentMcpServers") ?? editDisabledReason}
          onImport={servers.importServer}
        />
      ) : null}
      {rememberedApprovals.length > 0 ? (
        <SettingsSection
          id="remembered-tool-approvals"
          title={m(T3_TOOLS_TITLE)}
          summary={m(alwaysAllowedCount(rememberedApprovals.length))}
          collapsible
        >
          {rememberedApprovals.map((approval) => {
            const checkout = checkouts.get(approval.projectId)?.label ?? approval.projectId;
            const provider =
              settings?.providerInstances[approval.instanceId]?.displayName ??
              (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
            const detail = [checkout, provider].join(", ");
            return (
              <SettingsItem
                key={codexMcpToolApprovalKey(approval)}
                name={approval.tool}
                detail={detail}
                actions={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canWriteSettings}
                    aria-label={`${gt`Revoke approval for ${{ tool: approval.tool }}`}, ${detail}`}
                    onClick={() =>
                      void updateSettings({
                        environmentId,
                        input: { patch: { revokeCodexMcpToolApprovals: [approval] } },
                      })
                    }
                  >
                    <T>Revoke</T>
                  </Button>
                }
              />
            );
          })}
          {rememberedApprovals.length > 1 ? (
            <div className="flex justify-end py-3">
              <Button
                variant="outline"
                size="sm"
                disabled={!canWriteSettings}
                onClick={() =>
                  void updateSettings({
                    environmentId,
                    input: { patch: { revokeCodexMcpToolApprovals: rememberedApprovals } },
                  })
                }
              >
                <T>Revoke all</T>
              </Button>
            </div>
          ) : null}
        </SettingsSection>
      ) : null}
      {servers.dialog}
    </SettingsPageContainer>
  );
}

function McpServerRows({
  environmentId,
  project,
  configs,
  failures,
  extraRows = [],
  canManage,
  canEdit,
  editDisabledReason,
  lockedReason,
  onEdit,
  signInNext = null,
  onSignInNextHandled,
  sectionId,
  title,
  description,
  hideTitle = false,
}: {
  readonly environmentId: EnvironmentId;
  /** Set for one project's own servers; the environment's otherwise. */
  readonly project?: McpProject;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly failures: ReadonlyArray<McpServerFailure>;
  /** Rows that go first, whatever the environment answers. */
  readonly extraRows?: ReadonlyArray<ReactNode>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  /** Why an administrator's policy keeps this server as it is, if it does. */
  readonly lockedReason: (name: string) => string | undefined;
  /** Absent where servers can't be edited, as for a project's own. */
  readonly onEdit?: (name: string, config: McpServerConfig) => void;
  readonly signInNext?: string | null;
  readonly onSignInNextHandled?: () => void;
  readonly sectionId: string;
  readonly title: string;
  readonly description?: ReactNode;
  readonly hideTitle?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const projectId = project?.id;
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    m,
  );
  // An older server ignores the project and lists the environment's servers, shown below anyway.
  if (projectId !== undefined && query.data !== null && query.data.projectId !== projectId) {
    return null;
  }
  const offImpact =
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers);
  return (
    <div className="flex flex-col gap-5">
      {offImpact === null ? null : (
        <SettingsNote tone="warning">{m(GATEWAY_OFF_MESSAGES[offImpact])}</SettingsNote>
      )}
      <SettingsSection id={sectionId} title={title} description={description} hideTitle={hideTitle}>
        {extraRows}
        {query.data === null ? (
          query.error === null ? (
            <McpServerSkeleton label={gt`Checking your MCP servers…`} />
          ) : (
            <SettingsEmpty
              action={
                <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                  <T>Try again</T>
                </Button>
              }
            >
              <span role="alert">
                <T>Couldn't check your MCP servers.</T> {query.error}
              </span>
            </SettingsEmpty>
          )
        ) : query.data.servers.length === 0 && extraRows.length === 0 ? (
          <SettingsEmpty>
            <T>No MCP servers yet. One you add here works in every agent.</T>
          </SettingsEmpty>
        ) : (
          // By name, so turning a server off or signing in leaves it where it is.
          query.data.servers
            .toSorted((left, right) => left.name.localeCompare(right.name))
            .map((server) => (
              <McpGatewayServerRow
                key={server.name}
                environmentId={environmentId}
                project={project}
                server={server}
                config={configOf(configs, server.name)}
                failure={failures.find((failure) => failure.name === server.name)}
                canManage={canManage}
                canEdit={canEdit}
                isRefreshing={query.isPending}
                disabledReason={lockedReason(server.name) ?? editDisabledReason}
                onEdit={onEdit}
                signInNext={signInNext === server.name}
                onSignInNextHandled={onSignInNextHandled}
                onRecheck={() => query.refresh()}
              />
            ))
        )}
      </SettingsSection>
    </div>
  );
}

interface McpProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
}

/** Saves and removes one of T3's own servers. */
function useMcpServerActions(
  environmentId: EnvironmentId,
  name: string,
  config: McpServerConfig | undefined,
  project: { readonly id: ProjectId; readonly label: string } | undefined,
) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const saveQuietly = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [removing, setRemoving] = useState(false);
  const source: McpServerSource | null =
    config === undefined
      ? null
      : {
          transport: config.transport,
          ...(project === undefined ? {} : { projectId: project.id }),
        };
  const remove = async (from: McpServerSource) => {
    const result = await removeMcpServer(name, from, {
      signOut: (input) => signOut({ environmentId, input }),
      save: (patch) => saveQuietly({ environmentId, input: { patch } }),
    });
    if (result._tag !== "Failure") return true;
    toastManager.add({
      type: "error",
      title: gt`Couldn't remove ${{ server: name }}`,
      description: formatEnvironmentQueryError(result.cause, m),
    });
    return false;
  };
  return {
    setEnabled: (enabled: boolean) => {
      if (config === undefined) return;
      void save({
        environmentId,
        input: { patch: saveMcpServerPatch(name, { ...config, enabled }, project?.id) },
      });
    },
    askRemove: () => setRemoving(true),
    dialog:
      removing && source !== null ? (
        <RemoveSettingsItemDialog
          name={name}
          description={
            <>
              {project === undefined ? null : (
                <span className="block break-all">{project.label}</span>
              )}
              {m(removeMcpServerCopy(source))}
            </>
          }
          onRemove={() => remove(source)}
          onClose={() => setRemoving(false)}
        />
      ) : null,
  };
}

function McpServerSwitch({
  name,
  checked,
  disabled,
  disabledReason,
  onCheckedChange,
}: {
  readonly name: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly disabledReason: string | undefined;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const control = (
    <Switch
      checked={checked}
      disabled={disabled}
      aria-label={gt`Use ${{ server: name }}`}
      onCheckedChange={onCheckedChange}
    />
  );
  return disabledReason === undefined ? (
    control
  ) : (
    <SettingsInertControl reason={disabledReason}>{control}</SettingsInertControl>
  );
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  return (threadId: ThreadId) => {
    const ref = scopeThreadRef(environmentId, threadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
    });
  };
}

function useFailureStatus() {
  const gt = useGT();
  return ({ provider, signIn }: McpServerFailure): ServerStatus =>
    signIn
      ? { tone: "warning", label: gt`Needs sign-in in ${{ provider }}` }
      : { tone: "danger", label: gt`Couldn't start in ${{ provider }}` };
}

interface ServerStatus {
  readonly tone: SettingsStatusTone;
  readonly label: string;
  /** Why, when the label doesn't say it all. */
  readonly problem?: string;
}

function useServerStatus() {
  const gt = useGT();
  const m = useMessages();
  return (server: McpGatewayServer, config: McpServerConfig | undefined): ServerStatus => {
    // The switch answers before the environment has checked its servers again.
    if (config?.enabled === false) {
      return {
        tone: "muted",
        label:
          server.signIn === "signed-in"
            ? gt`Off, still signed in`
            : gt({ context: "MCP server status" })`Off`,
      };
    }
    if (classifyMcpServerGroup(server) === "needs-sign-in") {
      return { tone: "warning", label: gt`Needs sign-in` };
    }
    const note = mcpServerNote(server, config);
    switch (note?.kind) {
      case "turned-off":
        return { tone: "muted", label: gt({ context: "MCP server status" })`Off` };
      case "signed-in-turned-off":
        return { tone: "muted", label: gt`Off, still signed in` };
      case "local":
      case "signed-in-local":
        return { tone: "success", label: gt`Runs on this machine` };
      case "insecure":
      case "signed-in-insecure":
        return { tone: "warning", label: gt`Can't sign in over plain HTTP` };
      case "unreachable": {
        const copy = mcpServerNoteCopy(note, false);
        return {
          tone: "danger",
          label: note.unreachableReason === undefined ? gt`Can't connect` : m(copy.label),
          problem: m(copy.detail),
        };
      }
      default:
        return { tone: "success", label: gt`Connected` };
    }
  };
}

function McpGatewayServerRow({
  environmentId,
  project,
  server,
  config,
  failure,
  canManage,
  canEdit,
  isRefreshing,
  disabledReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
  onRecheck,
}: {
  readonly environmentId: EnvironmentId;
  /** The project whose own server this is; one of the environment's otherwise. */
  readonly project: McpProject | undefined;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  /** What an agent last reported about it. */
  readonly failure: McpServerFailure | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly isRefreshing: boolean;
  /** Why it can't be changed: no edit, switch or Remove, since Remove signs out before saving. */
  readonly disabledReason: string | undefined;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: (() => void) | undefined;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { name } = server;
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const input = { server: name, ...(project === undefined ? {} : { projectId: project.id }) };
  const { begin, dialog } = useMcpSignInDialog({
    server: name,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: name }}` },
    );
  };
  const offersSignIn = offersMcpSignIn(server);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled?.();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

  const openThread = useOpenThread(environmentId);
  const actions = useMcpServerActions(
    environmentId,
    name,
    config,
    project && { id: project.id, label: project.workspaceRoot },
  );
  const failureStatus = useFailureStatus();
  const serverStatus = useServerStatus();
  const own = serverStatus(server, config);
  const off = config === undefined ? server.unavailable === "turned-off" : !config.enabled;
  // An agent's own report says more than an address that answers.
  const status = failure && !off && own.tone === "success" ? failureStatus(failure) : own;
  const editable = canManage && canEdit && disabledReason === undefined && config !== undefined;
  const canOpen = editable && onEdit !== undefined;
  const failedThreadId = failure?.signIn?.threadId;

  return (
    <div>
      <SettingsItem
        icon={<McpServerIcon icon={server.icon} command={config?.transport.type === "stdio"} />}
        name={name}
        muted={off}
        status={{ tone: status.tone }}
        detail={[status.label, server.summary].join(", ")}
        problem={status.problem}
        onOpen={canOpen ? () => onEdit(name, config) : undefined}
        openLabel={gt`Edit ${{ server: name }}`}
        menu={
          !canManage || (!editable && server.signIn !== "signed-in") ? undefined : (
            <>
              {canOpen ? (
                <MenuItem onClick={() => onEdit(name, config)}>
                  <T>Edit</T>
                </MenuItem>
              ) : null}
              {server.signIn === "signed-in" ? (
                <MenuItem disabled={signingOut} onClick={() => void leave()}>
                  <T>Sign out</T>
                </MenuItem>
              ) : null}
              {failedThreadId === undefined ? null : (
                <MenuItem onClick={() => openThread(failedThreadId)}>
                  <T>Open thread</T>
                </MenuItem>
              )}
              {editable ? (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={actions.askRemove}>
                    <T>Remove</T>
                  </MenuItem>
                </>
              ) : null}
            </>
          )
        }
        actions={
          !canManage ? undefined : (
            <>
              {offersSignIn ? (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={gt`Sign in to ${{ server: name }}`}
                  onClick={() => void begin()}
                >
                  <T>Sign in</T>
                </Button>
              ) : own.tone === "danger" ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isRefreshing}
                  aria-busy={isRefreshing}
                  aria-label={gt`Check ${{ server: name }} again`}
                  onClick={onRecheck}
                >
                  {isRefreshing ? <Spinner size="xs" /> : null}
                  <T>Check again</T>
                </Button>
              ) : failure?.signIn ? (
                <McpSessionSignIn
                  environmentId={environmentId}
                  server={name}
                  target={failure.signIn}
                />
              ) : null}
              {config === undefined ? null : (
                <McpServerSwitch
                  name={name}
                  checked={config.enabled}
                  disabled={!canEdit}
                  disabledReason={disabledReason}
                  onCheckedChange={actions.setEnabled}
                />
              )}
            </>
          )
        }
      />
      {dialog}
      {actions.dialog}
    </div>
  );
}

/** Another project's own server that an agent couldn't start there. */
function ProjectFailureRow({
  environmentId,
  failure,
  projectLabel,
  config,
  disabledReason,
}: {
  readonly environmentId: EnvironmentId;
  readonly failure: McpServerFailure;
  readonly projectLabel: string | undefined;
  readonly config: McpServerConfig | undefined;
  readonly disabledReason: string | undefined;
}) {
  const { name, projectId, signIn } = failure;
  const status = useFailureStatus()(failure);
  const openThread = useOpenThread(environmentId);
  const actions = useMcpServerActions(
    environmentId,
    name,
    config,
    projectId === null ? undefined : { id: projectId, label: projectLabel ?? projectId },
  );
  const canRemove = config !== undefined && projectId !== null && disabledReason === undefined;
  return (
    <div>
      <SettingsItem
        icon={<McpServerIcon icon={undefined} command={config?.transport.type === "stdio"} />}
        name={name}
        status={{ tone: status.tone }}
        detail={[status.label, projectLabel].filter(Boolean).join(", ")}
        menu={
          signIn || canRemove ? (
            <>
              {signIn ? (
                <MenuItem onClick={() => openThread(signIn.threadId)}>
                  <T>Open thread</T>
                </MenuItem>
              ) : null}
              {canRemove ? (
                <MenuItem variant="destructive" onClick={actions.askRemove}>
                  <T>Remove</T>
                </MenuItem>
              ) : null}
            </>
          ) : undefined
        }
        actions={
          <>
            <McpSessionSignIn environmentId={environmentId} server={name} target={signIn} />
            {config === undefined || projectId === null ? null : (
              <McpServerSwitch
                name={name}
                checked={config.enabled}
                disabled={false}
                disabledReason={disabledReason}
                onCheckedChange={actions.setEnabled}
              />
            )}
          </>
        }
      />
      {actions.dialog}
    </div>
  );
}

function McpServerSkeleton({ label }: { readonly label: string }) {
  return (
    <div role="status" aria-label={label} className="flex min-h-14 items-center gap-3 py-2.5">
      <Skeleton className="size-5" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-3 w-64 max-w-full" />
      </div>
    </div>
  );
}

const NO_AGENT_SERVER_SETTINGS = {
  disabledAgentMcpServers: [],
  mcpServers: {},
  projectSettingsOverrides: {},
} satisfies Partial<ServerSettings>;

/** The agents that name a server, and the project when only that project's config does. */
function agentSourceNames(sources: ReadonlyArray<AgentMcpServerSource>): string {
  return [
    ...new Set(
      sources.map(({ agent, project }) =>
        project === undefined || project === "~" ? agent : `${agent} (${fileDisplayName(project)})`,
      ),
    ),
  ].join(", ");
}

function AgentMcpServerRows({
  environmentId,
  settings,
  failures,
  canAdd,
  addDisabledReason,
  switchDisabledReason,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings | null;
  readonly failures: ReadonlyArray<McpServerFailure>;
  readonly canAdd: boolean;
  readonly addDisabledReason: string | undefined;
  readonly switchDisabledReason: string | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const failureStatus = useFailureStatus();
  const openThread = useOpenThread(environmentId);
  const ownSettings = settings ?? NO_AGENT_SERVER_SETTINGS;
  const configs = ownSettings.mcpServers;
  const setOff = (name: string, off: boolean) => {
    if (perServerUpdates) {
      void updateSettings({
        environmentId,
        input: { patch: { setAgentMcpServerOff: { name, off } } },
      });
      return;
    }
    void writeAgentMcpServerOff(
      environmentId,
      ownSettings.disabledAgentMcpServers,
      { server: name, off },
      (disabledAgentMcpServers) =>
        updateSettings({ environmentId, input: { patch: { disabledAgentMcpServers } } }),
    );
  };
  const listed = agentMcpServerList(query.data?.servers ?? null, ownSettings, ALL_AGENTS);
  // One that T3 Code already gives every agent is in the list above.
  const found = listed.servers.filter(
    (server) =>
      !isAgentMcpServerInT3(server, configs) || isAgentMcpServerOff(ownSettings, server.name),
  );
  const listedNames = new Set(listed.servers.map((server) => server.name));
  const unlisted = [
    ...new Set([
      ...failures.map((failure) => failure.name).filter((name) => !listedNames.has(name)),
      ...listed.unlisted,
    ]),
  ];
  const takenNames = new Set(Object.keys(configs));

  const row = (name: string, server: AgentMcpServer | undefined) => {
    const off = isAgentMcpServerOff(ownSettings, name);
    const failure = off ? undefined : failures.find((candidate) => candidate.name === name);
    const status = off
      ? ({ tone: "muted", label: gt({ context: "MCP server status" })`Off` } as const)
      : failure
        ? failureStatus(failure)
        : undefined;
    const signIn = failure?.signIn;
    // Codex can't turn off a dotted name, and T3 Code's own server of that name has its own switch.
    const canSwitch =
      off ||
      (failure?.canDisable !== false && !name.includes(".") && !isT3McpServer(ownSettings, name));
    const detail = [
      ...(status ? [status.label] : []),
      ...(server ? [agentSourceNames(server.sources)] : []),
      ...(server?.transport ? [mcpServerTransportSummary(server.transport)] : []),
    ].join(", ");
    return (
      <SettingsItem
        icon={<McpServerIcon icon={server?.icon} command={server?.transport?.type === "stdio"} />}
        name={name}
        muted={off}
        status={status && { tone: status.tone }}
        detail={detail}
        menu={
          signIn ? (
            <MenuItem onClick={() => openThread(signIn.threadId)}>
              <T>Open thread</T>
            </MenuItem>
          ) : undefined
        }
        actions={
          <>
            <McpSessionSignIn environmentId={environmentId} server={name} target={signIn} />
            {server === undefined || off ? null : server.transport === undefined ? (
              <SharedTooltipTrigger
                render={<span tabIndex={0} className="text-xs text-muted-foreground" />}
                label={gt`Uses SSE, which T3 Code doesn't support. It keeps working in its own agent.`}
              >
                <T>Can't be added</T>
              </SharedTooltipTrigger>
            ) : addDisabledReason !== undefined ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Add ${{ server: name }} to every agent`}
                disabled={!canAdd}
                onClick={() => onImport(server, suggestMcpServerName(name, takenNames))}
              >
                <span className="@lg/settings-page:hidden">
                  <T>Add</T>
                </span>
                <span className="hidden @lg/settings-page:inline">
                  <T>Add to all agents</T>
                </span>
              </Button>
            )}
            {canSwitch ? (
              <McpServerSwitch
                name={name}
                checked={!off}
                disabled={settings === null}
                disabledReason={switchDisabledReason}
                onCheckedChange={(checked) => setOff(name, !checked)}
              />
            ) : null}
          </>
        }
      />
    );
  };

  return (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`From your agents`}
      description={
        <T>Servers your agents load from their own configs. T3 Code never changes those files.</T>
      }
    >
      {unlisted.map((name) => (
        <Fragment key={`unlisted:${name}`}>{row(name, undefined)}</Fragment>
      ))}
      {query.data === null ? (
        query.error === null ? (
          <McpServerSkeleton label={gt`Reading your agents' configs…`} />
        ) : (
          <SettingsEmpty
            action={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          >
            <span role="alert">
              <T>Couldn't read your agents' configs.</T> {query.error}
            </span>
          </SettingsEmpty>
        )
      ) : found.length === 0 && unlisted.length === 0 ? (
        <SettingsEmpty>
          {listed.servers.length > 0 ? (
            <T>Every server your agents have is in the list above.</T>
          ) : (
            <T>None of your agents have a server of their own.</T>
          )}
        </SettingsEmpty>
      ) : (
        found.map((server) => (
          <Fragment
            key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
          >
            {row(server.name, server)}
          </Fragment>
        ))
      )}
    </SettingsSection>
  );
}
