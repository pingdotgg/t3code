import {
  isSuggestedMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerProjectOverrides,
  type McpServerTransport,
  type McpStartupFailure,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { fileDisplayName } from "@t3tools/shared/path";

const MCP_SERVER_GROUPS = ["signed-in", "needs-sign-in", "other"] as const;
export type McpServerGroup = (typeof MCP_SERVER_GROUPS)[number];

export type McpServerNoteKind =
  | "signed-in-turned-off"
  | "signed-in-local"
  | "signed-in-insecure"
  | "unreachable"
  | "headers"
  | "no-sign-in"
  | "local"
  | "insecure"
  | "turned-off";

export type McpServerNoteTone = "ready" | "muted" | "warning" | "error";

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
  readonly unreachableReason?: McpGatewayServer["unreachableReason"];
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

/**
 * The Labs gateway being off is stated once for the section, so rows still group by whether T3
 * holds a sign-in or can sign in once the gateway is on.
 */
export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === "signed-in") return "signed-in";
  const unavailable = server.unavailable === "labs-off" ? undefined : server.unavailable;
  return server.signIn === "signed-out" && unavailable === undefined ? "needs-sign-in" : "other";
}

/**
 * Short row status when the group heading alone doesn't explain the server's state.
 * Active signed-in and needs-sign-in rows return null so the address can use the full width.
 */
export function mcpServerNote(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
): McpServerNote | null {
  if (server.signIn === "signed-in") {
    switch (server.unavailable) {
      case "turned-off":
        return { kind: "signed-in-turned-off", tone: "warning" };
      case "runs-locally":
        return { kind: "signed-in-local", tone: "warning" };
      case "insecure-address":
        return { kind: "signed-in-insecure", tone: "warning" };
      case "labs-off":
      default:
        return null;
    }
  }

  if (classifyMcpServerGroup(server) === "needs-sign-in") return null;

  switch (server.unavailable) {
    case "turned-off":
      return { kind: "turned-off", tone: "muted" };
    case "runs-locally":
      return { kind: "local", tone: "ready" };
    case "insecure-address":
      return { kind: "insecure", tone: "warning" };
    case "labs-off":
    default:
      if (server.signIn === "unreachable") {
        return { kind: "unreachable", tone: "error", unreachableReason: server.unreachableReason };
      }
      if (server.signIn === "no-sign-in") {
        return config?.transport.type === "http" && config.transport.headers.length > 0
          ? { kind: "headers", tone: "ready" }
          : { kind: "no-sign-in", tone: "ready" };
      }
      return null;
  }
}

function serverSortRank(server: McpGatewayServer): number {
  if (server.signIn === "signed-in") {
    return server.unavailable === undefined || server.unavailable === "labs-off" ? 0 : 1;
  }
  switch (server.unavailable) {
    case "turned-off":
      return 3;
    case "insecure-address":
      return 2;
    case "runs-locally":
      return 1;
    case "labs-off":
    default:
      return server.signIn === "unreachable" ? 0 : 1;
  }
}

