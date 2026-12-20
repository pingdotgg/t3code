import { graphemeSegmenter } from "../../../utils/graphemePrefix.ts";

import {
  type ExecutionEnvironmentDescriptor,
  isManagedSettingPath,
  type ManagedPolicySummary,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  parseSyncedItemEntryKey,
  type ProjectId,
  type SecretRef,
  type ServerSettings,
  SYNCED_SERVER_SETTING_KEYS,
  syncedItemEntryKey,
  type SyncedServerSettingKey,
} from "@t3tools/contracts";
import {
  getSyncedItemState,
  getSyncedKeyState,
  syncedItemMatches,
  syncedItemPatch,
  syncedItemPath,
  touchedSyncedKeysForPatch,
} from "@t3tools/shared/settingsSync";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemeSegmenter().segment(text)) {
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

export function preferences(settings: ServerSettings) {
  const {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    environmentName,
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

function syncStatus(
  descriptor: ExecutionEnvironmentDescriptor,
  current: ServerSettings,
  policy: ManagedPolicySummary | undefined,
) {
  if (!descriptor.capabilities.settingsSync) return {};
  const localOverrides: SyncedServerSettingKey[] = [];
  const deferredKeys: SyncedServerSettingKey[] = [];
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    if (isManagedSettingPath(policy, key)) continue;
    const state = getSyncedKeyState(current, descriptor.environmentId, key);
    if (state.localOverride) localOverrides.push(key);
    if (state.unapplied) deferredKeys.push(key);
  }
  return { settingsSync: { enabled: current.syncSettingsEnabled, localOverrides, deferredKeys } };
}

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
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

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
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        ...syncStatus(descriptor, current, settings.managedPolicy),
        machine: yield* machine,
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings, descriptor } = yield* access;
        const { rejoinKeys, ...edits } = patch;
        const enrollment = edits.syncSettingsEnabled !== undefined;
        if ((enrollment || rejoinKeys) && !descriptor.capabilities.settingsSync)
          return yield* invalid("This environment does not support preference sync.");
        if (enrollment && (rejoinKeys || Object.keys(edits).length > 1))
          return yield* invalid("Change sync enrollment separately from editing preferences.");
        if (rejoinKeys?.some((key) => Object.hasOwn(edits, key)))
          return yield* invalid("Do not edit a preference you are rejoining.");
        if (
          (enrollment && isManagedSettingPath(settings.managedPolicy, "syncSettingsEnabled")) ||
          rejoinKeys?.some((key) => isManagedSettingPath(settings.managedPolicy, key))
        )
          return yield* invalid("This preference is locked by policy.");
        const providers = yield* ProviderRegistry.ProviderRegistry;
        const saved = yield* settings
          .updateSettings(
            rejoinKeys
              ? {
                  ...edits,
                  settingsSyncLocalOverrides: Object.fromEntries([
                    ...touchedSyncedKeysForPatch(edits).map((key) => [key, true]),
                    ...rejoinKeys.map((key) => [key, false]),
                  ]),
                }
              : edits,
            rejoinKeys ? (current) => current.syncSettingsEnabled : undefined,
            { local: !rejoinKeys, providers: providers.getProviders },
          )
          .pipe(Effect.mapError(unavailable));
        if (rejoinKeys && !saved.syncSettingsEnabled)
          return yield* invalid("Turn on preference sync before rejoining a preference.");
        return { ...preferences(saved), ...syncStatus(descriptor, saved, settings.managedPolicy) };
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_environment_item_sync: McpToolAccess.writesEnvironment(
    ({ collection, itemId, action }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const update = Effect.gen(function* () {
          yield* check;
          const { descriptor, settings } = yield* access;
          if (!descriptor.capabilities.settingsSync || !descriptor.capabilities.settingsSyncItems)
            return yield* invalid("This environment does not support item sharing.");
          if (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access")
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Item sharing requires full access.",
            });
          const managed = (id: string) =>
            isManagedSettingPath(settings.managedPolicy, syncedItemPath(collection, id));
          const status = (current: ServerSettings, id: string) => {
            const { shared, localOverride } = getSyncedItemState(
              current,
              descriptor.environmentId,
              collection,
              id,
            );
            return { itemId: id, shared, localOverride, managed: managed(id) };
          };
          if (action === "list") {
            if (itemId !== undefined) return yield* invalid("Omit itemId when listing items.");
            const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
            if (!current.syncSettingsEnabled) return yield* invalid("Turn on settings sync first.");
            const ids = new Set(
              collection === "defaultProjectScripts"
                ? current.defaultProjectScripts.map((script) => script.id)
                : Object.keys(current[collection]),
            );
            for (const [key, entry] of Object.entries(current.syncedSettings)) {
              const item = parseSyncedItemEntryKey(key);
              if (!entry.cleared && item?.collection === collection) ids.add(item.itemId);
            }
            return { items: Array.from(ids, (id) => status(current, id)) };
          }
          if (itemId === undefined) return yield* invalid("Name one itemId to change.");
          if (managed(itemId)) return yield* invalid("This item is locked by policy.");
          const key = syncedItemEntryKey(collection, itemId);
          const state = (current: ServerSettings) =>
            getSyncedItemState(current, descriptor.environmentId, collection, itemId);
          const saved = yield* settings
            .updateSettings(syncedItemPatch(key, action), (current) => {
              if (!current.syncSettingsEnabled) return false;
              const { shared, localOverride } = state(current);
              if (action === "share") return !shared;
              return shared && (action === "stop" || localOverride === (action === "rejoin"));
            })
            .pipe(Effect.mapError(unavailable));
          if (
            !saved.syncSettingsEnabled ||
            !saved.syncedSettings[key] ||
            !syncedItemMatches(state(saved), action)
          )
            return yield* invalid(
              "Item sharing did not change. Check enrollment and list the collection.",
            );
          return { items: [status(saved, itemId)] };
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
