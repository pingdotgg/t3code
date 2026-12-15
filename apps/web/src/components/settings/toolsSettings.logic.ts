import {
  isSuggestedMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  mcpServerTransportSummary,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
} from "@t3tools/contracts";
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
  | "turned-off"
  | "project-on"
  | "mixed";

export type McpServerNoteTone = "ready" | "muted" | "warning" | "error";

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf(
  configs: Readonly<Record<string, McpServerConfig>>,
  name: string,
): McpServerConfig | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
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
function mcpServerNote(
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
        return { kind: "unreachable", tone: "error" };
      }
      if (server.signIn === "no-sign-in") {
        return config?.transport.type === "http" && config.transport.headers.length > 0
          ? { kind: "headers", tone: "ready" }
          : { kind: "no-sign-in", tone: "ready" };
      }
      return null;
  }
}

/**
 * What T3's sign-in to a server is held for: its address and OAuth client, not its headers. Two
 * transports with the same key show the same address and share the environment's sign-in.
 */
const signInKey = (transport: McpServerTransport) =>
  JSON.stringify(transport.type === "http" ? [transport.url, transport.oauth ?? null] : transport);

export interface ProjectMcpServerRow {
  /** What the row groups and sorts by: the environment's server, or the project's replacement. */
  readonly server: McpGatewayServer;
  readonly note: McpServerNote | null;
  readonly source: "environment" | "project" | "mixed";
  /** The row's transport is the environment's, so its sign-in and icon still describe it. */
  readonly environmentTransport: boolean;
  readonly command: boolean;
}

/**
 * One environment server as the selected checkouts get it. `overrides` holds each checkout's
 * entry for the server, `undefined` where it inherits. Rows no checkout overrides come back as
 * the environment's, so they read the same as under All projects.
 */
export function projectMcpServerRow(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
  overrides: ReadonlyArray<McpServerProjectOverride | undefined>,
  gatewayEnabled: boolean,
): ProjectMcpServerRow {
  const inherited: ProjectMcpServerRow = {
    server,
    note: mcpServerNote(server, config),
    source: "environment",
    environmentTransport: true,
    command: config?.transport.type === "stdio",
  };
  if (config === undefined || overrides.every((override) => override === undefined)) {
    return inherited;
  }
  const resolved = overrides.map((override) => ({
    enabled: override?.enabled ?? config.enabled,
    transport: override?.transport ?? config.transport,
  }));
  const first = resolved[0]!;
  const transportKey = signInKey(first.transport);
  const sameTransport = resolved.every((entry) => signInKey(entry.transport) === transportKey);
  const sameSwitch = resolved.every((entry) => entry.enabled === first.enabled);
  const mixed: Pick<ProjectMcpServerRow, "note" | "source"> = {
    note: { kind: "mixed", tone: "warning" },
    source: "mixed",
  };

  if (sameTransport && transportKey !== signInKey(config.transport)) {
    // The environment's sign-in, reachability and icon belong to the address it replaces.
    const command = first.transport.type === "stdio";
    const unavailable =
      sameSwitch && !first.enabled ? "turned-off" : command ? "runs-locally" : undefined;
    const replacement: McpGatewayServer = {
      name: server.name,
      summary: mcpServerTransportSummary(first.transport),
      signIn: "no-sign-in",
      ...(unavailable === undefined ? {} : { unavailable }),
    };
    return {
      server: replacement,
      note: unavailable === undefined ? null : mcpServerNote(replacement, undefined),
      source: "project",
      environmentTransport: false,
      command,
      ...(sameSwitch ? {} : mixed),
    };
  }
  if (!sameTransport || !sameSwitch) return { ...inherited, ...mixed };

  // Off comes first: agents in the project don't get a switched-off command either.
  const { unavailable: environmentUnavailable, ...rest } = server;
  const unavailable = !first.enabled
    ? "turned-off"
    : environmentUnavailable !== "turned-off"
      ? environmentUnavailable
      : gatewayEnabled
        ? undefined
        : "labs-off";
  const effective: McpGatewayServer = unavailable === undefined ? rest : { ...rest, unavailable };
  const note = mcpServerNote(effective, first);
  return {
    ...inherited,
    // An inherited-off server switched on has no off note left to say so.
    note:
      note === null && environmentUnavailable === "turned-off" && first.enabled
        ? { kind: "project-on", tone: "ready" }
        : note,
    source: "project",
  };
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

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== "other");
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
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
