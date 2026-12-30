import {
  type AgentMcpServer,
  type AgentMcpServers,
  type McpServerConfig,
  McpServerName,
  type McpServerTransport,
  mcpServerTransportSummary,
  suggestMcpServerName,
} from "@dume/contracts/agentTools";
import type { EnvironmentId, ProjectId } from "@dume/contracts/baseSchemas";
import { type ManagedPolicySummary, isManagedSettingPath } from "@dume/contracts/managedPolicy";
import type { McpGatewayServer, McpGatewayServers } from "@dume/contracts/provider";
import type { ServerSettings } from "@dume/contracts/settings";
import { isAgentMcpServerOff, isDumeMcpServer } from "@dume/shared/agentTools";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-i18n";
import { type EnvironmentFormChoice, environmentFormTargets } from "./environmentForm.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixEnvironment,
  type MatrixRow,
  type MatrixState,
  type RefusedWrite,
  sortMatrixRows,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import {
  draftConfig,
  initialDraft,
  type McpServerDraft,
  type McpServerFormMode,
  saveServerDraft,
  siblingServers,
  transportHasStoredSecrets,
} from "./mcpServerForm.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import { writeAgentMcpServerOff } from "./state/server.ts";
import {
  configOf,
  isAgentMcpServerInDume,
  type McpServerCommands,
  type McpServerFailure,
  mcpServerNote,
  mcpServerNoteCopy,
  canSetMcpStartup,
  offersMcpSignIn,
  projectMcpServerConfigs,
  removeMcpServer,
  saveMcpServerPatch,
} from "./toolsSettings.ts";

/** A list read from an environment. `failure` is set only while there is no data to show. */
export interface ToolsRead<A> {
  readonly data: A | null;
  readonly failure: { readonly error: unknown } | null;
  readonly pending: boolean;
}

export interface ToolsEnvironment extends MatrixEnvironment {
  /** Null while offline, or until its settings arrive. */
  readonly settings: ServerSettings | null;
  readonly policy: ManagedPolicySummary | undefined;
  readonly agentMcpServerUpdates: boolean;
  /** Takes edits to a project's own server. */
  readonly projectMcpServerEdits: boolean;
  /** Changing servers and reading other agents' configs both need the providers permission. */
  readonly canManage: boolean;
  readonly canWriteSettings: boolean;
  readonly gateway: ToolsRead<McpGatewayServers>;
  readonly agents: ToolsRead<AgentMcpServers>;
  /** The projects with servers of their own. */
  readonly projects: ReadonlyMap<ProjectId, ToolsRead<McpGatewayServers>>;
  readonly failures: ReadonlyArray<McpServerFailure>;
}

const UNREAD = { data: null, failure: null, pending: false } as const;

export interface ToolsProjectGroup {
  readonly key: string;
  readonly label: string;
  readonly projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  }>;
}

/** A server on one environment, or in one of its checkouts of the row's project. */
export interface ToolCell {
  readonly environment: ToolsEnvironment;
  readonly state: MatrixState;
  /** Dum-E's own config for it. Absent where only agents have it, or nobody. */
  readonly config: McpServerConfig | undefined;
  readonly gateway: McpGatewayServer | undefined;
  readonly project: { readonly id: ProjectId; readonly workspaceRoot: string } | undefined;
  readonly failures: ReadonlyArray<McpServerFailure>;
  /** The projects whose threads reported the failures. */
  readonly failedIn: ReadonlyArray<string>;
  readonly copies: ReadonlyArray<AgentMcpServer>;
  /** The names agents' own copies are turned off under, found or not. */
  readonly agentNamesOff: ReadonlyArray<string>;
}

export interface ToolRow extends MatrixRow {
  /** The one project whose own server this is. */
  readonly project: Pick<ToolsProjectGroup, "key" | "label"> | undefined;
  readonly icon: string | undefined;
  readonly command: boolean;
  readonly cells: ReadonlyArray<ToolCell>;
  /** Projects that switch the environment's server, or replace it with their own. */
  readonly overrides: ReadonlyArray<{
    readonly environment: ToolsEnvironment;
    readonly projectId: ProjectId;
    readonly label: string;
    readonly kind: "on" | "off" | "own";
    /** The row of the project's own server. */
    readonly rowKey: string;
  }>;
}

