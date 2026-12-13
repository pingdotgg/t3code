import {
  AuthSettingsWriteScope,
  BackgroundActivityOverrides,
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  isManagedSettingPath,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  requiredScopesForServerSettingsPatch,
  type SecretRef,
  ServerSettings,
  type ServerSettingsError,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { advertisedSchemaOf } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import {
  AGENT_SETTING_ACCESS,
  AGENT_WRITABLE_SETTING_KEYS,
  type AgentSettingKey,
  agentSettingAccess,
  LISTED_SETTING_KEYS,
} from "./settingsFields.ts";
import { EnvironmentToolkit } from "./tools.ts";

// Agents only: Settings still takes any interval. Zero turns fetching or health checks off.
const intervalAtLeast = (minimumMillis: number, zeroTurnsOff: boolean) => {
  const atLeast = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(minimumMillis));
  return (zeroTurnsOff ? Schema.Union([Schema.Literal(0), atLeast]) : atLeast).pipe(
    Schema.decodeTo(Schema.Duration, SchemaTransformation.durationFromMillis),
  );
};
const backgroundActivity = ClientServerSettingsPatch.fields.backgroundActivity.schema;
const agentPatchFields = {
  ...Struct.pick(ClientServerSettingsPatch.fields, AGENT_WRITABLE_SETTING_KEYS),
  backgroundActivity: Schema.optionalKey(
    backgroundActivity.mapFields((fields) => ({
      ...fields,
      overrides: Schema.optionalKey(
        BackgroundActivityOverrides.mapFields((overrides) => ({
          ...overrides,
          automaticGitFetchInterval: Schema.optionalKey(intervalAtLeast(5_000, true)),
          providerHealthRefreshInterval: Schema.optionalKey(intervalAtLeast(30_000, true)),
          hostPowerMonitorActiveInterval: Schema.optionalKey(intervalAtLeast(5_000, false)),
          hostPowerMonitorIdleInterval: Schema.optionalKey(intervalAtLeast(5_000, false)),
        })),
      ),
    })),
  ),
};
const AgentSettingsPatch = Schema.Struct(agentPatchFields);
// The JSON codec, as `advertisedSchemaOf` describes it to the agent.
const decodeAgentPatch = Schema.decodeUnknownEffect(Schema.toCodecJson(AgentSettingsPatch));
const encodeSettings = Schema.encodeEffect(ServerSettings);
// Normalized as every loaded settings file is, so an untouched setting never reads as changed.
const defaults = withIdleCompaction(
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction(DEFAULT_SERVER_SETTINGS),
);
const encodedDefaults = Schema.encodeSync(ServerSettings)(defaults);

// Some keys are omitted from the encoded file when null.
const jsonValue = (
  settings: ServerSettings,
  encoded: Record<string, Schema.Json | undefined>,
  key: AgentSettingKey,
) => encoded[key] ?? (settings[key] === null ? null : undefined);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

/** What `t3_environment_read` returned before `t3_settings_read`; linked older versions require it. */
export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server, existing, projectId);
  }
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const encodedForAgent = (settings: ServerSettings) =>
  encodeSettings(
    // This server's own schema decodes HTTP sources, so they count toward `changed`.
    Settings.redactServerSettingsForClient(settings, {
      secretReferences: false,
      httpUsageLimitSources: true,
    }),
  ).pipe(Effect.mapError(unavailable)) as Effect.Effect<
    Record<string, Schema.Json | undefined>,
    OrchestratorMcpFailure
  >;

const entries = (
  service: Settings.ServerSettingsService["Service"],
  settings: ServerSettings,
  encoded: Record<string, Schema.Json | undefined>,
  keys: ReadonlyArray<AgentSettingKey>,
  withValues: boolean,
) =>
  keys.map((key) => {
    const value = jsonValue(settings, encoded, key);
    return {
      key,
      access: AGENT_SETTING_ACCESS[key] as "write" | "user" | "read",
      changed:
        JSON.stringify(value) !==
        JSON.stringify(jsonValue(defaults, encodedDefaults as Record<string, Schema.Json>, key)),
      ...(isManagedSettingPath(service.managedPolicy, key) ? { locked: true } : {}),
      // Only the user acts on `user` values, so agents never need to see them.
      ...(withValues && value !== undefined && AGENT_SETTING_ACCESS[key] !== "user"
        ? { value }
        : {}),
    };
  });

