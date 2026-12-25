/**
 * Sensitive MCP server variables live in the secret store, never in settings.json or on
 * the wire, as `{value: "", valueRedacted: true}`; sending that back keeps the secret.
 * Servers sit in the environment's `mcpServers` and each project's entry; helpers walk both.
 */
import type {
  McpServerConfig,
  McpServerOAuth,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSettingsOverrides, ServerSettings } from "@t3tools/contracts/settings";

/** Where a server lives: the environment, or one project's overrides. */
type McpServerOwner = { readonly kind: "environment" } | { readonly kind: "project"; id: string };

type ServerEntry = McpServerConfig | McpServerProjectOverride;

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** Deterministic per (owner, server, variable kind, variable name). */
function mcpServerSecretName(input: {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: string;
}): string {
  const owner = input.owner.kind === "environment" ? "env" : `project-${encode(input.owner.id)}`;
  return `mcp-${owner}-${encode(input.server)}-${input.variableKind}-${encode(input.variable)}`;
}

type VariableKind = "env" | "header" | "oauth";

const isVariableKind = (kind: string): kind is VariableKind =>
  kind === "env" || kind === "header" || kind === "oauth";

interface VariableSite {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: McpServerVariable;
}

type OAuthClientSecret = NonNullable<McpServerOAuth["clientSecret"]>;

/** As a variable, an OAuth client secret shares a header's handling. */
const oauthSecretVariable = (secret: OAuthClientSecret): McpServerVariable => ({
  name: "clientSecret",
  value: secret.value,
  sensitive: secret.sensitive,
  ...(secret.valueRedacted === undefined ? {} : { valueRedacted: secret.valueRedacted }),
  ...(secret.storedAs === undefined
    ? {}
    : { storedAs: { server: secret.storedAs.server, variable: "clientSecret" } }),
});

const oauthSecretOf = (variable: McpServerVariable): OAuthClientSecret => ({
  value: variable.value,
  sensitive: variable.sensitive,
  ...(variable.valueRedacted === undefined ? {} : { valueRedacted: variable.valueRedacted }),
  ...(variable.storedAs === undefined ? {} : { storedAs: { server: variable.storedAs.server } }),
});

function variablesOf(
  entry: ServerEntry,
): ReadonlyArray<{ readonly kind: VariableKind; readonly variable: McpServerVariable }> {
  const transport = entry.transport;
  if (transport === undefined) return [];
  if (transport.type === "stdio") {
    return transport.env.map((variable) => ({ kind: "env", variable }));
  }
  const secret = transport.oauth?.clientSecret;
  return [
    ...transport.headers.map((variable) => ({ kind: "header" as const, variable })),
    ...(secret === undefined
      ? []
      : [{ kind: "oauth" as const, variable: oauthSecretVariable(secret) }]),
  ];
}

function* variableSites(settings: ServerSettings): Generator<VariableSite> {
  for (const [server, entry] of Object.entries(settings.mcpServers)) {
    for (const { kind, variable } of variablesOf(entry)) {
      yield { owner: { kind: "environment" }, server, variableKind: kind, variable };
    }
  }
  for (const [id, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [server, entry] of Object.entries(overrides.mcpServers ?? {})) {
      for (const { kind, variable } of variablesOf(entry)) {
        yield { owner: { kind: "project", id }, server, variableKind: kind, variable };
      }
    }
  }
}

const siteSecretName = (site: VariableSite) =>
  mcpServerSecretName({
    owner: site.owner,
    server: site.server,
    variableKind: site.variableKind,
    variable: site.variable.name,
  });

/**
 * Rebuild every server in `settings` with `map` applied to each variable.
 * Returns the input unchanged when no server has variables.
 */
function mapVariables(
  settings: ServerSettings,
  map: (site: VariableSite) => McpServerVariable,
): ServerSettings {
  const mapEntry = <Entry extends ServerEntry>(
    owner: McpServerOwner,
    server: string,
    entry: Entry,
  ): Entry => {
    const transport = entry.transport;
    if (transport === undefined) return entry;
    if (transport.type === "stdio") {
      if (transport.env.length === 0) return entry;
      return {
        ...entry,
        transport: {
          ...transport,
          env: transport.env.map((variable) =>
            map({ owner, server, variableKind: "env", variable }),
          ),
        },
      };
    }
    const secret = transport.oauth?.clientSecret;
    if (transport.headers.length === 0 && secret === undefined) return entry;
    return {
      ...entry,
      transport: {
        ...transport,
        headers: transport.headers.map((variable) =>
          map({ owner, server, variableKind: "header", variable }),
        ),
        ...(transport.oauth === undefined || secret === undefined
          ? {}
          : {
              oauth: {
                ...transport.oauth,
                clientSecret: oauthSecretOf(
                  map({
                    owner,
                    server,
                    variableKind: "oauth",
                    variable: oauthSecretVariable(secret),
                  }),
                ),
              },
            }),
      },
    };
  };
  const mcpServers = Object.fromEntries(
    Object.entries(settings.mcpServers).map(([server, entry]) => [
      server,
      mapEntry({ kind: "environment" }, server, entry),
    ]),
  ) as ServerSettings["mcpServers"];
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(([id, overrides]) => [
      id,
      overrides.mcpServers === undefined
        ? overrides
        : ({
            ...overrides,
            mcpServers: Object.fromEntries(
              Object.entries(overrides.mcpServers).map(([server, entry]) => [
                server,
                mapEntry({ kind: "project", id }, server, entry),
              ]),
            ),
          } satisfies ProjectSettingsOverrides),
    ]),
  ) as ServerSettings["projectSettingsOverrides"];
  return { ...settings, mcpServers, projectSettingsOverrides };
}