const isServerName = Schema.is(McpServerName);
/** Agents name servers more freely than Dum-E, which adds "Linear Docs" as "linear-docs". */
const sharedName = (name: string) =>
  isServerName(name) ? name : suggestMcpServerName(name, new Set());
const projectRowKey = (groupKey: string, name: string) => JSON.stringify([groupKey, name]);

const failureState = (failures: ReadonlyArray<McpServerFailure>): MatrixState | null =>
  failures.length === 0
    ? null
    : failures.some((failure) => failure.signIn !== undefined)
      ? { kind: "sign-in" }
      : {
          kind: "failed",
          text: msg`Failed to start in ${{
            provider: [...new Set(failures.map((failure) => failure.provider))].join(", "),
          }}`,
        };

function addedState(
  { enabled, transport }: McpServerConfig,
  gateway: McpGatewayServer | undefined,
  read: ToolsRead<unknown>,
  failures: ReadonlyArray<McpServerFailure>,
): MatrixState {
  // The gateway reports a command that is off only as running locally, so settings decide.
  if (!enabled) return { kind: "off" };
  const failed = failureState(failures);
  if (failed !== null) return failed;
  if (gateway?.signIn === "signed-out") return { kind: "sign-in" };
  if (gateway?.signIn === "unreachable") {
    const note = mcpServerNote(gateway, undefined);
    return note === null
      ? { kind: "failed" }
      : { kind: "failed", text: mcpServerNoteCopy(note, false).label };
  }
  // Whether an address needs a sign-in isn't known until the environment has asked it.
  if (gateway === undefined && transport.type === "http" && read.data === null) {
    return { kind: "unknown", failed: read.failure !== null };
  }
  return { kind: "on" };
}

function agentState(
  environment: ToolsEnvironment,
  cell: Pick<ToolCell, "failures" | "copies" | "agentNamesOff">,
): MatrixState {
  const failed = failureState(cell.failures);
  if (failed !== null) return failed;
  const on = cell.copies.filter((copy) => !cell.agentNamesOff.includes(copy.name));
  if (on.length > 0) {
    const sources = new Map(
      on.flatMap((copy) => copy.sources).map((source) => [source.driver as string, source]),
    );
    return {
      kind: "found",
      agents: [...sources].map(([driver, { agent }]) => ({ driver, label: agent })),
    };
  }
  if (cell.agentNamesOff.length > 0) return { kind: "off" };
  if (environment.settings === null) return { kind: "unknown", failed: false };
  if (environment.canManage && environment.agents.data === null) {
    return { kind: "unknown", failed: environment.agents.failure !== null };
  }
  return { kind: "none" };
}

const STATE_RANK: Readonly<Record<MatrixState["kind"], number>> = {
  failed: 0,
  "sign-in": 1,
  unknown: 2,
  on: 3,
  off: 4,
  found: 5,
  none: 6,
  offline: 7,
  // Only clients have these.
  waiting: 8,
  time: 8,
};

/**
 * Every server once, matched by name across environments, with a project's own servers apart. With
 * a project selected, only its own servers and the environment's count.
 */
