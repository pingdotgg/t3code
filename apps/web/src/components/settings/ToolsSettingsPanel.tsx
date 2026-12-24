import {
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { McpGatewayServer } from "@t3tools/contracts/provider";
import { codexMcpToolApprovalKey, type ServerSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BuildingIcon, CheckIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  agentMcpServerList,
  ALL_AGENTS,
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  MCP_SERVER_GROUP_LABELS,
  mcpFailureKey,
  mcpFailureSettingPath,
  mcpFailureSource,
  mcpFailuresInScope,
  mcpServerNote,
  mcpServerNoteCopy,
  offersMcpSignIn,
  projectCheckouts,
  projectMcpServerConfigs,
  removeMcpServer,
  removeMcpServerCopy,
  saveMcpServerPatch,
  type McpServerNote,
  type McpServerNoteTone,
  type McpServerSource,
} from "@t3tools/client-runtime/tools-settings";

const TOOLS_GRID_ACTIONS =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content_max-content]";
const TOOLS_GRID_READONLY =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content]";
const AGENT_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(9rem,11.5rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * T3 holds for them, and the servers agents load from their own configs, ready to add. With a
 * project selected, the servers that project adds come first.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCP servers`}>
          {null}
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
  const navigate = useNavigate();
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
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    projectScoped ? projects.map((project) => project.id) : null,
  );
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
    canManage && !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? gt`These servers apply to the whole environment. Select All projects to change them.`
      : undefined);
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const agentServersLockedReason = isManagedSettingPath(policy, "disabledAgentMcpServers")
    ? managed
    : undefined;
  const failureLockedReason = (failure: (typeof failures)[number]) =>
    isManagedSettingPath(policy, mcpFailureSettingPath(failure)) ||
    (failure.definedBy === "project" && isManagedSettingPath(policy, `mcpServers.${failure.name}`))
      ? managed
      : undefined;
  const [removeAllState, setRemoveAllState] = useState<{
    readonly status: "confirm" | "busy";
    readonly servers: ReadonlyArray<RemovableMcpFailure>;
  } | null>(null);
  // The same server can fail in several providers or projects; Remove all removes it once.
  const removableFailures: ReadonlyArray<RemovableMcpFailure> = settings
    ? [
        ...new Map(
          failures.flatMap((failure) => {
            const source = mcpFailureSource(settings, failure);
            const locked = failureLockedReason(failure);
            const disabled =
              locked !== undefined ||
              (failure.definedBy === "project" ? !canWriteSettings : !canEdit);
            // Turning off an agent's server applies to every project.
            const key = JSON.stringify(
              source === "agent"
                ? [failure.name, failure.definedBy]
                : [failure.name, failure.definedBy, failure.projectId],
            );
            return source && !disabled ? [[key, { key, name: failure.name, source }] as const] : [];
          }),
        ).values(),
      ]
    : [];

  return (
    <SettingsPageContainer>
      {canManage && settings && failures.length > 0 ? (
        <SettingsSection
          id="mcp-failures"
          title={gt`Needs attention`}
          headerAction={
            removableFailures.length >= 2 ? (
              <Button
                size="sm"
                variant="outline"
                disabled={removeAllState !== null}
                onClick={() => setRemoveAllState({ status: "confirm", servers: removableFailures })}
              >
                <Trash2Icon aria-hidden />
                <T>Remove all</T>
              </Button>
            ) : null
          }
        >
          {failures.map((failure) => {
            const { name, provider, signIn, definedBy, projectId } = failure;
            const checkout = projectId ? checkouts.get(projectId) : undefined;
            const source = mcpFailureSource(settings, failure);
            const locked = failureLockedReason(failure);
            return (
              <SettingsRow
                key={mcpFailureKey(failure)}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                      <span className="min-w-0 break-all">{name}</span>
                    </span>
                    {projectId ? (
                      <span className="min-w-0 break-all text-xs text-muted-foreground">
                        {checkout?.label ?? projectId}
                      </span>
                    ) : null}
                  </span>
                }
                description={
                  signIn ? (
                    <span className="flex flex-wrap gap-x-2">
                      {gt`${{ provider }} needs a sign-in`}
                      <InlineButton
                        onClick={() => {
                          const ref = scopeThreadRef(environmentId, signIn.threadId);
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: buildThreadRouteParams(
                              resolveThreadOpenRoute(ref, readThreadShell(ref), false),
                            ),
                          });
                        }}
                      >{gt`Open thread`}</InlineButton>
                    </span>
                  ) : (
                    gt`Failed to start in ${{ provider }}`
                  )
                }
                control={
                  <div className="flex items-center gap-3">
                    <McpSessionSignIn environmentId={environmentId} server={name} target={signIn} />
                    {source ? (
                      <EditControl
                        lockedReason={locked}
                        disabledReason={
                          definedBy === "project" && canWriteSettings
                            ? undefined
                            : editDisabledReason
                        }
                      >
                        <RemoveMcpServer
                          environmentId={environmentId}
                          name={name}
                          source={source}
                          projectLabel={
                            definedBy === "project"
                              ? (checkout?.workspaceRoot ?? projectId ?? undefined)
                              : undefined
                          }
                          disabled={
                            locked !== undefined ||
                            (definedBy === "project" ? !canWriteSettings : !canEdit)
                          }
                        />
                      </EditControl>
                    ) : null}
                  </div>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {projects.map((project) => {
        const own = projectMcpServerConfigs(settings, project.id);
        if (settings === null || Object.keys(own).length === 0) return null;
        return (
          <McpServerRows
            key={project.id}
            environmentId={environmentId}
            project={project}
            configs={own}
            canManage={canManage}
            canEdit={canChange}
            editDisabledReason={writeDisabledReason}
            lockedReason={lockedReason}
            {...(canEditProjectServers
              ? { onEdit: (name, config) => servers.edit(name, config, project.id) }
              : {})}
            sectionId={`project-mcp-servers-${project.id}`}
            title={gt`This project's servers`}
            description={
              <>
                <T>Only agents working in this project get these.</T>
                {projects.length > 1 ? (
                  <span className="block truncate font-mono text-xs">{project.workspaceRoot}</span>
                ) : null}
              </>
            }
          />
        );
      })}
      <McpServerRows
        environmentId={environmentId}
        configs={configs}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        onEdit={servers.edit}
        signInNext={signInNext}
        onSignInNextHandled={() => setSignInNext(null)}
        sectionId="mcp-servers"
        title={gt`MCP servers`}
        headerAction={
          canManage ? (
            <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
              <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
                <PlusIcon aria-hidden />
                <T>Add server</T>
              </Button>
            </EditControl>
          ) : null
        }
      />
      {canManage ? (
        <AgentMcpServerRows
          environmentId={environmentId}
          settings={settings}
          canSwitch={canWriteSettings && settings !== null && !projectScoped}
          canAdd={canEdit}
          addLockedReason={addLockedReason}
          switchLockedReason={agentServersLockedReason}
          editDisabledReason={editDisabledReason}
          onImport={servers.importServer}
        />
      ) : null}
      {rememberedApprovals.length > 0 ? (
        <FoldedSettingsSection
          id="remembered-tool-approvals"
          title={m(T3_TOOLS_TITLE)}
          summary={m(alwaysAllowedCount(rememberedApprovals.length))}
        >
          {rememberedApprovals.map((approval) => {
            const checkout = checkouts.get(approval.projectId)?.label ?? approval.projectId;
            const provider =
              settings?.providerInstances[approval.instanceId]?.displayName ??
              (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
            const detail = [checkout, provider].join(" · ");
            return (
              <SettingsRow
                key={codexMcpToolApprovalKey(approval)}
                title={approval.tool}
                description={detail}
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canWriteSettings}
                    aria-label={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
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
          <div className="flex justify-end px-3 py-2 sm:px-4">
            <Button
              variant="ghost"
              size="sm"
              disabled={!canWriteSettings}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { revokeCodexMcpToolApprovals: rememberedApprovals } },
                })
              }
            >
              <T>Reset all</T>
            </Button>
          </div>
        </FoldedSettingsSection>
      ) : null}
      {servers.dialog}
      <RemoveAllMcpServersDialog
        environmentId={environmentId}
        state={removeAllState}
        onStateChange={setRemoveAllState}
      />
    </SettingsPageContainer>
  );
}