/** What a client sees: sensitive values blanked, with a flag that one is stored. */
export function redactMcpServerSecrets(settings: ServerSettings): ServerSettings {
  return mapVariables(settings, ({ variable }) => {
    if (!variable.sensitive) {
      const { valueRedacted: _omit, ...rest } = variable;
      return rest;
    }
    return {
      ...variable,
      value: "",
      ...(variable.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
    };
  });
}

export type McpSecretChange =
  | { readonly kind: "write"; readonly secretName: string; readonly value: string }
  | { readonly kind: "copy"; readonly secretName: string; readonly from: string }
  | { readonly kind: "remove"; readonly secretName: string };

/**
 * The secret-store changes from `current` to `next`, and the redacted settings to persist.
 * A redacted variable keeps its secret (moved when `storedAs` names a rename, or taken from
 * a hand-edited inline value); a typed value replaces it; empty or non-sensitive removes it.
 */
export function planMcpServerSecrets(
  current: ServerSettings,
  next: ServerSettings,
): { readonly settings: ServerSettings; readonly changes: ReadonlyArray<McpSecretChange> } {
  const stored = new Map<string, McpServerVariable>();
  for (const site of variableSites(current)) {
    if (site.variable.sensitive) stored.set(siteSecretName(site), site.variable);
  }
  const changes: McpSecretChange[] = [];
  const kept = new Set<string>();
  const settings = mapVariables(next, (site) => {
    const secretName = siteSecretName(site);
    const { valueRedacted: _omit, storedAs, ...plain } = site.variable;
    if (!plain.sensitive) return plain;
    const redacted = { ...plain, value: "", valueRedacted: true };
    if (plain.value.length > 0) {
      kept.add(secretName);
      changes.push({ kind: "write", secretName, value: plain.value });
      return redacted;
    }
    if (!site.variable.valueRedacted) return plain;
    const from =
      storedAs === undefined
        ? secretName
        : siteSecretName({
            ...site,
            server: storedAs.server,
            variable: { ...plain, name: storedAs.variable },
          });
    const previous = stored.get(from);
    if (previous === undefined) return plain;
    kept.add(secretName);
    if (!previous.valueRedacted && previous.value.length > 0) {
      changes.push({ kind: "write", secretName, value: previous.value });
    } else if (from !== secretName) {
      changes.push({ kind: "copy", secretName, from });
    }
    return redacted;
  });
  for (const secretName of stored.keys()) {
    if (!kept.has(secretName)) changes.push({ kind: "remove", secretName });
  }
  return { settings, changes };
}

/**
 * Each redacted variable with no stored secret shown as empty, with its `server variable`. A server
 * renamed by hand in settings.json leaves its secrets under the old name.
 */
export function forgetMissingMcpServerSecrets(
  settings: ServerSettings,
  stored: ReadonlySet<string>,
): { readonly settings: ServerSettings; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const next = mapVariables(settings, (site) => {
    const { valueRedacted, ...rest } = site.variable;
    // A value typed into the file is kept as written.
    if (
      !rest.sensitive ||
      !valueRedacted ||
      rest.value.length > 0 ||
      stored.has(siteSecretName(site))
    ) {
      return site.variable;
    }
    missing.push(`${site.server} ${rest.name}`);
    return { ...rest, value: "" };
  });
  return { settings: missing.length === 0 ? settings : next, missing };
}

/** The secret names whose values `materializeMcpServerSecrets` needs. */
export function mcpServerSecretNames(settings: ServerSettings): ReadonlyArray<string> {
  const names: string[] = [];
  for (const site of variableSites(settings)) {
    if (
      site.variable.sensitive &&
      site.variable.valueRedacted &&
      site.variable.value.length === 0
    ) {
      names.push(siteSecretName(site));
    }
  }
  return names;
}

/** Settings with stored secret values filled back in, for server-side consumers. */
export function materializeMcpServerSecrets(
  settings: ServerSettings,
  secrets: ReadonlyMap<string, string>,
): ServerSettings {
  if (secrets.size === 0) return settings;
  return mapVariables(settings, (site) => {
    // A value typed into the file wins over a stored one.
    if (
      !site.variable.sensitive ||
      !site.variable.valueRedacted ||
      site.variable.value.length > 0
    ) {
      return site.variable;
    }
    return { ...site.variable, value: secrets.get(siteSecretName(site)) ?? "" };
  });
}

/**
 * One environment-owned server's secret values, to send to another environment sealed; `secrets`
 * is by secret name. Keys are `kind:variable`, so the receiver can rebuild the secret name.
 */
export function exportMcpServerSecretValues(
  settings: ServerSettings,
  server: string,
  secrets: ReadonlyMap<string, string>,
): Record<string, string> {
  const entry = settings.mcpServers[server];
  return entry === undefined ? {} : secretValuesOf({ kind: "environment" }, server, entry, secrets);
}

/** The secret values of a project's own server, in settings that have them filled in. */
export function exportProjectMcpServerSecretValues(
  settings: ServerSettings,
  projectId: ProjectId,
  server: string,
): Record<string, string> {
  const entry = settings.projectSettingsOverrides[projectId]?.mcpServers?.[server];
  return entry === undefined
    ? {}
    : secretValuesOf({ kind: "project", id: projectId }, server, entry, new Map());
}

function secretValuesOf(
  owner: McpServerOwner,
  server: string,
  entry: ServerEntry,
  secrets: ReadonlyMap<string, string>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const { kind, variable } of variablesOf(entry)) {
    const site: VariableSite = { owner, server, variableKind: kind, variable };
    if (!site.variable.sensitive) continue;
    // As `materializeMcpServerSecrets`: a value typed into the file wins over a stored one.
    const value =
      site.variable.value ||
      (site.variable.valueRedacted ? secrets.get(siteSecretName(site)) : undefined);
    if (value) values[`${site.variableKind}:${site.variable.name}`] = value;
  }
  return values;
}