export function buildToolRows(
  environments: ReadonlyArray<ToolsEnvironment>,
  groups: ReadonlyArray<ToolsProjectGroup>,
  selected: ToolsProjectGroup | null,
): ToolRow[] {
  const shownGroups = selected === null ? groups : [selected];
  const checkouts = shownGroups.flatMap((group) =>
    group.projects.map((project) => ({ group, project })),
  );
  const online = environments.filter((environment) => environment.online);
  const rows = new Map<
    string,
    {
      name: string;
      project: ToolRow["project"];
      cells: ToolCell[];
      overrides: ToolRow["overrides"];
    }
  >();
  const rowOf = (key: string, name: string, project?: ToolRow["project"]) => {
    const existing = rows.get(key);
    if (existing !== undefined) return existing;
    const row = { name, project, cells: [], overrides: [] };
    rows.set(key, row);
    return row;
  };

  // The rows any environment gives rise to, so each one then has a cell everywhere.
  const names = new Map<string, string>();
  for (const environment of online) {
    const { settings } = environment;
    for (const name of Object.keys(settings?.mcpServers ?? {})) names.set(name, name);
  }
  const addName = (name: string) => {
    const key = sharedName(name);
    if (!names.has(key)) names.set(key, name);
  };
  const failuresOf = (environment: ToolsEnvironment) =>
    environment.failures.filter(
      ({ projectId }) =>
        selected === null ||
        projectId === null ||
        selected.projects.some(
          (project) =>
            project.environmentId === environment.environmentId && project.id === projectId,
        ),
    );
  for (const environment of online) {
    const { settings, agents } = environment;
    for (const copy of agents.data?.servers ?? []) addName(copy.name);
    for (const name of settings?.disabledAgentMcpServers ?? []) {
      if (isAgentMcpServerOff(settings!, name)) addName(name);
    }
    for (const { name, definedBy } of failuresOf(environment)) {
      if (definedBy !== "project") addName(name);
    }
  }

  for (const [key, name] of names) {
    const row = rowOf(key, name);
    for (const environment of online) {
      const { settings, gateway } = environment;
      const config = settings === null ? undefined : configOf(settings.mcpServers, key);
      const failures = failuresOf(environment).filter(
        (failure) => failure.definedBy !== "project" && sharedName(failure.name) === key,
      );
      const copies = (environment.agents.data?.servers ?? []).filter(
        (copy) => sharedName(copy.name) === key,
      );
      const agentNamesOff = (settings?.disabledAgentMcpServers ?? []).filter(
        (off) => sharedName(off) === key && isAgentMcpServerOff(settings!, off),
      );
      const listed = gateway.data?.servers.find((server) => server.name === key);
      const here = checkouts.filter(
        ({ project }) => project.environmentId === environment.environmentId,
      );
      const switches = here.flatMap(({ group, project }) => {
        const override = settings?.projectSettingsOverrides[project.id]?.mcpServers?.[key];
        if (override === undefined || config === undefined) return [];
        return [
          {
            environment,
            projectId: project.id,
            label:
              here.filter((other) => other.group === group).length > 1
                ? project.workspaceRoot
                : group.label,
            kind:
              override.transport !== undefined
                ? ("own" as const)
                : override.enabled
                  ? ("on" as const)
                  : ("off" as const),
            rowKey: projectRowKey(group.key, key),
          },
        ];
      });
      row.overrides = [...row.overrides, ...switches];
      // For a selected project, its own switch is what its agents get.
      const switched =
        selected !== null &&
        switches.length === here.length &&
        switches.length > 0 &&
        switches.every(({ kind }) => kind === switches[0]!.kind) &&
        switches[0]!.kind !== "own"
          ? { enabled: switches[0]!.kind === "on" }
          : {};
      row.cells.push({
        environment,
        config,
        gateway: listed,
        project: undefined,
        failures,
        failedIn: [
          ...new Set(
            failures.flatMap(({ projectId }) =>
              groups.flatMap((group) =>
                group.projects.some(
                  (project) =>
                    project.environmentId === environment.environmentId && project.id === projectId,
                )
                  ? [group.label]
                  : [],
              ),
            ),
          ),
        ],
        copies,
        agentNamesOff,
        state:
          config === undefined
            ? agentState(environment, { failures, copies, agentNamesOff })
            : addedState({ ...config, ...switched }, listed, gateway, failures),
      });
    }
  }

  for (const environment of online) {
    for (const { group, project } of checkouts) {
      if (project.environmentId !== environment.environmentId) continue;
      const configs = projectMcpServerConfigs(environment.settings, project.id);
      const failures = environment.failures.filter(
        (failure) => failure.definedBy === "project" && failure.projectId === project.id,
      );
      for (const name of new Set([
        ...Object.keys(configs),
        ...failures.map((failure) => failure.name),
      ])) {
        const config = configOf(configs, name);
        const read = environment.projects.get(project.id) ?? UNREAD;
        // An older server ignores the project and lists the environment's servers.
        const listed =
          read.data?.projectId === project.id
            ? read.data.servers.find((server) => server.name === name)
            : undefined;
        const own = failures.filter((failure) => failure.name === name);
        rowOf(projectRowKey(group.key, name), name, group).cells.push({
          environment,
          config,
          gateway: listed,
          project,
          failures: own,
          failedIn: [],
          copies: [],
          agentNamesOff: [],
          state:
            config === undefined
              ? (failureState(own) ?? { kind: "none" })
              : addedState(config, listed, read, own),
        });
      }
    }
  }

  return sortMatrixRows(
    [...rows].map(([key, { name, project, cells, overrides }]) => {
      const states = new Map<EnvironmentId, MatrixState>();
      for (const { environment, state } of cells) {
        const current = states.get(environment.environmentId);
        if (current === undefined || STATE_RANK[state.kind] < STATE_RANK[current.kind]) {
          states.set(environment.environmentId, state);
        }
      }
      // A checkout whose settings haven't arrived may have the server too.
      for (const { group, project: checkout } of checkouts) {
        const environment = online.find((entry) => entry.environmentId === checkout.environmentId);
        if (group.key !== project?.key || environment?.settings !== null) continue;
        if (!states.has(environment.environmentId)) {
          states.set(environment.environmentId, { kind: "unknown", failed: false });
        }
      }
      const transports = cells.flatMap(
        ({ config, copies }) => config?.transport ?? copies.flatMap((copy) => copy.transport ?? []),
      );
      return {
        key,
        // A name only agents use is shown as they write it.
        name: cells.some((cell) => cell.config !== undefined) && project === undefined ? key : name,
        detail: project?.label,
        project,
        states,
        added: new Set(
          cells.flatMap((cell) =>
            cell.config === undefined ? [] : [cell.environment.environmentId],
          ),
        ),
        icon: cells
          .flatMap(({ gateway, copies }) => [gateway?.icon, ...copies.map((copy) => copy.icon)])
          .find((icon) => icon !== undefined),
        command: transports[0]?.type === "stdio",
        cells,
        overrides,
      };
    }),
  );
}

