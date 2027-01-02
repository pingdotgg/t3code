/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to T3's list and a captain can see which provider instance has one. Read-only: T3
 * never writes a provider's config.
 */
import {
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
} from "@t3tools/contracts/agentTools";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

const headerKey = (name: string) => name.toLowerCase();

/**
 * Written values stay behind for the user to enter again; a plain reference or "" comes along.
 * A blank name would fail the whole server's decode, so it is skipped, and only the first entry
 * per `key` is kept so a discarded duplicate never asks for a value.
 */
function variables(
  record: unknown,
  valuesToEnter: Array<string>,
  label = (name: string) => name,
  key = (name: string) => name,
) {
  if (!isRecord(record)) return [];
  const seen = new Set<string>();
  return Object.entries(record).flatMap(([rawName, value]) => {
    const name = rawName.trim();
    if (name === "" || typeof value !== "string" || seen.has(key(name))) return [];
    seen.add(key(name));
    if (value === "" || REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor (Grok Build), GitHub Copilot, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  // As in a pasted settings.json entry: `enabled` wins over `disabled` when both are set.
  const disabled = "enabled" in entry ? entry.enabled === false : entry.disabled === true;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  // Claude's WebSocket servers aren't HTTP ones, and T3 has no transport for them.
  if (entry.type === "ws") return undefined;
  const headers = variables(
    entry.headers,
    valuesToEnter,
    (header) => `${header} header`,
    headerKey,
  );
  return found(name, { type: "http", url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers) : [];
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
      // Codex also takes `{ name, source }`; T3 starts the server on its own host either way.
      const variable = (
        typeof item === "string" ? item : isRecord(item) ? stringOf(item.name) : undefined
      )?.trim();
      return variable ? [{ name: variable, value: `\${${variable}:-}` }] : [];
    });
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    const bearer = stringOf(entry.bearer_token_env_var)?.trim();
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, (header) => `${header} header`, headerKey),
        ...(bearer ? [{ name: "Authorization", value: `Bearer \${${bearer}}` }] : []),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) => {
              const name = header.trim();
              const reference = stringOf(variable)?.trim();
              return name && reference ? [{ name, value: `\${${reference}:-}` }] : [];
            })
          : []),
      ],
      headerKey,
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

/** OpenCode's `opencode.json` `mcp` entries, by name only: T3 does not offer them in Settings. */
function parseOpenCodeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file) || !isRecord(file.mcp)) return [];
  return Object.entries(file.mcp).flatMap(([name, entry]) =>
    isRecord(entry)
      ? [{ name, valuesToEnter: [], dropped: [], disabled: entry.enabled === false }]
      : [],
  );
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
  /** The enabled instances whose agent loads this file, for `namesByInstance`. */
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  /** Read for `namesByInstance` only; Settings does not offer its servers. */
  readonly namesOnly?: true;
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const enabledInstances = (providerInstances: ProviderInstanceConfigMap, driver: string) =>
  Object.entries(providerInstances).flatMap(([id, instance]) =>
    instance.driver === driver && resolveProviderInstanceEnabled(instance)
      ? [{ ...instance, id: ProviderInstanceId.make(id) }]
      : [],
  );

/** Each file once, with every instance that loads it, in the order first seen. */
class InstanceFiles {
  readonly byPath = new Map<string, Array<ProviderInstanceId>>();
  add(path: string, instanceId?: ProviderInstanceId) {
    const instanceIds = this.byPath.get(path) ?? [];
    if (instanceId !== undefined && !instanceIds.includes(instanceId)) instanceIds.push(instanceId);
    this.byPath.set(path, instanceIds);
  }
  files<A>(rest: A) {
    return [...this.byPath].map(([path, instanceIds]) => ({ ...rest, path, instanceIds }));
  }
}