function McpServerRows({
  environmentId,
  project,
  configs,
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
  headerAction,
}: {
  readonly environmentId: EnvironmentId;
  /** Set for one project's own servers; the environment's otherwise. */
  readonly project?: { id: ProjectId; workspaceRoot: string };
  readonly configs: Readonly<Record<string, McpServerConfig>>;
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
  readonly headerAction?: ReactNode;
}) {
  const m = useMessages();
  const projectId = project?.id;
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    m,
  );
  if (projectId !== undefined && query.data !== null) {
    // An older server ignores the project and lists the environment's servers, shown below anyway.
    if (query.data.projectId !== projectId || query.data.servers.length === 0) return null;
  }
  const section = (rows: ReactNode) => (
    <SettingsSection
      id={sectionId}
      title={title}
      description={description}
      headerAction={headerAction}
    >
      {rows}
    </SettingsSection>
  );
  const notice =
    editDisabledReason === undefined ? null : (
      <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
        {editDisabledReason}
      </p>
    );
  if (query.data === null) {
    return section(
      <>
        {notice}
        {query.error === null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Checking your MCP servers…</T>
              </span>
            }
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : (
          <SettingsRow
            title={<T>Couldn't check your MCP servers</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )}
      </>,
    );
  }
  if (query.data.servers.length === 0) {
    return section(
      <>
        {notice}
        <SettingsRow
          title={<T>No MCP servers</T>}
          description={
            canManage ? (
              <T>Add one here, or from the servers your agents use below.</T>
            ) : (
              <T>No MCP servers configured on this environment.</T>
            )
          }
        />
      </>,
    );
  }

  const offImpact = gatewayOffImpact(query.data.enabled, query.data.servers);
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  const gridCols = canManage ? TOOLS_GRID_ACTIONS : TOOLS_GRID_READONLY;
  const hasTopBanner = offImpact !== null || editDisabledReason !== undefined;

  return section(
    <>
      {offImpact !== null ? (
        <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
          {m(GATEWAY_OFF_MESSAGES[offImpact])}
        </p>
      ) : null}
      {notice}
      <div className="@container/tools-table">
        <div className={gridCols}>
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
              !hasTopBanner && "rounded-t-xl",
              SUBGRID_ROW,
            )}
          >
            <span>
              <T context="table column heading for MCP server name">Server</T>
            </span>
            <span>
              <T context="table column heading for MCP server URL or command">Address or command</T>
            </span>
            <span />
            {canManage ? <span /> : null}
          </div>
          {groups.flatMap(({ group, servers }, groupIndex) => [
            ...(showGroupHeaders
              ? [
                  <h3
                    key={`group:${group}`}
                    className={cn(
                      "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                      groupIndex > 0 && "border-t border-border/50",
                    )}
                  >
                    {m(MCP_SERVER_GROUP_LABELS[group])}
                  </h3>,
                ]
              : []),
            ...servers.map((server, rowIndex) => (
              <McpGatewayServerRow
                key={`server:${server.name}`}
                environmentId={environmentId}
                project={project}
                server={server}
                config={configOf(configs, server.name)}
                canManage={canManage}
                canEdit={canEdit}
                isRefreshing={query.isPending}
                divided={rowIndex > 0 || (!showGroupHeaders && groupIndex > 0)}
                topRoundedOnNarrow={
                  !hasTopBanner && !showGroupHeaders && groupIndex === 0 && rowIndex === 0
                }
                lockedReason={lockedReason(server.name)}
                editDisabledReason={editDisabledReason}
                onEdit={onEdit}
                signInNext={signInNext === server.name}
                onSignInNextHandled={onSignInNextHandled}
                onRecheck={() => query.refresh()}
              />
            )),
          ])}
        </div>
      </div>
    </>,
  );
}