// Saved secrets come back empty, so two that differ look alike here.
const definitionKey = (transport: McpServerTransport) => {
  const variables = (
    list: ReadonlyArray<{
      readonly name: string;
      readonly value: string;
      readonly sensitive: boolean;
    }>,
  ) =>
    list
      .map(({ name, value, sensitive }) => [name, sensitive ? null : value] as const)
      .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(
    transport.type === "stdio"
      ? [transport.command, transport.args, variables(transport.env)]
      : [
          transport.url,
          variables(transport.headers),
          transport.oauth?.clientId ?? null,
          transport.oauth?.issuer ?? null,
          transport.oauth?.tokenEndpoint ?? null,
        ],
  );
};

export interface ToolDefinition {
  readonly summary: string;
  readonly transport: McpServerTransport | undefined;
  /** The cells that run it this way. */
  readonly cells: ReadonlyArray<ToolCell>;
}

/** How the environments run it, once per way; agents' copies speak for it only while none has it. */
export function toolDefinitions(row: ToolRow): ReadonlyArray<ToolDefinition> {
  const definitions = new Map<string, { transport: McpServerTransport; cells: ToolCell[] }>();
  const put = (transport: McpServerTransport, cell: ToolCell) => {
    const key = definitionKey(transport);
    const entry = definitions.get(key);
    if (entry === undefined) definitions.set(key, { transport, cells: [cell] });
    else if (!entry.cells.includes(cell)) entry.cells.push(cell);
  };
  for (const cell of row.cells) if (cell.config) put(cell.config.transport, cell);
  if (definitions.size === 0) {
    for (const cell of row.cells) {
      for (const { transport } of cell.copies) if (transport) put(transport, cell);
    }
  }
  return [...definitions.values()].map(({ transport, cells }) => ({
    transport,
    cells,
    summary: mcpServerTransportSummary(transport),
  }));
}

/** Why something can't be changed on an environment. */
export type ToolLock = string | Msg;

const managedLock = (environment: ToolsEnvironment, path: string): ToolLock | null =>
  environment.policy !== undefined && isManagedSettingPath(environment.policy, path)
    ? msg`Managed by ${{ organization: environment.policy.organization }}.`
    : null;

const permissionLock = (environment: ToolsEnvironment): ToolLock | null =>
  environment.canManage && environment.canWriteSettings
    ? null
    : msg("This connection lacks permission to change settings on the selected environment.");

const scopeLock = (projectSelected: boolean): ToolLock | null =>
  projectSelected
    ? msg("These servers apply to the whole environment. Select All projects to change them.")
    : null;