export function groupMcpServers(servers: ReadonlyArray<McpGatewayServer>): {
  readonly groups: ReadonlyArray<GroupedMcpServers>;
  readonly showGroupHeaders: boolean;
} {
  const buckets = new Map<McpServerGroup, Array<McpGatewayServer>>();
  for (const server of servers) {
    const group = classifyMcpServerGroup(server);
    const list = buckets.get(group);
    if (list) list.push(server);
    else buckets.set(group, [server]);
  }

  const groups: Array<GroupedMcpServers> = [];
  for (const group of MCP_SERVER_GROUPS) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    groups.push({
      group,
      servers: list.toSorted(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const first = groups[0];
  const showGroupHeaders = groups.length > 1 || (first !== undefined && first.group !== "other");
  return { groups, showGroupHeaders };
}

/** Which OAuth-backed servers are affected while the Labs MCP gateway switch is off. */
export function gatewayOffImpact(
  enabled: boolean,
  servers: ReadonlyArray<McpGatewayServer>,
): "sign-in-and-use" | "sign-in" | "use" | null {
  if (enabled) return null;
  let hasSignedIn = false;
  let hasSignedOut = false;
  for (const server of servers) {
    if (server.unavailable !== "labs-off") continue;
    if (server.signIn === "signed-in") hasSignedIn = true;
    else if (server.signIn === "signed-out") hasSignedOut = true;
  }
  if (hasSignedIn && hasSignedOut) return "sign-in-and-use";
  if (hasSignedOut) return "sign-in";
  if (hasSignedIn) return "use";
  return null;
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers match by name, and `${NAME}` references by value too; a written value
// is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

/**
 * Added when T3 has the server at the same address and variables under the agent's name, or the
 * `-<n>` name an import picks when that one is taken; a different server sharing the name is still
 * offered.
 */
export function isAgentMcpServerInT3(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

export function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInT3(server, configs) ? 1 : 0;
  };
  return servers.toSorted(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** Short label for the From column, using project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels = sources.map((source) =>
    source.project === undefined
      ? source.agent
      : `${source.agent} · ${fileDisplayName(source.project)}`,
  );
  return [...new Set(labels)].join(", ");
}

/** Full origin details for the From tooltip, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines = sources.map((source) =>
    source.project === undefined
      ? `${source.agent} (${source.file})`
      : `${source.agent} · ${source.project} (${source.file})`,
  );
  return [...new Set(lines)].join("\n");
}

export interface McpStartupFailureRow extends McpStartupFailure {
  readonly key: string;
  readonly provider: string;
}

/**
 * apps/web's mcpFailuresByEnvironmentAtom: servers that failed to start in an enabled agent,
 * leaving out ones the user turned off.
 */
export function mcpStartupFailureRows(
  config: {
    readonly providers: ReadonlyArray<
      Pick<
        ServerProvider,
        "instanceId" | "driver" | "displayName" | "enabled" | "mcpStartupFailures"
      >
    >;
    readonly settings: Pick<
      ServerSettings,
      "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
    >;
  } | null,
): ReadonlyArray<McpStartupFailureRow> {
  if (config === null) return [];
  return config.providers.flatMap((provider) =>
    !provider.enabled
      ? []
      : (provider.mcpStartupFailures ?? [])
          .filter(({ name }) => !isAgentMcpServerOff(config.settings, name))
          .map((failure) => ({
            ...failure,
            key: JSON.stringify([
              provider.instanceId,
              failure.name,
              failure.definedBy,
              failure.projectId,
            ]),
            provider: provider.displayName ?? provider.driver,
          })),
  );
}

/**
 * apps/web ToolsSections under a project scope: the failures of the environment and of the
 * projects in scope. `projectIds` is null under All projects.
 */
export function scopedMcpFailures(
  failures: ReadonlyArray<McpStartupFailureRow>,
  projectIds: ReadonlyArray<ProjectId> | null,
): ReadonlyArray<McpStartupFailureRow> {
  return projectIds === null
    ? failures
    : failures.filter(({ projectId }) => projectId === null || projectIds.includes(projectId));
}

/** What a failure's Remove takes away: a T3 config, a project's, or an agent's own server. */
export type McpRemoveSource =
  | { readonly kind: "agent" }
  | {
      readonly kind: "config";
      readonly http: boolean;
      readonly projectId: ProjectId | null;
      /** The project's checkout, which the confirm names. */
      readonly projectLabel: string | null;
    };

/**
 * apps/web's Needs attention row: Remove for a server T3 configures, on the environment or in the
 * failing project, or one an agent loads that T3 can turn off. None for the rest.
 */
export function mcpFailureRemoveSource(
  failure: Pick<McpStartupFailure, "name" | "definedBy" | "projectId" | "canDisable">,
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  projectLabel: string | null,
): McpRemoveSource | null {
  const { name, definedBy, projectId } = failure;
  const config = definedBy === "settings" ? settings.mcpServers[name] : undefined;
  if (config !== undefined) {
    return {
      kind: "config",
      http: config.transport.type === "http",
      projectId: null,
      projectLabel: null,
    };
  }
  const projectTransport =
    definedBy === "project" && projectId !== null
      ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
      : undefined;
  if (projectId !== null && projectTransport !== undefined) {
    return {
      kind: "config",
      http: projectTransport.type === "http",
      projectId,
      projectLabel: projectLabel ?? projectId,
    };
  }
  return definedBy === "agent" && failure.canDisable && !isT3McpServer(settings, name)
    ? { kind: "agent" }
    : null;
}

/** The settings path a managed policy would lock for a failure's Remove. */
export function mcpFailureSettingPath(
  failure: Pick<McpStartupFailure, "name" | "definedBy" | "projectId">,
): string {
  return failure.definedBy === "agent"
    ? "disabledAgentMcpServers"
    : failure.definedBy === "project"
      ? `projectSettingsOverrides.${failure.projectId}.mcpServers.${failure.name}`
      : `mcpServers.${failure.name}`;
}

/** apps/web's projectMcpServerConfigs: a project's own servers. An entry without a transport only switches the environment's server. */
export function projectMcpServerConfigs(
  overrides: McpServerProjectOverrides | undefined,
): Readonly<Record<string, McpServerConfig>> {
  return Object.fromEntries(
    Object.entries(overrides ?? {}).flatMap(([name, { enabled, transport }]) =>
      transport === undefined ? [] : [[name, { enabled, transport }]],
    ),
  );
}