interface RemovableMcpFailure {
  readonly key: string;
  readonly name: string;
  readonly source: McpServerSource;
}

function RemoveAllMcpServersDialog({
  environmentId,
  state,
  onStateChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly state: {
    readonly status: "confirm" | "busy";
    readonly servers: ReadonlyArray<RemovableMcpFailure>;
  } | null;
  readonly onStateChange: (
    next: {
      readonly status: "confirm" | "busy";
      readonly servers: ReadonlyArray<RemovableMcpFailure>;
    } | null,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const confirmed = state?.servers ?? [];
  const count = confirmed.length;
  const busy = state?.status === "busy";
  const remove = async () => {
    if (state === null) return;
    onStateChange({ status: "busy", servers: state.servers });
    const failed: Array<{ name: string; description: string }> = [];
    // One at a time: each removal saves settings, and HTTP servers sign out first.
    for (const { name, source } of state.servers) {
      const result = await removeMcpServer(name, source, {
        signOut: (input) => signOut({ environmentId, input }),
        save: (patch) => save({ environmentId, input: { patch } }),
      });
      if (result._tag === "Failure") {
        failed.push({ name, description: formatEnvironmentQueryError(result.cause, m) });
      }
    }
    onStateChange(null);
    const [firstFailure] = failed;
    toastManager.add(
      firstFailure === undefined
        ? {
            type: "success",
            title: gt`Removed ${plural({ count }, { one: part`${{ count }} MCP server`, other: part`${{ count }} MCP servers` })}`,
          }
        : {
            type: "error",
            title: gt`Couldn't remove ${{ failed: failed.length }} of ${plural({ count }, { one: part`${{ count }} MCP server`, other: part`${{ count }} MCP servers` })}`,
            description: `${failed.map(({ name }) => name).join(", ")}: ${firstFailure.description}`,
          },
    );
  };

  return (
    <AlertDialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onStateChange(null);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${plural({ count }, { one: part`${{ count }} MCP server`, other: part`${{ count }} MCP servers` })}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="block">
              <T>
                T3 Code signs out of servers it holds a sign-in for, unless another configuration
                uses that sign-in. Servers from your agents' own configs stay there, and you can
                turn them back on under Found in your agents.
              </T>
            </span>
            <span className="mt-2 block max-h-40 overflow-y-auto">
              {confirmed.map(({ key, name }) => (
                <span key={key} className="block break-all">
                  {name}
                </span>
              ))}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy && <Spinner size="sm" />}
            <T>Remove all</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function RemoveMcpServer({
  environmentId,
  name,
  source,
  projectLabel,
  disabled,
  compact,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source: McpServerSource;
  readonly projectLabel?: string | undefined;
  readonly disabled: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const remove = async () => {
    setRemoving("busy");
    const result = await removeMcpServer(name, source, {
      signOut: (input) => signOut({ environmentId, input }),
      save: (patch) => save({ environmentId, input: { patch } }),
    });
    setRemoving(null);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: name }}` },
    );
  };

  return (
    <>
      <Button
        variant={compact ? "ghost" : "outline"}
        size={compact ? "icon-sm" : "sm"}
        disabled={disabled}
        aria-label={gt`Remove ${{ server: name }} from T3 Code`}
        onClick={() => setRemoving("confirm")}
      >
        <Trash2Icon aria-hidden />
        {compact ? null : <T>Remove</T>}
      </Button>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {projectLabel === undefined ? null : (
                <span className="block break-all">{projectLabel}</span>
              )}
              {m(removeMcpServerCopy(source))}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={removing === "busy"}
              render={<Button variant="outline" disabled={removing === "busy"} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={removing === "busy"}
              onClick={() => void remove()}
            >
              {removing === "busy" && <Spinner size="sm" />}
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function McpGatewayServerRow({
  environmentId,
  project,
  server,
  config,
  canManage,
  canEdit,
  isRefreshing,
  divided,
  topRoundedOnNarrow,
  lockedReason,
  editDisabledReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
  onRecheck,
}: {
  readonly environmentId: EnvironmentId;
  /** The project whose own server this is; one of the environment's otherwise. */
  readonly project: { id: ProjectId; workspaceRoot: string } | undefined;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly isRefreshing: boolean;
  readonly divided: boolean;
  readonly topRoundedOnNarrow: boolean;
  /** Its settings are locked: no Edit or Remove, since Remove signs out before saving. */
  readonly lockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: (() => void) | undefined;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [signingOut, setSigningOut] = useState(false);
  const projectId = project?.id;
  const input = { server: server.name, ...(projectId === undefined ? {} : { projectId }) };
  const { begin, dialog } = useMcpSignInDialog({
    server: server.name,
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
            title: gt`Couldn't sign out of ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: server.name }}` },
    );
  };
  const group = classifyMcpServerGroup(server);
  const offersSignIn = offersMcpSignIn(server);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled?.();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

  const note = mcpServerNote(server, config);
  const noteBadge =
    note === null ? null : <McpServerNoteBadge note={note} project={projectId !== undefined} />;
  const turnedOff = server.unavailable === "turned-off";

  const signInControl =
    server.signIn === "signed-in" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={signingOut}
        aria-busy={signingOut}
        aria-label={gt`Sign out of ${{ server: server.name }}`}
        onClick={() => void leave()}
      >
        {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
      </Button>
    ) : group === "needs-sign-in" ? (
      <Button
        variant={offersSignIn ? "default" : "outline"}
        size="sm"
        disabled={!offersSignIn}
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : note?.kind === "unreachable" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={isRefreshing}
        aria-busy={isRefreshing}
        aria-label={gt`Check ${{ server: server.name }} again`}
        onClick={onRecheck}
      >
        {isRefreshing ? <T>Checking…</T> : <T>Check again</T>}
      </Button>
    ) : null;

  const actions = !canManage ? null : (
    <div className="flex items-center justify-end gap-1.5">
      {signInControl}
      {config === undefined ? (
        <span aria-hidden className="inline-block size-8 shrink-0 sm:size-7" />
      ) : (
        <EditControl lockedReason={lockedReason} disabledReason={editDisabledReason}>
          {onEdit && config.enabled === false && (
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit}
              aria-label={gt`Turn ${{ server: server.name }} back on for agents in T3 Code`}
              onClick={() =>
                void save({
                  environmentId,
                  input: {
                    patch: saveMcpServerPatch(server.name, { ...config, enabled: true }, projectId),
                  },
                })
              }
            >
              <T context="lets agents load an MCP server again">Turn on</T>
            </Button>
          )}
          {onEdit && (
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={!canEdit}
              aria-label={gt`Edit ${{ server: server.name }}`}
              onClick={() => onEdit(server.name, config)}
            >
              <PencilIcon aria-hidden />
            </Button>
          )}
          <RemoveMcpServer
            environmentId={environmentId}
            name={server.name}
            source={{
              transport: config.transport,
              ...(project === undefined ? {} : { projectId: project.id }),
            }}
            projectLabel={project?.workspaceRoot}
            disabled={!canEdit || lockedReason !== undefined}
            compact
          />
        </EditControl>
      )}
    </div>
  );

  return (
    <>
      <div
        className={cn(
          "grid min-h-10.5 items-center gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
          canManage ? "grid-cols-[minmax(0,1fr)_auto] gap-x-3" : "grid-cols-1",
          SUBGRID_ROW,
          divided && "border-t border-border/50",
          topRoundedOnNarrow && "@max-[42rem]/tools-table:rounded-t-xl",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <McpServerTitle
            name={server.name}
            icon={server.icon}
            command={config?.transport.type === "stdio"}
            dimmed={turnedOff}
          />
          {lockedReason === undefined ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  role="img"
                  aria-label={lockedReason}
                  className="inline-flex shrink-0 cursor-default items-center rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={lockedReason}
            >
              <BuildingIcon aria-hidden className="size-3.5" />
            </SharedTooltipTrigger>
          )}
          {noteBadge === null ? null : (
            <span className="inline-flex shrink-0 @min-[42rem]/tools-table:hidden">
              {noteBadge}
            </span>
          )}
        </div>

        <div
          className={cn(
            "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
            note === null && "@min-[42rem]/tools-table:col-span-2",
          )}
        >
          <ServerAddressText summary={server.summary} />
        </div>

        {noteBadge === null ? null : (
          <div className="hidden min-w-0 @min-[42rem]/tools-table:block">{noteBadge}</div>
        )}

        {canManage ? (
          <div className="col-start-2 row-span-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
            {actions}
          </div>
        ) : null}
      </div>
      {dialog}
    </>
  );
}

const NOTE_DOT_CLASSNAME: Readonly<Record<McpServerNoteTone, string>> = {
  ready: "bg-muted-foreground/45",
  muted: "bg-muted-foreground/30",
  warning: "bg-warning",
  error: "bg-destructive",
};

function McpServerNoteBadge({
  note,
  project,
}: {
  readonly note: McpServerNote;
  /** One of a project's own servers, which only that project's agents get. */
  readonly project: boolean;
}) {
  const m = useMessages();
  const copy = mcpServerNoteCopy(note, project);
  const label = m(copy.label);
  const detail = m(copy.detail);
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={detail}
    >
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", NOTE_DOT_CLASSNAME[note.tone])}
      />
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

function ServerAddressText({ summary }: { readonly summary: string }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block truncate font-mono text-xs leading-5 text-muted-foreground" />}
      label={summary}
      align="start"
      variant="code"
    >
      {summary}
    </SharedTooltipTrigger>
  );
}

/** Wraps an unavailable edit control so hover and keyboard focus still explain why it is off. */
function EditControl({
  lockedReason,
  disabledReason,
  children,
}: {
  readonly lockedReason: string | undefined;
  readonly disabledReason: string | undefined;
  readonly children: ReactNode;
}) {
  if (lockedReason !== undefined) {
    return <ManagedControl reason={lockedReason}>{children}</ManagedControl>;
  }
  if (disabledReason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={disabledReason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={disabledReason}
    >
      <span inert className="inline-flex">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

const NO_AGENT_SERVER_SETTINGS = {
  disabledAgentMcpServers: [],
  mcpServers: {},
  projectSettingsOverrides: {},
} satisfies Partial<ServerSettings>;

function AgentMcpServerRows({
  environmentId,
  settings,
  canSwitch,
  canAdd,
  addLockedReason,
  switchLockedReason,
  editDisabledReason,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings | null;
  readonly canSwitch: boolean;
  readonly canAdd: boolean;
  readonly addLockedReason: string | undefined;
  /** Why an administrator's policy keeps the agents' servers that are off as they are. */
  readonly switchLockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const ownSettings = settings ?? NO_AGENT_SERVER_SETTINGS;
  const configs = ownSettings.mcpServers;
  // The dimmed row and "Turn on" carry the off state; status text would widen the action column.
  const turnedOff = (name: string) => (
    <EditControl lockedReason={switchLockedReason} disabledReason={editDisabledReason}>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Turn ${{ server: name }} back on for agents in T3 Code`}
        disabled={!canSwitch || switchLockedReason !== undefined}
        onClick={() => {
          if (perServerUpdates) {
            void updateSettings({
              environmentId,
              input: { patch: { setAgentMcpServerOff: { name, off: false } } },
            });
            return;
          }
          void writeAgentMcpServerOff(
            environmentId,
            ownSettings.disabledAgentMcpServers,
            { server: name, off: false },
            (disabledAgentMcpServers) =>
              updateSettings({ environmentId, input: { patch: { disabledAgentMcpServers } } }),
          );
        }}
      >
        <T context="lets agents load an MCP server again">Turn on</T>
      </Button>
    </EditControl>
  );
  const section = (children: ReactNode, filter?: ReactNode) => (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`Found in your agents`}
      description={
        <T>
          Servers from your agents' own configs. Adding one copies it to T3 Code without changing
          their files.
        </T>
      }
      headerAction={filter}
    >
      {children}
    </SettingsSection>
  );
  if (query.data === null) {
    return section(
      query.error === null ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Reading your agents' configs…</T>
            </span>
          }
          role="status"
          aria-live="polite"
          aria-busy="true"
        />
      ) : (
        <SettingsRow
          title={<T>Couldn't read your agents' configs</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      ),
    );
  }
  const names = new Set(Object.keys(configs));
  const { agents, shown, servers, unlisted } = agentMcpServerList(
    query.data.servers,
    ownSettings,
    agentFilter,
  );
  if (servers.length === 0 && unlisted.length === 0) {
    return section(
      <SettingsRow
        title={<T>No MCP servers found</T>}
        description={
          <T>None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.</T>
        }
      />,
    );
  }
  const filter =
    agents.length < 2 ? undefined : (
      <Select
        value={shown}
        onValueChange={(value) => {
          if (value !== null) setAgentFilter(value);
        }}
      >
        <SelectTrigger aria-label={gt`Show servers from`} className="min-w-40" size="sm">
          <SelectValue>
            {shown === ALL_AGENTS ? (
              <T>All agents</T>
            ) : (
              <AgentOption source={agents.find((source) => source.driver === shown)} />
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={ALL_AGENTS}>
            <T>All agents</T>
          </SelectItem>
          {agents.map((source) => (
            <SelectItem key={source.driver} value={source.driver}>
              <AgentOption source={source} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );

  return section(
    <div className="@container/tools-table">
      <div className={AGENT_GRID}>
        <div
          aria-hidden
          className={cn(
            "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 first:rounded-t-xl @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
            SUBGRID_ROW,
          )}
        >
          <span>
            <T context="table column heading for MCP server name">Server</T>
          </span>
          <span>
            <T context="table column heading for MCP server URL or command">Address or command</T>
          </span>
          <span>
            <T context="table column heading for which agents configure an MCP server">From</T>
          </span>
          <span />
        </div>
        {servers.map((server, index) => {
          const added = isAgentMcpServerInT3(server, configs);
          const unsupported = server.transport === undefined;
          const off = isAgentMcpServerOff(ownSettings, server.name);
          const quiet = added || unsupported || off;
          const compactSources = formatAgentSourcesCompact(server.sources);
          const detailSources = formatAgentSourcesDetail(server.sources);
          const summary =
            server.transport === undefined
              ? undefined
              : mcpServerTransportSummary(server.transport);
          return (
            <div
              key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
              className={cn(
                "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                SUBGRID_ROW,
                index > 0 ? "border-t border-border/50" : "@max-[42rem]/tools-table:rounded-t-xl",
              )}
            >
              <div className="min-w-0">
                <McpServerTitle
                  name={server.name}
                  icon={server.icon}
                  command={server.transport?.type === "stdio"}
                  dimmed={quiet}
                />
              </div>

              <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                {summary !== undefined ? (
                  <ServerAddressText summary={summary} />
                ) : server.unsupported === "sse" ? (
                  <span className="block truncate text-xs leading-5 text-muted-foreground">
                    <T>SSE transport</T>
                  </span>
                ) : null}
              </div>

              <div className="col-start-1 row-start-3 min-w-0 @min-[42rem]/tools-table:col-start-3 @min-[42rem]/tools-table:row-start-1">
                <SharedTooltipTrigger
                  render={
                    <span
                      tabIndex={0}
                      className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                  label={detailSources}
                  className="whitespace-pre-line"
                >
                  <AgentIcons sources={server.sources} dimmed={quiet} />
                  <span className="truncate">{compactSources}</span>
                </SharedTooltipTrigger>
              </div>

              <div className="col-start-2 row-span-3 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                {off ? (
                  turnedOff(server.name)
                ) : added ? (
                  <SharedTooltipTrigger
                    render={
                      <span className="inline-flex cursor-default items-center gap-1 text-xs leading-5 text-muted-foreground" />
                    }
                    label={gt`Already in T3 Code.`}
                  >
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                    <T context="agent MCP server already added to T3 Code">Added</T>
                  </SharedTooltipTrigger>
                ) : unsupported ? (
                  <SharedTooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className="inline-flex cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                    label={gt`Uses SSE, which T3 Code doesn't support.`}
                  >
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                    <T context="agent MCP server uses unsupported transport">Unsupported</T>
                  </SharedTooltipTrigger>
                ) : (
                  <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={gt`Add ${{ server: server.name }} to T3 Code`}
                      disabled={!canAdd}
                      onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
                    >
                      <T context="verb, adds an agent's MCP server to T3 Code">Add</T>
                    </Button>
                  </EditControl>
                )}
              </div>
            </div>
          );
        })}
        {unlisted.map((name, index) => (
          <div
            key={`off:${name}`}
            className={cn(
              "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 last:rounded-b-xl @min-[42rem]/tools-table:py-1.5",
              SUBGRID_ROW,
              servers.length + index > 0
                ? "border-t border-border/50"
                : "@max-[42rem]/tools-table:rounded-t-xl",
            )}
          >
            <div className="min-w-0">
              <McpServerTitle name={name} icon={undefined} command={false} dimmed />
            </div>
            <div className="col-start-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4">
              {turnedOff(name)}
            </div>
          </div>
        ))}
      </div>
    </div>,
    filter,
  );
}

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
function McpServerTitle({
  name,
  icon,
  command,
  dimmed = false,
}: {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
  readonly dimmed?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <McpServerIcon
        icon={icon}
        command={command}
        className={cn("size-4", dimmed && "opacity-55")}
      />
      <SharedTooltipTrigger
        render={
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-5 font-medium",
              dimmed ? "text-muted-foreground" : "text-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
    </span>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({
  sources,
  dimmed = false,
}: {
  readonly sources: ReadonlyArray<AgentMcpServerSource>;
  readonly dimmed?: boolean;
}) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center gap-1", dimmed && "opacity-60")}
    >
      {agents.map((source) => (
        <ProviderInstanceIcon
          key={source.driver}
          driverKind={source.driver}
          displayName={source.agent}
          badgeContent="none"
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

/** An agent with its logo, as the filter lists it. */
function AgentOption({ source }: { readonly source: AgentMcpServerSource | undefined }) {
  if (source === undefined) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <ProviderInstanceIcon
        driverKind={source.driver}
        displayName={source.agent}
        badgeContent="none"
        iconClassName="size-3.5"
      />
      {source.agent}
    </span>
  );
}