/** Why Dum-E's config for this cell can't be changed, or null when it can. */
function toolCellLock(
  { environment, project }: ToolCell,
  name: string,
  projectSelected: boolean,
): ToolLock | null {
  return (
    permissionLock(environment) ??
    (project === undefined
      ? (scopeLock(projectSelected) ?? managedLock(environment, `mcpServers.${name}`))
      : (managedLock(environment, `projectSettingsOverrides.${project.id}.mcpServers.${name}`) ??
        managedLock(environment, `mcpServers.${name}`)))
  );
}

/** Whether this cell's config can be edited: a project's own only where the server takes that. */
const canEditCell = (cell: ToolCell, name: string, projectSelected: boolean) =>
  cell.config !== undefined &&
  (cell.project === undefined || cell.environment.projectMcpServerEdits) &&
  toolCellLock(cell, name, projectSelected) === null;

/** The form that edits a server where this cell has it, or null when it can't. */
const toolCellEdit = (
  cell: ToolCell,
  name: string,
): Extract<McpServerFormMode, { kind: "edit" }> | null =>
  cell.config === undefined
    ? null
    : { kind: "edit", name, config: cell.config, projectId: cell.project?.id };

/**
 * What tapping a definition edits: every environment that runs it that way. Checkouts of a project
 * each have their own entry, so with several, each is edited from its own row.
 */
export function toolDefinitionEdit(
  { cells }: ToolDefinition,
  name: string,
  projectSelected: boolean,
) {
  const editable = cells.filter((cell) => canEditCell(cell, name, projectSelected));
  const mode =
    editable[0] === undefined || (editable[0].project !== undefined && cells.length > 1)
      ? null
      : toolCellEdit(editable[0], name);
  return mode === null
    ? null
    : { mode, environmentIds: editable.map((cell) => cell.environment.environmentId) };
}

/** Why no server can be added there, or null when one can. */
const toolAddLock = (environment: ToolsEnvironment, projectSelected: boolean): ToolLock | null =>
  permissionLock(environment) ??
  scopeLock(projectSelected) ??
  (environment.policy?.lockedSettings.includes("mcpServers")
    ? msg`Managed by ${{ organization: environment.policy.organization }}.`
    : null);

const agentLock = (environment: ToolsEnvironment, projectSelected: boolean): ToolLock | null =>
  permissionLock(environment) ??
  scopeLock(projectSelected) ??
  managedLock(environment, "disabledAgentMcpServers");

/**
 * Whether Dum-E can keep agents from loading their own copy. Only Claude and Codex sessions
 * apply the switch, and Codex splits config keys on every dot, so it can't name a server with one.
 */
const canTurnCopyOff = ({ settings }: ToolsEnvironment, copy: AgentMcpServer) =>
  settings !== null &&
  !isDumeMcpServer(settings, copy.name) &&
  copy.sources.some(
    ({ driver }) => driver === "claudeAgent" || (driver === "codex" && !copy.name.includes(".")),
  );

export type ToolAction =
  | "sign-in"
  | "session-sign-in"
  | "open-thread"
  | "recheck"
  | "add"
  | "turn-on"
  | "turn-off"
  | "agent-on"
  | "agent-off"
  | "add-copy"
  | "edit"
  | "sign-out"
  | "remove";

export interface ToolCellActions {
  /** What the row needs now, as its button. */
  readonly primary: ToolAction | null;
  /** The rest, in a menu. */
  readonly menu: ReadonlyArray<ToolAction>;
  /** Why changes are missing. */
  readonly lock: ToolLock | null;
}

/** Agents' own copy that differs from the server Dum-E runs by its name, to add under another one. */
function toolCopySource({ environment, copies, config }: ToolCell): ToolAddSource | null {
  const configs = environment.settings?.mcpServers ?? {};
  const copy =
    config === undefined
      ? undefined
      : copies.find(
          (entry) => entry.transport !== undefined && !isAgentMcpServerInDume(entry, configs),
        );
  return copy === undefined
    ? null
    : {
        kind: "import",
        name: suggestMcpServerName(copy.name, new Set(Object.keys(configs))),
        server: copy,
      };
}

