import {
  type McpServerConfig,
  type McpServerName,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderDriverKind,
  type SecretRef,
  type ServerSettings,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { collectDriverUsageLimits } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const USAGE_LIMITS_REFRESH_FLOOR_MS = 60_000;

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
    usageThresholdPause,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
    usageThresholdPause,
  };
}
// Allowlist only: report accounts also carry emails, credit ids and hub ids.
function usageLimitAccount(account: UsageLimitsReport["accounts"][number]) {
  const unavailable = limitsNotice(account.limits);
  return {
    label: account.label,
    driver: account.driver,
    ...(account.instanceId ? { instanceId: account.instanceId } : { source: "cliproxy" as const }),
    ...(account.plan ? { plan: account.plan } : {}),
    checkedAt: account.limits.checkedAt,
    windows: account.limits.windows.map((window) => ({
      label: window.label,
      usedPercent: window.usedPercent,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    })),
    ...(unavailable ? { unavailable } : {}),
  };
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
export const layer = McpToolAccess.toLayer(
  EnvironmentToolkit,
  Effect.gen(function* () {
    // One floor for every caller: a refresh re-runs provider CLIs and calls every hub.
    const lastRefreshAt = yield* Ref.make<number | null>(null);
    const refreshLock = yield* Semaphore.make(1);
    const refreshLimits = Effect.fn("EnvironmentHandlers.refreshUsageLimits")(function* (
      driver: ProviderDriverKind | undefined,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const last = yield* Ref.get(lastRefreshAt);
      if (last !== null && now - last < USAGE_LIMITS_REFRESH_FLOOR_MS) return false;
      yield* Ref.set(lastRefreshAt, now);
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const hubs = yield* UsageLimitSources.UsageLimitSources;
      yield* Effect.all([hubs.refresh, registry.refresh(driver)], {
        concurrency: "unbounded",
        discard: true,
      });
      return true;
    }, refreshLock.withPermits(1));
    return {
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
      t3_usage_limits: McpToolAccess.reads(({ driver, refresh }) =>
        Effect.gen(function* () {
          yield* access;
          const refreshed = refresh === true ? yield* refreshLimits(driver) : undefined;
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          const sources = yield* (yield* UsageLimitSources.UsageLimitSources).current;
          const now = yield* Clock.currentTimeMillis;
          const drivers =
            driver !== undefined
              ? [driver]
              : [
                  ...new Set([
                    ...providers.map((provider) => provider.driver),
                    ...sources.flatMap((source) =>
                      source.accounts.map((account) => account.driver),
                    ),
                  ]),
                ];
          const reports = drivers.flatMap(
            (kind) => collectDriverUsageLimits(kind, providers, sources, now) ?? [],
          );
          return {
            accounts: reports.flatMap((report) => report.accounts.map(usageLimitAccount)),
            notices: [...new Set(reports.flatMap((report) => report.notices))],
            ...(refreshed === undefined ? {} : { refreshed }),
          };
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
            const patch: { readonly [key in McpServerName]: McpServerConfig | null } = {
              [name]: config,
            };
            const saved = yield* settings
              .updateSettings({ mcpServers: patch })
              .pipe(Effect.mapError(unavailable));
            return mcpServersView(saved.mcpServers);
          });
          return yield* scope.thread === undefined
            ? update
            : executor.withLock(scope.thread.threadId, update);
        }),
      ),
    };
  }),
);
