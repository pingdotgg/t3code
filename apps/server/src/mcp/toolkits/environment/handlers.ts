import { graphemeSegmenter } from "../../../utils/graphemePrefix.ts";

import {
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type SecretRef,
  type ServerSettings,
  UsageDay,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as TraceDiagnostics from "../../../diagnostics/TraceDiagnostics.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as InferenceServerRegistry from "../../../inference/InferenceServerRegistry.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as DatabaseStorage from "../../../persistence/DatabaseStorage.ts";
import * as InferenceRequests from "../../../persistence/InferenceRequests.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
import * as UsageService from "../../../usage/UsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import { readCaller, requireOptionalService, unavailable } from "../../threadAccess.ts";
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

const invalidEnv = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const SENSITIVE_HEADER_KEY = /(authorization|cookie|token|secret|signature|api[-_]?key|password)/i;

function redactWebhookHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key,
      SENSITIVE_HEADER_KEY.test(key) ? "[redacted]" : value,
    ]),
  );
}

function redactWebhookQuery(query: string): string {
  if (query.trim() === "") return query;
  try {
    const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
    for (const key of params.keys()) {
      if (SENSITIVE_HEADER_KEY.test(key)) {
        params.set(key, "[redacted]");
      }
    }
    const serialized = params.toString();
    return query.startsWith("?") ? `?${serialized}` : serialized;
  } catch {
    return "[redacted]";
  }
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

/** MCP servers as `mn_mcp_servers_read` shows them: a secret only as `{ stored }`. */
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
  mn_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  mn_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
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
  mn_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  mn_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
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
  mn_environment_diagnostics: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* access;
      switch (input.action) {
        case "host_resources": {
          const resources = yield* HostResources.HostResources;
          return { result: yield* resources.read };
        }
        case "process": {
          const diagnostics = yield* requireOptionalService(
            ProcessDiagnostics.ProcessDiagnostics,
            "ProcessDiagnostics",
          );
          return { result: yield* diagnostics.read };
        }
        case "trace": {
          const config = yield* requireOptionalService(ServerConfig.ServerConfig, "ServerConfig");
          const traceService = yield* requireOptionalService(
            TraceDiagnostics.TraceDiagnostics,
            "TraceDiagnostics",
          );
          return {
            result: yield* traceService.read({
              traceFilePath: config.serverTracePath,
              maxFiles: config.traceMaxFiles,
            }),
          };
        }
        case "database_storage": {
          const storage = yield* requireOptionalService(
            DatabaseStorage.DatabaseStorage,
            "DatabaseStorage",
          );
          const status = yield* Stream.runHead(storage.status);
          return { result: Option.getOrNull(status) };
        }
        case "storage_cleanup": {
          const cleanup = yield* requireOptionalService(
            StorageCleanup.StorageCleanup,
            "StorageCleanup",
          );
          return { result: yield* cleanup.latestReport };
        }
        case "usage": {
          const usage = yield* requireOptionalService(UsageService.UsageService, "UsageService");
          const now = yield* DateTime.now;
          const since = DateTime.subtract(now, { days: 7 });
          const sinceDay = input.sinceDay ?? UsageDay.make(DateTime.formatIso(since).slice(0, 10));
          const untilDay = input.untilDay ?? UsageDay.make(DateTime.formatIso(now).slice(0, 10));
          const timeZone =
            input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
          return {
            result: yield* usage
              .readSummary({ sinceDay, untilDay, timeZone })
              .pipe(Effect.mapError((error) => invalidEnv(error.message))),
          };
        }
        case "inference_servers": {
          const servers = yield* requireOptionalService(
            InferenceServerRegistry.InferenceServerRegistry,
            "InferenceServerRegistry",
          );
          return { result: { servers: yield* servers.current } };
        }
        case "inference_usage": {
          const log = yield* requireOptionalService(
            InferenceRequests.InferenceRequestLog,
            "InferenceRequestLog",
          );
          return {
            result: yield* log.summarize(input.inferenceWindow ?? "24h"),
          };
        }
        case "acp_search": {
          const catalog = yield* requireOptionalService(
            AcpRegistrySupport.AcpRegistryCatalog,
            "AcpRegistryCatalog",
          );
          const found = yield* catalog
            .search({
              query: input.query ?? "",
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            })
            .pipe(
              Effect.mapError((error) =>
                invalidEnv(error instanceof Error ? error.message : String(error)),
              ),
            );
          return { result: found };
        }
      }
    }),
  ),
  mn_scheduled_task_webhooks: McpToolAccess.either(
    (input) => input.action !== "set_enabled",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* access;
        const tasks = yield* requireOptionalService(
          ScheduledTaskService.ScheduledTaskService,
          "ScheduledTaskService",
        );
        if (input.action === "list_deliveries") {
          const list = yield* tasks
            .listWebhookDeliveries({
              id: input.id,
              ...(input.acceptAnyOutcome === undefined
                ? {}
                : { acceptAnyOutcome: input.acceptAnyOutcome }),
            })
            .pipe(Effect.mapError((error) => invalidEnv(error.message)));
          return { result: list };
        }
        if (input.deliveryId === undefined) {
          return yield* invalidEnv("get_delivery requires deliveryId.");
        }
        const detail = yield* tasks
          .getWebhookDelivery({
            id: input.id,
            deliveryId: input.deliveryId,
            ...(input.acceptAnyOutcome === undefined
              ? {}
              : { acceptAnyOutcome: input.acceptAnyOutcome }),
          })
          .pipe(Effect.mapError((error) => invalidEnv(error.message)));
        return {
          result: {
            delivery: {
              ...detail.delivery,
              query: redactWebhookQuery(detail.delivery.query),
              headers: redactWebhookHeaders(detail.delivery.headers),
            },
          },
        };
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const context = yield* access;
        if (input.enabled === undefined) {
          return yield* invalidEnv("set_enabled requires enabled.");
        }
        const tasks = yield* requireOptionalService(
          ScheduledTaskService.ScheduledTaskService,
          "ScheduledTaskService",
        );
        const updated = yield* tasks
          .setEnabled(
            { id: input.id, enabled: input.enabled },
            {
              ...(input.enabled ? { guardActor: "agent" as const } : {}),
              authorize: Effect.fn("authorize")(function* (existing) {
                const modes = [
                  {
                    runtimeMode: existing.runtimeMode,
                    interactionMode: existing.interactionMode,
                  },
                ];
                if (existing.threadId !== null) {
                  const bound = yield* context.threads
                    .getThreadShell(existing.threadId)
                    .pipe(Effect.mapError(unavailable));
                  if (bound !== null && bound.deletedAt === null) {
                    modes.push(bound);
                  }
                }
                for (const mode of modes) {
                  yield* resolveRuntimeMode(context.limits.runtimeMode, mode.runtimeMode);
                  yield* resolveInteractionMode(
                    context.limits.interactionMode,
                    mode.interactionMode,
                  );
                }
              }),
            },
          )
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure" ? error : invalidEnv(error.message),
            ),
          );
        const { webhook: _webhook, ...safeTask } = updated.task;
        return { result: { task: safeTask } };
      }),
    ),
  ),
});