/** What can be done with a server on one environment. */
export function toolCellActions(
  row: ToolRow,
  cell: ToolCell,
  projectSelected: boolean,
): ToolCellActions {
  const { environment, config, gateway, failures, state } = cell;
  const none = { primary: null, menu: [], lock: null };
  if (environment.settings === null) return none;
  const session = environment.canManage && failures.some((failure) => failure.signIn);
  const thread: ReadonlyArray<ToolAction> = session ? ["open-thread"] : [];
  const addLock = toolAddLock(environment, projectSelected);
  const switchLock = agentLock(environment, projectSelected);
  const agentAction: "agent-on" | "agent-off" | null =
    switchLock !== null
      ? null
      : cell.agentNamesOff.length > 0
        ? "agent-on"
        : cell.copies.some((copy) => canTurnCopyOff(environment, copy)) ||
            failures.some((failure) => failure.definedBy === "agent" && failure.canDisable)
          ? "agent-off"
          : null;
  if (config === undefined) {
    const canAdd =
      row.project === undefined &&
      addLock === null &&
      toolAddSource(row, [environment.environmentId]) !== null;
    const primary: ToolAction | null = session
      ? "session-sign-in"
      : agentAction === "agent-on"
        ? "agent-on"
        : canAdd && state.kind !== "unknown"
          ? "add"
          : null;
    return {
      primary,
      menu: [
        ...thread,
        ...(canAdd && primary !== "add" && state.kind !== "unknown" ? (["add"] as const) : []),
        ...(agentAction !== null && agentAction !== primary ? [agentAction] : []),
      ],
      lock: agentAction === null && cell.agentNamesOff.length > 0 ? switchLock : addLock,
    };
  }
  const lock = toolCellLock(cell, row.name, projectSelected);
  const editable = lock === null;
  const changeable = canEditCell(cell, row.name, projectSelected);
  const primary: ToolAction | null = session
    ? "session-sign-in"
    : environment.canManage && gateway !== undefined && config.enabled && offersMcpSignIn(gateway)
      ? "sign-in"
      : !config.enabled && changeable
        ? "turn-on"
        : environment.canManage && config.enabled && gateway?.signIn === "unreachable"
          ? "recheck"
          : null;
  return {
    primary,
    menu: [
      ...thread,
      ...(changeable ? (["edit"] as const) : []),
      ...(changeable && config.enabled ? (["turn-off"] as const) : []),
      ...(environment.canManage && gateway?.signIn === "signed-in" ? (["sign-out"] as const) : []),
      ...(addLock === null && toolCopySource(cell) !== null ? (["add-copy"] as const) : []),
      ...(agentAction === null ? [] : [agentAction]),
      ...(editable ? (["remove"] as const) : []),
    ],
    lock,
  };
}

type EnvironmentCommands = (environmentId: EnvironmentId) => McpServerCommands;

async function writeAgentNames(
  { environmentId, settings, agentMcpServerUpdates }: ToolsEnvironment,
  names: ReadonlyArray<string>,
  off: boolean,
  { save }: McpServerCommands,
): Promise<AtomCommandResult<unknown, unknown> | RefusedWrite> {
  let result: AtomCommandResult<unknown, unknown> | RefusedWrite = GONE;
  // An older server takes the whole list, and its settings lag a write, so each builds on the last.
  let current = settings?.disabledAgentMcpServers ?? [];
  for (const name of names) {
    result = agentMcpServerUpdates
      ? await save({ setAgentMcpServerOff: { name, off } })
      : await writeAgentMcpServerOff(
          environmentId,
          current,
          { server: name, off },
          (disabledAgentMcpServers) => {
            current = disabledAgentMcpServers;
            return save({ disabledAgentMcpServers });
          },
        );
    if (result._tag === "Failure") return result;
  }
  return result;
}

const GONE: RefusedWrite = { refused: msg("This MCP server no longer exists.") };

/** The actions that only write settings; the others open something. */
export type ToolWriteAction = Extract<
  ToolAction,
  "turn-on" | "turn-off" | "agent-on" | "agent-off" | "sign-out" | "remove"
>;

/** Does one action on every given cell, one write per environment and checkout. */
export async function writeToolAction(
  action: ToolWriteAction,
  row: ToolRow,
  cells: ReadonlyArray<ToolCell>,
  commandsFor: EnvironmentCommands,
): Promise<EnvironmentWriteOutcome<ToolsEnvironment>> {
  return writeToEnvironments(
    [...new Set(cells.map((cell) => cell.environment))],
    async (environment) => {
      const commands = commandsFor(environment.environmentId);
      let result: AtomCommandResult<unknown, unknown> | RefusedWrite = GONE;
      // Settings are saved whole per environment, so two checkouts there take turns.
      for (const cell of cells) {
        if (cell.environment !== environment) continue;
        result = await writeCell(action, row, cell, commands);
        if ("refused" in result || result._tag === "Failure") return result;
      }
      return result;
    },
  );
}