const configFiles = Effect.fn("AgentMcpServers.configFiles")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const dir = (variable: string, fallback: string) => {
    const value = env[variable]?.trim();
    return value === undefined || value.length === 0 ? path.join(home, fallback) : value;
  };
  // An instance's own environment can move its home, as it does when T3 starts the agent.
  const variable = (instance: ProviderInstanceConfig, name: string) => {
    const value = instance.environment?.findLast((entry) => entry.name === name)?.value;
    return (
      (typeof value === "string" ? expandHomeVariable(name, value, home) : env[name])?.trim() ?? ""
    );
  };
  const platform = yield* HostProcess.Platform;
  const instanceIds = (driver: string) =>
    enabledInstances(providerInstances, driver).map((instance) => instance.id);
  const claudeFiles = new InstanceFiles();
  for (const instance of enabledInstances(providerInstances, "claudeAgent")) {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const configDir = variable(instance, "CLAUDE_CONFIG_DIR");
    // Without CLAUDE_CONFIG_DIR, Claude keeps .claude.json in the home folder, not ~/.claude.
    const folder =
      config.value.homePath.trim().length > 0 || configDir.length > 0
        ? yield* resolveClaudeHomePath(config.value, { CLAUDE_CONFIG_DIR: configDir })
        : home;
    claudeFiles.add(path.join(folder, ".claude.json"), instance.id);
  }
  const codexFiles = new InstanceFiles();
  for (const instance of enabledInstances(providerInstances, "codex")) {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const codexHome = variable(instance, "CODEX_HOME");
    // Managed Codex keeps its configured shared home and sets CODEX_HOME itself at launch.
    const settings =
      config.value.setupMode !== "managed" &&
      config.value.homePath.trim().length === 0 &&
      codexHome.length > 0
        ? { ...config.value, homePath: codexHome }
        : config.value;
    // A shadow home links the shared home's config.toml.
    const layout = yield* resolveCodexHomeLayout(settings);
    codexFiles.add(path.join(layout.sharedHomePath, "config.toml"), instance.id);
  }
  // `os.homedir()` in an agent started with the instance's environment.
  const instanceHome = (instance: ProviderInstanceConfig) =>
    variable(instance, platform === "win32" ? "USERPROFILE" : "HOME") || home;
  // CURSOR_CONFIG_DIR moves only Cursor's cli-config.json; it loads MCP servers from here.
  const cursorFiles = new InstanceFiles();
  cursorFiles.add(path.join(home, ".cursor", "mcp.json"));
  for (const instance of enabledInstances(providerInstances, "cursor")) {
    cursorFiles.add(path.join(instanceHome(instance), ".cursor", "mcp.json"), instance.id);
  }
  const copilotFiles = new InstanceFiles();
  copilotFiles.add(path.join(dir("COPILOT_HOME", ".copilot"), "mcp-config.json"));
  for (const instance of enabledInstances(providerInstances, "githubCopilot")) {
    copilotFiles.add(
      path.join(
        variable(instance, "COPILOT_HOME") || path.join(instanceHome(instance), ".copilot"),
        "mcp-config.json",
      ),
      instance.id,
    );
  }
  // fx keeps its profile in FX_HOME when set, else in the instance's own ~/.fx.
  const fxFiles = new InstanceFiles();
  fxFiles.add(path.join(dir("FX_HOME", ".fx"), "mcp.json"));
  for (const instance of enabledInstances(providerInstances, "fx")) {
    const profile =
      variable(instance, "FX_HOME") || path.join(variable(instance, "HOME") || home, ".fx");
    fxFiles.add(path.join(profile, "mcp.json"), instance.id);
  }
  // What a thread's agy loads: its profile links or copies this file from the instance's home.
  const antigravityFiles = new InstanceFiles();
  for (const instance of enabledInstances(providerInstances, "antigravity")) {
    const userHome = resolveAntigravityUserHome(
      platform,
      Object.fromEntries(
        ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"].map((name) => [
          name,
          variable(instance, name),
        ]),
      ),
      home,
    );
    antigravityFiles.add(path.join(userHome, ".gemini", "config", "mcp_config.json"), instance.id);
  }
  // A later file overrides an earlier one's entry, as OpenCode merges them. An instance that
  // connects to a server T3 did not start runs on that server's config, which is not read.
  const openCodeFiles = new InstanceFiles();
  for (const instance of enabledInstances(providerInstances, "opencode")) {
    if (isRecord(instance.config) && stringOf(instance.config.serverUrl)?.trim()) continue;
    const userHome = variable(instance, "HOME") || home;
    const folders = [
      path.join(
        variable(instance, "XDG_CONFIG_HOME") || path.join(userHome, ".config"),
        "opencode",
      ),
      variable(instance, "OPENCODE_CONFIG_DIR"),
    ].filter((folder) => folder.length > 0);
    for (const file of [
      ...folders.flatMap((folder) =>
        ["opencode.json", "opencode.jsonc"].map((name) => path.join(folder, name)),
      ),
      variable(instance, "OPENCODE_CONFIG"),
    ]) {
      if (file.length > 0) openCodeFiles.add(file, instance.id);
    }
  }
  return [
    ...claudeFiles.files({
      agent: "Claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      parse: parseClaudeJson,
    }),
    ...codexFiles.files({
      agent: "Codex",
      driver: ProviderDriverKind.make("codex"),
      parse: parseCodexToml,
    }),
    ...cursorFiles.files({
      agent: "Grok Build",
      driver: ProviderDriverKind.make("cursor"),
      parse: parseMcpServersJson,
    }),
    ...copilotFiles.files({
      agent: "GitHub Copilot",
      driver: ProviderDriverKind.make("githubCopilot"),
      parse: parseMcpServersJson,
    }),
    {
      agent: "Kiro",
      driver: ProviderDriverKind.make("kiro"),
      path: path.join(home, ".kiro", "settings", "mcp.json"),
      parse: parseMcpServersJson,
      instanceIds: instanceIds("kiro"),
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      parse: parseMcpServersJson,
      instanceIds: [],
    },
    ...antigravityFiles.files({
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      parse: parseMcpServersJson,
      namesOnly: true as const,
    }),
    ...fxFiles.files({
      agent: "fx",
      driver: ProviderDriverKind.make("fx"),
      parse: parseMcpServersJson,
    }),
    ...openCodeFiles.files({
      agent: "OpenCode",
      driver: ProviderDriverKind.make("opencode"),
      parse: parseOpenCodeJson,
      namesOnly: true as const,
    }),
  ] satisfies ReadonlyArray<ConfigFile>;
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
    /**
     * The names of the servers each enabled instance's agent loads from its own user config, for
     * threads working in `cwd`. An instance whose config T3 does not read has no entry.
     */
    readonly namesByInstance: (
      cwd: string | undefined,
    ) => Effect.Effect<ReadonlyMap<ProviderInstanceId, ReadonlyArray<string>>>;
  }
