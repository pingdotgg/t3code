import {
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type EnvironmentId,
  type McpGatewayServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * T3 holds for them, and the servers agents load from their own configs, ready to add.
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
  const { scope } = useSettingsScope();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const configs = settings?.mcpServers ?? {};
  const names = new Set(Object.keys(configs));
  const servers = useMcpServerDialog({ environmentId, names });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Servers are environment-wide, like the other settings a project scope can't change.
  const canEdit =
    canManage &&
    canWriteSettings &&
    settings !== null &&
    scope.kind !== "project" &&
    scope.kind !== "checkout";

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="mcp-servers"
        title={gt`MCP servers`}
        headerAction={
          canManage ? (
            <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
              <PlusIcon aria-hidden />
              <T>Add server</T>
            </Button>
          ) : null
        }
      >
        <McpServerRows
          environmentId={environmentId}
          configs={configs}
          canManage={canManage}
          canEdit={canEdit}
          onEdit={servers.edit}
        />
      </SettingsSection>
      {canManage ? (
        <SettingsSection id="agent-mcp-servers" title={gt`Found in your agents`}>
          <AgentMcpServerRows
            environmentId={environmentId}
            configs={configs}
            onImport={servers.importServer}
          />
        </SettingsSection>
      ) : null}
      {servers.dialog}
    </SettingsPageContainer>
  );
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
const configOf = (configs: Readonly<Record<string, McpServerConfig>>, name: string) =>
  Object.hasOwn(configs, name) ? configs[name] : undefined;

function McpServerRows({
  environmentId,
  configs,
  canManage,
  canEdit,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    useMessages(),
  );
  if (query.data === null) {
    return query.error === null ? (
      <SettingsRow
        title={<T>Checking your MCP servers…</T>}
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
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <SettingsRow
        title={<T>No MCP servers</T>}
        description={<T>Add one here, or from the servers your agents use below.</T>}
      />
    );
  }
  return query.data.servers.map((server) => (
    <McpGatewayServerRow
      key={server.name}
      environmentId={environmentId}
      server={server}
      config={configOf(configs, server.name)}
      canManage={canManage}
      canEdit={canEdit}
      onEdit={onEdit}
    />
  ));
}

function McpGatewayServerRow({
  environmentId,
  server,
  config,
  canManage,
  canEdit,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  /** Changing the server also needs settings:write, and the environment selected. */
  readonly canEdit: boolean;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const input = { server: server.name };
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
  const remove = async () => {
    setRemoving("busy");
    // The sign-in goes first: a removed server's grant would outlive it, unreachable.
    const signedOut =
      server.signIn === "signed-in" ? await signOut({ environmentId, input }) : undefined;
    const result =
      signedOut?._tag === "Failure"
        ? signedOut
        : await save({
            environmentId,
            input: { patch: { mcpServers: { [server.name]: null } } },
          });
    setRemoving(null);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: server.name }}` },
    );
  };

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
    ) : server.signIn === "signed-out" && server.unavailable === undefined ? (
      <Button
        size="sm"
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : null;
  const control = !canManage ? null : (
    <div className="flex items-center gap-1.5">
      {signInControl}
      {config === undefined ? null : (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={!canEdit}
                aria-label={gt`More for ${{ server: server.name }}`}
              />
            }
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => onEdit(server.name, config)}>
              <T>Edit</T>
            </MenuItem>
            <MenuItem variant="destructive" onClick={() => setRemoving("confirm")}>
              <T>Remove</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </div>
  );

  return (
    <>
      <SettingsRow
        title={server.name}
        description={server.summary}
        status={<McpGatewayServerStatus server={server} />}
        control={control}
      />
      {dialog}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: server.name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {server.signIn === "signed-in" ? (
                <T>Agents stop getting it from T3 Code, and T3 Code signs out of it.</T>
              ) : (
                <T>Agents stop getting it from T3 Code.</T>
              )}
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

function McpGatewayServerStatus({ server }: { readonly server: McpGatewayServer }) {
  switch (server.unavailable) {
    case "turned-off":
      return server.signIn === "signed-in" ? (
        <T>Turned off in settings. T3 Code still holds its sign-in.</T>
      ) : (
        <T>Turned off in settings.</T>
      );
    case "runs-locally":
      return <T>Runs on this machine; agents start it themselves.</T>;
    case "insecure-address":
      return <T>Plain HTTP to another machine; T3 Code won't send it a sign-in.</T>;
    case "labs-off":
      return server.signIn === "signed-in" ? (
        <T>Signed in. Turn on Labs → MCP gateway for agents to use it.</T>
      ) : (
        <T>Turn on Labs → MCP gateway to sign in here.</T>
      );
    case undefined:
      return server.signIn === "signed-in" ? (
        <T>Signed in. Claude and Codex reach it through T3 Code.</T>
      ) : server.signIn === "signed-out" ? (
        <T>Not signed in. Agents use their own sign-in, if any.</T>
      ) : (
        <T>Offers no sign-in T3 Code can use.</T>
      );
  }
}

function AgentMcpServerRows({
  environmentId,
  configs,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  if (query.data === null) {
    return query.error === null ? (
      <SettingsRow
        title={<T>Reading your agents' configs…</T>}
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
    );
  }
  const names = new Set(Object.keys(configs));
  // Added when T3 has it at the same address under the agent's name, or the suffixed name an
  // import picks when that one is taken; another server sharing the name is offered.
  const inT3 = (server: AgentMcpServer) => {
    if (server.transport === undefined) return false;
    const base = suggestMcpServerName(server.name, new Set());
    const summary = mcpServerTransportSummary(server.transport);
    return Object.entries(configs).some(
      ([name, config]) =>
        (name === base ||
          (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))) &&
        mcpServerTransportSummary(config.transport) === summary,
    );
  };
  const servers = [...query.data.servers].sort(
    (left, right) => Number(inT3(left)) - Number(inT3(right)),
  );
  if (servers.length === 0) {
    return (
      <SettingsRow
        title={<T>No MCP servers found</T>}
        description={
          <T>None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.</T>
        }
      />
    );
  }
  return servers.map((server) => {
    const sources = server.sources
      .map((source) =>
        source.project === undefined ? source.agent : `${source.agent} · ${source.project}`,
      )
      .join(", ");
    const added = inT3(server);
    return (
      <SettingsRow
        key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
        title={server.name}
        description={
          server.transport === undefined ? undefined : mcpServerTransportSummary(server.transport)
        }
        status={
          added
            ? gt`Already in T3 Code. From ${{ agents: sources }}.`
            : server.unsupported === "sse"
              ? gt`Uses SSE, which T3 Code doesn't support. From ${{ agents: sources }}.`
              : gt`From ${{ agents: sources }}.`
        }
        control={
          added || server.transport === undefined ? null : (
            <Button
              size="sm"
              variant="outline"
              aria-label={gt`Add ${{ server: server.name }} to T3 Code`}
              onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
            >
              <T>Add to T3 Code</T>
            </Button>
          )
        }
        serverScoped
      />
    );
  });
}