const unknownSetting = (key: string) =>
  invalid(`\`${key}\` is not a setting. Call \`t3_settings_read\` without \`keys\` for the list.`);

const requestedKeys = (keys: ReadonlyArray<string>) =>
  Effect.forEach(new Set(keys), (key) => {
    const level = agentSettingAccess(key);
    return level === undefined || level === "hidden"
      ? Effect.fail(unknownSetting(key))
      : Effect.succeed(key as AgentSettingKey);
  });

const refusedWrite = (key: string) => {
  const level = agentSettingAccess(key);
  if (level === undefined || level === "hidden") return unknownSetting(key);
  if (level === "user")
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Only the user can change \`${key}\`, in Settings. Ask them to.`,
    });
  if (key === "defaultTheme" || key === "defaultAppearance")
    return invalid(`Set \`${key}\` with \`t3_theme_set\`.`);
  return invalid(`\`${key}\` is maintained by T3 Code and cannot be set.`);
};

const settingsFailure = (error: ServerSettingsError) => {
  if (error.operation === "write-managed-setting" || error.operation === "use-disallowed-provider")
    return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
  if (error.operation === "read-file")
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        "This environment's settings.json could not be read, so no setting can change until the user fixes or removes it.",
    });
  return unavailable();
};

// Every connected client receives the whole settings object on each change.
const MAX_PATCH_CHARACTERS = 64_000;
const isOversized = (changes: Readonly<Record<string, Schema.Json>>) =>
  JSON.stringify(changes).length > MAX_PATCH_CHARACTERS;

export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, scope, settings } = yield* access;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        machine: yield* machine,
        ...(scope.client?.linked === true
          ? {
              preferences: preferences(
                yield* settings.getSettings.pipe(Effect.mapError(unavailable)),
              ),
            }
          : {}),
      };
    }),
  ),
  t3_settings_read: McpToolAccess.reads(({ keys }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const requested = keys === undefined ? undefined : yield* requestedKeys(keys);
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const encoded = yield* encodedForAgent(current);
      if (requested === undefined)
        return { settings: entries(settings, current, encoded, LISTED_SETTING_KEYS, false) };
      const writable = AGENT_WRITABLE_SETTING_KEYS.filter((key) => requested.includes(key));
      return {
        settings: entries(settings, current, encoded, requested, true),
        ...(writable.length === 0
          ? {}
          : {
              schema: advertisedSchemaOf(
                Schema.Struct(Struct.pick(agentPatchFields, writable)),
              ) as Schema.Json,
            }),
      };
    }),
  ),
  t3_settings_update: McpToolAccess.writesEnvironment(({ settings: changes }, check) =>
    Effect.gen(function* () {
      const keys = Object.keys(changes);
      if (keys.length === 0) return yield* invalid("Give at least one setting in `settings`.");
      const refused = keys.find((key) => agentSettingAccess(key) !== "write");
      if (refused !== undefined) return yield* refusedWrite(refused);
      if (isOversized(changes))
        return yield* invalid(
          `\`settings\` is over ${MAX_PATCH_CHARACTERS} characters as JSON. Settings values are short; send less.`,
        );
      const patch = yield* decodeAgentPatch(changes).pipe(
        Effect.mapError((error) => invalid(Array.from(error.message).slice(0, 2000).join(""))),
      );
      // The RPC asks for more than settings:write when a value names a stored secret; agents never hold that.
      const scopes = requiredScopesForServerSettingsPatch(patch);
      if (scopes.some((scope) => scope !== AuthSettingsWriteScope))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only the user can point settings at stored secrets, in Settings.",
        });
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        const next = yield* settings
          .updateSettings(patch, { replaceMaps: true })
          .pipe(Effect.mapError(settingsFailure));
        const encoded = yield* encodedForAgent(next);
        return { settings: entries(settings, next, encoded, keys as AgentSettingKey[], true) };
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const entry =
            server === null
              ? null
              : yield* projectServerEntry(
                  server,
                  current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                  current.mcpServers[name],
                  caller?.projectId,
                );
          const saved = yield* settings
            .updateProjectMcpServer(projectId, name, entry)
            .pipe(Effect.mapError(unavailable));
          return mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({ threadId: scope.thread?.threadId, name, config })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        return mcpServersView(saved.mcpServers);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
