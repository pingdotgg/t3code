import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import type {
  McpServerConfig,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { settingsChange, settingsView } from "../../../bots/BotConfigChanges.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { REFERENCE } from "../../mcpEnvironmentReferences.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { configuringBot, plaintextSecrets, recordForBot } from "../botConfigure/handlers.ts";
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
/**
 * An opaque revision of what a read showed, for `expectedRevision` (house rule REVIEW-08). It
 * hashes the view, never stored secrets, so a rotated secret leaves it unchanged.
 */
const revisionOf = (view: unknown) => {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(view) ?? "null") {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

const staleRevision = (current: string) =>
  new OrchestratorMcpFailure({
    code: "revision_conflict",
    message: `It changed since you read it; its revision is now ${current}. Read it again, reapply your change, and retry with expectedRevision ${current}.`,
  });

const withPreferencesRevision = (settings: ServerSettings) => {
  const view = preferences(settings);
  return { ...view, revision: revisionOf(view) };
};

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

/** `${VAR}` parts expand when an agent starts, so only the literal parts are checked here. */
const isHttpUrl = (url: string) =>
  url.startsWith("${") || (/^https?:\/\//i.test(url) && URL.canParse(url.replace(REFERENCE, "x")));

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
  if (server.url !== undefined && !isHttpUrl(server.url)) {
    return yield* invalid(
      "`url` must be an http(s) URL, such as https://example.com/mcp. A `${VAR}` may stand for any part.",
    );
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
      return yield* invalid(
        `No secret is stored for ${name}. Give a value, or a \`secretRef\` from request_secret.`,
      );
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
      return yield* invalid(
        "No OAuth client secret is stored for this server. Give one, or a `secretRef` from request_secret.",
      );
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
    return yield* invalid(
      "The environment has no server by that name to switch. Call t3_mcp_servers_read without `projectId` to see its servers.",
    );
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project))
    return yield* invalid("The project was not found. Call t3_project_list to see project ids.");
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

const serversResult = (settings: ServerSettings, projectId: ProjectId | undefined) => {
  const view = mcpServersView(settings, projectId);
  return {
    ...view,
    revisions: Object.fromEntries(
      Object.entries(view.servers).map(([name, entry]) => [name, revisionOf(entry)]),
    ),
  };
};

const entryRevision = (settings: ServerSettings, projectId: ProjectId | undefined, name: string) =>
  revisionOf(mcpServersView(settings, projectId).servers[name] ?? null);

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
  t3_environment_read: McpToolAccess.audited(
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const { descriptor, settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          serverVersion: descriptor.serverVersion,
          platform: descriptor.platform,
          preferences: withPreferencesRevision(current),
          machine: yield* machine,
        };
      }),
    ),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment(
    ({ expectedRevision, ...patch }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const update = Effect.gen(function* () {
          // The turn may have ended, or the thread's modes changed, while this waited for the lock.
          yield* check;
          const { settings } = yield* access;
          if (expectedRevision !== undefined) {
            const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
            const revision = revisionOf(preferences(current));
            if (revision !== expectedRevision) return yield* staleRevision(revision);
          }
          return withPreferencesRevision(
            yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
          );
        });
        return yield* scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      }),
  ),
  t3_mcp_servers_read: McpToolAccess.audited(
    McpToolAccess.reads(({ projectId }) =>
      Effect.gen(function* () {
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (projectId !== undefined) yield* requireProject(projectId);
        return serversResult(current, projectId);
      }),
    ),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(
    ({ projectId, name, server, expectedRevision }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const who = yield* configuringBot();
        const update = Effect.gen(function* () {
          const { caller } = yield* check;
          const { settings } = yield* access;
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          if (expectedRevision !== undefined) {
            const revision = entryRevision(current, projectId, name);
            if (revision !== expectedRevision) return yield* staleRevision(revision);
          }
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
            const change = settingsChange(current, saved);
            yield* recordForBot(who, {
              area: "mcp-server",
              summary: `MCP server ${name} in project ${projectId}`,
              before: change.before,
              after: change.after,
              undo: change.undo,
              notRestored: change.notRestored,
            });
            return serversResult(saved, projectId);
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
                  ? new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.detail,
                    })
                  : unavailable(),
              ),
            );
          const was = (settingsView(current)["mcpServers"] ?? {}) as Record<string, unknown>;
          const now = (settingsView(saved)["mcpServers"] ?? {}) as Record<string, unknown>;
          const slot = `mcp/${name}/`;
          const secretsOf = (settings: typeof current) =>
            [...plaintextSecrets(settings)].filter(([key]) => key.startsWith(slot));
          const lostSecrets = secretsOf(current).some(
            ([key, value]) => plaintextSecrets(saved).get(key) !== value,
          );
          yield* recordForBot(who, {
            area: "mcp-server",
            summary: `MCP server ${name}`,
            before: was[name] ?? null,
            after: now[name] ?? null,
            undo: { kind: "mcp-server", name, config: was[name] ?? null },
            ...(lostSecrets ? { notRestored: [`mcpServers.${name}: secrets`] } : {}),
          });
          return serversResult(saved, undefined);
        });
        return yield* scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      }),
  ),
});
