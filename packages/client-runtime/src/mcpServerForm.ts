import {
  McpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { isWebUrl } from "@t3tools/shared/url";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { type ArgumentRow, commandArgumentsEqual, newArgumentRow } from "./argumentRows.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import {
  projectMcpServerConfigs,
  saveMcpServerPatch,
  type McpServerCommands,
} from "./toolsSettings.ts";

/** What the form was opened for: a new server, a saved one, or one from an agent's own config. */
export type McpServerFormMode =
  | { readonly kind: "add" }
  | {
      readonly kind: "edit";
      readonly name: string;
      readonly config: McpServerConfig;
      /** Set for one project's own server; the environment's otherwise. */
      readonly projectId?: ProjectId | undefined;
    }
  | { readonly kind: "import"; readonly name: string; readonly server: AgentMcpServer }
  /** A server another environment has. Its saved secrets stay there, so they're asked for again. */
  | { readonly kind: "copy"; readonly name: string; readonly transport: McpServerTransport };

export type McpProfileScope = NonNullable<ServerSettings["mcpProfileScopes"]>[string];

export function savedMcpScope(settings: ServerSettings, name: string): McpProfileScope {
  const scopes = settings.mcpProfileScopes;
  if (scopes === undefined) return "global";
  return Object.hasOwn(scopes, name) ? (scopes[name] ?? "disabled") : "disabled";
}

export function draftMcpScope(
  mode: McpServerFormMode,
  settings: ServerSettings | null,
  activeId: string | undefined,
  selection: McpProfileScope | undefined,
) {
  const scope =
    selection ??
    (mode.kind === "edit"
      ? settings === null
        ? "disabled"
        : savedMcpScope(settings, mode.name)
      : activeId === undefined
        ? []
        : [activeId]);
  return { scope, changed: mode.kind !== "edit" || selection !== undefined };
}

/** An environment variable or header being edited. */
export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** The name the environment saved its secret value under; the value isn't sent to clients. */
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: "stdio" | "http";
  readonly command: string;
  readonly args: ReadonlyArray<ArgumentRow>;
  /** The saved arguments, kept exactly while the rows above say the same. */
  readonly savedArgs?: ReadonlyArray<string>;
  /** Starts with every session, not on first use. Command servers only. */
  readonly eager: boolean;
  /** `eager` as an edit opened. A save sends it only when changed, so newer choices stay. */
  readonly openedEager?: boolean;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** A client registered with the server's sign-in, for servers that don't register one. */
  readonly oauth: McpOAuthDraft;
}

export interface McpOAuthDraft {
  /** Manual registration: the user's own client. Off, T3 registers one itself. */
  readonly manual: boolean;
  readonly clientId: string;
  /** Typed here; empty keeps a saved one. */
  readonly clientSecret: string;
  /** The environment holds a secret for this client, which clients never see. */
  readonly secretSaved: boolean;
  /** A copied client had a secret, which stays where it was saved, so it's asked for again. */
  readonly secretRequired?: boolean;
  readonly issuer: string;
  readonly tokenEndpoint: string;
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: "",
  value: "",
  sensitive: true,
});

/** The saved servers the form's belongs with: a project's own, or the environment's. */
export const siblingServers = (settings: ServerSettings | null, mode: McpServerFormMode) =>
  mode.kind === "edit" && mode.projectId !== undefined
    ? projectMcpServerConfigs(settings, mode.projectId)
    : (settings?.mcpServers ?? {});

export const EVERY_AGENT_NOTE = msg("Every agent in this environment gets it.");
export const PROJECT_AGENTS_NOTE = msg("Only agents working in this project get it.");

export function initialDraft(
  mode: McpServerFormMode,
  settings: ServerSettings | null,
): McpServerDraft {
  switch (mode.kind) {
    case "add":
      return draftOf("");
    case "edit": {
      const eager =
        settings !== null && mcpServerStartsEagerly(settings, mode.projectId, mode.name);
      return { ...draftOf(mode.name, mode.config.transport), eager, openedEager: eager };
    }
    case "import":
      return draftOf(mode.name, mode.server.transport);
    case "copy": {
      const draft = draftOf(mode.name, mode.transport);
      return {
        ...draft,
        variables: draft.variables.map(({ savedAs: _savedAs, ...variable }) => variable),
        oauth: { ...draft.oauth, secretSaved: false, secretRequired: draft.oauth.secretSaved },
      };
    }
  }
}

/** Whether the environment holds secrets for it, which clients never see. */
export const transportHasStoredSecrets = (transport: McpServerTransport): boolean =>
  (transport.type === "stdio" ? transport.env : transport.headers).some(
    (variable) => variable.valueRedacted === true,
  ) ||
  (transport.type === "http" && transport.oauth?.clientSecret?.valueRedacted === true);

export const STARTUP_LABEL = msg("Start with every session");
export const STARTUP_HINT = msg(
  "Agents otherwise start it when they first use one of its tools. Turn this on for a server that watches files or opens a port.",
);

