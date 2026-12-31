import {
  isSuggestedMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
} from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { McpGatewayServer, McpGatewaySignOutInput } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpStartupFailure, ServerProvider } from "@t3tools/contracts/server";
import type {
  BuiltInToolGroup,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { fileDisplayName } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M, type Msg } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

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

export const BUILT_IN_TOOLS_TITLE = msg("Built-in tools");
export const BUILT_IN_TOOLS_DESCRIPTION = msg(
  "Only T3 tools are affected. Disabled tools are rejected immediately. Restart agent sessions to refresh cached tool lists. Agents can still use a CLI such as gh when a matching tool is off.",
);

const DISABLE_ALL_LABEL = msg("Disable all");
const DISABLE_ALL_DESCRIPTION = msg("Turn this off to restore your choices.");
const ALL_TOOLS_OFF = msg("Turn off “Disable all” to change individual tools.");
const SOME_ENVIRONMENTS_OFF = msg(
  "Group switches apply only to environments where “Disable all” is off.",
);
const BUILT_IN_TOOL_GROUP_NOTES: Partial<Record<Exclude<BuiltInToolGroup, "all">, string>> = {
  threadMessages: msg("Required for remote delegation."),
  structuredOutput: msg("Needed for workflows that require a schema."),
};

/** The note under the built-in tools list: the group override state and how changes apply. */
export function builtInToolsFooter(groupNote: string | Msg | null, resolve: M): string {
  return [groupNote, BUILT_IN_TOOLS_DESCRIPTION]
    .flatMap((line) => (line === null ? [] : [resolve(line)]))
    .join(" ");
}

const BUILT_IN_TOOL_SECTIONS = [
  {
    id: "code-and-projects",
    title: msg("Code and projects"),
    groups: [
      ["pullRequests", msg("Pull requests")],
      ["ci", msg("CI")],
      ["issues", msg("Issues")],
      ["projects", msg("Projects")],
      ["worktrees", msg("Worktrees")],
    ],
  },
  {
    id: "agents-and-threads",
    title: msg("Agents and threads"),
    groups: [
      ["delegation", msg("Delegation and background waits")],
      ["threads", msg("Thread management")],
      ["threadMessages", msg("Thread messages")],
      ["workflows", msg("Workflows")],
      ["scheduledTasks", msg("Scheduled tasks")],
    ],
  },
  {
    id: "communication",
    title: msg("Communication"),
    groups: [
      ["messages", msg("Messages to you")],
      ["secrets", msg("Secret requests")],
      ["attachments", msg("Attachments")],
      ["structuredOutput", msg("Structured output")],
    ],
  },
  {
    id: "previews-and-devices",
    title: msg("Previews and devices"),
    groups: [
      ["previews", msg("Browser previews")],
      ["html", msg("HTML previews")],
      ["devices", msg("Devices")],
      ["widgets", msg("Widgets")],
    ],
  },
  {
    id: "environment",
    title: msg("Environment"),
    groups: [
      ["environments", msg("Environments")],
      ["mcpServers", msg("MCP server management")],
      ["themes", msg("Themes")],
      ["feedback", msg("Feedback")],
    ],
  },
] as const satisfies ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly groups: ReadonlyArray<readonly [Exclude<BuiltInToolGroup, "all">, string]>;
}>;

interface BuiltInToolsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly settings: Pick<ServerSettings, "disabledBuiltInToolGroups"> | null;
  readonly builtInToolGroups: boolean | undefined;
  readonly policy: ManagedPolicySummary | undefined;
  readonly canWriteSettings: boolean;
}

export function builtInToolsSettings<Environment extends BuiltInToolsEnvironment>(
  environments: ReadonlyArray<Environment>,
  projectSelected: boolean,
) {
  const supported = environments.flatMap((environment) => {
    const { settings, builtInToolGroups, policy, canWriteSettings } = environment;
    if (builtInToolGroups !== true || settings === null) return [];
    const managed =
      policy !== undefined && isManagedSettingPath(policy, "disabledBuiltInToolGroups");
    const reason = managed
      ? msg`Managed by ${{ organization: policy.organization }}.`
      : !canWriteSettings
        ? msg("This connection lacks permission to change settings on the selected environment.")
        : projectSelected
          ? msg(
              "Built-in tools apply to the whole environment. Select All projects to change them.",
            )
          : null;
    const disabled = settings.disabledBuiltInToolGroups;
    return [{ environment, disabled, allOff: disabled.includes("all"), managed, reason }];
  });
  if (supported.length === 0) return null;
  const groupScope = supported.filter(({ allOff }) => !allOff);
  const groupsDisabled = groupScope.length === 0;
  const environmentIds = supported.map(({ environment }) => environment.environmentId).sort();
  // An optimistic group switch must reset when the master switch changes its scope.
  const groupEnvironmentIds = groupScope.map(({ environment }) => environment.environmentId).sort();
  const row = (group: BuiltInToolGroup, label: string, description: string | null = null) => {
    const master = group === "all";
    return {
      key: JSON.stringify(
        master ? [group, environmentIds] : [group, environmentIds, groupEnvironmentIds],
      ),
      group,
      label,
      description,
      targets: (master || groupsDisabled ? supported : groupScope).map(
        ({ environment, disabled, allOff, managed, reason }) => {
          const blocked = !master && allOff ? (reason ?? ALL_TOOLS_OFF) : reason;
          return {
            environment,
            on: master ? allOff : !allOff && !disabled.includes(group),
            managed,
            blocked: { on: blocked, off: blocked },
          };
        },
      ),
      patch: (checked: boolean): ServerSettingsPatch => ({
        setBuiltInToolGroupOff: { group, off: master ? checked : !checked },
      }),
    };
  };
  return {
    master: row("all", DISABLE_ALL_LABEL, DISABLE_ALL_DESCRIPTION),
    groupsDisabled,
    groupNote: groupsDisabled
      ? ALL_TOOLS_OFF
      : groupScope.length < supported.length
        ? SOME_ENVIRONMENTS_OFF
        : null,
    sections: BUILT_IN_TOOL_SECTIONS.map(({ id, title, groups }) => ({
      id,
      title,
      rows: groups.map(([group, label]) =>
        row(group, label, BUILT_IN_TOOL_GROUP_NOTES[group] ?? null),
      ),
    })),
  };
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

/** What Remove does about a failed server, or null when settings can't stop it from loading. */
export function mcpFailureSource(
  settings: ServerSettings,
  { name, definedBy, projectId, canDisable }: McpServerFailure,
): McpServerSource | null {
  switch (definedBy) {
    case "settings": {
      const config = configOf(settings.mcpServers, name);
      return config ? { transport: config.transport } : null;
    }
    case "project": {
      const transport = projectId
        ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
        : undefined;
      return projectId && transport ? { transport, projectId } : null;
    }
    case "agent":
      return canDisable && !isT3McpServer(settings, name) ? "agent" : null;
  }
}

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
      servers: [...list].sort(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== "other");
  return { groups, showGroupHeaders };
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

export const MCP_SERVER_GROUP_LABELS: Readonly<Record<McpServerGroup, string | Msg>> = {
  "signed-in": msg({ context: "MCP server group heading" })`Signed in`,
  "needs-sign-in": msg({ context: "MCP server group heading" })`Needs sign-in`,
  other: msg({ context: "MCP server group heading" })`Other servers`,
};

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
