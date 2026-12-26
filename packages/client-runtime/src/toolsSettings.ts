import {
  isSuggestedMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
} from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { McpGatewayServer, McpGatewaySignOutInput } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpStartupFailure, ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

export type McpServerGroup = "signed-in" | "needs-sign-in" | "other";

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

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf<Config extends McpServerConfig>(
  configs: Readonly<Record<string, Config>>,
  name: string,
): Config | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
}

/** A project's own servers. An entry without a transport only switches the environment's server. */
export function projectMcpServerConfigs(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig & Pick<McpServerProjectOverride, "eager">>> {
  return Object.fromEntries(
    Object.entries(settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}).flatMap(
      ([name, { transport, ...entry }]) =>
        transport === undefined ? [] : [[name, { ...entry, transport }]],
    ),
  );
}

/** Saves one server: a project's own, or the environment's without `projectId`. */
export const saveMcpServerPatch = (
  name: string,
  server: McpServerConfig & Pick<McpServerProjectOverride, "eager">,
  projectId: ProjectId | undefined,
): ServerSettingsPatch =>
  projectId === undefined
    ? { mcpServers: { [name]: server } }
    : { setProjectMcpServer: { projectId, name, server } };

/** An MCP server an agent couldn't start in a thread, and the provider that reported it. */
export interface McpServerFailure extends McpStartupFailure {
  readonly instanceId: ProviderInstanceId;
  readonly provider: string;
}

/** What the environment's enabled agents couldn't start, without the servers turned off since. */
function mcpServerFailures(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<McpServerFailure> {
  return providers.flatMap((provider) =>
    !provider.enabled
      ? []
      : (provider.mcpStartupFailures ?? [])
          .filter(({ name }) => !isAgentMcpServerOff(settings, name))
          .map((failure) => ({
            ...failure,
            instanceId: provider.instanceId,
            provider: provider.displayName ?? provider.driver,
          })),
  );
}

export interface EnvironmentMcpFailures {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly failures: ReadonlyArray<McpServerFailure>;
}

/** The connected environments with servers that need attention. */
export function createMcpFailuresAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
}): Atom.Atom<ReadonlyArray<EnvironmentMcpFailures>> {
  return Atom.make((get) => {
    const presentations = get(input.presentationsAtom);
    return [...get(input.providersByEnvironmentAtom)].flatMap(([environmentId, providers]) => {
      const environment = presentations.get(environmentId);
      const settings = environment?.serverConfig?.settings;
      if (environment?.connection.phase !== "connected" || !settings) return [];
      const failures = mcpServerFailures(settings, providers);
      return failures.length === 0
        ? []
        : [{ environmentId, label: environment.entry.target.label, failures }];
    });
  }).pipe(Atom.withLabel("environment-mcp-failures"));
}

/**
 * One environment's failures. With projects selected, only theirs and those of servers every
 * project gets.
 */
export function mcpFailuresInScope(
  environments: ReadonlyArray<EnvironmentMcpFailures>,
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<ProjectId> | null,
): ReadonlyArray<McpServerFailure> {
  const failures =
    environments.find((entry) => entry.environmentId === environmentId)?.failures ?? [];
  return projectIds === null
    ? failures
    : failures.filter(({ projectId }) => projectId === null || projectIds.includes(projectId));
}

export const mcpFailureKey = ({ instanceId, name, definedBy, projectId }: McpServerFailure) =>
  JSON.stringify([instanceId, name, definedBy, projectId]);

/** Where Remove takes a server from: an agent's own config stays, so there it's turned off. */
export type McpServerSource =
  | "agent"
  | { readonly transport: McpServerTransport; readonly projectId?: ProjectId };

/** The setting Remove would change, which an administrator's policy can lock. */
export function mcpFailureSettingPath({ name, definedBy, projectId }: McpServerFailure): string {
  switch (definedBy) {
    case "settings":
      return `mcpServers.${name}`;
    case "project":
      return `projectSettingsOverrides.${projectId}.mcpServers.${name}`;
    case "agent":
      return "disabledAgentMcpServers";
  }
}