/**
 * `config` with another environment's exported values typed in, for a settings save to move to the
 * secret store, and without the `removed` ones. A header or variable configured here as plain text
 * stays as it is.
 */
export function withMcpServerSecretValues(
  config: McpServerConfig,
  values: Readonly<Record<string, string>>,
  removed: ReadonlySet<string> = new Set(),
): McpServerConfig {
  const { transport } = config;
  const kind = transport.type === "stdio" ? "env" : "header";
  const fill = (variables: ReadonlyArray<McpServerVariable>) => {
    const sent = new Map(
      Object.entries(values).flatMap(([key, value]) =>
        key.startsWith(`${kind}:`) ? [[key.slice(kind.length + 1), value] as const] : [],
      ),
    );
    const kept = variables.flatMap((variable) => {
      const value = sent.get(variable.name);
      sent.delete(variable.name);
      if (variable.sensitive && removed.has(`${kind}:${variable.name}`)) return [];
      return [value === undefined || !variable.sensitive ? variable : { ...variable, value }];
    });
    return [...kept, ...Array.from(sent, ([name, value]) => ({ name, value, sensitive: true }))];
  };
  if (transport.type === "stdio") {
    return { ...config, transport: { ...transport, env: fill(transport.env) } };
  }
  const headers = fill(transport.headers);
  if (transport.oauth === undefined) return { ...config, transport: { ...transport, headers } };
  const clientSecret = values["oauth:clientSecret"];
  const { clientSecret: own, ...client } = transport.oauth;
  const secret =
    clientSecret !== undefined
      ? { value: clientSecret, sensitive: true }
      : own?.sensitive === true && removed.has("oauth:clientSecret")
        ? undefined
        : own;
  const oauth = secret === undefined ? client : { ...client, clientSecret: secret };
  return { ...config, transport: { ...transport, headers, oauth } };
}

/** The secret-store writes for another environment's exported values. */
export function importMcpServerSecretValues(
  server: string,
  values: Readonly<Record<string, string>>,
): ReadonlyArray<{ readonly name: string; readonly value: string }> {
  return Object.entries(values).flatMap(([key, value]) => {
    const separator = key.indexOf(":");
    const variableKind = key.slice(0, separator);
    if (!isVariableKind(variableKind)) return [];
    const name = mcpServerSecretName({
      owner: { kind: "environment" },
      server,
      variableKind,
      variable: key.slice(separator + 1),
    });
    return [{ name, value }];
  });
}