/** The names a draft can't take: every server's on the environment, except the one being edited. */
export function takenServerNames(
  mode: McpServerFormMode,
  names: Iterable<string>,
  projectOverrides?: ServerSettings["projectSettingsOverrides"],
): ReadonlySet<string> {
  const taken = new Set([...names].filter((name) => mode.kind !== "edit" || name !== mode.name));
  // Granting a name on a new registration also grants its existing project transports.
  if (mode.kind !== "edit") {
    for (const project of Object.values(projectOverrides ?? {})) {
      for (const [name, entry] of Object.entries(project.mcpServers ?? {})) {
        if (entry.transport !== undefined) taken.add(name);
      }
    }
  }
  return taken;
}

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === "stdio" ? transport.env : transport.headers
  ).map((variable) => ({
    id: nextVariableId++,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type ?? "stdio",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.map((arg) => newArgumentRow(arg)) : [],
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    eager: false,
    url: transport?.type === "http" ? transport.url : "",
    variables,
    oauth: oauthDraftOf(transport?.type === "http" ? transport.oauth : undefined),
  };
}

function oauthDraftOf(
  oauth: Extract<McpServerTransport, { type: "http" }>["oauth"] | undefined,
): McpOAuthDraft {
  return {
    manual: oauth !== undefined,
    clientId: oauth?.clientId ?? "",
    clientSecret:
      oauth?.clientSecret?.valueRedacted === true ? "" : (oauth?.clientSecret?.value ?? ""),
    secretSaved: oauth?.clientSecret?.valueRedacted === true,
    issuer: oauth?.issuer ?? "",
    tokenEndpoint: oauth?.tokenEndpoint ?? "",
  };
}

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0;

/** A variable added and left without entering anything, which mobile's editor drops. */
export const isBlankVariable = (variable: McpVariableDraft) =>
  variable.savedAs === undefined && variable.name.trim() === "" && variable.value === "";

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "issuer" | "tokenEndpoint" | "clientId" | "clientSecret";
      readonly reason: "invalid" | "missing";
    }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

export function draftProblemCopy(problem: McpServerDraftProblem): string {
  switch (problem.field) {
    case "name":
      return problem.reason === "taken"
        ? msg("T3 Code already has a server with this name.")
        : msg("Use lowercase letters, digits, - and _, starting with a letter.");
    case "command":
      return msg("Enter the command that starts the server.");
    case "url":
      return problem.reason === "missing"
        ? msg("Enter the server's URL.")
        : msg("Enter an http:// or https:// URL.");
    case "clientId":
      return msg("Enter the client ID you registered.");
    case "clientSecret":
      return msg("Enter the client secret again. It stays on the environment that has it.");
    case "issuer":
    case "tokenEndpoint":
      return msg("Enter an http:// or https:// URL.");
    case "variable":
      return problem.reason === "name"
        ? msg("Give it a name without spaces.")
        : problem.reason === "duplicate"
          ? msg("This name is already used above.")
          : msg("Enter a value, or remove it.");
  }
}

/** Mobile's note under the variables; web sets the reference in code type. */
export const VARIABLE_REFERENCE_HINT = msg`Write ${{ reference: "${NAME}" }} to read a value from the environment's variables instead of saving it here.`;

/** The form's section that holds the field with the problem. */
export function draftProblemSection(
  problem: McpServerDraftProblem,
): "server" | "variables" | "client" {
  switch (problem.field) {
    case "name":
    case "command":
    case "url":
      return "server";
    case "variable":
      return "variables";
    case "clientId":
    case "clientSecret":
    case "issuer":
    case "tokenEndpoint":
      return "client";
  }
}

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;
// The server expands `${NAME}`, `${NAME:-default}` and `${env:NAME}` when a session starts.
const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isHttpUrl(url: string) {
  if (url.search(ENVIRONMENT_REFERENCE) === 0) return true;
  // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
  const filled = url.replace(ENVIRONMENT_REFERENCE, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isWebUrl(filled);
}

/** The first thing stopping a save, if any. `taken` holds the other servers' names. */
export function draftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: "name", reason: "invalid" };
  if (taken.has(name)) return { field: "name", reason: "taken" };
  if (draft.kind === "stdio" && draft.command.trim().length === 0) {
    return { field: "command", reason: "missing" };
  }
  if (draft.kind === "http") {
    const url = draft.url.trim();
    if (url.length === 0) return { field: "url", reason: "missing" };
    if (!isHttpUrl(url)) return { field: "url", reason: "invalid" };
    const { oauth } = draft;
    if (oauth.manual) {
      if (oauth.clientId.trim().length === 0) return { field: "clientId", reason: "missing" };
      if (oauth.secretRequired === true && oauth.clientSecret.length === 0) {
        return { field: "clientSecret", reason: "missing" };
      }
      for (const field of ["issuer", "tokenEndpoint"] as const) {
        const value = oauth[field].trim();
        if (value.length === 0) continue;
        if (!isWebUrl(value)) return { field, reason: "invalid" };
      }
    }
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) {
      return { field: "variable", id: variable.id, reason: "name" };
    }
    const key = draft.kind === "http" ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return { field: "variable", id: variable.id, reason: "duplicate" };
    seen.add(key);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedValue(variable)) {
      return { field: "variable", id: variable.id, reason: "value" };
    }
  }
  return undefined;
}

