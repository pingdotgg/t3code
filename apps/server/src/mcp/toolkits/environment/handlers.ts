import { PairingService } from "@t3tools/tailscale";
import * as AiMemoryService from "../../../aiMemory/AiMemoryService.ts";
import * as SessionImportService from "../../../sessionImport/SessionImportService.ts";
import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import type {
  McpServerConfig,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { HostStorageError, type HostPressureKind } from "@t3tools/contracts/resourceTelemetry";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as Doctor from "../../../doctor/EnvironmentDoctorService.ts";
import * as ListeningPorts from "../../../ports/ListeningPortsService.ts";
import * as HostStorage from "../../../resourceTelemetry/HostStorage.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { type Caller, readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

function cutInstructions(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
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
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(settings: ServerSettings, projectId: ProjectId | undefined) {
  const servers: { readonly [name: string]: McpServerEntry } =
    projectId === undefined
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});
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
                ...(mcpServerStartsEagerly(settings, projectId, name) ? { eager: true } : {}),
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
  readonly eager?: boolean;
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
  if (
    server.url !== undefined &&
    (server.args !== undefined || server.env !== undefined || server.eager !== undefined)
  ) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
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
    const config = yield* mcpServerConfig(server, existing, projectId);
    return server.eager === undefined ? config : { ...config, eager: server.eager };
  }
  if (
    server.args !== undefined ||
    server.env !== undefined ||
    server.headers !== undefined ||
    server.eager !== undefined
  ) {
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

const withUnknown = <Level extends string>(
  pressure: Readonly<Record<HostPressureKind, Level>>,
  unmeasured: ReadonlyArray<HostPressureKind>,
) => {
  const level = (kind: HostPressureKind) =>
    unmeasured.includes(kind) ? ("unknown" as const) : pressure[kind];
  return { memory: level("memory"), cpu: level("cpu"), io: level("io"), disk: level("disk") };
};

const machine = Effect.fnUntraced(function* (includeGpu: boolean) {
  const { client } = yield* McpInvocationContext.McpInvocationContext;
  const linked = client?.linked === true;
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all(
    [includeGpu ? hostResources.readWithGpu : hostResources.read, hostResources.readPressure],
    { concurrency: "unbounded" },
  );
  return {
    pressure: withUnknown(pressure, linked ? [] : pressure.unmeasured),
    ...(linked ? { unmeasuredPressure: pressure.unmeasured } : {}),
    cpuCount: snapshot.cpuCount,
    ...(snapshot.cpuModel === undefined ? {} : { cpuModel: snapshot.cpuModel }),
    ...(snapshot.uptimeSeconds === undefined ? {} : { uptimeSeconds: snapshot.uptimeSeconds }),
    ...(snapshot.gpus === undefined ? {} : { gpus: snapshot.gpus }),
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

// Outside MCP grants don't carry host filesystem and terminal permissions. A full-access
// link and a local thread started by one must both be refused, even for directory names.
const localHostAccess = Effect.fnUntraced(function* (caller: Caller) {
  const { scope } = caller;
  const settings = yield* Settings.ServerSettingsService;
  const environment = yield* Environment.ServerEnvironment;
  if (
    scope.thread === undefined ||
    scope.client !== undefined ||
    callerLinkOrigin(caller) !== undefined ||
    (scope.runtimeModeCeiling ?? "full-access") !== "full-access" ||
    (settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access") !== "full-access" ||
    (yield* environment.getEnvironmentId) !== scope.environmentId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This operation requires a local full-access thread on this environment.",
    });
  }
  return caller.caller?.activeRunId;
});

// A scan or an edit can wait behind a long disk operation. Another run of the
// same provider in the same thread must not inherit the first run's request.
const authorizeLocalHost = Effect.fnUntraced(function* <R>(
  check: Effect.Effect<Caller, OrchestratorMcpFailure, R>,
) {
  const authorize = check.pipe(Effect.flatMap(localHostAccess));
  const runId = yield* authorize;
  return authorize.pipe(
    Effect.filterOrFail(
      (current) => current === runId,
      () =>
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling run ended.",
        }),
    ),
    Effect.asVoid,
    Effect.provide(yield* Effect.context<Effect.Services<typeof authorize>>()),
  );
});

const storageFailure = (error: HostStorageError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

function storageChange<A>(
  recheck: Effect.Effect<void, OrchestratorMcpFailure>,
  change: (
    beforeChange: Effect.Effect<void, HostStorageError>,
  ) => Effect.Effect<A, HostStorageError>,
) {
  const denied = new HostStorageError({ message: "Host storage access is no longer allowed." });
  return change(recheck.pipe(Effect.mapError(() => denied))).pipe(
    Effect.mapError((error) =>
      error === denied
        ? new OrchestratorMcpFailure({ code: "capability_denied", message: error.message })
        : storageFailure(error),
    ),
  );
}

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
  t3_tailscale_pairing_check: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      const result = yield* (yield* PairingService).check(input);
      yield* recheck;
      return result;
    }),
  ),
  t3_tailscale_pairing_repair: McpToolAccess.writesEnvironment(({ confirm, ...input }, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      if (!confirm) return yield* invalid("Confirm the device and pairing mode first.");
      return yield* (yield* PairingService).repair(input, recheck);
    }),
  ),
  t3_environment_doctor: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* access;
      return yield* (yield* Doctor.EnvironmentDoctorService).run(input);
    }),
  ),
  t3_environment_read: McpToolAccess.afterForwarding(
    McpToolAccess.reads(({ includeGpu }) =>
      Effect.gen(function* () {
        const { descriptor, settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          serverVersion: descriptor.serverVersion,
          platform: descriptor.platform,
          preferences: preferences(current),
          machine: yield* machine(includeGpu === true),
        };
      }),
    ),
    (_params, _environmentId, result) => {
      if (result.machine === undefined) return Effect.succeed(result);
      const { unmeasuredPressure = [], ...machine } = result.machine;
      return Effect.succeed({
        ...result,
        machine: { ...machine, pressure: withUnknown(machine.pressure, unmeasuredPressure) },
      });
    },
  ),
  t3_ports_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* access;
      const ports = yield* ListeningPorts.ListeningPortsService;
      return { ports: yield* ports.list(input).pipe(Effect.mapError(unavailable)) };
    }),
  ),
  t3_sessions_external_list: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      const service = yield* SessionImportService.SessionImportService;
      const result = yield* service
        .list(input)
        .pipe(Effect.mapError((error) => invalid(error.message)));
      yield* recheck;
      return result;
    }),
  ),
  t3_ai_memory_list: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      const service = yield* AiMemoryService.AiMemoryService;
      const result = yield* service
        .list(input)
        .pipe(Effect.mapError((error) => invalid(error.message)));
      yield* recheck;
      return result;
    }),
  ),
  t3_storage_dev_caches_scan: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      const storage = yield* HostStorage.HostStorage;
      const result = yield* storage.scanHostDevCaches(input).pipe(Effect.mapError(storageFailure));
      yield* recheck;
      return result;
    }),
  ),
  t3_storage_dev_caches_clean: McpToolAccess.writesEnvironment(({ confirm, ...input }, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      if (!confirm)
        return yield* invalid(
          "Confirm the selected IDs, cleanup mode and permanent native actions with the user first.",
        );
      const storage = yield* HostStorage.HostStorage;
      return yield* storageChange(recheck, (beforeChange) =>
        storage.cleanHostDevCaches(input, beforeChange),
      );
    }),
  ),
  t3_storage_scan_build_artifacts: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      const storage = yield* HostStorage.HostStorage;
      const result = yield* storage.scanBuildArtifacts(input).pipe(Effect.mapError(storageFailure));
      yield* recheck;
      return result;
    }),
  ),
  t3_storage_clean_build_artifacts: McpToolAccess.writesEnvironment(
    ({ confirm, ...input }, check) =>
      Effect.gen(function* () {
        const recheck = yield* authorizeLocalHost(check);
        if (!confirm)
          return yield* invalid("Confirm the selected paths and cleanup mode with the user first.");
        const storage = yield* HostStorage.HostStorage;
        return yield* storageChange(recheck, (beforeChange) =>
          storage.cleanBuildArtifacts(input, beforeChange),
        );
      }),
  ),
  t3_storage_analyze: McpToolAccess.writesEnvironment(({ mount, rescan, ...options }, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      if (mount === undefined) {
        if (rescan || Object.keys(options).length)
          return yield* invalid("Give the mount for this disk.");
        const resources = yield* HostResources.HostResources;
        const disks = (yield* resources.read).disks ?? [];
        yield* recheck;
        return { disks };
      }
      const storage = yield* HostStorage.HostStorage;
      if (rescan) {
        yield* recheck;
        const startedAt = yield* storage
          .startAnalysis({ mount, profiles: [], disk: false, allDisks: rescan === "all" })
          .pipe(Effect.mapError(storageFailure));
        return { startedAt };
      }
      const analysis = yield* storage
        .analyze({ mount, ...options })
        .pipe(Effect.mapError(storageFailure));
      yield* recheck;
      return { analysis };
    }),
  ),
  t3_storage_manage: McpToolAccess.writesEnvironment(({ confirm, ...input }, check) =>
    Effect.gen(function* () {
      const recheck = yield* authorizeLocalHost(check);
      if (confirm !== true) {
        return yield* invalid("Confirm this item, action and destination with the user first.");
      }
      if ((input.action === "trash") !== (input.destination === undefined)) {
        return yield* invalid("Give a destination only for rename or move.");
      }
      const storage = yield* HostStorage.HostStorage;
      yield* storageChange(recheck, (beforeChange) => storage.manage(input, beforeChange));
      return { path: input.path, action: input.action };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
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
      if (projectId !== undefined) yield* requireProject(projectId);
      return mcpServersView(current, projectId);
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
        if (
          server?.eager !== undefined &&
          isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
        )
          return yield* invalid("A policy sets which servers start with every session.");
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
          return mcpServersView(saved, projectId);
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({ threadId: scope.thread?.threadId, name, config, eager: server?.eager })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        return mcpServersView(saved, undefined);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