async function writeCell(
  action: ToolWriteAction,
  { name }: ToolRow,
  { environment, config, project, copies, agentNamesOff, failures }: ToolCell,
  commands: McpServerCommands,
): Promise<AtomCommandResult<unknown, unknown> | RefusedWrite> {
  if (action === "agent-on") return writeAgentNames(environment, agentNamesOff, false, commands);
  if (action === "agent-off") {
    const names = new Set([
      ...copies.filter((copy) => canTurnCopyOff(environment, copy)).map((copy) => copy.name),
      ...failures.flatMap((failure) =>
        failure.definedBy === "agent" && failure.canDisable ? [failure.name] : [],
      ),
    ]);
    return writeAgentNames(environment, [...names], true, commands);
  }
  if (config === undefined) return GONE;
  switch (action) {
    case "turn-on":
    case "turn-off":
      return commands.save(
        saveMcpServerPatch(name, { ...config, enabled: action === "turn-on" }, project?.id),
      );
    case "sign-out":
      return commands.signOut({
        server: name,
        ...(project === undefined ? {} : { projectId: project.id }),
      });
    case "remove":
      return removeMcpServer(
        name,
        {
          transport: config.transport,
          ...(project === undefined ? {} : { projectId: project.id }),
        },
        commands,
      );
  }
}

/** Where a server added to an environment comes from: the form's starting point. */
export type ToolAddSource = Exclude<McpServerFormMode, { kind: "add" | "edit" }>;

/**
 * What to add on these environments: a copy their own agents have, else what another environment
 * runs, else a copy found elsewhere. Null when Dum-E can't run any of them.
 */
export function toolAddSource(
  row: ToolRow,
  environmentIds: ReadonlyArray<EnvironmentId>,
): ToolAddSource | null {
  const usable = ({ copies }: ToolCell) => copies.find((copy) => copy.transport !== undefined);
  const there = row.cells
    .filter((cell) => environmentIds.includes(cell.environment.environmentId))
    .map(usable);
  const name = sharedName(row.name);
  const local = environmentIds.length === 1 ? there[0] : undefined;
  if (local !== undefined) return { kind: "import", name, server: local };
  const added = row.cells.find((cell) => cell.config !== undefined)?.config;
  if (added !== undefined) return { kind: "copy", name, transport: added.transport };
  const copy = [...there, ...row.cells.map(usable)].find((found) => found !== undefined);
  return copy === undefined ? null : { kind: "import", name, server: copy };
}

/** Whether a server copied from another environment can be added as it is, with no form. */
export const addsWithoutForm = (source: ToolAddSource) =>
  source.kind === "copy" && !transportHasStoredSecrets(source.transport);

/** Which environments the form is about, and how its last save went. */
export type ToolFormChoice = EnvironmentFormChoice<ToolsEnvironment, McpServerDraft>;

/** Whether two drafts save the same server. */
export const sameServerDraft = (left: McpServerDraft, right: McpServerDraft) =>
  left.name.trim() === right.name.trim() &&
  JSON.stringify(draftConfig(left)) === JSON.stringify(draftConfig(right));

/**
 * Failed environments that turn out to have the server just as it was sent: the connection can drop
 * after a write lands. A draft changed since then hasn't been saved, so it doesn't count.
 */
function landedAnyway(
  mode: McpServerFormMode,
  environments: ReadonlyArray<ToolsEnvironment>,
  draft: McpServerDraft,
  attempt: ToolFormChoice["attempt"],
): EnvironmentId[] {
  if (mode.kind === "edit" || attempt === null || !sameServerDraft(draft, attempt.draft)) return [];
  const sent = definitionKey(draftConfig(draft).transport);
  return attempt.outcome.failed.flatMap(({ environment: { environmentId } }) => {
    const now = environments.find((entry) => entry.environmentId === environmentId);
    const config = configOf(now?.settings?.mcpServers ?? {}, draft.name.trim());
    return config !== undefined && definitionKey(config.transport) === sent ? [environmentId] : [];
  });
}