function variableOf(serverName: string, variable: McpVariableDraft): McpServerVariable {
  const name = variable.name.trim();
  const { savedAs } = variable;
  if (savedAs === undefined || variable.value.length > 0) {
    return { name, value: variable.value, sensitive: variable.sensitive };
  }
  return {
    name,
    value: "",
    sensitive: true,
    valueRedacted: true,
    // A renamed variable tells the server where its secret was saved, so the save moves it.
    ...(savedAs === name ? {} : { storedAs: { server: serverName, variable: savedAs } }),
  };
}

/** The registered client, or none: T3 then registers one itself when the server allows it. */
function oauthOf(oauth: McpOAuthDraft): Extract<McpServerTransport, { type: "http" }>["oauth"] {
  const clientId = oauth.clientId.trim();
  if (!oauth.manual || clientId.length === 0) return undefined;
  const clientSecret =
    oauth.clientSecret.length > 0
      ? { value: oauth.clientSecret, sensitive: true }
      : oauth.secretSaved
        ? { value: "", sensitive: true, valueRedacted: true }
        : undefined;
  return {
    clientId,
    ...(oauth.issuer.trim().length === 0 ? {} : { issuer: oauth.issuer.trim() }),
    ...(oauth.tokenEndpoint.trim().length === 0
      ? {}
      : { tokenEndpoint: oauth.tokenEndpoint.trim() }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  };
}

/** A row left blank isn't an argument, but a saved server can have an empty one. */
function argumentsOf({ args, savedArgs }: McpServerDraft): ReadonlyArray<string> {
  const values = args.map(({ value }) => value);
  return savedArgs !== undefined && commandArgumentsEqual(values, savedArgs)
    ? savedArgs
    : values.filter((value) => value.trim().length > 0);
}

/** The config to save. `previous` is the server being edited or imported: its switch carries over. */
export function draftConfig(
  draft: McpServerDraft,
  previous?: Pick<McpServerConfig, "enabled">,
): McpServerConfig {
  const savedUnder = draft.name.trim();
  const variables = draft.variables.map((variable) => variableOf(savedUnder, variable));
  const transport: McpServerTransport =
    draft.kind === "stdio"
      ? {
          type: "stdio",
          command: draft.command.trim(),
          args: argumentsOf(draft),
          env: variables,
        }
      : {
          type: "http",
          url: draft.url.trim(),
          headers: variables,
          ...(() => {
            const oauth = oauthOf(draft.oauth);
            return oauth === undefined ? {} : { oauth };
          })(),
        };
  return { enabled: previous?.enabled ?? true, transport };
}

/**
 * Saves a draft that `draftProblem` accepts. T3's sign-in belongs to the server's address: a new one
 * would strand the old grant, out of reach of Sign out and Remove, and moving back would revive it.
 * So it goes first. The result is null, with nothing saved, when the server is removed meanwhile:
 * saving would add it back.
 */
export async function saveServerDraft(
  mode: McpServerFormMode,
  draft: McpServerDraft,
  {
    signOut,
    save,
    hasServer,
    canSetStartup,
  }: McpServerCommands & {
    /** Whether the environment has the server now, not when the form last rendered. */
    readonly hasServer: (name: string) => boolean;
    /** False while a policy decides startup, since the environment would refuse the whole save. */
    readonly canSetStartup: boolean;
  },
): Promise<{
  readonly name: string;
  readonly config: McpServerConfig;
  readonly result: AtomCommandResult<unknown, unknown> | null;
}> {
  const name = draft.name.trim();
  // An import is off only when every agent that names it has it switched off.
  const config = draftConfig(
    draft,
    mode.kind === "edit"
      ? mode.config
      : mode.kind === "import"
        ? { enabled: mode.server.sources.some((source) => source.disabled !== true) }
        : undefined,
  );
  const setsStartup = canSetStartup && draft.kind === "stdio" && draft.eager !== draft.openedEager;
  const projectId = mode.kind === "edit" ? mode.projectId : undefined;
  const previous = mode.kind === "edit" ? mode.config.transport : undefined;
  if (
    previous?.type === "http" &&
    (config.transport.type !== "http" || config.transport.url !== previous.url)
  ) {
    const result = await signOut({
      server: name,
      ...(projectId === undefined ? {} : { removingFrom: projectId }),
    });
    if (result._tag === "Failure") return { name, config, result };
    if (!hasServer(name)) return { name, config, result: null };
  }
  if (projectId !== undefined) {
    const server = setsStartup ? { ...config, eager: draft.eager } : config;
    return { name, config, result: await save(saveMcpServerPatch(name, server, projectId)) };
  }
  return {
    name,
    config,
    result: await save({
      mcpServers: { [name]: config },
      ...(setsStartup ? { setMcpServerEager: { name, eager: draft.eager } } : {}),
    }),
  };
}
