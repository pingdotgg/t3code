import {
  McpServerName,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
} from "@t3tools/contracts/agentTools";
import { parseUrl } from "@t3tools/shared/url";
import * as Schema from "effect/Schema";

// apps/web/src/components/settings/mcpServerForm.logic.ts, with the draft as a Schema so the page's
// Model can hold it, and variable ids counted within the draft.

/** An environment variable or header being edited. */
export const McpVariableDraft = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  value: Schema.String,
  sensitive: Schema.Boolean,
  /** The name the environment saved its secret value under; the value isn't sent to clients. */
  savedAs: Schema.optionalKey(Schema.String),
});
export type McpVariableDraft = typeof McpVariableDraft.Type;

/** A client registered with the server's sign-in, for servers that don't register one. */
export const McpOAuthDraft = Schema.Struct({
  /** Manual registration: the user's own client. Off, T3 registers one itself. */
  manual: Schema.Boolean,
  clientId: Schema.String,
  /** Typed here; empty keeps a saved one. */
  clientSecret: Schema.String,
  /** The environment holds a secret for this client, which clients never see. */
  secretSaved: Schema.Boolean,
  issuer: Schema.String,
  tokenEndpoint: Schema.String,
});
export type McpOAuthDraft = typeof McpOAuthDraft.Type;

export const McpServerDraft = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["stdio", "http"]),
  command: Schema.String,
  /** One argument per line, so an argument can hold spaces. */
  args: Schema.String,
  /** The saved arguments, kept exactly while the text above is unchanged. */
  savedArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  url: Schema.String,
  variables: Schema.Array(McpVariableDraft),
  oauth: McpOAuthDraft,
});
export type McpServerDraft = typeof McpServerDraft.Type;

export const newVariableDraft = (draft: McpServerDraft): McpVariableDraft => ({
  id: draft.variables.reduce((next, variable) => Math.max(next, variable.id + 1), 0),
  name: "",
  value: "",
  sensitive: true,
});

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

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === "stdio" ? transport.env : transport.headers
  ).map((variable, id) => ({
    id,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type ?? "stdio",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.join("\n") : "",
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    url: transport?.type === "http" ? transport.url : "",
    variables,
    oauth: oauthDraftOf(transport?.type === "http" ? transport.oauth : undefined),
  };
}

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0;

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "issuer" | "tokenEndpoint" | "clientId";
      readonly reason: "invalid" | "missing";
    }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;
const isHttpUrl = (value: string) => /^https?:$/.test(parseUrl(value)?.protocol ?? "");
// The server expands `${NAME}`, `${NAME:-default}` and `${env:NAME}` when a session starts.
const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isServerUrl(url: string) {
  if (url.search(ENVIRONMENT_REFERENCE) === 0) return true;
  // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
  const filled = url.replace(ENVIRONMENT_REFERENCE, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isHttpUrl(filled);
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
    if (draft.url.trim().length === 0) return { field: "url", reason: "missing" };
    if (!isServerUrl(draft.url.trim())) return { field: "url", reason: "invalid" };
    const { oauth } = draft;
    if (oauth.manual) {
      if (oauth.clientId.trim().length === 0) return { field: "clientId", reason: "missing" };
      for (const field of ["issuer", "tokenEndpoint"] as const) {
        const value = oauth[field].trim();
        if (value.length > 0 && !isHttpUrl(value)) return { field, reason: "invalid" };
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

/** The config to save. `previous` is the server being edited or imported: its switch carries over. */
export function configOf(
  draft: McpServerDraft,
  previous?: Pick<McpServerConfig, "enabled">,
): McpServerConfig {
  const savedUnder = draft.name.trim();
  const variables = draft.variables.map((variable) => variableOf(savedUnder, variable));
  const oauth = draft.kind === "http" ? oauthOf(draft.oauth) : undefined;
  const transport: McpServerTransport =
    draft.kind === "stdio"
      ? {
          type: "stdio",
          command: draft.command.trim(),
          // Lines can't hold an empty argument or a line break, so untouched ones stay as saved.
          args:
            draft.savedArgs !== undefined && draft.args === draft.savedArgs.join("\n")
              ? draft.savedArgs
              : draft.args.split("\n").filter((arg) => arg.trim().length > 0),
          env: variables,
        }
      : {
          type: "http",
          url: draft.url.trim(),
          headers: variables,
          ...(oauth === undefined ? {} : { oauth }),
        };
  return { enabled: previous?.enabled ?? true, transport };
}