/**
 * The environments a form lists, and the ones its next save goes to. `opened` holds the ones it was
 * opened for, which an edit stays within.
 */
export function toolFormTargets(
  mode: McpServerFormMode,
  environments: ReadonlyArray<ToolsEnvironment>,
  opened: ReadonlyArray<EnvironmentId>,
  draft: McpServerDraft,
  choice: ToolFormChoice,
) {
  const has = ({ settings }: ToolsEnvironment) =>
    mode.kind !== "add" && configOf(siblingServers(settings, mode), mode.name) !== undefined;
  const targets = environmentFormTargets({
    environments,
    choice,
    landed: landedAnyway(mode, environments, draft, choice.attempt),
    ready: ({ settings }) => settings !== null,
    lock: (environment) =>
      toolAddLock(environment, false) ??
      (mode.kind === "edit"
        ? ((mode.projectId === undefined
            ? null
            : managedLock(
                environment,
                `projectSettingsOverrides.${mode.projectId}.mcpServers.${mode.name}`,
              )) ?? managedLock(environment, `mcpServers.${mode.name}`))
        : null),
    lists: (environment, { usable, doubted }) => {
      const wasOpened = opened.includes(environment.environmentId);
      return mode.kind === "edit"
        ? wasOpened && (environment.settings === null || has(environment))
        : wasOpened ||
            choice.picked.has(environment.environmentId) ||
            doubted ||
            (usable && !has(environment));
    },
  });
  const { listed } = targets;
  const canSetStartup = (
    listed.some((entry) => entry.picked) ? listed.filter((entry) => entry.picked) : listed
  ).every(({ environment }) => canSetMcpStartup(environment.policy));
  return {
    ...targets,
    /** Whether no policy on a picked environment decides how a command starts. */
    canSetStartup,
    // An environment that is only disconnected may still have the server.
    removed:
      mode.kind === "edit" &&
      targets.reached.size === 0 &&
      opened.every((id) => {
        const environment = environments.find(({ environmentId }) => environmentId === id);
        return environment === undefined || (environment.settings !== null && !has(environment));
      }),
  };
}

/** The draft a form opens with. A startup switch reads on only when every environment has it on. */
export function toolFormDraft(
  mode: McpServerFormMode,
  environments: ReadonlyArray<ToolsEnvironment>,
  opened: ReadonlyArray<EnvironmentId>,
): McpServerDraft {
  const drafts = environments
    .filter(({ environmentId }) => opened.includes(environmentId))
    .map(({ settings }) => initialDraft(mode, settings));
  const draft = drafts[0] ?? initialDraft(mode, null);
  if (mode.kind !== "edit") return draft;
  const eager = drafts.length > 0 && drafts.every((entry) => entry.eager);
  return { ...draft, eager, openedEager: eager };
}

/**
 * Saves a form's draft on each environment. An edit starts from that environment's own config, so
 * each keeps its switch and its saved secrets.
 */
export function saveServerDraftTo(
  environments: ReadonlyArray<ToolsEnvironment>,
  mode: McpServerFormMode,
  draft: McpServerDraft,
  commandsFor: EnvironmentCommands,
  /** The environment's settings now, not when the form last rendered. */
  currentSettings: (environmentId: EnvironmentId) => ServerSettings | null,
): Promise<EnvironmentWriteOutcome<ToolsEnvironment>> {
  return writeToEnvironments(environments, async ({ environmentId, policy }) => {
    const current = (name: string) =>
      configOf(siblingServers(currentSettings(environmentId), mode), name);
    const config = mode.kind === "edit" ? current(mode.name) : undefined;
    if (mode.kind === "edit" && config === undefined) return GONE;
    const { result } = await saveServerDraft(
      mode.kind === "edit" && config !== undefined ? { ...mode, config } : mode,
      draft,
      {
        ...commandsFor(environmentId),
        hasServer: (name) => current(name) !== undefined,
        canSetStartup: canSetMcpStartup(policy),
      },
    );
    return result ?? GONE;
  });
}

export interface ToolAgent {
  readonly driver: string;
  readonly label: string;
  readonly environments: ReadonlyArray<ToolsEnvironment>;
  /** Dum-E can't run any of its copies: they use SSE. */
  readonly unsupported: boolean;
}