/** The client's commands for one environment, as removing and saving a server use them. */
export interface McpServerCommands {
  readonly signOut: (input: McpGatewaySignOutInput) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly save: (patch: ServerSettingsPatch) => Promise<AtomCommandResult<unknown, unknown>>;
}

/** Signs out of a server at an address, then removes it; a failed sign-out keeps the server. */
export async function removeMcpServer(
  name: string,
  source: McpServerSource,
  { signOut, save }: McpServerCommands,
): Promise<AtomCommandResult<unknown, unknown>> {
  // Only servers that accept this patch report the failures an agent's server is removed from.
  if (source === "agent") return save({ setAgentMcpServerOff: { name, off: true } });
  if (source.transport.type === "http") {
    const result = await signOut({ server: name, removingFrom: source.projectId ?? null });
    if (result._tag === "Failure") return result;
  }
  return save(
    source.projectId
      ? { removeProjectMcpServer: { projectId: source.projectId, name } }
      : { mcpServers: { [name]: null } },
  );
}

/** What the Remove confirmation says will happen. */
export function removeMcpServerCopy(source: McpServerSource): string {
  if (source === "agent") {
    return msg(
      "Agents in T3 Code will stop loading this server. The original config stays in place. You can turn it back on under Found in your agents.",
    );
  }
  return source.transport.type === "http"
    ? msg("T3 Code signs out unless another configuration uses this sign-in.")
    : msg("Agents stop getting it from T3 Code.");
}

/**
 * The environment's checkouts by project id. A project with several there is named by folder, since
 * its name doesn't tell them apart.
 */
export function projectCheckouts(
  environmentId: EnvironmentId,
  groups: ReadonlyArray<{
    readonly label: string;
    readonly projects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ProjectId;
      readonly workspaceRoot: string;
    }>;
  }>,
): ReadonlyMap<ProjectId, { readonly label: string; readonly workspaceRoot: string }> {
  return new Map(
    groups.flatMap(({ label, projects }) => {
      const local = projects.filter((project) => project.environmentId === environmentId);
      return local.map(
        ({ id, workspaceRoot }) =>
          [id, { label: local.length > 1 ? workspaceRoot : label, workspaceRoot }] as const,
      );
    }),
  );
}

/**
 * The gateway being off is stated once for the section, so rows still group by whether T3
 * holds a sign-in or can sign in once the gateway is on.
 */
export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === "signed-in") return "signed-in";
  const unavailable = server.unavailable === "labs-off" ? undefined : server.unavailable;
  return server.signIn === "signed-out" && unavailable === undefined ? "needs-sign-in" : "other";
}

export const offersMcpSignIn = (server: McpGatewayServer) =>
  server.signIn === "signed-out" && server.unavailable === undefined;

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

/** Which OAuth-backed servers are affected while the MCP gateway switch is off. */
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

// Variables or headers pair up one to one by name (HTTP header names ignore case), and `${NAME}`
// references by value too; a written value is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const theirs = variablesOf(found);
  const remaining = [...variablesOf(saved)];
  if (remaining.length !== theirs.length) return false;
  const key = (name: string) => (found.type === "http" ? name.toLowerCase() : name);
  // Pair exact values first so a sensitive entry, which matches any value, can't take their partner.
  const ordered = [
    ...theirs.filter((variable) => !variable.sensitive),
    ...theirs.filter((variable) => variable.sensitive),
  ];
  return ordered.every((variable) => {
    const match = remaining.findIndex(
      (own) =>
        key(own.name) === key(variable.name) &&
        (variable.sensitive || own.value === variable.value),
    );
    if (match === -1) return false;
    remaining.splice(match, 1);
    return true;
  });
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

/** Whether the user picks which command servers start with every session. Without the gateway all do. */
export const canSetMcpStartup = (policy: ManagedPolicySummary | undefined) =>
  policy?.limits?.mcpGateway !== false && !isManagedSettingPath(policy, "eagerMcpServers");