>()("t3/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  // The instances the registry runs, project-enabled ones included. Unreadable settings name
  // no Claude or Codex instance, so no file of theirs is offered.
  const providerInstances = serverSettings.getSettings.pipe(
    Effect.map(deriveProviderInstanceConfigMap),
    Effect.orElseSucceed((): ProviderInstanceConfigMap => ({})),
  );
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    return yield* listFrom(fs, icons, yield* providerInstances).pipe(
      Effect.provideService(Path.Path, path),
    );
  });
  const namesByInstance = Effect.fn("AgentMcpServers.namesByInstance")(function* (
    cwd: string | undefined,
  ) {
    const files = (yield* configFiles(yield* providerInstances).pipe(
      Effect.provideService(Path.Path, path),
    )).filter((config) => config.instanceIds.length > 0);
    const read = yield* Effect.forEach(files, (config) => readServers(fs, config), {
      concurrency: 4,
    });
    const enabled = new Map<ProviderInstanceId, Map<string, boolean>>();
    for (const [index, config] of files.entries()) {
      for (const instanceId of config.instanceIds) {
        const servers = enabled.get(instanceId) ?? new Map<string, boolean>();
        enabled.set(instanceId, servers);
        for (const server of read[index] ?? []) {
          // A server of one project applies to threads working in that folder only.
          if (server.project !== undefined && server.project !== cwd) continue;
          servers.set(server.name, !server.disabled);
        }
      }
    }
    return new Map(
      [...enabled].map(([instanceId, servers]) => [
        instanceId,
        [...servers].flatMap(([name, on]) => (on ? [name] : [])).toSorted(),
      ]),
    );
  });
  return AgentMcpServers.of({ list: list(), namesByInstance });
});

export const layer = Layer.effect(AgentMcpServers, make);

/** A missing file, or one the agent itself couldn't read either, names nothing. */
const readServers = (fs: FileSystem.FileSystem, config: ConfigFile) =>
  fs.readFileString(config.path).pipe(
    Effect.flatMap((text) =>
      Effect.try({ try: () => config.parse(text), catch: () => "unreadable" as const }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<FoundMcpServer> => []),
  );

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (
  fs: FileSystem.FileSystem,
  icons: Option.Option<McpServerIcons.McpServerIcons["Service"]>,
  providerInstances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const tilde = (file: string) => {
    const relative = workspaceRelativeFilePath(file, home);
    if (relative === null) return file;
    return relative === "." ? "~" : `~/${relative}`;
  };
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  for (const config of yield* configFiles(providerInstances)) {
    if ("namesOnly" in config) continue;
    const servers = yield* readServers(fs, config);
    for (const { project, disabled, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
      } else {
        existing.sources.push(source);
        // Every file's settings T3 leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  if (Option.isNone(icons)) return { servers };
  return {
    servers: yield* Effect.forEach(
      servers,
      (server) =>
        server.transport?.type !== "http"
          ? Effect.succeed(server)
          : icons.value
              .iconFor(server.transport.url)
              .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon }))),
      { concurrency: 4 },
    ),
  };
});