function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInT3(server, configs) ? 1 : 0;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** The filter's value for servers from every agent. */
export const ALL_AGENTS = "all";

/** What "Found in your agents" lists for the chosen agent. `servers` is null until they're read. */
export function agentMcpServerList(
  servers: ReadonlyArray<AgentMcpServer> | null,
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  agentFilter: string,
) {
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      (servers ?? [])
        .flatMap((server) => server.sources)
        .map((source) => [source.driver as string, source]),
    ).values(),
  ];
  // An agent whose servers are gone falls back to all of them.
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : ALL_AGENTS;
  // A disabled server may come from a file T3 doesn't read, such as a plugin's.
  const found = new Set((servers ?? []).map((server) => server.name));
  return {
    agents,
    shown,
    servers: sortAgentMcpServers(
      (servers ?? []).filter(
        (server) =>
          shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
      ),
      settings.mcpServers,
    ),
    unlisted:
      shown === ALL_AGENTS
        ? settings.disabledAgentMcpServers.filter(
            (name) => isAgentMcpServerOff(settings, name) && !found.has(name),
          )
        : [],
  };
}

export const GATEWAY_OFF_MESSAGES: Readonly<
  Record<NonNullable<ReturnType<typeof gatewayOffImpact>>, string | Msg>
> = {
  "sign-in": msg("The MCP gateway is off, so you can't sign in here."),
  use: msg("The MCP gateway is off, so agents don't use these sign-ins."),
  "sign-in-and-use": msg(
    "The MCP gateway is off, so you can't sign in here and agents don't use these sign-ins.",
  ),
};

/** A row note's short label and the full explanation behind it. */
export function mcpServerNoteCopy(
  note: McpServerNote,
  /** One of a project's own servers, which only that project's agents get. */
  project: boolean,
): { readonly label: string | Msg; readonly detail: string | Msg } {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: msg({ context: "MCP server status" })`Turned off`,
        detail: msg("Turned off in settings. T3 Code still holds its sign-in."),
      };
    case "signed-in-local":
      return {
        label: msg({ context: "MCP server runs locally as a command" })`Local`,
        detail: msg("Runs on this machine. T3 Code still holds its sign-in."),
      };
    case "signed-in-insecure":
      return {
        label: msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: msg(
          "Plain HTTP to another machine; T3 Code won't send it a sign-in. T3 Code still holds its sign-in.",
        ),
      };
    case "unreachable":
      if (note.unreachableReason === "untrusted-certificate") {
        return {
          label: msg({ context: "MCP server status" })`Untrusted certificate`,
          detail: msg(
            "T3 Code couldn't verify the MCP server's TLS certificate when checking for sign-in. If you use a private CA, set NODE_EXTRA_CA_CERTS to its PEM file and restart the T3 Code server.",
          ),
        };
      }
      return {
        label: msg({ context: "MCP server did not answer" })`Unreachable`,
        detail: msg("Couldn't reach it to check for a sign-in."),
      };
    case "headers":
      return {
        label: msg({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        detail: project
          ? msg("Uses the headers set here. Every agent in this project gets it.")
          : msg("Uses the headers set here. Every agent gets it."),
      };
    case "no-sign-in":
      return {
        label: msg({ context: "MCP server needs no OAuth sign-in" })`No sign-in`,
        detail: project
          ? msg("Needs no sign-in. Every agent in this project gets it.")
          : msg("Needs no sign-in. Every agent gets it."),
      };
    case "local":
      return {
        label: msg({ context: "MCP server runs locally as a command" })`Local`,
        detail: msg("Runs on this machine."),
      };
    case "insecure":
      return {
        label: msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: msg("Plain HTTP to another machine; T3 Code won't send it a sign-in."),
      };
    case "turned-off":
      return {
        label: msg({ context: "MCP server status" })`Turned off`,
        detail: msg("Turned off in settings."),
      };
  }
}
